import math
import os
import shutil
import bpy
import bmesh
from mathutils import Vector, Matrix

OUT_DIR = "/workspace/assets/models"
os.makedirs(OUT_DIR, exist_ok=True)

# Copy PBR textures into /tmp before loading/packing into Blender
TEX_FILES = {
    "wood": ("/workspace/assets/textures/wood_counter.jpg", "/tmp/wood_counter.jpg"),
    "skin": ("/workspace/assets/textures/chef_skin.jpg", "/tmp/chef_skin.jpg"),
    "fabric": ("/workspace/assets/textures/chef_fabric.jpg", "/tmp/chef_fabric.jpg"),
    "egg": ("/workspace/assets/textures/egg_shell.jpg", "/tmp/egg_shell.jpg"),
    "copper": ("/workspace/assets/textures/hammered_copper.jpg", "/tmp/hammered_copper.jpg"),
    "steel": ("/workspace/assets/textures/stainless_steel.jpg", "/tmp/stainless_steel.jpg"),
}
for _k, (src, dst) in TEX_FILES.items():
    if os.path.exists(src):
        shutil.copy2(src, dst)


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def set_smooth(obj):
    if obj.type != "MESH":
        return
    for poly in obj.data.polygons:
        poly.use_smooth = True


def add_subsurf(obj, levels=1):
    mod = obj.modifiers.new(name="Subsurf", type="SUBSURF")
    mod.levels = levels
    mod.render_levels = levels
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.modifier_apply(modifier=mod.name)
    set_smooth(obj)


def apply_uv_and_vcol(obj, base_rgb=(1.0, 1.0, 1.0), ao_strength=0.18, uv_scale=1.0, color_fn=None):
    """Tri-planar UV projection + smooth vertical/custom vertex color AO into 'Col'."""
    mesh = obj.data
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bm.verts.ensure_lookup_table()
    bm.faces.ensure_lookup_table()

    uv_layer = bm.loops.layers.uv.verify()
    col_layer = bm.loops.layers.color.verify()

    zs = [v.co.z for v in bm.verts]
    z_min = min(zs) if zs else 0.0
    z_max = max(zs) if zs else 1.0
    z_span = max(z_max - z_min, 1e-4)

    for face in bm.faces:
        n = face.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop in face.loops:
            co = loop.vert.co
            if az >= ax and az >= ay:
                u, v = co.x, co.y
            elif ax >= ay and ax >= az:
                u, v = co.y, co.z
            else:
                u, v = co.x, co.z
            loop[uv_layer].uv = (u * uv_scale + 0.5, v * uv_scale + 0.5)

            if color_fn is not None:
                r, g, b = color_fn(co, loop.vert.normal, z_min, z_max)
            else:
                t = (co.z - z_min) / z_span
                ao = (1.0 - ao_strength) + ao_strength * (0.35 + 0.65 * t)
                r = min(1.0, max(0.0, base_rgb[0] * ao))
                g = min(1.0, max(0.0, base_rgb[1] * ao))
                b = min(1.0, max(0.0, base_rgb[2] * ao))
            loop[col_layer] = (r, g, b, 1.0)

    bm.to_mesh(mesh)
    bm.free()
    mesh.update()
    if obj.data.color_attributes:
        obj.data.color_attributes[0].name = "Col"


def make_material(
    name,
    base_color=(0.8, 0.8, 0.8, 1.0),
    metallic=0.0,
    roughness=0.45,
    use_vcol=True,
    image_path=None,
    mix_vcol_with_image=False,
    coat_weight=0.0,
):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = base_color
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
    if coat_weight > 0.0 and "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = coat_weight
        bsdf.inputs["Coat Roughness"].default_value = 0.18
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    has_img = bool(image_path and os.path.exists(image_path))
    if has_img and mix_vcol_with_image:
        tex = nt.nodes.new("ShaderNodeTexImage")
        img = bpy.data.images.load(image_path, check_existing=True)
        img.pack()
        tex.image = img

        attr = nt.nodes.new("ShaderNodeAttribute")
        attr.attribute_name = "Col"

        mix = nt.nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        mix.blend_type = "MULTIPLY"
        mix.inputs["Factor"].default_value = 1.0
        nt.links.new(tex.outputs["Color"], mix.inputs[6])
        nt.links.new(attr.outputs["Color"], mix.inputs[7])
        nt.links.new(mix.outputs[2], bsdf.inputs["Base Color"])
    elif has_img:
        tex = nt.nodes.new("ShaderNodeTexImage")
        img = bpy.data.images.load(image_path, check_existing=True)
        img.pack()
        tex.image = img
        nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    elif use_vcol:
        attr = nt.nodes.new("ShaderNodeAttribute")
        attr.attribute_name = "Col"
        nt.links.new(attr.outputs["Color"], bsdf.inputs["Base Color"])

    return mat


def ground_objects(objs):
    min_z = float("inf")
    for o in objs:
        if o.type == "MESH":
            for v in o.data.vertices:
                w = o.matrix_world @ v.co
                if w.z < min_z:
                    min_z = w.z
    if math.isfinite(min_z) and abs(min_z) > 1e-5:
        for o in objs:
            if o.parent is None:
                o.location.z -= min_z


def join_and_clean(objs, name):
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.join()
    joined = bpy.context.active_object
    joined.name = name
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    return joined


def export_glb(filepath):
    bpy.ops.export_scene.gltf(
        filepath=filepath,
        export_format="GLB",
        export_lights=False,
        export_image_format="WEBP",
        export_image_quality=85,
        export_yup=True,
    )
    print(f"Exported {filepath}")


def create_mesh_object(name, bm):
    mesh = bpy.data.meshes.new(name)
    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    set_smooth(obj)
    return obj


def build_lofted_tube(name, rings, cap_start=True, cap_end=True):
    """
    Build a smooth closed quad tube from a list of rings.
    Each ring is a list of Vector(x, y, z) of identical length >= 3.
    """
    bm = bmesh.new()
    bm_rings = []
    for ring in rings:
        bm_rings.append([bm.verts.new(p) for p in ring])

    n_seg = len(bm_rings[0])
    for r_idx in range(len(bm_rings) - 1):
        r0 = bm_rings[r_idx]
        r1 = bm_rings[r_idx + 1]
        for i in range(n_seg):
            ni = (i + 1) % n_seg
            try:
                bm.faces.new((r0[i], r0[ni], r1[ni], r1[i]))
            except ValueError:
                pass

    if cap_start:
        c0 = sum((v.co for v in bm_rings[0]), Vector((0, 0, 0))) / n_seg
        vc0 = bm.verts.new(c0)
        for i in range(n_seg):
            ni = (i + 1) % n_seg
            try:
                bm.faces.new((bm_rings[0][ni], bm_rings[0][i], vc0))
            except ValueError:
                pass

    if cap_end:
        c1 = sum((v.co for v in bm_rings[-1]), Vector((0, 0, 0))) / n_seg
        vc1 = bm.verts.new(c1)
        for i in range(n_seg):
            ni = (i + 1) % n_seg
            try:
                bm.faces.new((bm_rings[-1][i], bm_rings[-1][ni], vc1))
            except ValueError:
                pass

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return create_mesh_object(name, bm)


def build_lathe_profile(name, profile_rz, segments=36, cap_bottom=True, cap_top=False):
    """
    Revolve a list of (radius, z) points around the Z axis.
    """
    rings = []
    for r, z in profile_rz:
        rr = max(r, 0.002)
        ring = []
        for i in range(segments):
            ang = 2.0 * math.pi * i / segments
            ring.append(Vector((math.cos(ang) * rr, math.sin(ang) * rr, z)))
        rings.append(ring)
    return build_lofted_tube(name, rings, cap_start=cap_bottom, cap_end=cap_top)


def build_curved_finger(name, joints, radii, n_seg=16, dorsal_flat=0.88):
    """
    Build a continuous anatomical finger along a chain of 3D joint positions
    with realistic knuckle swells, fleshy ventral pads, and a smooth domed tip.
    """
    # Interpolate dense stations along the joint chain
    stations = []  # (pos, tangent, rx, rz)
    n_joints = len(joints)
    for j in range(n_joints - 1):
        p0, p1 = joints[j], joints[j + 1]
        r0, r1 = radii[j], radii[j + 1]
        sub_steps = 5
        for s in range(sub_steps):
            t = s / sub_steps
            pos = p0.lerp(p1, t)
            # Smooth radius with subtle knuckle bulge at joints and slight mid-phalanx taper
            r_base = r0 * (1.0 - t) + r1 * t
            knuckle = 1.0 + 0.085 * math.exp(-((t * 3.8) ** 2))
            if j == n_joints - 2:
                # Distal phalanx tapers smoothly toward fingertip pad
                knuckle *= 1.0 - 0.14 * (t ** 2)
            tang = (p1 - p0).normalized()
            if j > 0 and s == 0:
                prev_t = (joints[j] - joints[j - 1]).normalized()
                tang = (prev_t + tang).normalized()
            stations.append((pos, tang, r_base * knuckle, r_base * knuckle * dorsal_flat))

    # Final tip dome stations
    p_end = joints[-1]
    tang_end = (joints[-1] - joints[-2]).normalized()
    r_end = radii[-1] * 0.86
    for t_dome in (0.0, 0.35, 0.72, 0.94):
        z_adv = math.sin(t_dome * math.pi * 0.5) * r_end * 0.95
        rad_s = math.cos(t_dome * math.pi * 0.5)
        stations.append((
            p_end + tang_end * z_adv,
            tang_end,
            max(0.005, r_end * rad_s),
            max(0.005, r_end * dorsal_flat * rad_s),
        ))

    # Construct orthogonal frame along the finger using parallel transport
    up_hint = Vector((0, 0, 1))
    rings = []
    for pos, tang, rx, rz in stations:
        side = tang.cross(up_hint)
        if side.length < 1e-4:
            side = Vector((1, 0, 0))
        else:
            side.normalize()
        up = side.cross(tang).normalized()
        ring = []
        for i in range(n_seg):
            ang = 2.0 * math.pi * i / n_seg
            ca, sa = math.cos(ang), math.sin(ang)
            # Slightly fuller ventral pad (-up) and flatter dorsal ridge (+up)
            up_scale = rz * (0.92 if sa > 0 else 1.08)
            pt = pos + side * (ca * rx) + up * (sa * up_scale)
            ring.append(pt)
        rings.append(ring)

    return build_lofted_tube(name, rings, cap_start=True, cap_end=True)


def build_fingernail(name, p_prev, p_tip, rad):
    """Build a realistic curved fingernail seated cleanly on the dorsal fingertip."""
    tang = (p_tip - p_prev).normalized()
    side = tang.cross(Vector((0, 0, 1)))
    if side.length < 1e-4:
        side = Vector((1, 0, 0))
    else:
        side.normalize()
    up = side.cross(tang).normalized()

    nail_len = rad * 1.45
    nail_w = rad * 0.82
    base_pos = p_tip - tang * (rad * 0.85)

    rings = []
    for s_idx, t in enumerate((0.0, 0.25, 0.55, 0.82, 1.0)):
        w = nail_w * math.sin(max(0.18, min(0.96, 0.18 + t * 0.78)) * math.pi)
        w = max(w, nail_w * 0.45) if t < 0.85 else nail_w * 0.52
        c = base_pos + tang * (t * nail_len)
        ring = []
        # Curved crescent cross-section (top & underside)
        pts_top = []
        pts_bot = []
        for k in range(7):
            u = (k / 6.0) * 2.0 - 1.0  # -1..1
            arch = math.cos(u * 1.15) * rad * 0.88
            off = side * (u * w) + up * (arch + rad * 0.08)
            pts_top.append(c + off + up * 0.008)
            pts_bot.append(c + off - up * 0.008)
        ring = pts_top + list(reversed(pts_bot))
        rings.append(ring)

    return build_lofted_tube(name, rings, cap_start=True, cap_end=True)


# =========================================================================
# 1. EGG CHARACTER (assets/models/egg.glb)
# =========================================================================
def build_egg():
    reset_scene()

    mat_shell = make_material(
        "EggShellMat",
        (0.99, 0.97, 0.93, 1.0),
        metallic=0.0,
        roughness=0.28,
        use_vcol=True,
        image_path=TEX_FILES["egg"][1],
        mix_vcol_with_image=True,
        coat_weight=0.22,
    )

    # High-resolution sculpted eggshell profile (clean plain white egg, no facial features)
    bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=32, radius=0.32, location=(0, 0, 0.42))
    egg = bpy.context.active_object
    egg.name = "EggCharacter"
    for v in egg.data.vertices:
        t = v.co.z / 0.32  # [-1, 1]
        # Natural avian egg taper: fuller base, gracefully tapered crown
        scale_xy = 1.0 - 0.155 * t - 0.058 * (t * t) + 0.015 * (t ** 3)
        v.co.x *= scale_xy * 0.965
        v.co.y *= scale_xy * 0.965
        v.co.z *= 1.325
    egg.data.update()
    set_smooth(egg)

    def egg_vcol(co, n, zmin, zmax):
        t = (co.z - zmin) / max(zmax - zmin, 1e-4)
        ao = 0.88 + 0.12 * (0.3 + 0.7 * t)
        # Subtle warm peach subsurface tint near lower curve
        return (min(1.0, 1.0 * ao), min(1.0, 0.985 * ao), min(1.0, 0.965 * ao))

    apply_uv_and_vcol(egg, uv_scale=1.6, color_fn=egg_vcol)
    egg.data.materials.append(mat_shell)

    bpy.ops.object.select_all(action="DESELECT")
    egg.select_set(True)
    bpy.context.view_layer.objects.active = egg
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    ground_objects([egg])
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    export_glb(os.path.join(OUT_DIR, "egg.glb"))


# =========================================================================
# 2. REALISTIC ANATOMICAL CHEF HAND & FOREARM (assets/models/chef_hand.glb)
# =========================================================================
def build_chef_hand():
    reset_scene()
    parts = []

    mat_skin = make_material(
        "ChefSkin",
        (0.96, 0.85, 0.78, 1.0),
        metallic=0.0,
        roughness=0.50,
        use_vcol=True,
        image_path=TEX_FILES["skin"][1],
        mix_vcol_with_image=True,
        coat_weight=0.06,
    )
    mat_nail = make_material(
        "ChefNail",
        (0.95, 0.86, 0.82, 1.0),
        metallic=0.0,
        roughness=0.20,
        use_vcol=True,
        coat_weight=0.45,
    )
    mat_sleeve = make_material(
        "ChefSleeve",
        (0.96, 0.95, 0.92, 1.0),
        metallic=0.0,
        roughness=0.72,
        use_vcol=True,
        image_path=TEX_FILES["fabric"][1],
        mix_vcol_with_image=True,
    )
    mat_button = make_material(
        "ChefCuffButton",
        (0.14, 0.13, 0.13, 1.0),
        metallic=0.1,
        roughness=0.35,
        use_vcol=True,
    )

    def skin_vcol(co, n, zmin, zmax):
        # Warm realistic skin shading: rosier on knuckles/fingertips, deeper warm shadow on underside/creases
        base = Vector((0.97, 0.87, 0.80))
        # Underside palm AO
        up_f = max(0.0, min(1.0, (n.z + 1.0) * 0.5))
        ao = 0.78 + 0.22 * up_f
        # Rosy subsurface warmth near fingertips (y > 0.75) and knuckle line (0.35..0.55)
        rosy = 0.0
        if co.y > 0.65:
            rosy = min(1.0, (co.y - 0.65) * 1.4) * 0.12
        elif 0.30 < co.y < 0.56 and n.z > 0.2:
            rosy = 0.07
        # Slightly darker inside sleeve cuff (y < -1.0)
        if co.y < -1.0:
            ao *= max(0.62, 1.0 + (co.y + 1.0) * 0.6)
        r = min(1.0, base.x * ao + rosy * 0.45)
        g = min(1.0, base.y * ao - rosy * 0.18)
        b = min(1.0, base.z * ao - rosy * 0.22)
        return (r, g, b)

    # ---- A. Continuous Sculpted Forearm + Wrist + Anatomical Palm ----
    # Oriented with fingers pointing +Y (becomes -Z in Three.js) and palm facing -Z (downward)
    n_ring = 28
    # (y, z_center, x_offset, rx, rz, palm_hollow, thenar_bulge, hypothenar_bulge, knuckle_ridge)
    palm_stations = [
        (-1.45, 0.64, 0.00, 0.34, 0.30, 0.00, 0.00, 0.00, 0.00),  # inside sleeve forearm
        (-1.15, 0.57, 0.00, 0.32, 0.27, 0.00, 0.00, 0.00, 0.00),  # mid forearm
        (-0.82, 0.49, 0.00, 0.29, 0.23, 0.00, 0.00, 0.00, 0.00),  # lower forearm
        (-0.54, 0.43, 0.01, 0.28, 0.19, 0.00, 0.00, 0.00, 0.00),  # wrist narrowest + ulnar styloid
        (-0.32, 0.40, -0.02, 0.34, 0.19, 0.02, 0.07, 0.05, 0.00), # heel of palm
        (-0.10, 0.39, -0.04, 0.42, 0.19, 0.05, 0.11, 0.06, 0.02), # thumb pad (thenar) peak
        (0.14, 0.39, -0.02, 0.46, 0.18, 0.07, 0.06, 0.05, 0.04),  # mid palm / metacarpals
        (0.34, 0.39, 0.00, 0.47, 0.16, 0.04, 0.01, 0.02, 0.07),   # knuckle arch ridge
        (0.47, 0.37, 0.00, 0.43, 0.12, 0.01, 0.00, 0.00, 0.05),   # finger webbing edge
        (0.53, 0.35, 0.00, 0.35, 0.07, 0.00, 0.00, 0.00, 0.02),   # smooth taper into finger bases
    ]

    palm_rings = []
    for y, zc, xoff, rx, rz, hollow, thenar, hypo, kridge in palm_stations:
        ring = []
        for i in range(n_ring):
            ang = 2.0 * math.pi * i / n_ring
            ca, sa = math.cos(ang), math.sin(ang)
            x = xoff + ca * rx
            z = zc + sa * rz

            # Dorsal metacarpal tendon & knuckle sculpting (top: sa > 0)
            if sa > 0.0:
                # 4 subtle dorsal knuckle/tendon ridges across x in [-0.36..0.36]
                tendon = math.cos(ca * math.pi * 3.6) * 0.5 + 0.5
                z += kridge * sa * (0.35 + 0.65 * tendon) * 0.45
                # Slight arch (higher in middle than pinky side)
                z += (1.0 - ca * ca) * 0.03 * sa
                # Ulnar styloid wrist bone bump on pinky side (+X)
                if -0.62 < y < -0.44 and ca > 0.5:
                    z += 0.025 * (ca - 0.5) * sa
            else:
                # Ventral palm hollow in center
                center_mask = max(0.0, 1.0 - (ca * 1.45) ** 2)
                z += hollow * center_mask * (-sa)
                # Meaty thenar pad on thumb side (-X)
                if ca < -0.1:
                    t_mask = max(0.0, math.sin(min(1.0, (-ca - 0.1) / 0.85) * math.pi))
                    z -= thenar * t_mask * (-sa)
                    x -= thenar * 0.35 * t_mask
                # Hypothenar pad on pinky side (+X)
                if ca > 0.25:
                    h_mask = max(0.0, math.sin(min(1.0, (ca - 0.25) / 0.72) * math.pi))
                    z -= hypo * h_mask * (-sa)

            ring.append(Vector((x, y, z)))
        palm_rings.append(ring)

    palm_obj = build_lofted_tube("ChefPalmArm", palm_rings, cap_start=True, cap_end=True)
    add_subsurf(palm_obj, levels=1)
    apply_uv_and_vcol(palm_obj, uv_scale=1.2, color_fn=skin_vcol)
    palm_obj.data.materials.append(mat_skin)
    parts.append(palm_obj)

    # ---- B. Four Continuous Anatomical Fingers + Curved Fingernails ----
    # Each finger starts slightly inside the palm webbing so joins are completely seamless!
    finger_defs = [
        # (name, x_base, y_base, z_base, splay_x, base_rad, [len1, len2, len3], [ang1, ang2, ang3])
        ("Index",  -0.34, 0.41, 0.38, -0.09, 0.096, [0.39, 0.28, 0.21], [16, 46, 74]),
        ("Middle", -0.11, 0.45, 0.40, -0.01, 0.100, [0.43, 0.31, 0.23], [14, 44, 72]),
        ("Ring",    0.12, 0.43, 0.38,  0.07, 0.094, [0.40, 0.29, 0.21], [18, 49, 78]),
        ("Pinky",   0.33, 0.36, 0.35,  0.15, 0.080, [0.31, 0.23, 0.18], [22, 54, 82]),
    ]

    for fname, bx, by, bz, splay, brad, lens, angs in finger_defs:
        p0 = Vector((bx * 0.92, by - 0.10, bz + 0.01))  # anchored inside palm
        p1 = Vector((bx, by + 0.04, bz))                # MCP knuckle
        pts = [p0, p1]
        rads = [brad * 1.15, brad * 1.04]
        cur = p1.copy()
        for idx, (slen, deg) in enumerate(zip(lens, angs)):
            rad_ang = math.radians(deg)
            dy = math.cos(rad_ang) * slen
            dz = -math.sin(rad_ang) * slen
            dx = splay * slen * (0.45 if idx == 0 else 0.22)
            cur = cur + Vector((dx, dy, dz))
            pts.append(cur.copy())
            rads.append(brad * (0.90 if idx == 0 else 0.78 if idx == 1 else 0.68))

        f_obj = build_curved_finger(f"Finger_{fname}", pts, rads, n_seg=16, dorsal_flat=0.88)
        apply_uv_and_vcol(f_obj, uv_scale=1.5, color_fn=skin_vcol)
        f_obj.data.materials.append(mat_skin)
        parts.append(f_obj)

        # Curved anatomical fingernail on distal phalanx
        nail = build_fingernail(f"Nail_{fname}", pts[-2], pts[-1], rads[-1])
        apply_uv_and_vcol(nail, base_rgb=(0.95, 0.87, 0.83), ao_strength=0.06, uv_scale=2.0)
        nail.data.materials.append(mat_nail)
        parts.append(nail)

    # ---- C. Continuous Anatomical Opposable Thumb + Thumbnail ----
    thumb_pts = [
        Vector((-0.26, -0.10, 0.34)),   # deep inside thenar pad for seamless blend
        Vector((-0.44, 0.03, 0.30)),    # CMC / base joint
        Vector((-0.65, 0.20, 0.17)),    # MCP joint
        Vector((-0.76, 0.39, -0.01)),   # IP joint
        Vector((-0.74, 0.55, -0.17)),   # thumb tip curled inward
    ]
    thumb_rads = [0.185, 0.145, 0.120, 0.102, 0.088]
    thumb_obj = build_curved_finger("Thumb", thumb_pts, thumb_rads, n_seg=16, dorsal_flat=0.86)
    apply_uv_and_vcol(thumb_obj, uv_scale=1.5, color_fn=skin_vcol)
    thumb_obj.data.materials.append(mat_skin)
    parts.append(thumb_obj)

    thumb_nail = build_fingernail("Nail_Thumb", thumb_pts[-2], thumb_pts[-1], thumb_rads[-1])
    apply_uv_and_vcol(thumb_nail, base_rgb=(0.95, 0.87, 0.83), ao_strength=0.06, uv_scale=2.0)
    thumb_nail.data.materials.append(mat_nail)
    parts.append(thumb_nail)

    # ---- D. Realistic Rolled/Tailored Chef Coat Sleeve (extends far back off-screen) ----
    # Includes double-walled folded cuff rim so the wrist emerges naturally from fabric!
    sleeve_stations = [
        # (y, zc, rx, rz, fold_amp)
        (-1.12, 0.56, 0.32, 0.28, 0.00),  # inner lining tucked around forearm
        (-1.02, 0.54, 0.37, 0.33, 0.008), # inner cuff edge
        (-0.98, 0.53, 0.41, 0.36, 0.012), # folded cuff lip
        (-1.10, 0.56, 0.43, 0.38, 0.018), # cuff body
        (-1.32, 0.62, 0.42, 0.37, 0.022), # cuff seam crease
        (-1.38, 0.63, 0.40, 0.35, 0.014), # transition into main sleeve
        (-1.75, 0.72, 0.43, 0.39, 0.026), # forearm cloth drape
        (-2.25, 0.85, 0.47, 0.43, 0.030), # elbow-side cloth folds
        (-2.90, 1.02, 0.50, 0.46, 0.024), # upper sleeve
        (-3.65, 1.20, 0.52, 0.48, 0.015), # far off-screen extension
    ]
    sleeve_rings = []
    n_sl = 28
    for s_idx, (y, zc, rx, rz, fold_amp) in enumerate(sleeve_stations):
        ring = []
        for i in range(n_sl):
            ang = 2.0 * math.pi * i / n_sl
            ca, sa = math.cos(ang), math.sin(ang)
            # Natural cloth wrinkles & gravity drape (slight sag underneath)
            wrinkle = math.sin(ang * 5.0 + s_idx * 0.9) * fold_amp + math.cos(ang * 3.0 - s_idx * 0.7) * fold_amp * 0.6
            sag = -0.025 * max(0.0, -sa) if s_idx >= 3 else 0.0
            x = ca * (rx + wrinkle)
            z = zc + sa * (rz + wrinkle) + sag
            ring.append(Vector((x, y, z)))
        sleeve_rings.append(ring)

    sleeve_obj = build_lofted_tube("ChefCoatSleeve", sleeve_rings, cap_start=False, cap_end=True)
    add_subsurf(sleeve_obj, levels=1)

    def sleeve_vcol(co, n, zmin, zmax):
        up_f = max(0.0, min(1.0, (n.z + 1.0) * 0.5))
        ao = 0.80 + 0.20 * up_f
        # Deepen shadow inside the cuff opening
        if co.y > -1.08 and (co.x * co.x + (co.z - 0.55) ** 2) < 0.13:
            ao *= 0.62
        return (0.97 * ao, 0.96 * ao, 0.94 * ao)

    apply_uv_and_vcol(sleeve_obj, uv_scale=0.9, color_fn=sleeve_vcol)
    sleeve_obj.data.materials.append(mat_sleeve)
    parts.append(sleeve_obj)

    # Small dark cuff button on the outer side (+X)
    bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.042, depth=0.022, location=(0.425, -1.16, 0.55))
    cbtn = bpy.context.active_object
    cbtn.rotation_euler = (0, math.radians(90), 0)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(cbtn)
    apply_uv_and_vcol(cbtn, base_rgb=(0.15, 0.14, 0.14), ao_strength=0.1)
    cbtn.data.materials.append(mat_button)
    parts.append(cbtn)

    joined = join_and_clean(parts, "ChefHand")
    ground_objects([joined])
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    export_glb(os.path.join(OUT_DIR, "chef_hand.glb"))


# =========================================================================
# 3. REALISTIC HUMAN CHEF BUST (assets/models/chef_bust.glb)
# =========================================================================
def build_chef_bust():
    reset_scene()
    parts = []

    mat_coat = make_material(
        "ChefCoatMat",
        (0.96, 0.95, 0.92, 1.0),
        metallic=0.0,
        roughness=0.70,
        use_vcol=True,
        image_path=TEX_FILES["fabric"][1],
        mix_vcol_with_image=True,
    )
    mat_apron = make_material(
        "ChefApronMat",
        (0.13, 0.15, 0.19, 1.0),
        metallic=0.0,
        roughness=0.80,
        use_vcol=True,
        image_path=TEX_FILES["fabric"][1],
        mix_vcol_with_image=True,
    )
    mat_scarf = make_material("ChefScarfMat", (0.16, 0.19, 0.25, 1.0), metallic=0.0, roughness=0.72, use_vcol=True)
    mat_skin = make_material(
        "ChefFaceSkinMat",
        (0.96, 0.84, 0.76, 1.0),
        metallic=0.0,
        roughness=0.48,
        use_vcol=True,
        image_path=TEX_FILES["skin"][1],
        mix_vcol_with_image=True,
    )
    mat_lips = make_material("ChefLipsMat", (0.68, 0.43, 0.39, 1.0), metallic=0.0, roughness=0.44, use_vcol=True)
    mat_sclera = make_material("ChefScleraMat", (0.94, 0.93, 0.91, 1.0), metallic=0.0, roughness=0.18, use_vcol=True)
    mat_iris = make_material("ChefIrisMat", (0.12, 0.08, 0.06, 1.0), metallic=0.0, roughness=0.10, use_vcol=True, coat_weight=0.5)
    mat_hair = make_material("ChefHairMat", (0.11, 0.10, 0.10, 1.0), metallic=0.0, roughness=0.62, use_vcol=True)
    mat_btn = make_material("ChefButtonMat", (0.12, 0.11, 0.12, 1.0), metallic=0.12, roughness=0.32, use_vcol=True)

    # Note: Chef faces -Y in Blender so he faces +Z (toward the player camera) in Three.js!

    # ---- A. Anatomically Sculpted Torso (Double-Breasted Chef Coat) ----
    # (z, rx, ry, y_off, chest_sculpt, fold_amp)
    torso_stations = [
        (0.00, 0.62, 0.42, 0.00, 0.00, 0.014),  # apron hem
        (0.45, 0.64, 0.44, -0.01, 0.00, 0.015), # hip
        (0.88, 0.62, 0.42, -0.02, 0.00, 0.013), # waist belt line
        (1.18, 0.68, 0.45, -0.03, 0.03, 0.015), # lower ribs
        (1.52, 0.78, 0.49, -0.04, 0.07, 0.014), # chest / pectorals
        (1.86, 0.86, 0.46, -0.02, 0.05, 0.012), # upper chest / tailored shoulders
        (2.08, 0.76, 0.39, 0.01, 0.02, 0.010),  # natural shoulder slope
        (2.22, 0.46, 0.29, 0.02, 0.00, 0.006),  # trapezius / collar base
        (2.30, 0.30, 0.26, 0.02, 0.00, 0.004),  # collar neck base
    ]
    n_t = 32
    coat_rings = []
    for z, rx, ry, yoff, chest, fold in torso_stations:
        ring = []
        for i in range(n_t):
            ang = 2.0 * math.pi * i / n_t
            ca, sa = math.cos(ang), math.sin(ang)
            # Subtle fabric vertical folds + chest fullness facing -Y (sa < 0)
            wrinkle = math.sin(ang * 6.0 + z * 2.5) * fold
            x = ca * (rx + wrinkle)
            y = yoff + sa * (ry + wrinkle)
            if sa < -0.2:
                # Chest fullness on front (-Y)
                pec = math.exp(-((abs(ca) - 0.38) * 3.5) ** 2)
                y -= chest * (-sa) * (0.45 + 0.55 * pec)
            ring.append(Vector((x, y, z)))
        coat_rings.append(ring)

    torso_obj = build_lofted_tube("ChefTorso", coat_rings, cap_start=True, cap_end=True)
    add_subsurf(torso_obj, levels=1)

    def coat_vcol(co, n, zmin, zmax):
        t = (co.z - zmin) / max(zmax - zmin, 1e-4)
        ao = 0.82 + 0.18 * t
        return (0.97 * ao, 0.96 * ao, 0.93 * ao)

    apply_uv_and_vcol(torso_obj, uv_scale=0.65, color_fn=coat_vcol)
    torso_obj.data.materials.append(mat_coat)
    parts.append(torso_obj)

    # ---- B. Dark Kitchen Apron (Maekake) + Waist Tie ----
    apron_stations = [
        (0.00, 0.65, 0.45, 0.014),
        (0.32, 0.66, 0.46, 0.016),
        (0.65, 0.66, 0.46, 0.014),
        (0.92, 0.65, 0.44, 0.010),
        (1.02, 0.66, 0.45, 0.004),  # waist strap band
        (1.10, 0.64, 0.43, 0.004),
    ]
    apron_rings = []
    for z, rx, ry, fold in apron_stations:
        ring = []
        for i in range(n_t):
            ang = 2.0 * math.pi * i / n_t
            ca, sa = math.cos(ang), math.sin(ang)
            pleat = math.sin(ang * 10.0) * fold if z < 0.90 else 0.0
            ring.append(Vector((ca * (rx + pleat), -0.02 + sa * (ry + pleat), z)))
        apron_rings.append(ring)
    apron_obj = build_lofted_tube("ChefApron", apron_rings, cap_start=True, cap_end=True)
    apply_uv_and_vcol(apron_obj, base_rgb=(0.18, 0.20, 0.25), ao_strength=0.25, uv_scale=0.8)
    apron_obj.data.materials.append(mat_apron)
    parts.append(apron_obj)

    # ---- C. Mandarin Collar + Double-Breasted Placket + 8 Chef Buttons + Neckerchief ----
    collar_rings = []
    for z, r_off in ((2.22, 0.28), (2.34, 0.265), (2.43, 0.26)):
        ring = []
        for i in range(24):
            ang = 2.0 * math.pi * i / 24
            ring.append(Vector((math.cos(ang) * r_off, 0.01 + math.sin(ang) * (r_off * 0.94), z)))
        collar_rings.append(ring)
    collar = build_lofted_tube("ChefCollar", collar_rings, cap_start=False, cap_end=True)
    apply_uv_and_vcol(collar, base_rgb=(0.97, 0.96, 0.93), ao_strength=0.14)
    collar.data.materials.append(mat_coat)
    parts.append(collar)

    # Dark collar trim & neckerchief knot at throat (-Y front)
    bpy.ops.mesh.primitive_torus_add(major_radius=0.268, minor_radius=0.026, location=(0, 0.01, 2.42))
    ctrim = bpy.context.active_object
    set_smooth(ctrim)
    apply_uv_and_vcol(ctrim, base_rgb=(0.15, 0.18, 0.24), ao_strength=0.12)
    ctrim.data.materials.append(mat_scarf)
    parts.append(ctrim)

    # Double-breasted placket ridge on chest front
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(-0.03, -0.49, 1.58))
    placket = bpy.context.active_object
    placket.scale = (0.46, 0.08, 0.92)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    add_subsurf(placket, levels=1)
    apply_uv_and_vcol(placket, base_rgb=(0.98, 0.97, 0.94), ao_strength=0.12)
    placket.data.materials.append(mat_coat)
    parts.append(placket)

    # Two neat columns of 4 dark chef buttons on the double-breasted front
    for sx in (-1.0, 1.0):
        for row in range(4):
            bz = 1.24 + row * 0.22
            bx = sx * 0.18 - 0.02
            by = -0.545 + (row * 0.008)
            bpy.ops.mesh.primitive_cylinder_add(vertices=14, radius=0.030, depth=0.022, location=(bx, by, bz))
            btn = bpy.context.active_object
            btn.rotation_euler = (math.radians(90), 0, 0)
            bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
            set_smooth(btn)
            apply_uv_and_vcol(btn, base_rgb=(0.12, 0.11, 0.12), ao_strength=0.08)
            btn.data.materials.append(mat_btn)
            parts.append(btn)

    # ---- D. Anatomical Sculpted Arms & Poised Forearms ----
    for sx in (-1.0, 1.0):
        arm_pts = [
            Vector((sx * 0.66, -0.02, 1.96)),  # deep inside shoulder socket
            Vector((sx * 0.91, -0.04, 1.80)),  # natural deltoid slope
            Vector((sx * 0.98, -0.10, 1.38)),  # mid upper arm
            Vector((sx * 0.96, -0.18, 1.04)),  # elbow bend
            Vector((sx * 0.80, -0.50, 0.88)),  # forearm reaching toward counter
            Vector((sx * 0.64, -0.78, 0.83)),  # rolled sleeve cuff
        ]
        arm_rads = [0.24, 0.235, 0.205, 0.19, 0.175, 0.165]
        arm_obj = build_curved_finger(f"ChefArm_{sx}", arm_pts, arm_rads, n_seg=18, dorsal_flat=0.96)
        apply_uv_and_vcol(arm_obj, uv_scale=0.8, color_fn=coat_vcol)
        arm_obj.data.materials.append(mat_coat)
        parts.append(arm_obj)

        # Exposed wrist & closed fist/hand resting near counter edge
        hand_pts = [
            Vector((sx * 0.78, -0.78, 0.82)),
            Vector((sx * 0.68, -0.96, 0.79)),
            Vector((sx * 0.60, -1.12, 0.76)),
        ]
        hand_obj = build_curved_finger(f"ChefBustHand_{sx}", hand_pts, [0.13, 0.145, 0.12], n_seg=14, dorsal_flat=0.85)
        apply_uv_and_vcol(hand_obj, base_rgb=(0.95, 0.84, 0.76), ao_strength=0.18, uv_scale=1.2)
        hand_obj.data.materials.append(mat_skin)
        parts.append(hand_obj)

    # ---- E. Realistic Sculpted Human Neck & Head ----
    # Anatomical neck
    neck_rings = []
    for z, rx, ry, yoff in (
        (2.26, 0.23, 0.21, 0.01),
        (2.42, 0.20, 0.19, 0.00),
        (2.56, 0.21, 0.20, -0.01),
    ):
        ring = []
        for i in range(20):
            ang = 2.0 * math.pi * i / 20
            ring.append(Vector((math.cos(ang) * rx, yoff + math.sin(ang) * ry, z)))
        neck_rings.append(ring)
    neck_obj = build_lofted_tube("ChefNeck", neck_rings, cap_start=True, cap_end=True)
    apply_uv_and_vcol(neck_obj, base_rgb=(0.92, 0.80, 0.72), ao_strength=0.22, uv_scale=1.5)
    neck_obj.data.materials.append(mat_skin)
    parts.append(neck_obj)

    # Anatomical Human Head (lofted from chin -> jaw -> cheeks -> brow -> cranium)
    # Facing -Y (sa < 0 is front of face!)
    head_stations = [
        # (z, rx, ry, y_off, chin_proj, jaw_square, cheek_prom, brow_proj, orbital_dip)
        (2.48, 0.11, 0.13, -0.14, 0.04, 0.00, 0.00, 0.00, 0.00),  # chin tip
        (2.55, 0.22, 0.24, -0.09, 0.03, 0.04, 0.00, 0.00, 0.00),  # lower jaw / chin
        (2.65, 0.29, 0.30, -0.06, 0.01, 0.05, 0.02, 0.00, 0.00),  # mouth / jawline
        (2.76, 0.33, 0.34, -0.04, 0.00, 0.02, 0.05, 0.00, 0.00),  # cheekbones / mid-nose
        (2.87, 0.34, 0.36, -0.03, 0.00, 0.00, 0.02, 0.00, 0.045), # eye sockets (recessed orbitals)
        (2.96, 0.35, 0.37, -0.03, 0.00, 0.00, 0.00, 0.035, 0.00), # brow ridge
        (3.08, 0.36, 0.38, -0.01, 0.00, 0.00, 0.00, 0.01, 0.00),  # forehead
        (3.20, 0.34, 0.36, 0.01,  0.00, 0.00, 0.00, 0.00, 0.00),  # upper cranium (under hat)
        (3.30, 0.25, 0.27, 0.02,  0.00, 0.00, 0.00, 0.00, 0.00),  # crown
    ]
    n_h = 32
    head_rings = []
    for z, rx, ry, yoff, chin_p, jaw_sq, cheek_p, brow_p, orb_dip in head_stations:
        ring = []
        for i in range(n_h):
            ang = 2.0 * math.pi * i / n_h
            ca, sa = math.cos(ang), math.sin(ang)
            x = ca * rx
            y = yoff + sa * ry
            if sa < 0.0:
                # Front of face (-Y)
                front_f = -sa
                # Chin forward projection
                y -= chin_p * (front_f ** 2)
                # Masculine square jaw corners around |ca| ~ 0.65
                jaw_mask = math.exp(-((abs(ca) - 0.65) * 3.8) ** 2)
                x += math.copysign(jaw_sq * jaw_mask * 0.45, ca)
                y -= jaw_sq * jaw_mask * 0.35
                # Cheekbones around |ca| ~ 0.55
                chk_mask = math.exp(-((abs(ca) - 0.55) * 3.6) ** 2)
                x += math.copysign(cheek_p * chk_mask * 0.45, ca)
                y -= cheek_p * chk_mask * 0.45
                # Recessed eye sockets around |ca| ~ 0.34
                eye_mask = math.exp(-((abs(ca) - 0.34) * 5.2) ** 2)
                y += orb_dip * eye_mask * front_f
                # Prominent brow ridge
                brow_mask = math.exp(-((abs(ca) - 0.28) * 3.0) ** 2)
                y -= brow_p * brow_mask * front_f
            ring.append(Vector((x, y, z)))
        head_rings.append(ring)

    head_obj = build_lofted_tube("ChefHead", head_rings, cap_start=True, cap_end=True)
    add_subsurf(head_obj, levels=1)

    def face_vcol(co, n, zmin, zmax):
        base = Vector((0.97, 0.86, 0.78))
        ao = 0.84 + 0.16 * max(0.0, min(1.0, (n.z + 1.0) * 0.5))
        # Subtle shadow in eye sockets and under jaw
        if co.y < -0.25 and 2.82 < co.z < 2.94 and 0.05 < abs(co.x) < 0.20:
            ao *= 0.86
        # Subtle rosy warmth on cheeks
        rosy = 0.05 if (co.y < -0.22 and 2.70 < co.z < 2.83 and 0.12 < abs(co.x) < 0.28) else 0.0
        # Slight cool stubble tone around jaw/chin
        stubble = 0.06 if (co.y < -0.18 and 2.48 < co.z < 2.66 and abs(co.x) < 0.20) else 0.0
        return (
            min(1.0, base.x * ao + rosy * 0.4 - stubble * 0.8),
            min(1.0, base.y * ao - rosy * 0.15 - stubble * 0.85),
            min(1.0, base.z * ao - rosy * 0.20 - stubble * 0.75),
        )

    apply_uv_and_vcol(head_obj, uv_scale=1.6, color_fn=face_vcol)
    head_obj.data.materials.append(mat_skin)
    parts.append(head_obj)

    # Sculpted Nose (bridge, tip, nostrils)
    nose_pts = [
        Vector((0, -0.355, 2.92)),
        Vector((0, -0.405, 2.82)),
        Vector((0, -0.425, 2.755)),
        Vector((0, -0.375, 2.735)),
    ]
    nose_obj = build_curved_finger("ChefNose", nose_pts, [0.036, 0.044, 0.052, 0.034], n_seg=12, dorsal_flat=0.85)
    apply_uv_and_vcol(nose_obj, base_rgb=(0.95, 0.82, 0.74), ao_strength=0.14, uv_scale=2.0)
    nose_obj.data.materials.append(mat_skin)
    parts.append(nose_obj)

    # Ears on left & right sides of head
    for sx in (-1.0, 1.0):
        bpy.ops.mesh.primitive_uv_sphere_add(segments=14, ring_count=10, radius=0.075, location=(sx * 0.345, -0.02, 2.84))
        ear = bpy.context.active_object
        ear.scale = (0.42, 0.72, 1.25)
        ear.rotation_euler = (0, 0, sx * math.radians(-12))
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        set_smooth(ear)
        apply_uv_and_vcol(ear, base_rgb=(0.93, 0.80, 0.72), ao_strength=0.18)
        ear.data.materials.append(mat_skin)
        parts.append(ear)

    # Detailed Eyes (sclera + dark iris + upper/lower eyelids + furrowed eyebrows)
    for sx in (-1.0, 1.0):
        ex, ey, ez = sx * 0.125, -0.325, 2.875
        # Sclera
        bpy.ops.mesh.primitive_uv_sphere_add(segments=14, ring_count=10, radius=0.042, location=(ex, ey, ez))
        sc = bpy.context.active_object
        sc.scale = (1.10, 0.75, 0.78)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        set_smooth(sc)
        apply_uv_and_vcol(sc, base_rgb=(0.94, 0.93, 0.91), ao_strength=0.08)
        sc.data.materials.append(mat_sclera)
        parts.append(sc)

        # Dark Iris/Pupil looking straight down the counter toward the egg
        bpy.ops.mesh.primitive_uv_sphere_add(segments=12, ring_count=8, radius=0.024, location=(ex, ey - 0.022, ez - 0.004))
        ir = bpy.context.active_object
        ir.scale = (1.0, 0.55, 1.0)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        set_smooth(ir)
        apply_uv_and_vcol(ir, base_rgb=(0.08, 0.06, 0.05), ao_strength=0.05)
        ir.data.materials.append(mat_iris)
        parts.append(ir)

        # Upper eyelid fold
        lid_pts = [
            Vector((sx * 0.075, ey - 0.022, ez + 0.020)),
            Vector((sx * 0.125, ey - 0.032, ez + 0.032)),
            Vector((sx * 0.175, ey - 0.015, ez + 0.016)),
        ]
        lid = build_curved_finger(f"ChefLid_{sx}", lid_pts, [0.012, 0.016, 0.011], n_seg=8, dorsal_flat=0.9)
        apply_uv_and_vcol(lid, base_rgb=(0.88, 0.74, 0.66), ao_strength=0.12)
        lid.data.materials.append(mat_skin)
        parts.append(lid)

        # Sculpted furrowed dark eyebrow
        eb_pts = [
            Vector((sx * 0.048, -0.372, 2.935)),
            Vector((sx * 0.125, -0.375, 2.958)),
            Vector((sx * 0.205, -0.342, 2.948)),
        ]
        eb = build_curved_finger(f"ChefBrow_{sx}", eb_pts, [0.018, 0.022, 0.012], n_seg=8, dorsal_flat=0.8)
        apply_uv_and_vcol(eb, base_rgb=(0.11, 0.10, 0.10), ao_strength=0.06)
        eb.data.materials.append(mat_hair)
        parts.append(eb)

    # Stern sculpted lips & subtle master-chef mustache
    lip_pts = [
        Vector((-0.095, -0.345, 2.650)),
        Vector((-0.035, -0.375, 2.658)),
        Vector((0.035, -0.375, 2.658)),
        Vector((0.095, -0.345, 2.650)),
    ]
    lips = build_curved_finger("ChefLips", lip_pts, [0.014, 0.022, 0.022, 0.014], n_seg=10, dorsal_flat=0.75)
    apply_uv_and_vcol(lips, base_rgb=(0.70, 0.44, 0.40), ao_strength=0.14)
    lips.data.materials.append(mat_lips)
    parts.append(lips)

    stache_pts = [
        Vector((-0.115, -0.348, 2.675)),
        Vector((-0.042, -0.386, 2.692)),
        Vector((0.042, -0.386, 2.692)),
        Vector((0.115, -0.348, 2.675)),
    ]
    stache = build_curved_finger("ChefMustache", stache_pts, [0.013, 0.024, 0.024, 0.013], n_seg=10, dorsal_flat=0.75)
    apply_uv_and_vcol(stache, base_rgb=(0.12, 0.11, 0.11), ao_strength=0.08)
    stache.data.materials.append(mat_hair)
    parts.append(stache)

    # Short dark hair / sideburns tucked neatly under the toque hatband
    for sx in (-1.0, 1.0):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(sx * 0.335, -0.09, 2.97))
        sb = bpy.context.active_object
        sb.scale = (0.045, 0.12, 0.17)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        add_subsurf(sb, levels=1)
        apply_uv_and_vcol(sb, base_rgb=(0.11, 0.10, 0.10), ao_strength=0.1)
        sb.data.materials.append(mat_hair)
        parts.append(sb)

    # ---- F. Authentic Pleated Master Chef Toque Hat ----
    # Snug headband transitioning into a billowing 16-pleat toque crown
    toque_stations = [
        # (z, rx, ry, pleat_amp)
        (3.04, 0.355, 0.380, 0.000),  # headband bottom
        (3.16, 0.360, 0.385, 0.000),  # headband mid
        (3.26, 0.365, 0.390, 0.004),  # headband top seam
        (3.38, 0.440, 0.460, 0.026),  # billowing lower pleats
        (3.56, 0.495, 0.515, 0.036),  # widest pleated crown
        (3.74, 0.470, 0.490, 0.030),  # upper pleated crown
        (3.86, 0.360, 0.375, 0.016),  # crown top shoulder
        (3.92, 0.180, 0.190, 0.005),  # crown center
    ]
    n_tq = 48
    toque_rings = []
    for z, rx, ry, pamp in toque_stations:
        ring = []
        for i in range(n_tq):
            ang = 2.0 * math.pi * i / n_tq
            pleat = math.sin(ang * 16.0) * pamp
            # Slight organic asymmetry so the hat looks like real cloth, not a plastic cylinder
            poof = 1.0 + 0.04 * math.sin(ang * 3.0 + 0.6) if pamp > 0.01 else 1.0
            x = math.cos(ang) * (rx * poof + pleat)
            y = -0.01 + math.sin(ang) * (ry * poof + pleat)
            ring.append(Vector((x, y, z)))
        toque_rings.append(ring)

    toque_obj = build_lofted_tube("ChefToque", toque_rings, cap_start=True, cap_end=True)

    def toque_vcol(co, n, zmin, zmax):
        t = (co.z - zmin) / max(zmax - zmin, 1e-4)
        # Subtle pleat crevice darkening based on radial normal
        ao = 0.88 + 0.12 * t
        return (0.98 * ao, 0.98 * ao, 0.96 * ao)

    apply_uv_and_vcol(toque_obj, uv_scale=0.8, color_fn=toque_vcol)
    toque_obj.data.materials.append(mat_coat)
    parts.append(toque_obj)

    joined = join_and_clean(parts, "ChefBust")
    ground_objects([joined])
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    export_glb(os.path.join(OUT_DIR, "chef_bust.glb"))


# =========================================================================
# 4. UPGRADED KITCHEN PROPS PACK (assets/models/kitchen_props.glb)
# =========================================================================
def build_kitchen_props():
    reset_scene()

    mat_copper = make_material(
        "CopperMat",
        (0.88, 0.48, 0.28, 1.0),
        metallic=0.88,
        roughness=0.24,
        use_vcol=True,
        image_path=TEX_FILES["copper"][1],
        mix_vcol_with_image=True,
    )
    mat_copper_in = make_material("CopperInteriorMat", (0.76, 0.78, 0.80, 1.0), metallic=0.86, roughness=0.30, use_vcol=True)
    mat_brass = make_material("BrassMat", (0.86, 0.66, 0.28, 1.0), metallic=0.88, roughness=0.25, use_vcol=True)
    mat_ceramic = make_material("CreamCeramic", (0.95, 0.92, 0.86, 1.0), metallic=0.0, roughness=0.18, use_vcol=True, coat_weight=0.45)
    mat_ceramic_rim = make_material("CeramicIndigoRim", (0.14, 0.24, 0.46, 1.0), metallic=0.0, roughness=0.20, use_vcol=True, coat_weight=0.45)
    mat_bottle = make_material("DarkAmberGlass", (0.16, 0.07, 0.025, 1.0), metallic=0.06, roughness=0.08, use_vcol=True, coat_weight=0.75)
    mat_foil = make_material("BottleFoilCap", (0.76, 0.58, 0.22, 1.0), metallic=0.82, roughness=0.28, use_vcol=True)
    mat_label = make_material("BottleLabel", (0.92, 0.87, 0.76, 1.0), metallic=0.0, roughness=0.68, use_vcol=True)
    mat_blue_cup = make_material("IndigoCeramic", (0.13, 0.23, 0.46, 1.0), metallic=0.0, roughness=0.22, use_vcol=True, coat_weight=0.4)
    mat_wood = make_material(
        "CuttingBoardWood",
        (0.86, 0.68, 0.44, 1.0),
        metallic=0.0,
        roughness=0.38,
        use_vcol=True,
        image_path=TEX_FILES["wood"][1],
        mix_vcol_with_image=True,
    )
    mat_steel = make_material(
        "SteelLid",
        (0.82, 0.85, 0.88, 1.0),
        metallic=0.88,
        roughness=0.24,
        use_vcol=True,
        image_path=TEX_FILES["steel"][1],
        mix_vcol_with_image=True,
    )

    def finalize_prop(parts, prop_name):
        obj = join_and_clean(parts, prop_name)
        ground_objects([obj])
        bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
        return obj

    def add_riveted_handle(p_list, sx, x_wall, z_pos):
        # Mounting plate + 2 rivets + curved brass loop handle
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(sx * (x_wall + 0.015), 0, z_pos))
        plate = bpy.context.active_object
        plate.scale = (0.04, 0.22, 0.10)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        set_smooth(plate)
        apply_uv_and_vcol(plate, (0.85, 0.65, 0.28), 0.14)
        plate.data.materials.append(mat_brass)
        p_list.append(plate)

        bpy.ops.mesh.primitive_torus_add(major_radius=0.115, minor_radius=0.024, location=(sx * (x_wall + 0.06), 0, z_pos + 0.01))
        h = bpy.context.active_object
        h.rotation_euler = (math.radians(78), 0, 0)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        set_smooth(h)
        apply_uv_and_vcol(h, (0.88, 0.68, 0.30), 0.14)
        h.data.materials.append(mat_brass)
        p_list.append(h)

    # 1) CopperPot (width ~1.1, height ~0.76) — lathe-profiled hollow copper pot with tin interior & brass handles
    p = []
    pot_profile = [
        (0.01, 0.00), (0.42, 0.00), (0.47, 0.04), (0.48, 0.12),
        (0.48, 0.66), (0.505, 0.71), (0.51, 0.74), (0.47, 0.745),
        (0.45, 0.71), (0.45, 0.08), (0.01, 0.06),
    ]
    pot_body = build_lathe_profile("CopperPotBody", pot_profile, segments=36, cap_bottom=False, cap_top=False)
    apply_uv_and_vcol(pot_body, (0.94, 0.78, 0.68), 0.22, uv_scale=1.1)
    pot_body.data.materials.append(mat_copper)
    p.append(pot_body)

    # Tin-lined interior bottom disc
    bpy.ops.mesh.primitive_cylinder_add(vertices=28, radius=0.445, depth=0.02, location=(0, 0, 0.08))
    lining = bpy.context.active_object
    set_smooth(lining)
    apply_uv_and_vcol(lining, (0.76, 0.78, 0.80), 0.15)
    lining.data.materials.append(mat_copper_in)
    p.append(lining)

    for sx in (-1.0, 1.0):
        add_riveted_handle(p, sx, 0.48, 0.56)
    finalize_prop(p, "CopperPot")

    # 2) CopperPotTall (tall stockpot, height ~1.36) — profiled stockpot + domed lid + arched brass handle
    p = []
    tall_profile = [
        (0.01, 0.00), (0.46, 0.00), (0.51, 0.05), (0.52, 0.14),
        (0.52, 1.12), (0.545, 1.17), (0.54, 1.19), (0.50, 1.19),
    ]
    tbody = build_lathe_profile("CopperPotTallBody", tall_profile, segments=36, cap_bottom=False, cap_top=True)
    apply_uv_and_vcol(tbody, (0.92, 0.76, 0.66), 0.24, uv_scale=1.0)
    tbody.data.materials.append(mat_copper)
    p.append(tbody)

    for sx in (-1.0, 1.0):
        add_riveted_handle(p, sx, 0.52, 0.94)

    lid_profile = [
        (0.545, 1.18), (0.55, 1.21), (0.48, 1.245), (0.28, 1.27), (0.01, 1.28),
    ]
    lid = build_lathe_profile("TallPotLid", lid_profile, segments=36, cap_bottom=True, cap_top=False)
    apply_uv_and_vcol(lid, (0.86, 0.88, 0.90), 0.12, uv_scale=1.2)
    lid.data.materials.append(mat_steel)
    p.append(lid)

    bpy.ops.mesh.primitive_torus_add(major_radius=0.11, minor_radius=0.022, location=(0, 0, 1.32))
    knob = bpy.context.active_object
    knob.rotation_euler = (math.radians(90), 0, 0)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(knob)
    apply_uv_and_vcol(knob, (0.88, 0.68, 0.30), 0.12)
    knob.data.materials.append(mat_brass)
    p.append(knob)
    finalize_prop(p, "CopperPotTall")

    # 3) CeramicBowlStack (3 genuine curved Japanese donburi bowls with foot rings & indigo rim lines)
    p = []
    for i in range(3):
        z0 = i * 0.22
        bowl_prof = [
            (0.01, z0 + 0.00), (0.20, z0 + 0.00), (0.21, z0 + 0.05),
            (0.28, z0 + 0.09), (0.38, z0 + 0.18), (0.445, z0 + 0.29),
            (0.46, z0 + 0.34), (0.435, z0 + 0.345), (0.41, z0 + 0.28),
            (0.32, z0 + 0.16), (0.18, z0 + 0.07), (0.01, z0 + 0.06),
        ]
        bowl = build_lathe_profile(f"DonburiBowl_{i}", bowl_prof, segments=32, cap_bottom=False, cap_top=False)
        apply_uv_and_vcol(bowl, (0.96, 0.93, 0.87), 0.18)
        bowl.data.materials.append(mat_ceramic)
        p.append(bowl)

        # Traditional indigo glaze accent band near the rim
        bpy.ops.mesh.primitive_torus_add(major_radius=0.453, minor_radius=0.014, location=(0, 0, z0 + 0.325))
        band = bpy.context.active_object
        set_smooth(band)
        apply_uv_and_vcol(band, (0.14, 0.24, 0.46), 0.10)
        band.data.materials.append(mat_ceramic_rim)
        p.append(band)
    finalize_prop(p, "CeramicBowlStack")

    # 4) GlassBottle (smoothly curved Japanese sake/soy bottle with foil seal & paper label)
    p = []
    bottle_prof = [
        (0.01, 0.00), (0.185, 0.00), (0.205, 0.04), (0.205, 0.76),
        (0.195, 0.86), (0.150, 0.96), (0.092, 1.06), (0.074, 1.14),
        (0.072, 1.38), (0.084, 1.40), (0.084, 1.44), (0.062, 1.44),
    ]
    b_mesh = build_lathe_profile("GlassBottleBody", bottle_prof, segments=28, cap_bottom=False, cap_top=True)
    apply_uv_and_vcol(b_mesh, (0.20, 0.09, 0.04), 0.16)
    b_mesh.data.materials.append(mat_bottle)
    p.append(b_mesh)

    # Gold foil neck capsule
    foil_prof = [(0.076, 1.24), (0.076, 1.38), (0.088, 1.40), (0.088, 1.45), (0.01, 1.455)]
    foil = build_lathe_profile("BottleFoil", foil_prof, segments=24, cap_bottom=False, cap_top=False)
    apply_uv_and_vcol(foil, (0.82, 0.64, 0.26), 0.12)
    foil.data.materials.append(mat_foil)
    p.append(foil)

    # Washi paper label wrap
    bpy.ops.mesh.primitive_cylinder_add(vertices=28, radius=0.209, depth=0.38, location=(0, 0, 0.46))
    lbl = bpy.context.active_object
    set_smooth(lbl)
    apply_uv_and_vcol(lbl, (0.93, 0.88, 0.77), 0.10)
    lbl.data.materials.append(mat_label)
    p.append(lbl)
    finalize_prop(p, "GlassBottle")

    # 5) BlueCup (lathe-turned Japanese yunomi teacup with foot ring & potter's ridges)
    p = []
    cup_prof = [
        (0.01, 0.00), (0.14, 0.00), (0.145, 0.04), (0.18, 0.08),
        (0.195, 0.18), (0.202, 0.28), (0.212, 0.38), (0.215, 0.42),
        (0.195, 0.42), (0.182, 0.32), (0.160, 0.12), (0.01, 0.06),
    ]
    cup = build_lathe_profile("YunomiCup", cup_prof, segments=28, cap_bottom=False, cap_top=False)
    apply_uv_and_vcol(cup, (0.14, 0.25, 0.49), 0.20)
    cup.data.materials.append(mat_blue_cup)
    p.append(cup)
    finalize_prop(p, "BlueCup")

    # 6) CuttingBoard (beveled hinoki wood block with carved juice groove, height ~0.26)
    p = []
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 0.13))
    board = bpy.context.active_object
    board.scale = (1.65, 0.92, 0.26)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    bev = board.modifiers.new(name="Bevel", type="BEVEL")
    bev.width = 0.028
    bev.segments = 3
    bpy.context.view_layer.objects.active = board
    bpy.ops.object.modifier_apply(modifier=bev.name)
    set_smooth(board)
    apply_uv_and_vcol(board, (0.94, 0.88, 0.80), 0.10, uv_scale=0.8)
    board.data.materials.append(mat_wood)
    p.append(board)

    # Subtle dark recessed juice groove framing strip on top
    for sy in (-0.36, 0.36):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, sy, 0.258))
        g = bpy.context.active_object
        g.scale = (1.44, 0.028, 0.012)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        apply_uv_and_vcol(g, (0.58, 0.40, 0.22), 0.1)
        g.data.materials.append(mat_wood)
        p.append(g)
    for sx in (-0.71, 0.71):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(sx, 0, 0.258))
        g = bpy.context.active_object
        g.scale = (0.028, 0.74, 0.012)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        apply_uv_and_vcol(g, (0.58, 0.40, 0.22), 0.1)
        g.data.materials.append(mat_wood)
        p.append(g)
    finalize_prop(p, "CuttingBoard")

    # 7) PotArch (two detailed copper pots + flanged stainless steel hotel pan bridge; gap width 1.15, height 1.02)
    p = []
    for sx in (-1.0, 1.0):
        arch_pot_prof = [
            (0.01, 0.00), (0.37, 0.00), (0.415, 0.05), (0.42, 0.14),
            (0.42, 0.96), (0.445, 1.01), (0.43, 1.02), (0.39, 1.02),
        ]
        pillar = build_lathe_profile(f"ArchPot_{sx}", arch_pot_prof, segments=32, cap_bottom=False, cap_top=True)
        pillar.location.x = sx * 1.05
        bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
        apply_uv_and_vcol(pillar, (0.92, 0.76, 0.66), 0.24, uv_scale=1.0)
        pillar.data.materials.append(mat_copper)
        p.append(pillar)

        # Outer brass handle on each support pot
        bpy.ops.mesh.primitive_torus_add(major_radius=0.10, minor_radius=0.022, location=(sx * 1.52, 0, 0.78))
        ah = bpy.context.active_object
        ah.rotation_euler = (math.radians(82), 0, 0)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        set_smooth(ah)
        apply_uv_and_vcol(ah, (0.88, 0.68, 0.30), 0.14)
        ah.data.materials.append(mat_brass)
        p.append(ah)

    # Beveled stainless steel sheet pan bridge with rolled rim flange
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 1.11))
    bridge = bpy.context.active_object
    bridge.scale = (2.94, 1.28, 0.15)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    bev = bridge.modifiers.new(name="Bevel", type="BEVEL")
    bev.width = 0.022
    bev.segments = 2
    bpy.context.view_layer.objects.active = bridge
    bpy.ops.object.modifier_apply(modifier=bev.name)
    set_smooth(bridge)
    apply_uv_and_vcol(bridge, (0.86, 0.88, 0.90), 0.16, uv_scale=0.6)
    bridge.data.materials.append(mat_steel)
    p.append(bridge)

    # Raised tray rim lip around top perimeter
    for sy in (-0.61, 0.61):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, sy, 1.20))
        lip = bpy.context.active_object
        lip.scale = (2.96, 0.06, 0.05)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        apply_uv_and_vcol(lip, (0.90, 0.92, 0.94), 0.10, uv_scale=0.8)
        lip.data.materials.append(mat_steel)
        p.append(lip)

    finalize_prop(p, "PotArch")

    # 8) ChefKnife (Japanese Santoku/Gyuto kitchen knife centered on blade spine/pivot for spinning/rolling)
    p = []
    mat_blade = make_material(
        "KnifeBladeSteel",
        (0.90, 0.93, 0.96, 1.0),
        metallic=0.95,
        roughness=0.14,
        use_vcol=True,
        image_path=TEX_FILES["steel"][1],
        mix_vcol_with_image=True,
        coat_weight=0.35,
    )
    mat_handle = make_material("KnifeHandleWood", (0.14, 0.09, 0.06, 1.0), metallic=0.05, roughness=0.45, use_vcol=True)

    # Sculpted curved Santoku blade (along X from -0.62 tip to +0.28 heel, height in Z, thin beveled Y)
    bm = bmesh.new()
    # (x, z_bottom_edge, z_top_spine, half_thickness_spine)
    blade_profile = [
        (-0.62, 0.16, 0.19, 0.004),  # sharp tip
        (-0.52, 0.10, 0.25, 0.010),  # curved belly
        (-0.32, 0.06, 0.28, 0.015),  # mid blade
        (-0.04, 0.05, 0.29, 0.017),  # wide heel
        ( 0.24, 0.05, 0.29, 0.018),  # heel back
        ( 0.28, 0.14, 0.29, 0.018),  # choil step
    ]
    b_rings = []
    for x, zb, zt, th in blade_profile:
        zm = zb + (zt - zb) * 0.45
        ring = [
            bm.verts.new(Vector((x, 0.0, zb))),          # razor edge
            bm.verts.new(Vector((x, th * 0.65, zm))),    # +Y bevel
            bm.verts.new(Vector((x, th, zt))),           # +Y spine
            bm.verts.new(Vector((x, -th, zt))),          # -Y spine
            bm.verts.new(Vector((x, -th * 0.65, zm))),   # -Y bevel
        ]
        b_rings.append(ring)
    for r_idx in range(len(b_rings) - 1):
        r0, r1 = b_rings[r_idx], b_rings[r_idx + 1]
        for i in range(5):
            ni = (i + 1) % 5
            bm.faces.new((r0[i], r0[ni], r1[ni], r1[i]))
    bm.faces.new(tuple(reversed(b_rings[0])))
    bm.faces.new(tuple(b_rings[-1]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    blade_obj = create_mesh_object("KnifeBlade", bm)
    apply_uv_and_vcol(blade_obj, (0.94, 0.96, 0.98), 0.10, uv_scale=1.2)
    blade_obj.data.materials.append(mat_blade)
    p.append(blade_obj)

    # Bolster ferrule
    bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.052, depth=0.07, location=(0.31, 0, 0.22))
    bolster = bpy.context.active_object
    bolster.rotation_euler = (0, math.radians(90), 0)
    bolster.scale = (1.0, 0.72, 1.0)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(bolster)
    apply_uv_and_vcol(bolster, (0.85, 0.87, 0.90), 0.12)
    bolster.data.materials.append(mat_steel)
    p.append(bolster)

    # Dark wooden ergonomic handle
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.54, 0, 0.22))
    handle = bpy.context.active_object
    handle.scale = (0.42, 0.068, 0.105)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    bev = handle.modifiers.new(name="Bevel", type="BEVEL")
    bev.width = 0.018
    bev.segments = 2
    bpy.context.view_layer.objects.active = handle
    bpy.ops.object.modifier_apply(modifier=bev.name)
    set_smooth(handle)
    apply_uv_and_vcol(handle, (0.16, 0.10, 0.07), 0.15)
    handle.data.materials.append(mat_handle)
    p.append(handle)

    # 3 Brass handle rivets
    for rx in (0.42, 0.54, 0.66):
        bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.014, depth=0.074, location=(rx, 0, 0.22))
        riv = bpy.context.active_object
        riv.rotation_euler = (math.radians(90), 0, 0)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        set_smooth(riv)
        apply_uv_and_vcol(riv, (0.88, 0.68, 0.30), 0.10)
        riv.data.materials.append(mat_brass)
        p.append(riv)

    finalize_prop(p, "ChefKnife")

    # 9) SteamVent (Recessed cast-iron / steel kitchen counter steam vent grate with copper glow core)
    p = []
    mat_grate = make_material("VentIron", (0.20, 0.21, 0.23, 1.0), metallic=0.82, roughness=0.42, use_vcol=True)
    mat_vent_core = make_material("VentHeatCore", (0.62, 0.22, 0.08, 1.0), metallic=0.35, roughness=0.35, use_vcol=True)

    # Outer beveled steel bezel frame
    bpy.ops.mesh.primitive_cylinder_add(vertices=28, radius=0.56, depth=0.06, location=(0, 0, 0.03))
    bezel = bpy.context.active_object
    set_smooth(bezel)
    apply_uv_and_vcol(bezel, (0.76, 0.79, 0.82), 0.16, uv_scale=1.2)
    bezel.data.materials.append(mat_steel)
    p.append(bezel)

    # Inner heat recess disc
    bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=0.45, depth=0.04, location=(0, 0, 0.048))
    core = bpy.context.active_object
    set_smooth(core)
    apply_uv_and_vcol(core, (0.55, 0.18, 0.06), 0.12)
    core.data.materials.append(mat_vent_core)
    p.append(core)

    # 5 heavy dark cast-iron grate bars across the vent
    for by in (-0.30, -0.15, 0.0, 0.15, 0.30):
        span = math.sqrt(max(0.05, 0.47 * 0.47 - by * by)) * 2.0
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, by, 0.072))
        bar = bpy.context.active_object
        bar.scale = (span, 0.046, 0.032)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        set_smooth(bar)
        apply_uv_and_vcol(bar, (0.22, 0.23, 0.25), 0.14)
        bar.data.materials.append(mat_grate)
        p.append(bar)

    # Brass mounting rim ring
    bpy.ops.mesh.primitive_torus_add(major_radius=0.50, minor_radius=0.028, location=(0, 0, 0.062))
    rim = bpy.context.active_object
    set_smooth(rim)
    apply_uv_and_vcol(rim, (0.86, 0.64, 0.26), 0.12)
    rim.data.materials.append(mat_brass)
    p.append(rim)

    finalize_prop(p, "SteamVent")

    # 10) CastIronSkillet (heavy seasoned cast-iron frying pan with dual pour spouts & long handle)
    p = []
    mat_cast_iron = make_material("CastIronMat", (0.14, 0.14, 0.15, 1.0), metallic=0.82, roughness=0.52, use_vcol=True)
    skillet_prof = [
        (0.01, 0.00), (0.43, 0.00), (0.46, 0.03), (0.52, 0.16),
        (0.54, 0.19), (0.50, 0.20), (0.47, 0.15), (0.42, 0.05), (0.01, 0.045),
    ]
    skillet_body = build_lathe_profile("SkilletPanBody", skillet_prof, segments=36, cap_bottom=False, cap_top=False)
    apply_uv_and_vcol(skillet_body, (0.16, 0.16, 0.18), 0.22)
    skillet_body.data.materials.append(mat_cast_iron)
    p.append(skillet_body)

    # Long ergonomic skillet handle extending +X
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.82, 0, 0.21))
    shandle = bpy.context.active_object
    shandle.scale = (0.64, 0.11, 0.042)
    shandle.rotation_euler = (0, math.radians(-10), 0)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    bev = shandle.modifiers.new(name="Bevel", type="BEVEL")
    bev.width = 0.014
    bev.segments = 2
    bpy.context.view_layer.objects.active = shandle
    bpy.ops.object.modifier_apply(modifier=bev.name)
    set_smooth(shandle)
    apply_uv_and_vcol(shandle, (0.16, 0.16, 0.18), 0.16)
    shandle.data.materials.append(mat_cast_iron)
    p.append(shandle)

    # Brass hanging ring at end of handle & helper loop opposite
    bpy.ops.mesh.primitive_torus_add(major_radius=0.055, minor_radius=0.015, location=(1.13, 0, 0.265))
    sring = bpy.context.active_object
    set_smooth(sring)
    apply_uv_and_vcol(sring, (0.86, 0.66, 0.28), 0.12)
    sring.data.materials.append(mat_brass)
    p.append(sring)

    bpy.ops.mesh.primitive_torus_add(major_radius=0.085, minor_radius=0.020, location=(-0.54, 0, 0.175))
    hloop = bpy.context.active_object
    set_smooth(hloop)
    apply_uv_and_vcol(hloop, (0.17, 0.17, 0.19), 0.15)
    hloop.data.materials.append(mat_cast_iron)
    p.append(hloop)
    finalize_prop(p, "CastIronSkillet")

    # 11) VeggieCuttingBoard (hinoki cutting board with fresh carrots, Japanese negi scallion & tomato)
    p = []
    mat_carrot = make_material("CarrotOrange", (0.90, 0.36, 0.08, 1.0), metallic=0.0, roughness=0.42, use_vcol=True)
    mat_green = make_material("NegiGreen", (0.18, 0.52, 0.16, 1.0), metallic=0.0, roughness=0.44, use_vcol=True)
    mat_negi_white = make_material("NegiWhite", (0.92, 0.94, 0.86, 1.0), metallic=0.0, roughness=0.40, use_vcol=True)
    mat_tomato = make_material("TomatoRed", (0.84, 0.14, 0.10, 1.0), metallic=0.0, roughness=0.22, use_vcol=True, coat_weight=0.45)

    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 0.12))
    vboard = bpy.context.active_object
    vboard.scale = (1.62, 0.90, 0.24)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    bev = vboard.modifiers.new(name="Bevel", type="BEVEL")
    bev.width = 0.026
    bev.segments = 3
    bpy.context.view_layer.objects.active = vboard
    bpy.ops.object.modifier_apply(modifier=bev.name)
    set_smooth(vboard)
    apply_uv_and_vcol(vboard, (0.94, 0.88, 0.80), 0.10, uv_scale=0.8)
    vboard.data.materials.append(mat_wood)
    p.append(vboard)

    # Whole carrot + 4 sliced carrot medallions on left side
    bpy.ops.mesh.primitive_cone_add(vertices=18, radius1=0.085, radius2=0.028, depth=0.48, location=(-0.42, -0.14, 0.305))
    carrot = bpy.context.active_object
    carrot.rotation_euler = (math.radians(82), math.radians(85), math.radians(18))
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(carrot)
    apply_uv_and_vcol(carrot, (0.92, 0.38, 0.09), 0.14)
    carrot.data.materials.append(mat_carrot)
    p.append(carrot)

    for idx, (cx, cy) in enumerate([(-0.08, -0.18), (0.04, -0.11), (0.14, -0.22), (0.02, -0.26)]):
        bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.068 - idx * 0.005, depth=0.032, location=(cx, cy, 0.256))
        sl = bpy.context.active_object
        set_smooth(sl)
        apply_uv_and_vcol(sl, (0.94, 0.44, 0.12), 0.10)
        sl.data.materials.append(mat_carrot)
        p.append(sl)

    # Japanese Negi (long green onion) diagonally across upper half
    bpy.ops.mesh.primitive_cylinder_add(vertices=14, radius=0.042, depth=0.44, location=(-0.22, 0.20, 0.282))
    negi_w = bpy.context.active_object
    negi_w.rotation_euler = (0, math.radians(90), math.radians(10))
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(negi_w)
    apply_uv_and_vcol(negi_w, (0.93, 0.95, 0.87), 0.12)
    negi_w.data.materials.append(mat_negi_white)
    p.append(negi_w)

    bpy.ops.mesh.primitive_cylinder_add(vertices=14, radius=0.038, depth=0.46, location=(0.20, 0.27, 0.282))
    negi_g = bpy.context.active_object
    negi_g.rotation_euler = (0, math.radians(90), math.radians(10))
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(negi_g)
    apply_uv_and_vcol(negi_g, (0.20, 0.56, 0.18), 0.14)
    negi_g.data.materials.append(mat_green)
    p.append(negi_g)

    # Glossy red tomato + green calyx stem on right side
    bpy.ops.mesh.primitive_uv_sphere_add(segments=20, ring_count=14, radius=0.135, location=(0.50, -0.06, 0.355))
    tom = bpy.context.active_object
    tom.scale = (1.06, 1.06, 0.86)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(tom)
    apply_uv_and_vcol(tom, (0.86, 0.16, 0.11), 0.16)
    tom.data.materials.append(mat_tomato)
    p.append(tom)

    bpy.ops.mesh.primitive_cone_add(vertices=6, radius1=0.055, radius2=0.012, depth=0.04, location=(0.50, -0.06, 0.478))
    stem = bpy.context.active_object
    set_smooth(stem)
    apply_uv_and_vcol(stem, (0.16, 0.48, 0.14), 0.10)
    stem.data.materials.append(mat_green)
    p.append(stem)
    finalize_prop(p, "VeggieCuttingBoard")

    # 12) CopperKettle (classic curved copper kitchen kettle with spout, lid & overhead handle)
    p = []
    mat_dark_wood = make_material("KettleWoodHandle", (0.16, 0.10, 0.07, 1.0), metallic=0.0, roughness=0.45, use_vcol=True)
    kettle_prof = [
        (0.01, 0.00), (0.36, 0.00), (0.43, 0.08), (0.46, 0.24),
        (0.43, 0.42), (0.34, 0.56), (0.24, 0.62), (0.25, 0.66), (0.21, 0.66),
    ]
    kbody = build_lathe_profile("CopperKettleBody", kettle_prof, segments=32, cap_bottom=False, cap_top=True)
    apply_uv_and_vcol(kbody, (0.94, 0.78, 0.66), 0.22, uv_scale=1.2)
    kbody.data.materials.append(mat_copper)
    p.append(kbody)

    # Domed lid + brass finial knob
    klid_prof = [(0.23, 0.64), (0.20, 0.69), (0.10, 0.725), (0.01, 0.73)]
    klid = build_lathe_profile("KettleLid", klid_prof, segments=24, cap_bottom=True, cap_top=False)
    apply_uv_and_vcol(klid, (0.88, 0.68, 0.30), 0.14)
    klid.data.materials.append(mat_brass)
    p.append(klid)

    bpy.ops.mesh.primitive_uv_sphere_add(segments=14, ring_count=10, radius=0.052, location=(0, 0, 0.77))
    kknob = bpy.context.active_object
    set_smooth(kknob)
    apply_uv_and_vcol(kknob, (0.18, 0.11, 0.08), 0.12)
    kknob.data.materials.append(mat_dark_wood)
    p.append(kknob)

    # Curved pouring spout along +X
    spout_pts = [
        Vector((0.36, 0, 0.18)),
        Vector((0.52, 0, 0.32)),
        Vector((0.60, 0, 0.52)),
        Vector((0.68, 0, 0.64)),
    ]
    spout = build_curved_finger("KettleSpout", spout_pts, [0.095, 0.068, 0.048, 0.036], n_seg=14, dorsal_flat=0.95)
    apply_uv_and_vcol(spout, (0.94, 0.76, 0.64), 0.18, uv_scale=1.5)
    spout.data.materials.append(mat_copper)
    p.append(spout)

    # Arched overhead brass bail handle with dark wood grip
    arch_pts = [
        Vector((-0.34, 0, 0.54)),
        Vector((-0.32, 0, 0.84)),
        Vector((-0.14, 0, 0.98)),
        Vector((0.14, 0, 0.98)),
        Vector((0.32, 0, 0.84)),
        Vector((0.34, 0, 0.54)),
    ]
    kbail = build_curved_finger("KettleBail", arch_pts, [0.022, 0.022, 0.024, 0.024, 0.022, 0.022], n_seg=12, dorsal_flat=1.0)
    apply_uv_and_vcol(kbail, (0.86, 0.66, 0.28), 0.14)
    kbail.data.materials.append(mat_brass)
    p.append(kbail)

    bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.042, depth=0.30, location=(0, 0, 0.98))
    kgrip = bpy.context.active_object
    kgrip.rotation_euler = (0, math.radians(90), 0)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(kgrip)
    apply_uv_and_vcol(kgrip, (0.18, 0.11, 0.08), 0.14)
    kgrip.data.materials.append(mat_dark_wood)
    p.append(kgrip)
    finalize_prop(p, "CopperKettle")

    # 13) SpiceJarRack (wooden tabletop caddy with 3 colorful spice shaker jars)
    p = []
    mat_paprika = make_material("SpicePaprika", (0.76, 0.16, 0.08, 1.0), metallic=0.0, roughness=0.20, use_vcol=True, coat_weight=0.65)
    mat_turmeric = make_material("SpiceTurmeric", (0.88, 0.62, 0.10, 1.0), metallic=0.0, roughness=0.20, use_vcol=True, coat_weight=0.65)
    mat_herbs = make_material("SpiceHerbs", (0.20, 0.42, 0.15, 1.0), metallic=0.0, roughness=0.22, use_vcol=True, coat_weight=0.65)

    # Wooden tray base & side rails
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 0.04))
    sbase = bpy.context.active_object
    sbase.scale = (0.96, 0.38, 0.08)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    apply_uv_and_vcol(sbase, (0.82, 0.64, 0.42), 0.14, uv_scale=1.0)
    sbase.data.materials.append(mat_wood)
    p.append(sbase)

    for sy in (-0.17, 0.17):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, sy, 0.15))
        rail = bpy.context.active_object
        rail.scale = (0.96, 0.036, 0.14)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        apply_uv_and_vcol(rail, (0.78, 0.58, 0.36), 0.16, uv_scale=1.0)
        rail.data.materials.append(mat_wood)
        p.append(rail)

    spice_defs = [
        (-0.30, mat_paprika, (0.78, 0.18, 0.09)),
        (0.00, mat_turmeric, (0.90, 0.64, 0.12)),
        (0.30, mat_herbs, (0.22, 0.44, 0.16)),
    ]
    for idx, (jx, smat, srgb) in enumerate(spice_defs):
        jar_prof = [
            (0.01, 0.08), (0.11, 0.08), (0.125, 0.12), (0.125, 0.42),
            (0.11, 0.46), (0.095, 0.48), (0.095, 0.52),
        ]
        jar = build_lathe_profile(f"SpiceJar_{idx}", jar_prof, segments=22, cap_bottom=False, cap_top=True)
        jar.location.x = jx
        bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
        apply_uv_and_vcol(jar, srgb, 0.16)
        jar.data.materials.append(smat)
        p.append(jar)

        # Metallic shaker cap
        bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.105, depth=0.09, location=(jx, 0, 0.555))
        cap = bpy.context.active_object
        set_smooth(cap)
        apply_uv_and_vcol(cap, (0.86, 0.66, 0.28), 0.12)
        cap.data.materials.append(mat_brass)
        p.append(cap)
    finalize_prop(p, "SpiceJarRack")

    # 14) PlateStack (wooden serving tray + stack of 5 porcelain plates with indigo rim accents)
    p = []
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0, 0, 0.03))
    ptray = bpy.context.active_object
    ptray.scale = (1.16, 1.02, 0.06)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    bev = ptray.modifiers.new(name="Bevel", type="BEVEL")
    bev.width = 0.015
    bev.segments = 2
    bpy.context.view_layer.objects.active = ptray
    bpy.ops.object.modifier_apply(modifier=bev.name)
    set_smooth(ptray)
    apply_uv_and_vcol(ptray, (0.76, 0.56, 0.36), 0.14, uv_scale=0.9)
    ptray.data.materials.append(mat_wood)
    p.append(ptray)

    offsets = [(0.0, 0.0), (0.015, -0.01), (-0.012, 0.014), (0.01, 0.008), (-0.018, -0.012)]
    for i, (ox, oy) in enumerate(offsets):
        z0 = 0.06 + i * 0.075
        plate_prof = [
            (0.01, z0 + 0.00), (0.28, z0 + 0.00), (0.34, z0 + 0.025),
            (0.46, z0 + 0.07), (0.48, z0 + 0.088), (0.45, z0 + 0.095),
            (0.32, z0 + 0.045), (0.01, z0 + 0.032),
        ]
        pl = build_lathe_profile(f"PorcelainPlate_{i}", plate_prof, segments=32, cap_bottom=False, cap_top=False)
        pl.location = (ox, oy, 0)
        bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
        apply_uv_and_vcol(pl, (0.96, 0.94, 0.89), 0.16)
        pl.data.materials.append(mat_ceramic)
        p.append(pl)

        bpy.ops.mesh.primitive_torus_add(major_radius=0.468, minor_radius=0.011, location=(ox, oy, z0 + 0.086))
        prim = bpy.context.active_object
        set_smooth(prim)
        apply_uv_and_vcol(prim, (0.14, 0.24, 0.46), 0.10)
        prim.data.materials.append(mat_ceramic_rim)
        p.append(prim)
    finalize_prop(p, "PlateStack")

    # 15) UtensilCrock (ceramic kitchen tool jar holding stainless ladle, wooden spatula & whisk)
    p = []
    crock_prof = [
        (0.01, 0.00), (0.24, 0.00), (0.265, 0.05), (0.265, 0.56),
        (0.28, 0.60), (0.245, 0.605), (0.23, 0.55), (0.23, 0.08), (0.01, 0.07),
    ]
    crock = build_lathe_profile("UtensilCrockBody", crock_prof, segments=28, cap_bottom=False, cap_top=False)
    apply_uv_and_vcol(crock, (0.94, 0.91, 0.85), 0.20)
    crock.data.materials.append(mat_ceramic)
    p.append(crock)

    bpy.ops.mesh.primitive_torus_add(major_radius=0.270, minor_radius=0.016, location=(0, 0, 0.50))
    cband = bpy.context.active_object
    set_smooth(cband)
    apply_uv_and_vcol(cband, (0.14, 0.24, 0.46), 0.10)
    cband.data.materials.append(mat_ceramic_rim)
    p.append(cband)

    # Stainless steel ladle poking out left-back
    bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.018, depth=0.72, location=(-0.10, -0.04, 0.72))
    lrod = bpy.context.active_object
    lrod.rotation_euler = (math.radians(-8), math.radians(-14), 0)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(lrod)
    apply_uv_and_vcol(lrod, (0.86, 0.88, 0.91), 0.12, uv_scale=1.4)
    lrod.data.materials.append(mat_steel)
    p.append(lrod)

    bpy.ops.mesh.primitive_uv_sphere_add(segments=16, ring_count=10, radius=0.11, location=(-0.21, -0.09, 1.05))
    lcup = bpy.context.active_object
    lcup.scale = (1.0, 1.0, 0.62)
    lcup.rotation_euler = (math.radians(22), math.radians(-18), 0)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(lcup)
    apply_uv_and_vcol(lcup, (0.88, 0.90, 0.93), 0.14, uv_scale=1.4)
    lcup.data.materials.append(mat_steel)
    p.append(lcup)

    # Wooden spatula poking out right
    bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.018, depth=0.68, location=(0.09, 0.05, 0.68))
    srod = bpy.context.active_object
    srod.rotation_euler = (math.radians(10), math.radians(13), 0)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(srod)
    apply_uv_and_vcol(srod, (0.88, 0.72, 0.48), 0.12)
    srod.data.materials.append(mat_wood)
    p.append(srod)

    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.18, 0.11, 1.02))
    spad = bpy.context.active_object
    spad.scale = (0.14, 0.028, 0.22)
    spad.rotation_euler = (math.radians(10), math.radians(13), math.radians(24))
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(spad)
    apply_uv_and_vcol(spad, (0.90, 0.74, 0.50), 0.12)
    spad.data.materials.append(mat_wood)
    p.append(spad)

    # Wire whisk poking out center-back
    bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.028, depth=0.42, location=(0.01, -0.06, 0.58))
    whnd = bpy.context.active_object
    whnd.rotation_euler = (math.radians(-12), math.radians(3), 0)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(whnd)
    apply_uv_and_vcol(whnd, (0.84, 0.86, 0.90), 0.12)
    whnd.data.materials.append(mat_steel)
    p.append(whnd)

    for w_i in range(4):
        bpy.ops.mesh.primitive_torus_add(major_radius=0.088, minor_radius=0.010, location=(0.02, -0.12, 0.88))
        wloop = bpy.context.active_object
        wloop.scale = (0.78, 0.78, 1.48)
        wloop.rotation_euler = (math.radians(78), 0, math.radians(w_i * 45))
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        set_smooth(wloop)
        apply_uv_and_vcol(wloop, (0.88, 0.90, 0.93), 0.10)
        wloop.data.materials.append(mat_steel)
        p.append(wloop)
    finalize_prop(p, "UtensilCrock")

    export_glb(os.path.join(OUT_DIR, "kitchen_props.glb"))


if __name__ == "__main__":
    import sys
    if "--egg-only" in sys.argv:
        build_egg()
    elif "--props-only" in sys.argv:
        build_kitchen_props()
    else:
        build_egg()
        build_chef_hand()
        build_chef_bust()
        build_kitchen_props()

