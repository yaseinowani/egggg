import math
import os
import shutil
import bpy
import bmesh
from mathutils import Vector, Matrix

OUT_DIR = "/workspace/assets/models"
os.makedirs(OUT_DIR, exist_ok=True)

# Copy PBR textures into /tmp before loading/packing into Blender
TEX_SRC = {
    "face_albedo": "/workspace/assets/textures/chef_face_albedo.jpg",
    "face_normal": "/workspace/assets/textures/chef_face_normal.png",
    "face_rough": "/workspace/assets/textures/chef_face_roughness.png",
    "skin_albedo": "/workspace/assets/textures/chef_skin_detail.jpg",
    "skin_normal": "/workspace/assets/textures/chef_skin_normal.png",
    "skin_rough": "/workspace/assets/textures/chef_skin_roughness.png",
    "fabric_albedo": "/workspace/assets/textures/chef_fabric_detail.jpg",
    "fabric_normal": "/workspace/assets/textures/chef_fabric_normal.png",
    "fabric_rough": "/workspace/assets/textures/chef_fabric_roughness.png",
}
TEX = {}
for k, src in TEX_SRC.items():
    if os.path.exists(src):
        dst = os.path.join("/tmp", os.path.basename(src))
        shutil.copy2(src, dst)
        TEX[k] = dst
    else:
        TEX[k] = None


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


def apply_uv_and_vcol(obj, base_rgb=(1.0, 1.0, 1.0), ao_strength=0.16, uv_scale=1.0, color_fn=None, uv_fn=None):
    """Apply UVs (custom uv_fn or tri-planar) + vertex colors ('Col') to a mesh."""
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
            if uv_fn is not None:
                u, v = uv_fn(co, loop.vert.normal)
                loop[uv_layer].uv = (u, v)
            else:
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


def load_packed_image(path, colorspace="sRGB"):
    img = bpy.data.images.load(path, check_existing=True)
    img.colorspace_settings.name = colorspace
    img.pack()
    return img


def make_pbr_material(
    name,
    base_color=(0.8, 0.8, 0.8, 1.0),
    metallic=0.0,
    roughness=0.45,
    use_vcol=True,
    albedo_path=None,
    normal_path=None,
    normal_strength=0.55,
    roughness_path=None,
    rough_min=0.35,
    rough_max=0.65,
    mix_vcol_with_image=True,
    coat_weight=0.0,
    coat_roughness=0.18,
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
        bsdf.inputs["Coat Roughness"].default_value = coat_roughness
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    # Base color
    has_albedo = bool(albedo_path and os.path.exists(albedo_path))
    if has_albedo and mix_vcol_with_image and use_vcol:
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = load_packed_image(albedo_path, "sRGB")

        attr = nt.nodes.new("ShaderNodeAttribute")
        attr.attribute_name = "Col"

        mix = nt.nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        mix.blend_type = "MULTIPLY"
        mix.inputs["Factor"].default_value = 1.0
        nt.links.new(tex.outputs["Color"], mix.inputs[6])
        nt.links.new(attr.outputs["Color"], mix.inputs[7])
        nt.links.new(mix.outputs[2], bsdf.inputs["Base Color"])
    elif has_albedo:
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = load_packed_image(albedo_path, "sRGB")
        nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    elif use_vcol:
        attr = nt.nodes.new("ShaderNodeAttribute")
        attr.attribute_name = "Col"
        nt.links.new(attr.outputs["Color"], bsdf.inputs["Base Color"])

    # Normal map
    if normal_path and os.path.exists(normal_path):
        ntex = nt.nodes.new("ShaderNodeTexImage")
        ntex.image = load_packed_image(normal_path, "Non-Color")
        nmap = nt.nodes.new("ShaderNodeNormalMap")
        nmap.inputs["Strength"].default_value = normal_strength
        nt.links.new(ntex.outputs["Color"], nmap.inputs["Color"])
        nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])

    # Roughness map (remapped into [rough_min, rough_max])
    if roughness_path and os.path.exists(roughness_path):
        rtex = nt.nodes.new("ShaderNodeTexImage")
        rtex.image = load_packed_image(roughness_path, "Non-Color")
        mr = nt.nodes.new("ShaderNodeMapRange")
        mr.clamp = True
        mr.inputs["From Min"].default_value = 0.0
        mr.inputs["From Max"].default_value = 1.0
        mr.inputs["To Min"].default_value = rough_min
        mr.inputs["To Max"].default_value = rough_max
        nt.links.new(rtex.outputs["Color"], mr.inputs["Value"])
        nt.links.new(mr.outputs["Result"], bsdf.inputs["Roughness"])

    return mat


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


def build_anatomical_tube(name, joints, radii, n_seg=18, dorsal_flat=0.88, dome_start=True, dome_end=True, knuckle_boost=0.095):
    """Build a sculpted organic finger/limb segment along joint positions with knuckle swells & pads."""
    stations = []
    n_joints = len(joints)

    if dome_start:
        p_st = joints[0]
        tang_st = (joints[1] - joints[0]).normalized()
        r_st = radii[0] * 0.92
        for t_d in (0.92, 0.65, 0.30):
            z_back = -math.sin(t_d * math.pi * 0.5) * r_st * 0.85
            rad_s = math.cos(t_d * math.pi * 0.5)
            stations.append((
                p_st + tang_st * z_back,
                tang_st,
                max(0.005, r_st * rad_s),
                max(0.005, r_st * dorsal_flat * rad_s),
                0.0,
            ))

    for j in range(n_joints - 1):
        p0, p1 = joints[j], joints[j + 1]
        r0, r1 = radii[j], radii[j + 1]
        sub_steps = 6
        for s in range(sub_steps):
            t = s / sub_steps
            pos = p0.lerp(p1, t)
            r_base = r0 * (1.0 - t) + r1 * t
            # Realistic knuckle swell near joints + subtle mid-phalanx waist
            knuckle_start = math.exp(-((t * 4.2) ** 2))
            knuckle_end = math.exp(-(((1.0 - t) * 4.2) ** 2)) if j < n_joints - 2 else 0.0
            knuckle = 1.0 + knuckle_boost * (knuckle_start + 0.75 * knuckle_end)
            # Slight fleshy pad bulge mid-phalanx on ventral side
            pad = math.sin(t * math.pi) * 0.06
            if j == n_joints - 2 and dome_end:
                knuckle *= 1.0 - 0.13 * (t ** 2)
            tang = (p1 - p0).normalized()
            if j > 0 and s == 0:
                prev_t = (joints[j] - joints[j - 1]).normalized()
                tang = (prev_t + tang).normalized()
            stations.append((pos, tang, r_base * knuckle, r_base * knuckle * dorsal_flat, pad))

    if dome_end:
        p_end = joints[-1]
        tang_end = (joints[-1] - joints[-2]).normalized()
        r_end = radii[-1] * 0.87
        for t_dome in (0.0, 0.35, 0.70, 0.93):
            z_adv = math.sin(t_dome * math.pi * 0.5) * r_end * 0.96
            rad_s = math.cos(t_dome * math.pi * 0.5)
            stations.append((
                p_end + tang_end * z_adv,
                tang_end,
                max(0.005, r_end * rad_s),
                max(0.005, r_end * dorsal_flat * rad_s),
                0.0,
            ))
    else:
        p_end = joints[-1]
        tang_end = (joints[-1] - joints[-2]).normalized()
        stations.append((p_end, tang_end, radii[-1], radii[-1] * dorsal_flat, 0.0))

    up_hint = Vector((0, 0, 1))
    rings = []
    for pos, tang, rx, rz, pad in stations:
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
            # Fuller ventral pad (-up) and slightly flatter dorsal ridge (+up)
            up_scale = rz * (0.90 if sa > 0 else (1.10 + pad))
            pt = pos + side * (ca * rx) + up * (sa * up_scale)
            ring.append(pt)
        rings.append(ring)

    return build_lofted_tube(name, rings, cap_start=True, cap_end=True)


def build_fingernail(name, p_prev, p_tip, rad):
    """Curved anatomical fingernail seated cleanly on dorsal fingertip."""
    tang = (p_tip - p_prev).normalized()
    side = tang.cross(Vector((0, 0, 1)))
    if side.length < 1e-4:
        side = Vector((1, 0, 0))
    else:
        side.normalize()
    up = side.cross(tang).normalized()

    nail_len = rad * 1.48
    nail_w = rad * 0.80
    base_pos = p_tip - tang * (rad * 0.86)

    rings = []
    for t in (0.0, 0.25, 0.55, 0.82, 1.0):
        w = nail_w * math.sin(max(0.20, min(0.95, 0.20 + t * 0.75)) * math.pi)
        w = max(w, nail_w * 0.48) if t < 0.85 else nail_w * 0.54
        c = base_pos + tang * (t * nail_len)
        pts_top = []
        pts_bot = []
        for k in range(7):
            u = (k / 6.0) * 2.0 - 1.0
            arch = math.cos(u * 1.18) * rad * 0.87
            off = side * (u * w) + up * (arch + rad * 0.085)
            pts_top.append(c + off + up * 0.008)
            pts_bot.append(c + off - up * 0.008)
        rings.append(pts_top + list(reversed(pts_bot)))

    return build_lofted_tube(name, rings, cap_start=True, cap_end=True)


def join_objects(objs, name):
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.join()
    joined = bpy.context.active_object
    joined.name = name
    return joined


def set_origin_to_world_point(obj, pt):
    """Shift mesh vertices so obj.location == pt while keeping world-space vertex positions identical."""
    inv = obj.matrix_world.inverted()
    local_pt = inv @ Vector(pt)
    for v in obj.data.vertices:
        v.co -= local_pt
    obj.data.update()
    obj.location = Vector(pt)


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


# =========================================================================
# 1. UPGRADED ARTICULATED ANATOMICAL CHEF HAND & SLEEVE (chef_hand.glb)
# =========================================================================
def build_chef_hand():
    reset_scene()

    mat_skin = make_pbr_material(
        "ChefSkin",
        (0.96, 0.85, 0.78, 1.0),
        metallic=0.0,
        roughness=0.50,
        use_vcol=True,
        albedo_path=TEX["skin_albedo"],
        normal_path=TEX["skin_normal"],
        normal_strength=0.55,
        roughness_path=TEX["skin_rough"],
        rough_min=0.40,
        rough_max=0.64,
        mix_vcol_with_image=True,
        coat_weight=0.08,
        coat_roughness=0.35,
    )
    mat_nail = make_pbr_material(
        "ChefNail",
        (0.95, 0.84, 0.80, 1.0),
        metallic=0.0,
        roughness=0.16,
        use_vcol=True,
        coat_weight=0.65,
        coat_roughness=0.12,
    )
    mat_sleeve = make_pbr_material(
        "ChefSleeve",
        (0.96, 0.95, 0.92, 1.0),
        metallic=0.0,
        roughness=0.78,
        use_vcol=True,
        albedo_path=TEX["fabric_albedo"],
        normal_path=TEX["fabric_normal"],
        normal_strength=0.65,
        roughness_path=TEX["fabric_rough"],
        rough_min=0.72,
        rough_max=0.92,
        mix_vcol_with_image=True,
    )
    mat_button = make_pbr_material(
        "ChefCuffButton",
        (0.12, 0.12, 0.13, 1.0),
        metallic=0.15,
        roughness=0.30,
        use_vcol=True,
    )

    def make_skin_vcol(origin_world):
        def skin_vcol(co, n, zmin, zmax):
            w = co + origin_world
            base = Vector((0.97, 0.88, 0.82))
            up_f = max(0.0, min(1.0, (n.z + 1.0) * 0.5))
            ao = 0.76 + 0.24 * up_f

            # Subtle rosy subsurface warmth at fingertips (w.y > 0.72) and knuckle line (0.30..0.55)
            rosy = 0.0
            if w.y > 0.68:
                rosy = min(1.0, (w.y - 0.68) * 1.45) * 0.14
            elif 0.28 < w.y < 0.56 and n.z > 0.15:
                rosy = 0.09

            # Subtle dorsal vein/tendon coolness on back of hand (-0.30 < w.y < 0.28, n.z > 0.5)
            vein = 0.0
            if -0.35 < w.y < 0.28 and n.z > 0.45:
                v_wave = math.sin(w.x * 16.0 + w.y * 5.0) * 0.5 + 0.5
                vein = 0.035 * v_wave

            # Deeper palmar crease shading on underside
            if n.z < -0.35 and -0.15 < w.y < 0.35:
                crease = math.exp(-((w.y - 0.10) * 12.0) ** 2) * 0.10
                ao *= (1.0 - crease)

            # Shadow inside the sleeve cuff (w.y < -0.92)
            if w.y < -0.92:
                ao *= max(0.58, 1.0 + (w.y + 0.92) * 0.65)

            r = min(1.0, max(0.0, base.x * ao + rosy * 0.42 - vein * 0.6))
            g = min(1.0, max(0.0, base.y * ao - rosy * 0.16 - vein * 0.15))
            b = min(1.0, max(0.0, base.z * ao - rosy * 0.20 + vein * 0.45))
            return (r, g, b)
        return skin_vcol

    # Compute grounding offset at the end; build around standard working coordinates first
    wrist_world = Vector((0.0, -0.52, 0.42))

    # ---- A. Tailored Chef Coat Sleeve (curves gently +X toward chef's right shoulder, never clips camera!) ----
    sleeve_stations = [
        # (y, x_off, zc, rx, rz, fold_amp)
        (-1.08, 0.00, 0.54, 0.31, 0.27, 0.000),  # inner lining tucked around forearm
        (-0.96, 0.00, 0.52, 0.36, 0.32, 0.006),  # inner cuff edge
        (-0.92, 0.00, 0.51, 0.41, 0.36, 0.010),  # crisp folded cuff lip
        (-1.06, 0.02, 0.54, 0.43, 0.38, 0.016),  # cuff body
        (-1.28, 0.06, 0.60, 0.42, 0.37, 0.020),  # turned-back cuff seam crease
        (-1.35, 0.08, 0.61, 0.40, 0.35, 0.012),  # seam recess
        (-1.68, 0.18, 0.69, 0.43, 0.39, 0.026),  # forearm cloth drape
        (-2.12, 0.36, 0.80, 0.47, 0.42, 0.032),  # elbow-side fabric creases
        (-2.60, 0.62, 0.94, 0.50, 0.45, 0.024),  # upper forearm
        (-3.05, 0.90, 1.08, 0.52, 0.47, 0.015),  # exits cleanly to right edge off-screen
    ]
    sleeve_rings = []
    n_sl = 32
    for s_idx, (y, xoff, zc, rx, rz, fold_amp) in enumerate(sleeve_stations):
        ring = []
        for i in range(n_sl):
            ang = 2.0 * math.pi * i / n_sl
            ca, sa = math.cos(ang), math.sin(ang)
            wrinkle = (
                math.sin(ang * 5.0 + s_idx * 0.95) * fold_amp
                + math.cos(ang * 3.0 - s_idx * 0.65) * fold_amp * 0.55
            )
            sag = -0.028 * max(0.0, -sa) if s_idx >= 3 else 0.0
            x = xoff + ca * (rx + wrinkle)
            z = zc + sa * (rz + wrinkle) + sag
            ring.append(Vector((x, y, z)))
        sleeve_rings.append(ring)

    sleeve_obj = build_lofted_tube("ChefCoatSleeve", sleeve_rings, cap_start=False, cap_end=True)
    add_subsurf(sleeve_obj, levels=1)

    def sleeve_vcol(co, n, zmin, zmax):
        up_f = max(0.0, min(1.0, (n.z + 1.0) * 0.5))
        ao = 0.78 + 0.22 * up_f
        # Deepen shadow inside cuff opening & at cuff fold seam (-1.35)
        if co.y > -1.04 and (co.x * co.x + (co.z - 0.53) ** 2) < 0.13:
            ao *= 0.58
        if -1.40 < co.y < -1.26:
            ao *= 0.92
        return (0.98 * ao, 0.97 * ao, 0.95 * ao)

    apply_uv_and_vcol(sleeve_obj, uv_scale=1.1, color_fn=sleeve_vcol)
    sleeve_obj.data.materials.append(mat_sleeve)

    # Two dark cuff buttons on outer (+X) side of cuff
    sleeve_parts = [sleeve_obj]
    for b_idx, by in enumerate((-1.08, -1.21)):
        bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.038, depth=0.022, location=(0.43 + b_idx * 0.015, by, 0.54 + b_idx * 0.02))
        cbtn = bpy.context.active_object
        cbtn.rotation_euler = (0, math.radians(86), 0)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        set_smooth(cbtn)
        apply_uv_and_vcol(cbtn, base_rgb=(0.14, 0.13, 0.14), ao_strength=0.1)
        cbtn.data.materials.append(mat_button)
        sleeve_parts.append(cbtn)

    sleeve_mesh = join_objects(sleeve_parts, "ArmSleeve")

    # ---- B. Seamless Continuous Sculpted Forearm + Palm + Fingers + Thumb with Armature Skinning ----
    # Create Armature for smooth, zero-seam joint deformation in Three.js!
    arm_data = bpy.data.armatures.new("ChefHandArmature")
    arm_obj = bpy.data.objects.new("ChefHandRoot", arm_data)
    bpy.context.collection.objects.link(arm_obj)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode="EDIT")
    ebones = arm_data.edit_bones

    # Root/Sleeve bone (keeps sleeve stationary while WristPivot flexes)
    b_root = ebones.new("ArmRoot")
    b_root.head = Vector((0.0, -1.60, 0.66))
    b_root.tail = wrist_world

    # Wrist bone
    b_wrist = ebones.new("WristPivot")
    b_wrist.parent = b_root
    b_wrist.head = wrist_world
    b_wrist.tail = Vector((0.0, 0.35, 0.38))

    finger_defs = [
        # (name, x_mcp, y_mcp, z_mcp, splay_x, base_rad, [len_prox, len_mid, len_dist], [ang_prox, ang_mid, ang_dist])
        ("Index",  -0.34, 0.42, 0.37, -0.09, 0.096, [0.39, 0.28, 0.21], [15, 42, 68]),
        ("Middle", -0.11, 0.46, 0.39, -0.01, 0.100, [0.43, 0.31, 0.23], [13, 40, 66]),
        ("Ring",    0.12, 0.44, 0.37,  0.07, 0.094, [0.40, 0.29, 0.21], [17, 45, 72]),
        ("Pinky",   0.33, 0.37, 0.34,  0.15, 0.080, [0.31, 0.23, 0.18], [21, 50, 76]),
    ]

    finger_geo_data = []
    for fname, bx, by, bz, splay, brad, lens, angs in finger_defs:
        p_in = Vector((bx * 0.92, by - 0.11, bz + 0.01))
        p_mcp = Vector((bx, by, bz))
        a0, a1, a2 = map(math.radians, angs)
        p_pip = p_mcp + Vector((splay * lens[0] * 0.45, math.cos(a0) * lens[0], -math.sin(a0) * lens[0]))
        p_dip = p_pip + Vector((splay * lens[1] * 0.22, math.cos(a1) * lens[1], -math.sin(a1) * lens[1]))
        p_tip = p_dip + Vector((splay * lens[2] * 0.18, math.cos(a2) * lens[2], -math.sin(a2) * lens[2]))

        b_prox = ebones.new(f"Finger_{fname}_Pivot")
        b_prox.parent = b_wrist
        b_prox.head = p_mcp
        b_prox.tail = p_pip

        b_mid = ebones.new(f"Finger_{fname}_MidPivot")
        b_mid.parent = b_prox
        b_mid.head = p_pip
        b_mid.tail = p_tip

        finger_geo_data.append((fname, [p_in, p_mcp, p_pip, p_dip, p_tip], brad))

    # Opposable Thumb bones
    p_t_in = Vector((-0.26, -0.10, 0.34))
    p_t_cmc = Vector((-0.42, 0.02, 0.30))
    p_t_mcp = Vector((-0.59, 0.19, 0.17))
    p_t_ip = Vector((-0.72, 0.35, 0.04))
    p_t_tip = Vector((-0.74, 0.54, -0.14))

    b_tprox = ebones.new("Thumb_Pivot")
    b_tprox.parent = b_wrist
    b_tprox.head = p_t_cmc
    b_tprox.tail = p_t_ip

    b_tdist = ebones.new("Thumb_DistalPivot")
    b_tdist.parent = b_tprox
    b_tdist.head = p_t_ip
    b_tdist.tail = p_t_tip

    bpy.ops.object.mode_set(mode="OBJECT")

    # Helper to assign bone vertex weights smoothly
    def set_single_weight(obj, bone_name):
        vg = obj.vertex_groups.new(name=bone_name)
        vg.add(range(len(obj.data.vertices)), 1.0, "REPLACE")

    # Parent & skin sleeve to ArmRoot
    set_single_weight(sleeve_mesh, "ArmRoot")
    sleeve_mesh.parent = arm_obj
    mod_sl = sleeve_mesh.modifiers.new("Armature", "ARMATURE")
    mod_sl.object = arm_obj

    # Sculpted Forearm + Wrist + Palm
    n_ring = 36
    palm_stations = [
        (-1.32, 0.60, 0.04, 0.33, 0.29, 0.00, 0.00, 0.00, 0.00),
        (-1.02, 0.53, 0.01, 0.31, 0.25, 0.00, 0.00, 0.00, 0.00),
        (-0.75, 0.47, 0.00, 0.28, 0.21, 0.00, 0.00, 0.00, 0.00),
        (-0.52, 0.42, 0.01, 0.27, 0.18, 0.00, 0.00, 0.00, 0.00),
        (-0.32, 0.39, -0.02, 0.34, 0.18, 0.03, 0.08, 0.06, 0.00),
        (-0.10, 0.38, -0.04, 0.43, 0.19, 0.06, 0.13, 0.07, 0.03),
        (0.14, 0.38, -0.02, 0.47, 0.17, 0.08, 0.07, 0.06, 0.055),
        (0.35, 0.38, 0.00, 0.48, 0.16, 0.04, 0.01, 0.02, 0.085),
        (0.46, 0.36, 0.00, 0.44, 0.12, 0.01, 0.00, 0.00, 0.055),
        (0.52, 0.34, 0.00, 0.36, 0.07, 0.00, 0.00, 0.00, 0.02),
    ]
    palm_rings = []
    for y, zc, xoff, rx, rz, hollow, thenar, hypo, kridge in palm_stations:
        ring = []
        for i in range(n_ring):
            ang = 2.0 * math.pi * i / n_ring
            ca, sa = math.cos(ang), math.sin(ang)
            x = xoff + ca * rx
            z = zc + sa * rz
            if sa > 0.0:
                tendon = math.cos(ca * math.pi * 3.6) * 0.5 + 0.5
                z += kridge * sa * (0.30 + 0.70 * tendon) * 0.52
                z += (1.0 - ca * ca) * 0.035 * sa
                if -0.62 < y < -0.42 and ca > 0.45:
                    z += 0.032 * (ca - 0.45) * sa
            else:
                center_mask = max(0.0, 1.0 - (ca * 1.45) ** 2)
                z += hollow * center_mask * (-sa)
                if ca < -0.08:
                    t_mask = max(0.0, math.sin(min(1.0, (-ca - 0.08) / 0.88) * math.pi))
                    z -= thenar * t_mask * (-sa)
                    x -= thenar * 0.38 * t_mask
                if ca > 0.22:
                    h_mask = max(0.0, math.sin(min(1.0, (ca - 0.22) / 0.74) * math.pi))
                    z -= hypo * h_mask * (-sa)
            ring.append(Vector((x, y, z)))
        palm_rings.append(ring)

    palm_obj = build_lofted_tube("ChefPalm", palm_rings, cap_start=True, cap_end=True)
    add_subsurf(palm_obj, levels=1)
    apply_uv_and_vcol(palm_obj, uv_scale=1.3, color_fn=make_skin_vcol(Vector((0, 0, 0))))
    palm_obj.data.materials.append(mat_skin)

    # Smooth forearm -> wrist blend across y in [-0.72, -0.38]
    vg_arm = palm_obj.vertex_groups.new(name="ArmRoot")
    vg_wr = palm_obj.vertex_groups.new(name="WristPivot")
    for v in palm_obj.data.vertices:
        t = max(0.0, min(1.0, (v.co.y - (-0.72)) / 0.34))
        w_wr = t * t * (3.0 - 2.0 * t)
        if w_wr > 1e-4:
            vg_wr.add([v.index], w_wr, "REPLACE")
        if 1.0 - w_wr > 1e-4:
            vg_arm.add([v.index], 1.0 - w_wr, "REPLACE")

    hand_skin_parts = [palm_obj]

    # Build 4 CONTINUOUS seamless fingers (zero PIP split!) + curved fingernails
    for fname, pts, brad in finger_geo_data:
        p_in, p_mcp, p_pip, p_dip, p_tip = pts
        rads = [brad * 1.14, brad * 1.04, brad * 0.90, brad * 0.78, brad * 0.67]
        f_obj = build_anatomical_tube(
            f"Finger_{fname}",
            pts,
            rads,
            n_seg=20,
            dorsal_flat=0.88,
            dome_start=False,
            dome_end=True,
            knuckle_boost=0.085,
        )
        apply_uv_and_vcol(f_obj, uv_scale=1.6, color_fn=make_skin_vcol(Vector((0, 0, 0))))
        f_obj.data.materials.append(mat_skin)

        # Smooth cosine skinning weights: WristPivot -> Finger_Prox -> Finger_Mid
        vg_w = f_obj.vertex_groups.new(name="WristPivot")
        vg_p = f_obj.vertex_groups.new(name=f"Finger_{fname}_Pivot")
        vg_m = f_obj.vertex_groups.new(name=f"Finger_{fname}_MidPivot")
        dir_prox = (p_pip - p_mcp).normalized()
        len_prox = (p_pip - p_mcp).length
        for v in f_obj.data.vertices:
            proj = (v.co - p_mcp).dot(dir_prox)
            # Blend Wrist -> Prox around MCP (-0.06..+0.06)
            t_mcp = max(0.0, min(1.0, (proj + 0.06) / 0.12))
            w_after_mcp = t_mcp * t_mcp * (3.0 - 2.0 * t_mcp)
            # Blend Prox -> Mid around PIP (len_prox - 0.08 .. len_prox + 0.08)
            t_pip = max(0.0, min(1.0, (proj - (len_prox - 0.08)) / 0.16))
            w_mid = t_pip * t_pip * (3.0 - 2.0 * t_pip)

            w_wrist = 1.0 - w_after_mcp
            w_prox = w_after_mcp * (1.0 - w_mid)
            w_m = w_after_mcp * w_mid
            if w_wrist > 1e-4:
                vg_w.add([v.index], w_wrist, "REPLACE")
            if w_prox > 1e-4:
                vg_p.add([v.index], w_prox, "REPLACE")
            if w_m > 1e-4:
                vg_m.add([v.index], w_m, "REPLACE")
        hand_skin_parts.append(f_obj)

        # Curved fingernail weighted 100% to MidPivot
        nail_obj = build_fingernail(f"Nail_{fname}", p_dip, p_tip, rads[-1])

        def nail_vcol(co, n, zmin, zmax, _dip=p_dip, _tip=p_tip):
            d = (co - _dip).dot((_tip - _dip).normalized()) / max((_tip - _dip).length, 1e-4)
            t = max(0.0, min(1.0, (d - 0.45) / 0.55))
            return (0.93 + 0.05 * t, 0.77 + 0.16 * t, 0.74 + 0.16 * t)

        apply_uv_and_vcol(nail_obj, uv_scale=2.0, color_fn=nail_vcol)
        nail_obj.data.materials.append(mat_nail)
        set_single_weight(nail_obj, f"Finger_{fname}_MidPivot")
        hand_skin_parts.append(nail_obj)

    # Continuous seamless Opposable Thumb + Thumbnail
    thumb_pts = [p_t_in, p_t_cmc, p_t_mcp, p_t_ip, p_t_tip]
    thumb_rads = [0.180, 0.146, 0.120, 0.102, 0.086]
    thumb_obj = build_anatomical_tube(
        "Thumb",
        thumb_pts,
        thumb_rads,
        n_seg=20,
        dorsal_flat=0.86,
        dome_start=False,
        dome_end=True,
        knuckle_boost=0.08,
    )
    apply_uv_and_vcol(thumb_obj, uv_scale=1.6, color_fn=make_skin_vcol(Vector((0, 0, 0))))
    thumb_obj.data.materials.append(mat_skin)

    vg_tw = thumb_obj.vertex_groups.new(name="WristPivot")
    vg_tp = thumb_obj.vertex_groups.new(name="Thumb_Pivot")
    vg_td = thumb_obj.vertex_groups.new(name="Thumb_DistalPivot")
    t_dir = (p_t_ip - p_t_cmc).normalized()
    t_len = (p_t_ip - p_t_cmc).length
    for v in thumb_obj.data.vertices:
        proj = (v.co - p_t_cmc).dot(t_dir)
        t_c = max(0.0, min(1.0, (proj + 0.07) / 0.14))
        w_after = t_c * t_c * (3.0 - 2.0 * t_c)
        t_i = max(0.0, min(1.0, (proj - (t_len - 0.08)) / 0.16))
        w_d = t_i * t_i * (3.0 - 2.0 * t_i)
        if 1.0 - w_after > 1e-4:
            vg_tw.add([v.index], 1.0 - w_after, "REPLACE")
        if w_after * (1.0 - w_d) > 1e-4:
            vg_tp.add([v.index], w_after * (1.0 - w_d), "REPLACE")
        if w_after * w_d > 1e-4:
            vg_td.add([v.index], w_after * w_d, "REPLACE")
    hand_skin_parts.append(thumb_obj)

    tnail = build_fingernail("Nail_Thumb", p_t_ip, p_t_tip, 0.086)
    apply_uv_and_vcol(tnail, base_rgb=(0.95, 0.85, 0.81), ao_strength=0.06, uv_scale=2.0)
    tnail.data.materials.append(mat_nail)
    set_single_weight(tnail, "Thumb_DistalPivot")
    hand_skin_parts.append(tnail)

    # Join all hand skin & nail meshes into one seamless skinned mesh
    hand_mesh = join_objects(hand_skin_parts, "ChefHandMesh")
    hand_mesh.parent = arm_obj
    mod_h = hand_mesh.modifiers.new("Armature", "ARMATURE")
    mod_h.object = arm_obj

    # Ground min_z = 0
    bpy.context.view_layer.update()
    min_z = float("inf")
    for obj in (sleeve_mesh, hand_mesh):
        for v in obj.data.vertices:
            w = obj.matrix_world @ v.co
            if w.z < min_z:
                min_z = w.z
    if math.isfinite(min_z) and abs(min_z) > 1e-5:
        arm_obj.location.z -= min_z

    export_glb(os.path.join(OUT_DIR, "chef_hand.glb"))


# =========================================================================
# 2. UPGRADED REALISTIC ARTICULATED CHEF BUST (chef_bust.glb)
# =========================================================================
def build_chef_bust():
    reset_scene()

    mat_coat = make_pbr_material(
        "ChefCoatMat",
        (0.97, 0.96, 0.93, 1.0),
        metallic=0.0,
        roughness=0.76,
        use_vcol=True,
        albedo_path=TEX["fabric_albedo"],
        normal_path=TEX["fabric_normal"],
        normal_strength=0.65,
        roughness_path=TEX["fabric_rough"],
        rough_min=0.70,
        rough_max=0.90,
        mix_vcol_with_image=True,
    )
    mat_apron = make_pbr_material(
        "ChefApronMat",
        (0.14, 0.16, 0.21, 1.0),
        metallic=0.0,
        roughness=0.84,
        use_vcol=True,
        albedo_path=TEX["fabric_albedo"],
        normal_path=TEX["fabric_normal"],
        normal_strength=0.75,
        roughness_path=TEX["fabric_rough"],
        rough_min=0.78,
        rough_max=0.95,
        mix_vcol_with_image=True,
    )
    mat_trim = make_pbr_material(
        "ChefTrimMat",
        (0.11, 0.14, 0.20, 1.0),
        metallic=0.0,
        roughness=0.74,
        use_vcol=True,
    )
    mat_face = make_pbr_material(
        "ChefFaceMat",
        (1.0, 1.0, 1.0, 1.0),
        metallic=0.0,
        roughness=0.46,
        use_vcol=True,
        albedo_path=TEX["face_albedo"],
        normal_path=TEX["face_normal"],
        normal_strength=0.55,
        roughness_path=TEX["face_rough"],
        rough_min=0.36,
        rough_max=0.58,
        mix_vcol_with_image=True,
        coat_weight=0.06,
        coat_roughness=0.32,
    )
    mat_skin = make_pbr_material(
        "ChefBustSkinMat",
        (0.95, 0.83, 0.75, 1.0),
        metallic=0.0,
        roughness=0.50,
        use_vcol=True,
        albedo_path=TEX["skin_albedo"],
        normal_path=TEX["skin_normal"],
        normal_strength=0.50,
        roughness_path=TEX["skin_rough"],
        rough_min=0.42,
        rough_max=0.62,
        mix_vcol_with_image=True,
    )
    mat_hair = make_pbr_material(
        "ChefHairMat",
        (0.12, 0.11, 0.11, 1.0),
        metallic=0.0,
        roughness=0.58,
        use_vcol=True,
    )
    mat_btn = make_pbr_material(
        "ChefButtonMat",
        (0.10, 0.10, 0.11, 1.0),
        metallic=0.14,
        roughness=0.30,
        use_vcol=True,
    )
    mat_steel = make_pbr_material(
        "ChefPocketSteel",
        (0.82, 0.84, 0.87, 1.0),
        metallic=0.90,
        roughness=0.24,
        use_vcol=True,
    )

    # Note: Chef faces -Y in Blender -> +Z (toward the player camera) in Three.js!

    # ---- A. Tailored Double-Breasted Torso + Apron + Neckerchief + Buttons ----
    torso_parts = []
    torso_stations = [
        # (z, rx, ry, y_off, chest_sculpt, fold_amp)
        (0.00, 0.62, 0.42, 0.00, 0.00, 0.015),  # apron hem
        (0.45, 0.64, 0.44, -0.01, 0.00, 0.016), # hip
        (0.88, 0.61, 0.41, -0.02, 0.00, 0.014), # waist
        (1.18, 0.69, 0.45, -0.03, 0.035, 0.016),# lower ribs
        (1.52, 0.80, 0.50, -0.04, 0.080, 0.014),# broad chest / pectorals
        (1.86, 0.89, 0.47, -0.02, 0.055, 0.012),# athletic tailored shoulders
        (2.08, 0.78, 0.40, 0.01, 0.020, 0.010), # natural trapezius slope
        (2.22, 0.46, 0.30, 0.02, 0.00, 0.006),  # collar base
        (2.30, 0.29, 0.26, 0.02, 0.00, 0.004),  # neck opening
    ]
    n_t = 40
    coat_rings = []
    for z, rx, ry, yoff, chest, fold in torso_stations:
        ring = []
        for i in range(n_t):
            ang = 2.0 * math.pi * i / n_t
            ca, sa = math.cos(ang), math.sin(ang)
            wrinkle = math.sin(ang * 7.0 + z * 2.8) * fold + math.cos(ang * 4.0 - z * 1.9) * fold * 0.5
            x = ca * (rx + wrinkle)
            y = yoff + sa * (ry + wrinkle)
            if sa < -0.15:
                pec = math.exp(-((abs(ca) - 0.38) * 3.4) ** 2)
                y -= chest * (-sa) * (0.42 + 0.58 * pec)
            ring.append(Vector((x, y, z)))
        coat_rings.append(ring)

    torso_obj = build_lofted_tube("ChefTorsoCore", coat_rings, cap_start=True, cap_end=True)
    add_subsurf(torso_obj, levels=1)

    def coat_vcol(co, n, zmin, zmax):
        t = (co.z - zmin) / max(zmax - zmin, 1e-4)
        ao = 0.80 + 0.20 * t
        # Subtle shadow under chin/collar & along waist
        if 0.82 < co.z < 1.05:
            ao *= 0.90
        return (0.98 * ao, 0.97 * ao, 0.94 * ao)

    apply_uv_and_vcol(torso_obj, uv_scale=0.85, color_fn=coat_vcol)
    torso_obj.data.materials.append(mat_coat)
    torso_parts.append(torso_obj)

    # Dark Kitchen Apron (Maekake) + Waist Sash (clean clearance over torso)
    apron_stations = [
        (0.00, 0.68, 0.48, 0.016),
        (0.32, 0.69, 0.49, 0.018),
        (0.66, 0.69, 0.49, 0.015),
        (0.92, 0.67, 0.47, 0.008),
        (1.02, 0.695, 0.485, 0.003), # thick waist sash
        (1.12, 0.67, 0.46, 0.003),
    ]
    apron_rings = []
    for z, rx, ry, fold in apron_stations:
        ring = []
        for i in range(n_t):
            ang = 2.0 * math.pi * i / n_t
            ca, sa = math.cos(ang), math.sin(ang)
            pleat = (math.sin(ang * 12.0) * fold + math.cos(ang * 5.0) * fold * 0.4) if z < 0.90 else 0.0
            ring.append(Vector((ca * (rx + pleat), -0.02 + sa * (ry + pleat), z)))
        apron_rings.append(ring)
    apron_obj = build_lofted_tube("ChefApron", apron_rings, cap_start=True, cap_end=True)
    apply_uv_and_vcol(apron_obj, base_rgb=(0.16, 0.18, 0.23), ao_strength=0.28, uv_scale=1.0)
    apron_obj.data.materials.append(mat_apron)
    torso_parts.append(apron_obj)

    # Mandarin Collar + Dark Trim + Knotted Neckerchief
    collar_rings = []
    for z, r_off in ((2.22, 0.29), (2.34, 0.27), (2.44, 0.265)):
        ring = []
        for i in range(28):
            ang = 2.0 * math.pi * i / 28
            ring.append(Vector((math.cos(ang) * r_off, 0.01 + math.sin(ang) * (r_off * 0.94), z)))
        collar_rings.append(ring)
    collar = build_lofted_tube("ChefCollar", collar_rings, cap_start=False, cap_end=True)
    apply_uv_and_vcol(collar, base_rgb=(0.98, 0.97, 0.94), ao_strength=0.14, uv_scale=1.2)
    collar.data.materials.append(mat_coat)
    torso_parts.append(collar)

    # Neckerchief ring + crisp front knot & draped ends
    bpy.ops.mesh.primitive_torus_add(major_radius=0.272, minor_radius=0.032, location=(0, 0.01, 2.41))
    ctrim = bpy.context.active_object
    set_smooth(ctrim)
    apply_uv_and_vcol(ctrim, base_rgb=(0.12, 0.15, 0.22), ao_strength=0.14)
    ctrim.data.materials.append(mat_trim)
    torso_parts.append(ctrim)

    knot_pts = [Vector((0, -0.255, 2.38)), Vector((-0.05, -0.34, 2.24)), Vector((-0.08, -0.39, 2.08))]
    k1 = build_anatomical_tube("ScarfEndL", knot_pts, [0.042, 0.048, 0.022], n_seg=10, dorsal_flat=0.6)
    apply_uv_and_vcol(k1, base_rgb=(0.12, 0.15, 0.22), ao_strength=0.14)
    k1.data.materials.append(mat_trim)
    torso_parts.append(k1)

    knot_pts_r = [Vector((0, -0.255, 2.38)), Vector((0.05, -0.34, 2.25)), Vector((0.07, -0.38, 2.11))]
    k2 = build_anatomical_tube("ScarfEndR", knot_pts_r, [0.040, 0.044, 0.020], n_seg=10, dorsal_flat=0.6)
    apply_uv_and_vcol(k2, base_rgb=(0.12, 0.15, 0.22), ao_strength=0.14)
    k2.data.materials.append(mat_trim)
    torso_parts.append(k2)

    # Double-Breasted Front Placket Flap + Dark Piping Trim
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(-0.02, -0.49, 1.62))
    placket = bpy.context.active_object
    placket.scale = (0.48, 0.09, 0.98)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    add_subsurf(placket, levels=1)
    apply_uv_and_vcol(placket, base_rgb=(0.98, 0.97, 0.94), ao_strength=0.12, uv_scale=0.9)
    placket.data.materials.append(mat_coat)
    torso_parts.append(placket)

    # Piping strip down the placket edge
    pipe_pts = [
        Vector((0.21, -0.525, 1.14)),
        Vector((0.21, -0.560, 1.56)),
        Vector((0.20, -0.535, 1.98)),
        Vector((0.12, -0.420, 2.22)),
    ]
    piping = build_anatomical_tube("PlacketPiping", pipe_pts, [0.016, 0.016, 0.016, 0.014], n_seg=8, dorsal_flat=0.8)
    apply_uv_and_vcol(piping, base_rgb=(0.11, 0.14, 0.20), ao_strength=0.10)
    piping.data.materials.append(mat_trim)
    torso_parts.append(piping)

    # Two neat columns of 5 dark double-breasted chef buttons
    for sx in (-1.0, 1.0):
        for row in range(5):
            bz = 1.18 + row * 0.205
            bx = sx * 0.185 - 0.015
            # Follow chest curvature
            by = -0.535 - math.sin((row / 4.0) * math.pi) * 0.032
            bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=0.030, depth=0.022, location=(bx, by, bz))
            btn = bpy.context.active_object
            btn.rotation_euler = (math.radians(90), 0, 0)
            bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
            set_smooth(btn)
            apply_uv_and_vcol(btn, base_rgb=(0.11, 0.11, 0.12), ao_strength=0.08)
            btn.data.materials.append(mat_btn)
            torso_parts.append(btn)

    # Left-chest pocket + stainless probe thermometer
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.42, -0.475, 1.72))
    pocket = bpy.context.active_object
    pocket.scale = (0.20, 0.045, 0.22)
    pocket.rotation_euler = (0, 0, math.radians(-18))
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    add_subsurf(pocket, levels=1)
    apply_uv_and_vcol(pocket, base_rgb=(0.96, 0.95, 0.92), ao_strength=0.14)
    pocket.data.materials.append(mat_coat)
    torso_parts.append(pocket)

    bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.014, depth=0.22, location=(0.40, -0.49, 1.84))
    therm = bpy.context.active_object
    therm.rotation_euler = (math.radians(6), math.radians(-8), 0)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    set_smooth(therm)
    apply_uv_and_vcol(therm, base_rgb=(0.85, 0.87, 0.90), ao_strength=0.08)
    therm.data.materials.append(mat_steel)
    torso_parts.append(therm)

    torso_mesh = join_objects(torso_parts, "ChefTorso")

    # ---- B. Articulated Head Pivot (at neck base) with Photorealistic UV-Projected Sculpted Head ----
    head_pivot_world = Vector((0.0, 0.01, 2.28))
    head_parts = []

    # Sculpted Neck (in head-local coords, z=0 at collar)
    neck_rings = []
    for z, rx, ry, yoff in (
        (-0.04, 0.24, 0.22, 0.01),
        (0.08, 0.21, 0.20, 0.00),
        (0.20, 0.205, 0.195, -0.01),
        (0.32, 0.22, 0.21, -0.02),
    ):
        ring = []
        for i in range(24):
            ang = 2.0 * math.pi * i / 24
            ca, sa = math.cos(ang), math.sin(ang)
            # Subtle sternocleidomastoid V-ridge on front sides
            scm = 0.012 * math.exp(-((abs(ca) - 0.55) * 4.5) ** 2) * max(0.0, -sa)
            ring.append(Vector((ca * (rx + scm), yoff + sa * (ry + scm), z)))
        neck_rings.append(ring)
    neck_obj = build_lofted_tube("ChefNeck", neck_rings, cap_start=True, cap_end=True)
    apply_uv_and_vcol(neck_obj, base_rgb=(0.90, 0.78, 0.70), ao_strength=0.22, uv_scale=1.6)
    neck_obj.data.materials.append(mat_skin)
    head_parts.append(neck_obj)

    # High-Resolution Sculpted Realistic Human Head (facing -Y!)
    # Local z relative to head_pivot_world (2.28):
    # Chin bottom = 0.20, Mouth = 0.365, Nose tip = 0.475, Eyes = 0.605, Brows = 0.655, Hairline = 0.85, Crown = 1.04
    z_chin = 0.20
    z_hair = 0.85
    head_stations = [
        # (z, rx, ry, y_off, chin_p, jaw_sq, cheek_p, mouth_p, nose_p, orb_dip, brow_p)
        (0.20, 0.10, 0.12, -0.15, 0.045, 0.00, 0.00, 0.00, 0.00, 0.00, 0.00), # chin bottom
        (0.25, 0.19, 0.22, -0.11, 0.040, 0.03, 0.00, 0.00, 0.00, 0.00, 0.00), # chin pad
        (0.31, 0.26, 0.28, -0.07, 0.015, 0.055, 0.00, 0.015, 0.00, 0.00, 0.00),# lower jaw / labiomental fold
        (0.365, 0.295, 0.31, -0.05, 0.00, 0.050, 0.015, 0.032, 0.00, 0.00, 0.00),# lips / mouth mound
        (0.415, 0.315, 0.325, -0.04, 0.00, 0.030, 0.035, 0.022, 0.015, 0.00, 0.00),# upper lip / mustache
        (0.465, 0.330, 0.340, -0.035, 0.00, 0.010, 0.050, 0.00, 0.085, 0.00, 0.00),# nose tip & nostrils
        (0.515, 0.340, 0.350, -0.030, 0.00, 0.00, 0.055, 0.00, 0.068, 0.010, 0.00),# mid nose & cheekbones
        (0.565, 0.342, 0.358, -0.025, 0.00, 0.00, 0.025, 0.00, 0.045, 0.038, 0.00),# lower orbital / nose bridge
        (0.605, 0.345, 0.365, -0.025, 0.00, 0.00, 0.00, 0.00, 0.032, 0.048, 0.00),# eye sockets center
        (0.655, 0.352, 0.372, -0.025, 0.00, 0.00, 0.00, 0.00, 0.015, 0.00, 0.040),# furrowed brow ridge
        (0.720, 0.355, 0.378, -0.015, 0.00, 0.00, 0.00, 0.00, 0.00, 0.00, 0.015),# lower forehead
        (0.800, 0.352, 0.375, -0.005, 0.00, 0.00, 0.00, 0.00, 0.00, 0.00, 0.00), # upper forehead
        (0.880, 0.340, 0.362, 0.010, 0.00, 0.00, 0.00, 0.00, 0.00, 0.00, 0.00),  # cranium under hat
        (0.965, 0.295, 0.315, 0.020, 0.00, 0.00, 0.00, 0.00, 0.00, 0.00, 0.00),  # upper cranium
        (1.030, 0.195, 0.210, 0.025, 0.00, 0.00, 0.00, 0.00, 0.00, 0.00, 0.00),  # crown
    ]
    n_h = 48
    head_rings = []
    for z, rx, ry, yoff, chin_p, jaw_sq, cheek_p, mouth_p, nose_p, orb_dip, brow_p in head_stations:
        ring = []
        for i in range(n_h):
            ang = 2.0 * math.pi * i / n_h
            ca, sa = math.cos(ang), math.sin(ang)
            x = ca * rx
            y = yoff + sa * ry
            if sa < 0.0:
                front_f = -sa
                # Chin forward projection
                y -= chin_p * (front_f ** 2.2)
                # Square masculine jaw corners around |ca| ~ 0.65
                jaw_mask = math.exp(-((abs(ca) - 0.64) * 3.8) ** 2)
                x += math.copysign(jaw_sq * jaw_mask * 0.45, ca)
                y -= jaw_sq * jaw_mask * 0.32
                # Zygomatic cheekbones around |ca| ~ 0.54
                chk_mask = math.exp(-((abs(ca) - 0.54) * 3.8) ** 2)
                x += math.copysign(cheek_p * chk_mask * 0.42, ca)
                y -= cheek_p * chk_mask * 0.42
                # Mouth barrel curvature
                mouth_mask = math.exp(-((ca * 2.8) ** 2))
                y -= mouth_p * mouth_mask * front_f
                # Sculpted 3D Nose right out of face mesh (center ridge + subtle nostril flare)
                nose_mask = math.exp(-((ca * 6.2) ** 2))
                y -= nose_p * nose_mask * (front_f ** 1.5)
                # Recessed orbital eye sockets around |ca| ~ 0.34
                eye_mask = math.exp(-((abs(ca) - 0.34) * 5.6) ** 2)
                y += orb_dip * eye_mask * front_f
                # Prominent brow ridge
                brow_mask = math.exp(-((abs(ca) - 0.28) * 3.0) ** 2)
                y -= brow_p * brow_mask * front_f
            ring.append(Vector((x, y, z)))
        head_rings.append(ring)

    head_obj = build_lofted_tube("ChefHeadSculpt", head_rings, cap_start=True, cap_end=True)
    add_subsurf(head_obj, levels=1)

    # Precise orthographic front UV projection onto chef_face_albedo.jpg!
    # Measured from chef_face_albedo.jpg:
    # - Face width x in [-0.345, +0.345] -> u in [0.185, 0.815] (scale_u = 0.913)
    # - Chin (z=0.20) -> v=0.12, Hairline (z=0.85) -> v=0.96
    def face_uv_fn(co, n):
        if co.y < 0.04:
            u = 0.5 + co.x * 0.92
            v = 0.12 + (co.z - z_chin) / (z_hair - z_chin) * (0.96 - 0.12)
            u = max(0.06, min(0.94, u))
            v = max(0.02, min(0.98, v))
            return (u, v)
        else:
            # Back of head maps safely to uniform skin border (u=0.04, v=0.50) — covered by hair & toque
            return (0.04, 0.50)

    def face_vcol(co, n, zmin, zmax):
        # Keep face albedo clean & bright with only very gentle directional shading
        ao = 0.91 + 0.09 * max(0.0, min(1.0, (n.z + 1.0) * 0.5))
        return (ao, ao, ao)

    apply_uv_and_vcol(head_obj, color_fn=face_vcol, uv_fn=face_uv_fn)
    head_obj.data.materials.append(mat_face)
    head_parts.append(head_obj)

    # Sculpted Anatomical Ears (left & right)
    for sx in (-1.0, 1.0):
        bpy.ops.mesh.primitive_uv_sphere_add(segments=16, ring_count=12, radius=0.082, location=(sx * 0.348, -0.02, 0.555))
        ear = bpy.context.active_object
        ear.scale = (0.36, 0.68, 1.28)
        ear.rotation_euler = (math.radians(-8), 0, sx * math.radians(-16))
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        set_smooth(ear)
        apply_uv_and_vcol(ear, base_rgb=(0.90, 0.77, 0.69), ao_strength=0.18, uv_scale=2.0)
        ear.data.materials.append(mat_skin)
        head_parts.append(ear)

    # Short Salt-and-Pepper Hair Cap & Sideburns framing the temples/back under the toque
    hair_rings = []
    for z, rx, ry, yoff in (
        (0.48, 0.345, 0.355, 0.05),
        (0.62, 0.362, 0.378, 0.04),
        (0.76, 0.372, 0.390, 0.02),
        (0.88, 0.365, 0.382, 0.01),
    ):
        ring = []
        # Arc around back & sides of head (avoid covering forehead/face: ang from -20° to 200°)
        for i in range(28):
            ang = math.radians(-18) + (math.radians(216) * i / 27.0)
            ca, sa = math.cos(ang), math.sin(ang)
            ruffle = math.sin(ang * 14.0 + z * 8.0) * 0.008
            ring.append(Vector((ca * (rx + ruffle), yoff + sa * (ry + ruffle), z)))
        # Close back smoothly inside cranium so it's a solid shell
        for i in range(27, -1, -1):
            ang = math.radians(-18) + (math.radians(216) * i / 27.0)
            ca, sa = math.cos(ang), math.sin(ang)
            ring.append(Vector((ca * (rx - 0.04), yoff + sa * (ry - 0.04), z)))
        hair_rings.append(ring)
    hair_obj = build_lofted_tube("ChefHair", hair_rings, cap_start=True, cap_end=True)
    apply_uv_and_vcol(hair_obj, base_rgb=(0.15, 0.14, 0.14), ao_strength=0.18)
    hair_obj.data.materials.append(mat_hair)
    head_parts.append(hair_obj)

    # Authentic Tall Pleated Master Chef Toque Hat (20 crisp pleats + headband welt)
    toque_stations = [
        # (z, rx, ry, pleat_amp)
        (0.76, 0.365, 0.390, 0.000),  # headband bottom
        (0.89, 0.370, 0.395, 0.000),  # headband mid
        (1.00, 0.378, 0.402, 0.005),  # headband top seam
        (1.14, 0.460, 0.480, 0.030),  # billowing lower pleats
        (1.34, 0.525, 0.545, 0.042),  # widest pleated crown
        (1.54, 0.495, 0.515, 0.034),  # upper pleated crown
        (1.68, 0.380, 0.395, 0.018),  # crown top shoulder
        (1.75, 0.185, 0.195, 0.006),  # crown center
    ]
    n_tq = 60
    toque_rings = []
    for z, rx, ry, pamp in toque_stations:
        ring = []
        for i in range(n_tq):
            ang = 2.0 * math.pi * i / n_tq
            pleat = math.sin(ang * 20.0) * pamp
            poof = 1.0 + 0.035 * math.sin(ang * 3.0 + 0.7) if pamp > 0.01 else 1.0
            x = math.cos(ang) * (rx * poof + pleat)
            y = -0.01 + math.sin(ang) * (ry * poof + pleat)
            ring.append(Vector((x, y, z)))
        toque_rings.append(ring)

    toque_obj = build_lofted_tube("ChefToque", toque_rings, cap_start=True, cap_end=True)

    def toque_vcol(co, n, zmin, zmax):
        t = (co.z - zmin) / max(zmax - zmin, 1e-4)
        # Subtle pleat crevice darkening
        ang = math.atan2(co.y + 0.01, co.x)
        crevice = 0.94 + 0.06 * (math.sin(ang * 20.0) * 0.5 + 0.5) if t > 0.25 else 1.0
        ao = (0.85 + 0.15 * t) * crevice
        return (0.98 * ao, 0.98 * ao, 0.96 * ao)

    apply_uv_and_vcol(toque_obj, uv_scale=0.9, color_fn=toque_vcol)
    toque_obj.data.materials.append(mat_coat)
    head_parts.append(toque_obj)

    head_joined = join_objects(head_parts, "ChefHeadPivot")
    head_joined.location = head_pivot_world

    # ---- C. Articulated Left & Right Arms (Rolled 3/4 Chef Sleeves + Bare Muscular Forearms & Hands) ----
    arm_objs = []
    for side_name, sx in (("Left", -1.0), ("Right", 1.0)):
        shoulder_world = Vector((sx * 0.82, -0.02, 1.92))
        arm_parts = []

        # Upper arm + rolled 3/4 sleeve (in shoulder-local coords)
        fwd_reach = -0.58 if sx > 0 else -0.44  # Right arm slightly more poised forward
        sleeve_pts = [
            Vector((-sx * 0.16, 0.00, 0.04)),
            Vector((sx * 0.08, -0.02, -0.10)),
            Vector((sx * 0.16, -0.10, -0.48)),
            Vector((sx * 0.14, -0.22, -0.84)),
            Vector((sx * 0.04, fwd_reach * 0.65, -0.96)),
        ]
        sleeve_rads = [0.245, 0.235, 0.205, 0.195, 0.185]
        s_obj = build_anatomical_tube(f"ChefSleeve_{side_name}", sleeve_pts, sleeve_rads, n_seg=20, dorsal_flat=0.96, knuckle_boost=0.04)
        apply_uv_and_vcol(s_obj, uv_scale=0.9, color_fn=coat_vcol)
        s_obj.data.materials.append(mat_coat)
        arm_parts.append(s_obj)

        # Bare muscular forearm + resting hand emerging from rolled sleeve
        forearm_pts = [
            Vector((sx * 0.04, fwd_reach * 0.60, -0.96)),
            Vector((-sx * 0.06, fwd_reach * 1.15, -1.04)),
            Vector((-sx * 0.14, fwd_reach * 1.62, -1.08)),
            Vector((-sx * 0.18, fwd_reach * 1.88, -1.12)),
        ]
        forearm_rads = [0.155, 0.135, 0.115, 0.135]
        f_obj = build_anatomical_tube(f"ChefForearm_{side_name}", forearm_pts, forearm_rads, n_seg=18, dorsal_flat=0.88, knuckle_boost=0.05)
        apply_uv_and_vcol(f_obj, base_rgb=(0.94, 0.83, 0.75), ao_strength=0.18, uv_scale=1.4)
        f_obj.data.materials.append(mat_skin)
        arm_parts.append(f_obj)

        arm_joined = join_objects(arm_parts, f"ChefArm{side_name}Pivot")
        arm_joined.location = shoulder_world
        arm_objs.append(arm_joined)

    # ---- D. Parent under ChefBustRoot & ground min_z = 0 ----
    root = bpy.data.objects.new("ChefBustRoot", None)
    bpy.context.collection.objects.link(root)
    torso_mesh.parent = root
    head_joined.parent = root
    for a in arm_objs:
        a.parent = root

    bpy.context.view_layer.update()
    min_z = float("inf")
    for obj in bpy.data.objects:
        if obj.type == "MESH":
            for v in obj.data.vertices:
                w = obj.matrix_world @ v.co
                if w.z < min_z:
                    min_z = w.z
    if math.isfinite(min_z) and abs(min_z) > 1e-5:
        root.location.z -= min_z

    export_glb(os.path.join(OUT_DIR, "chef_bust.glb"))


if __name__ == "__main__":
    build_chef_hand()
    build_chef_bust()
    print("Human models rebuilt successfully!")
