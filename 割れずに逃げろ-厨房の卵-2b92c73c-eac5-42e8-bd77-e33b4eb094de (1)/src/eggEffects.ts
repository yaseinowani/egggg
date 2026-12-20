import * as THREE from 'three';
import type { DeathCause } from './types.js';

interface ShellShard {
  mesh: THREE.Mesh;
  vx: number;
  vy: number;
  vz: number;
  rx: number;
  ry: number;
  rz: number;
  restY: number;
  bounces: number;
  active: boolean;
}

interface SplashDroplet {
  mesh: THREE.Mesh;
  vx: number;
  vy: number;
  vz: number;
  baseScale: number;
  splatted: boolean;
  active: boolean;
}

interface AlbumenLobe {
  mesh: THREE.Mesh;
  offsetX: number;
  offsetZ: number;
  targetScaleX: number;
  targetScaleZ: number;
  delay: number;
}

interface DashPuff {
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  life: number;
  maxLife: number;
}

interface DashAfterimage {
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  life: number;
  maxLife: number;
}

interface NearMissSpark {
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  maxLife: number;
}

interface SweatDrop {
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  maxLife: number;
}

interface SteamPuffData {
  baseX: number;
  phase: number;
  speed: number;
  zOffset: number;
}

export class EggEffects {
  public readonly group = new THREE.Group();

  private readonly shards: ShellShard[] = [];
  private readonly droplets: SplashDroplet[] = [];
  private readonly albumenLobes: AlbumenLobe[] = [];
  private readonly yolkMesh: THREE.Mesh;
  private readonly yolkHighlight: THREE.Mesh;
  private readonly splashCrown: THREE.Mesh;
  private readonly splashCrownMat: THREE.MeshStandardMaterial;
  private readonly crackRingInner: THREE.Mesh;
  private readonly crackRingInnerMat: THREE.MeshBasicMaterial;
  private readonly crackRingOuter: THREE.Mesh;
  private readonly crackRingOuterMat: THREE.MeshBasicMaterial;
  private readonly crackSlashPlane: THREE.Mesh;
  private readonly crackSlashMat: THREE.MeshBasicMaterial;
  private readonly dashPuffs: DashPuff[] = [];
  private readonly afterimages: DashAfterimage[] = [];
  private readonly sparks: NearMissSpark[] = [];
  private readonly sweatDrops: SweatDrop[] = [];
  private readonly steamPuffs: SteamPuffData[] = [];
  private readonly steamInstanced: THREE.InstancedMesh;
  private readonly tmpMat4 = new THREE.Matrix4();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();

  private readonly shockRing: THREE.Mesh;
  private readonly shockRingMat: THREE.MeshBasicMaterial;
  private shockLife = 0;
  private readonly shockMaxLife = 0.38;

  private readonly eggAura: THREE.Mesh;
  private readonly eggAuraMat: THREE.MeshBasicMaterial;
  private readonly eggShellGlow: THREE.Mesh;
  private readonly eggShellGlowMat: THREE.MeshBasicMaterial;
  private readonly eggShadow: THREE.Mesh;
  private readonly eggShadowMat: THREE.MeshBasicMaterial;

  private splatTimer = 0;
  private splatActive = false;
  private yolkLanded = false;
  private yolkLandTimer = 0;
  private yolkVx = 0;
  private yolkVy = 0;
  private yolkVz = 0;
  private yolkBaseX = 0;
  private yolkBaseZ = 0;
  private dashCursor = 0;
  private afterimageCursor = 0;
  private sweatCursor = 0;
  private sweatCooldown = 0;

  constructor(scene: THREE.Scene) {
    // 1. Pre-pooled eggshell shards (2 hero splitting halves + 42 varied curved caps, wedges, and crisp chips)
    const heroHalfGeo = new THREE.SphereGeometry(0.31, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.54);
    heroHalfGeo.scale(0.95, 1.24, 0.95);
    const largeShardGeo = new THREE.SphereGeometry(0.24, 7, 5, 0, Math.PI * 0.85, 0.25, Math.PI * 0.62);
    const medShardGeo = new THREE.SphereGeometry(0.17, 5, 4, 0, Math.PI * 0.58, 0.35, Math.PI * 0.52);
    const chipGeo = new THREE.TetrahedronGeometry(0.085, 0);
    chipGeo.scale(1.25, 0.32, 1.0);

    const shardMat = new THREE.MeshStandardMaterial({
      color: 0xfbf4e6,
      roughness: 0.30,
      metalness: 0.0,
      side: THREE.DoubleSide,
    });
    const innerShardMat = new THREE.MeshStandardMaterial({
      color: 0xfffaf0,
      roughness: 0.24,
      metalness: 0.02,
      side: THREE.DoubleSide,
    });

    for (let i = 0; i < 30; i++) {
      const geo = i < 2 ? heroHalfGeo : i < 8 ? largeShardGeo : i < 20 ? medShardGeo : chipGeo;
      const mat = i < 2 ? innerShardMat : i % 3 === 0 ? innerShardMat : shardMat;
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = i < 8;
      mesh.visible = false;
      this.group.add(mesh);
      this.shards.push({
        mesh,
        vx: 0,
        vy: 0,
        vz: 0,
        rx: 0,
        ry: 0,
        rz: 0,
        restY: i < 2 ? 0.14 : i < 8 ? 0.065 : i < 20 ? 0.045 : 0.028,
        bounces: 0,
        active: false,
      });
    }

    // 2. Glossy 3D golden egg yolk dome + specular highlight + multi-lobe albumen puddle
    const yolkGeo = new THREE.SphereGeometry(0.28, 18, 14);
    const yolkMat = new THREE.MeshStandardMaterial({
      color: 0xffa412,
      emissive: 0x7c3400,
      emissiveIntensity: 0.28,
      roughness: 0.06,
      metalness: 0.08,
    });
    this.yolkMesh = new THREE.Mesh(yolkGeo, yolkMat);
    this.yolkMesh.castShadow = true;
    this.yolkMesh.visible = false;
    this.group.add(this.yolkMesh);

    const highlightGeo = new THREE.SphereGeometry(0.085, 10, 8);
    const highlightMat = new THREE.MeshBasicMaterial({
      color: 0xfff6d6,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
    });
    this.yolkHighlight = new THREE.Mesh(highlightGeo, highlightMat);
    this.yolkHighlight.visible = false;
    this.group.add(this.yolkHighlight);

    const whiteGeo = new THREE.CircleGeometry(0.62, 20);
    const whiteMat = new THREE.MeshStandardMaterial({
      color: 0xfffdf6,
      emissive: 0x3a3228,
      emissiveIntensity: 0.14,
      transparent: true,
      opacity: 0.78,
      roughness: 0.05,
      metalness: 0.08,
      depthWrite: false,
    });
    const lobeConfigs = [
      { ox: 0.0, oz: 0.0, sx: 1.48, sz: 1.38, delay: 0.0 },
      { ox: 0.42, oz: -0.26, sx: 0.92, sz: 0.76, delay: 0.03 },
      { ox: -0.45, oz: 0.22, sx: 0.88, sz: 0.72, delay: 0.04 },
      { ox: 0.24, oz: 0.44, sx: 0.78, sz: 0.64, delay: 0.06 },
      { ox: -0.28, oz: -0.42, sx: 0.82, sz: 0.68, delay: 0.05 },
    ];
    for (const cfg of lobeConfigs) {
      const mesh = new THREE.Mesh(whiteGeo, whiteMat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.visible = false;
      this.group.add(mesh);
      this.albumenLobes.push({
        mesh,
        offsetX: cfg.ox,
        offsetZ: cfg.oz,
        targetScaleX: cfg.sx,
        targetScaleZ: cfg.sz,
        delay: cfg.delay,
      });
    }

    // 2b. Glossy 3D yolk & albumen splash droplets (20 bursting droplets that splat onto counter)
    const dropletGeo = new THREE.SphereGeometry(0.085, 8, 6);
    const yolkDropMat = new THREE.MeshStandardMaterial({
      color: 0xffb018,
      emissive: 0x803800,
      emissiveIntensity: 0.24,
      roughness: 0.06,
      metalness: 0.08,
    });
    const whiteDropMat = new THREE.MeshStandardMaterial({
      color: 0xfffcf2,
      emissive: 0x453b2c,
      emissiveIntensity: 0.16,
      transparent: true,
      opacity: 0.84,
      roughness: 0.05,
      metalness: 0.06,
    });
    for (let i = 0; i < 20; i++) {
      const isYolk = i < 12;
      const mesh = new THREE.Mesh(dropletGeo, isYolk ? yolkDropMat : whiteDropMat);
      mesh.castShadow = false;
      mesh.visible = false;
      this.group.add(mesh);
      this.droplets.push({
        mesh,
        vx: 0,
        vy: 0,
        vz: 0,
        baseScale: isYolk ? 0.65 + (i % 4) * 0.22 : 0.72 + (i % 3) * 0.25,
        splatted: false,
        active: false,
      });
    }

    // 2c. 3D liquid splash crown & dual counter impact shockwave rings
    this.splashCrownMat = new THREE.MeshStandardMaterial({
      color: 0xffd058,
      emissive: 0x994a00,
      emissiveIntensity: 0.35,
      transparent: true,
      opacity: 0.0,
      roughness: 0.08,
      metalness: 0.05,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.splashCrown = new THREE.Mesh(
      new THREE.CylinderGeometry(0.68, 0.24, 0.56, 16, 1, true),
      this.splashCrownMat,
    );
    this.splashCrown.visible = false;
    this.group.add(this.splashCrown);

    this.crackRingInnerMat = new THREE.MeshBasicMaterial({
      color: 0xffa638,
      transparent: true,
      opacity: 0.0,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.crackRingInner = new THREE.Mesh(new THREE.RingGeometry(0.42, 0.50, 24), this.crackRingInnerMat);
    this.crackRingInner.rotation.x = -Math.PI / 2;
    this.crackRingInner.visible = false;
    this.group.add(this.crackRingInner);

    this.crackRingOuterMat = new THREE.MeshBasicMaterial({
      color: 0xfff0c4,
      transparent: true,
      opacity: 0.0,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.crackRingOuter = new THREE.Mesh(new THREE.RingGeometry(0.48, 0.53, 24), this.crackRingOuterMat);
    this.crackRingOuter.rotation.x = -Math.PI / 2;
    this.crackRingOuter.visible = false;
    this.group.add(this.crackRingOuter);

    this.crackSlashMat = new THREE.MeshBasicMaterial({
      color: 0xfff4cc,
      transparent: true,
      opacity: 0.0,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.crackSlashPlane = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 0.24), this.crackSlashMat);
    this.crackSlashPlane.visible = false;
    this.group.add(this.crackSlashPlane);

    // 3. Dash trail puffs
    const puffGeo = new THREE.SphereGeometry(0.16, 8, 6);
    for (let i = 0; i < 12; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xffe4a8,
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(puffGeo, mat);
      mesh.visible = false;
      this.group.add(mesh);
      this.dashPuffs.push({ mesh, mat, life: 0, maxLife: 0.30 });
    }

    // 4. Dash egg afterimages (残像)
    const ghostGeo = new THREE.SphereGeometry(0.31, 12, 10);
    ghostGeo.scale(0.95, 1.28, 0.95);
    for (let i = 0; i < 5; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xffe08a,
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const mesh = new THREE.Mesh(ghostGeo, mat);
      mesh.visible = false;
      this.group.add(mesh);
      this.afterimages.push({ mesh, mat, life: 0, maxLife: 0.24 });
    }

    // 5. Near-miss / Just-dodge shockwave ring + radial golden sparks
    this.shockRingMat = new THREE.MeshBasicMaterial({
      color: 0xffe484,
      transparent: true,
      opacity: 0.0,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.shockRing = new THREE.Mesh(new THREE.RingGeometry(0.32, 0.52, 24), this.shockRingMat);
    this.shockRing.rotation.x = -Math.PI / 2;
    this.shockRing.visible = false;
    this.group.add(this.shockRing);

    const sparkGeo = new THREE.BoxGeometry(0.05, 0.05, 0.34);
    for (let i = 0; i < 10; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: i % 2 === 0 ? 0xffe788 : 0xffffff,
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const mesh = new THREE.Mesh(sparkGeo, mat);
      mesh.visible = false;
      this.group.add(mesh);
      this.sparks.push({ mesh, mat, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 0.36 });
    }

    // 6. Egg tension sweat drops (冷や汗 — lightweight unlit material)
    const sweatGeo = new THREE.SphereGeometry(0.052, 8, 6);
    sweatGeo.scale(0.75, 1.45, 0.75);
    for (let i = 0; i < 4; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xd8f7ff,
        transparent: true,
        opacity: 0.9,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(sweatGeo, mat);
      mesh.visible = false;
      this.group.add(mesh);
      this.sweatDrops.push({ mesh, mat, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 0.42 });
    }

    // 7. Egg aura ring on counter + subtle i-frame shell halo
    this.eggAuraMat = new THREE.MeshBasicMaterial({
      color: 0xffd770,
      transparent: true,
      opacity: 0.0,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.eggAura = new THREE.Mesh(new THREE.RingGeometry(0.36, 0.56, 20), this.eggAuraMat);
    this.eggAura.rotation.x = -Math.PI / 2;
    this.eggAura.visible = false;
    this.group.add(this.eggAura);

    this.eggShellGlowMat = new THREE.MeshBasicMaterial({
      color: 0xfff0b0,
      transparent: true,
      opacity: 0.0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.eggShellGlow = new THREE.Mesh(ghostGeo, this.eggShellGlowMat);
    this.eggShellGlow.scale.setScalar(1.16);
    this.eggShellGlow.visible = false;
    this.group.add(this.eggShellGlow);

    // 7b. Soft ground contact shadow directly under the egg for crisp depth/jump landing readability
    const shadowTex = this.createContactShadowTexture();
    this.eggShadowMat = new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      opacity: 0.46,
      depthWrite: false,
    });
    this.eggShadow = new THREE.Mesh(new THREE.PlaneGeometry(1.05, 1.05), this.eggShadowMat);
    this.eggShadow.rotation.x = -Math.PI / 2;
    this.eggShadow.position.y = 0.015;
    this.eggShadow.visible = false;
    this.group.add(this.eggShadow);

    // 8. Rising kitchen steam clouds in the background (1 InstancedMesh = 1 draw call!)
    const steamTex = this.createSoftPuffTexture();
    const steamGeo = new THREE.PlaneGeometry(3.2, 3.2);
    const steamMat = new THREE.MeshBasicMaterial({
      map: steamTex,
      transparent: true,
      opacity: 0.14,
      depthWrite: false,
    });
    const steamCount = 14;
    this.steamInstanced = new THREE.InstancedMesh(steamGeo, steamMat, steamCount);
    this.steamInstanced.frustumCulled = false;
    for (let i = 0; i < steamCount; i++) {
      const baseX = (i % 2 === 0 ? -3.4 : 3.4) + (Math.random() - 0.5) * 2.2;
      const zOffset = (i % 3) * 1.1;
      this.steamPuffs.push({
        baseX,
        phase: Math.random() * Math.PI * 2,
        speed: 0.55 + Math.random() * 0.45,
        zOffset,
      });
      this.tmpPos.set(baseX, 1.5 + Math.random() * 5.0, -34);
      this.tmpScale.setScalar(1);
      this.tmpMat4.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      this.steamInstanced.setMatrixAt(i, this.tmpMat4);
    }
    this.steamInstanced.instanceMatrix.needsUpdate = true;
    this.group.add(this.steamInstanced);

    scene.add(this.group);
  }

  private createSoftPuffTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext('2d')!;
    const g = ctx.createRadialGradient(64, 64, 8, 64, 64, 60);
    g.addColorStop(0, 'rgba(255, 248, 238, 0.85)');
    g.addColorStop(0.5, 'rgba(235, 228, 218, 0.35)');
    g.addColorStop(1, 'rgba(235, 228, 218, 0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private createContactShadowTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext('2d')!;
    const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 58);
    g.addColorStop(0, 'rgba(12, 7, 4, 0.82)');
    g.addColorStop(0.48, 'rgba(18, 10, 6, 0.42)');
    g.addColorStop(1, 'rgba(18, 10, 6, 0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  public reset(): void {
    this.splatActive = false;
    this.splatTimer = 0;
    this.yolkLanded = false;
    this.yolkLandTimer = 0;
    this.shockLife = 0;
    this.sweatCooldown = 0;
    this.yolkMesh.visible = false;
    this.yolkHighlight.visible = false;
    this.splashCrown.visible = false;
    this.crackRingInner.visible = false;
    this.crackRingOuter.visible = false;
    this.crackSlashPlane.visible = false;
    this.shockRing.visible = false;
    this.eggAura.visible = false;
    this.eggShellGlow.visible = false;
    this.eggShadow.visible = false;
    for (const lobe of this.albumenLobes) {
      lobe.mesh.visible = false;
    }
    for (const s of this.shards) {
      s.active = false;
      s.mesh.visible = false;
    }
    for (const d of this.droplets) {
      d.active = false;
      d.splatted = false;
      d.mesh.visible = false;
    }
    for (const p of this.dashPuffs) {
      p.life = 0;
      p.mesh.visible = false;
    }
    for (const a of this.afterimages) {
      a.life = 0;
      a.mesh.visible = false;
    }
    for (const sp of this.sparks) {
      sp.life = 0;
      sp.mesh.visible = false;
    }
    for (const sw of this.sweatDrops) {
      sw.life = 0;
      sw.mesh.visible = false;
    }
  }

  public triggerEggCrack(x: number, y: number, z: number, cause: DeathCause = 'hand'): void {
    this.splatActive = true;
    this.splatTimer = 0;
    this.yolkLanded = false;
    this.yolkLandTimer = 0;
    this.yolkBaseX = x;
    this.yolkBaseZ = z;
    this.eggAura.visible = false;
    this.eggShellGlow.visible = false;
    this.eggShadow.visible = false;

    const impactY = Math.max(0.36, y + 0.14);

    // 3D luminous impact slash / fracture flash right across the egg center
    this.crackSlashPlane.visible = true;
    this.crackSlashPlane.position.set(x, impactY + 0.04, z);
    this.crackSlashPlane.rotation.set(
      cause === 'hand' || cause === 'pan' ? -0.38 : -0.12,
      cause === 'knife' ? 0.18 : cause === 'pan' ? -0.22 : 0,
      cause === 'knife'
        ? 0.56
        : cause === 'steam'
          ? -0.42
          : cause === 'fire'
            ? -0.68
            : cause === 'pan'
              ? 0.34
              : -0.22,
    );
    this.crackSlashPlane.scale.set(cause === 'fire' ? 0.48 : 0.35, cause === 'fire' ? 1.55 : 1.25, 1);
    this.crackSlashMat.color.setHex(
      cause === 'knife'
        ? 0xfff8dc
        : cause === 'steam'
          ? 0xffd27a
          : cause === 'fire'
            ? 0xff5e14
            : cause === 'pan'
              ? 0xfff2c2
              : 0xffe49c,
    );
    this.crackSlashMat.opacity = 1.0;

    // Glossy 3D golden yolk starts airborne inside the cracking egg and drops in slow motion before splatting!
    this.yolkMesh.visible = true;
    this.yolkMesh.position.set(x, impactY, z);
    this.yolkMesh.scale.set(0.76, 0.76, 0.76);
    this.yolkVx = (Math.random() - 0.5) * (cause === 'pan' ? 0.85 : 0.45);
    this.yolkVy = cause === 'fire' ? 2.85 : cause === 'steam' ? 2.4 : cause === 'knife' ? 1.55 : cause === 'pan' ? 0.92 : 1.15;
    this.yolkVz = (Math.random() - 0.5) * (cause === 'pan' ? 0.85 : 0.45);

    this.yolkHighlight.visible = true;
    this.yolkHighlight.position.set(x - 0.08, impactY + 0.12, z + 0.06);
    this.yolkHighlight.scale.set(0.65, 0.45, 0.55);

    // Multi-lobe organic translucent albumen puddle (starts tiny, spreads gracefully when yolk lands)
    const baseRot = Math.random() * Math.PI * 2;
    const cosR = Math.cos(baseRot);
    const sinR = Math.sin(baseRot);
    for (let i = 0; i < this.albumenLobes.length; i++) {
      const lobe = this.albumenLobes[i];
      const rx = lobe.offsetX * cosR - lobe.offsetZ * sinR;
      const rz = lobe.offsetX * sinR + lobe.offsetZ * cosR;
      lobe.mesh.visible = true;
      lobe.mesh.position.set(x + rx, 0.014 + i * 0.001, z + rz);
      lobe.mesh.rotation.z = baseRot + i * 0.9;
      lobe.mesh.scale.set(0.05, 0.05, 1);
    }

    // 3D liquid splash crown blooms upward from impact in slow motion
    this.splashCrown.visible = true;
    this.splashCrown.position.set(x, impactY * 0.6, z);
    this.splashCrown.scale.set(0.32, 0.24, 0.32);
    this.splashCrownMat.color.setHex(cause === 'fire' ? 0xff7b28 : 0xffd058);
    this.splashCrownMat.emissive.setHex(cause === 'fire' ? 0xcc2b00 : 0x994a00);
    this.splashCrownMat.opacity = 0.88;

    // Dual counter impact shockwave rings
    this.crackRingInner.visible = true;
    this.crackRingInner.position.set(x, 0.032, z);
    this.crackRingInner.scale.setScalar(0.35);
    this.crackRingInnerMat.color.setHex(cause === 'fire' ? 0xff420e : cause === 'pan' ? 0xffcf70 : 0xffa638);
    this.crackRingInnerMat.opacity = 0.96;

    this.crackRingOuter.visible = true;
    this.crackRingOuter.position.set(x, 0.028, z);
    this.crackRingOuter.scale.setScalar(0.45);
    this.crackRingOuterMat.color.setHex(cause === 'fire' ? 0xffae34 : 0xfff0c4);
    this.crackRingOuterMat.opacity = 0.92;

    // 2 Hero egg-shell halves that start fused at the egg's center and peel apart dramatically in slow motion!
    for (let h = 0; h < 2; h++) {
      const s = this.shards[h];
      const dir = h === 0 ? 1 : -1;
      s.active = true;
      s.bounces = 0;
      s.mesh.visible = true;
      s.mesh.scale.setScalar(1.0);
      s.mesh.position.set(x + dir * 0.04, impactY + (h === 0 ? 0.03 : -0.03), z);
      s.mesh.rotation.set(h === 0 ? 0.12 : Math.PI - 0.12, 0, cause === 'knife' ? dir * 0.38 : dir * 0.18);
      if (cause === 'knife') {
        s.vx = dir * 2.15;
        s.vy = h === 0 ? 2.85 : 1.75;
        s.vz = dir * -0.45;
        s.rx = dir * 3.6;
        s.ry = dir * 2.4;
        s.rz = -dir * 5.2;
      } else if (cause === 'steam' || cause === 'fire') {
        const fireBoost = cause === 'fire' ? 1.22 : 1.0;
        s.vx = dir * 1.95 * fireBoost;
        s.vy = (3.6 + h * 0.75) * fireBoost;
        s.vz = (h === 0 ? -0.75 : 0.75) * fireBoost;
        s.rx = dir * 5.8 * fireBoost;
        s.ry = dir * 4.2 * fireBoost;
        s.rz = -dir * 4.8 * fireBoost;
      } else if (cause === 'pan') {
        s.vx = dir * 3.15;
        s.vy = 1.95 + (h === 0 ? 0.45 : 0);
        s.vz = (h === 0 ? 0.95 : -0.95);
        s.rx = dir * 6.2;
        s.ry = dir * 4.4;
        s.rz = -dir * 6.4;
      } else {
        s.vx = dir * 2.35;
        s.vy = 2.45 + (h === 0 ? 0.55 : 0);
        s.vz = (h === 0 ? 0.55 : -0.65);
        s.rx = dir * 4.5;
        s.ry = dir * 3.0;
        s.rz = -dir * 4.6;
      }
    }

    // 28 varied eggshell shards (curved caps, wedges, and crisp chips) tuned for lush slow-motion drift
    for (let i = 2; i < this.shards.length; i++) {
      const s = this.shards[i];
      const isLarge = i < 8;
      const isMed = i >= 8 && i < 20;
      const ang = ((i - 2) / (this.shards.length - 2)) * Math.PI * 2 + (Math.random() - 0.5) * 0.55;
      const lateralBoost = cause === 'pan' ? 1.32 : 1.0;
      const spd = (isLarge
        ? 1.8 + Math.random() * 2.1
        : isMed
          ? 2.4 + Math.random() * 3.1
          : 3.1 + Math.random() * 4.2) * lateralBoost;

      s.active = true;
      s.bounces = 0;
      s.mesh.visible = true;
      s.mesh.position.set(
        x + (Math.random() - 0.5) * 0.22,
        impactY + (Math.random() - 0.5) * 0.24,
        z + (Math.random() - 0.5) * 0.22,
      );
      s.mesh.rotation.set(Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28);
      const sc = isLarge
        ? 0.90 + Math.random() * 0.40
        : isMed
          ? 0.78 + Math.random() * 0.46
          : 0.72 + Math.random() * 0.64;
      s.mesh.scale.setScalar(sc);

      const upwardBoost = cause === 'fire' ? 1.65 : cause === 'steam' ? 1.45 : cause === 'pan' ? 0.88 : 1.0;
      s.vx = Math.cos(ang) * spd;
      s.vy = (isLarge
        ? 2.8 + Math.random() * 2.8
        : isMed
          ? 3.2 + Math.random() * 3.4
          : 2.5 + Math.random() * 4.6) * upwardBoost;
      s.vz = Math.sin(ang) * spd;

      const spin = isLarge ? 9 : isMed ? 14 : 20;
      s.rx = (Math.random() - 0.5) * spin;
      s.ry = (Math.random() - 0.5) * spin;
      s.rz = (Math.random() - 0.5) * spin;
    }

    // 28 glossy 3D yolk & albumen droplets arching outward in slow motion & splatting onto the counter
    for (let i = 0; i < this.droplets.length; i++) {
      const d = this.droplets[i];
      const ang = (i / this.droplets.length) * Math.PI * 2 + (Math.random() - 0.5) * 0.48;
      const spd = (1.4 + Math.random() * 3.8) * (cause === 'pan' ? 1.25 : 1.0);
      d.active = true;
      d.splatted = false;
      d.mesh.visible = true;
      d.mesh.position.set(
        x + (Math.random() - 0.5) * 0.16,
        impactY + (Math.random() - 0.5) * 0.16,
        z + (Math.random() - 0.5) * 0.16,
      );
      d.vx = Math.cos(ang) * spd;
      d.vy = (2.6 + Math.random() * 3.9) * (cause === 'fire' ? 1.35 : 1.0);
      d.vz = Math.sin(ang) * spd;
      d.mesh.scale.setScalar(d.baseScale);
    }

    // Radial golden-vermilion starburst impact streaks (fiery embers on fire, bright metallic sparks on pan)
    for (let i = 0; i < this.sparks.length; i++) {
      const sp = this.sparks[i];
      const ang = (i / this.sparks.length) * Math.PI * 2 + (Math.random() - 0.5) * 0.25;
      const spd = (cause === 'fire' ? 6.2 : 5.4) + Math.random() * 3.4;
      sp.life = (cause === 'fire' ? 0.62 : 0.48) * (0.75 + Math.random() * 0.35);
      sp.mesh.visible = true;
      sp.mesh.position.set(x, impactY + 0.06, z);
      sp.vx = Math.cos(ang) * spd;
      sp.vy = (cause === 'fire' ? 3.4 : 1.8) + Math.random() * 3.6;
      sp.vz = Math.sin(ang) * spd;
      sp.mesh.lookAt(x + sp.vx, impactY + 0.06 + sp.vy, z + sp.vz);
      if (cause === 'fire') {
        sp.mat.color.setHex(i % 3 === 0 ? 0xff3b0a : i % 3 === 1 ? 0xff9a1e : 0xffe266);
      } else if (cause === 'pan') {
        sp.mat.color.setHex(i % 3 === 0 ? 0xffffff : i % 3 === 1 ? 0xffe89c : 0xc8ddf0);
      } else {
        sp.mat.color.setHex(i % 3 === 0 ? 0xff5a22 : i % 3 === 1 ? 0xffdc62 : 0xffffff);
      }
      sp.mat.opacity = 1.0;
    }
  }

  public spawnDashPuff(x: number, y: number, z: number): void {
    const p = this.dashPuffs[this.dashCursor];
    this.dashCursor = (this.dashCursor + 1) % this.dashPuffs.length;
    p.life = p.maxLife;
    p.mesh.visible = true;
    p.mesh.position.set(
      x + (Math.random() - 0.5) * 0.26,
      y + 0.26 + (Math.random() - 0.5) * 0.14,
      z + 0.28,
    );
    p.mesh.scale.setScalar(0.95);
    p.mat.opacity = 0.62;
  }

  public spawnDashAfterimage(x: number, y: number, z: number, quat: THREE.Quaternion): void {
    const a = this.afterimages[this.afterimageCursor];
    this.afterimageCursor = (this.afterimageCursor + 1) % this.afterimages.length;
    a.life = a.maxLife;
    a.mesh.visible = true;
    a.mesh.position.set(x, y, z);
    a.mesh.quaternion.copy(quat);
    a.mesh.scale.set(1.04, 1.04, 1.04);
    a.mat.opacity = 0.48;
  }

  public triggerNearMissBurst(x: number, y: number, z: number, highImpact: boolean): void {
    this.shockLife = this.shockMaxLife;
    this.shockRing.visible = true;
    this.shockRing.position.set(x, Math.max(0.06, y - 0.15), z);
    this.shockRing.scale.setScalar(0.5);
    this.shockRingMat.color.setHex(highImpact ? 0xffe478 : 0xfff2c0);
    this.shockRingMat.opacity = 0.9;

    const count = highImpact ? this.sparks.length : Math.min(7, this.sparks.length);
    for (let i = 0; i < count; i++) {
      const sp = this.sparks[i];
      const ang = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.35;
      const spd = (highImpact ? 5.2 : 3.6) + Math.random() * 2.4;
      sp.life = sp.maxLife * (0.75 + Math.random() * 0.35);
      sp.mesh.visible = true;
      sp.mesh.position.set(x, y + 0.15, z);
      sp.vx = Math.cos(ang) * spd;
      sp.vy = 1.6 + Math.random() * 2.6;
      sp.vz = Math.sin(ang) * spd;
      sp.mesh.lookAt(x + sp.vx, y + 0.15 + sp.vy, z + sp.vz);
      sp.mat.opacity = 0.95;
    }
  }

  public updatePlayerAura(
    dt: number,
    time: number,
    px: number,
    py: number,
    pz: number,
    dangerIntensity: number,
    invincible: boolean,
    visible: boolean,
    eggQuat?: THREE.Quaternion,
    centerY = py,
  ): void {
    if (!visible) {
      this.eggAura.visible = false;
      this.eggShellGlow.visible = false;
      this.eggShadow.visible = false;
      return;
    }

    // Soft direct-overhead contact shadow right under the egg for clear depth/jump landing
    const heightAboveCounter = Math.max(0, py - 0.31);
    const shadowScale = Math.max(0.45, 0.92 - heightAboveCounter * 0.18);
    this.eggShadow.visible = true;
    this.eggShadow.position.set(px, 0.015, pz);
    this.eggShadow.scale.setScalar(shadowScale);
    this.eggShadowMat.opacity = Math.max(0.14, 0.48 - heightAboveCounter * 0.14);

    if (invincible) {
      this.eggAura.visible = true;
      this.eggAura.position.set(px, 0.03, pz);
      const pulse = 1.05 + Math.sin(time * 28) * 0.12;
      this.eggAura.scale.setScalar(pulse);
      this.eggAuraMat.color.setHex(0xffe67a);
      this.eggAuraMat.opacity = 0.72;

      this.eggShellGlow.visible = true;
      this.eggShellGlow.position.set(px, centerY, pz);
      if (eggQuat) this.eggShellGlow.quaternion.copy(eggQuat);
      this.eggShellGlowMat.color.setHex(0xfff0aa);
      this.eggShellGlowMat.opacity = 0.24 + Math.sin(time * 32) * 0.08;
    } else if (dangerIntensity > 0.35) {
      const k = (dangerIntensity - 0.35) / 0.65;
      this.eggAura.visible = true;
      this.eggAura.position.set(px, 0.03, pz);
      const pulse = 0.95 + Math.sin(time * (14 + k * 14)) * 0.16;
      this.eggAura.scale.setScalar(pulse);
      this.eggAuraMat.color.setHex(0xff4228);
      this.eggAuraMat.opacity = k * 0.48;
      this.eggShellGlow.visible = false;
    } else {
      this.eggAura.visible = false;
      this.eggShellGlow.visible = false;
    }

    // Spawn frantic sweat drops when danger is elevated
    if (dangerIntensity > 0.44 && !invincible) {
      this.sweatCooldown -= dt;
      if (this.sweatCooldown <= 0) {
        this.sweatCooldown = THREE.MathUtils.lerp(0.32, 0.11, Math.min(1, (dangerIntensity - 0.44) / 0.56));
        const sw = this.sweatDrops[this.sweatCursor];
        this.sweatCursor = (this.sweatCursor + 1) % this.sweatDrops.length;
        const side = Math.random() < 0.5 ? -1 : 1;
        sw.life = sw.maxLife;
        sw.mesh.visible = true;
        sw.mesh.position.set(px + side * 0.24, centerY + 0.32, pz + (Math.random() - 0.5) * 0.15);
        sw.vx = side * (1.2 + Math.random() * 0.8);
        sw.vy = 2.2 + Math.random() * 1.1;
        sw.vz = (Math.random() - 0.5) * 0.8;
        sw.mat.opacity = 0.92;
      }
    }
  }

  public update(dt: number, time: number, playerZ: number): void {
    // Animate rising kitchen steam ahead near the stove (single InstancedMesh)
    for (let i = 0; i < this.steamPuffs.length; i++) {
      const sp = this.steamPuffs[i];
      const cycle = (time * sp.speed + sp.phase) % 5.5;
      this.tmpPos.set(
        sp.baseX + Math.sin(time * 0.9 + sp.phase) * 0.55,
        1.1 + cycle * 1.15,
        playerZ - 35.5 + sp.zOffset,
      );
      const s = 0.75 + cycle * 0.22;
      this.tmpScale.setScalar(s);
      this.tmpMat4.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      this.steamInstanced.setMatrixAt(i, this.tmpMat4);
    }
    this.steamInstanced.instanceMatrix.needsUpdate = true;

    // Update dash trail puffs
    for (const p of this.dashPuffs) {
      if (p.life <= 0) continue;
      p.life -= dt;
      if (p.life <= 0) {
        p.mesh.visible = false;
      } else {
        const k = p.life / p.maxLife;
        p.mesh.scale.setScalar(0.42 + k * 0.75);
        p.mesh.position.y += dt * 0.55;
        p.mat.opacity = k * 0.56;
      }
    }

    // Update dash afterimages
    for (const a of this.afterimages) {
      if (a.life <= 0) continue;
      a.life -= dt;
      if (a.life <= 0) {
        a.mesh.visible = false;
      } else {
        const k = a.life / a.maxLife;
        a.mat.opacity = k * 0.44;
        a.mesh.scale.set(0.85 + k * 0.22, 0.78 + k * 0.12, 0.85 + k * 0.22);
      }
    }

    // Update near-miss shockwave ring
    if (this.shockLife > 0) {
      this.shockLife -= dt;
      if (this.shockLife <= 0) {
        this.shockRing.visible = false;
      } else {
        const t = 1 - this.shockLife / this.shockMaxLife;
        const scale = 0.6 + t * 3.8;
        this.shockRing.scale.setScalar(scale);
        this.shockRingMat.opacity = (1 - t) * 0.85;
      }
    }

    // Update near-miss radial sparks
    for (const sp of this.sparks) {
      if (sp.life <= 0) continue;
      sp.life -= dt;
      if (sp.life <= 0) {
        sp.mesh.visible = false;
      } else {
        const k = sp.life / sp.maxLife;
        sp.vy -= 8.5 * dt;
        sp.mesh.position.x += sp.vx * dt;
        sp.mesh.position.y += sp.vy * dt;
        sp.mesh.position.z += sp.vz * dt;
        sp.mat.opacity = k;
        sp.mesh.scale.set(1, 1, 0.5 + k * 0.9);
      }
    }

    // Update sweat drops
    for (const sw of this.sweatDrops) {
      if (sw.life <= 0) continue;
      sw.life -= dt;
      if (sw.life <= 0) {
        sw.mesh.visible = false;
      } else {
        const k = sw.life / sw.maxLife;
        sw.vy -= 11.5 * dt;
        sw.mesh.position.x += sw.vx * dt;
        sw.mesh.position.y += sw.vy * dt;
        sw.mesh.position.z += sw.vz * dt;
        sw.mat.opacity = k * 0.9;
        sw.mesh.scale.setScalar(0.55 + k * 0.55);
      }
    }

    // Update egg crack shatter (driven by slow-motion dt during pendingGameOver)
    if (this.splatActive) {
      this.splatTimer += dt;
      const t = this.splatTimer;

      // 3D luminous impact slash plane slices across the egg and dissolves
      if (this.crackSlashPlane.visible) {
        const st = t / 0.14;
        if (st >= 1) {
          this.crackSlashPlane.visible = false;
        } else {
          const se = 1 - Math.pow(1 - st, 3);
          this.crackSlashPlane.scale.set(0.35 + se * 1.45, Math.max(0.08, 1.35 * (1 - st * 0.82)), 1);
          this.crackSlashMat.opacity = (1 - st) * (1 - st);
        }
      }

      // Glossy 3D golden yolk: arcs through the air in slow motion, then splats with elastic wobble on counter
      if (!this.yolkLanded) {
        this.yolkVy -= 13.5 * dt;
        this.yolkMesh.position.x += this.yolkVx * dt;
        this.yolkMesh.position.y += this.yolkVy * dt;
        this.yolkMesh.position.z += this.yolkVz * dt;

        const stretch = Math.min(1.28, 0.92 + Math.abs(this.yolkVy) * 0.08);
        const inv = 1 / Math.sqrt(stretch);
        this.yolkMesh.scale.set(0.84 * inv, 0.84 * stretch, 0.84 * inv);
        this.yolkHighlight.position.set(
          this.yolkMesh.position.x - 0.08,
          this.yolkMesh.position.y + 0.11,
          this.yolkMesh.position.z + 0.06,
        );
        this.yolkHighlight.scale.set(0.68, 0.44, 0.54);

        if (this.yolkMesh.position.y <= 0.10) {
          this.yolkMesh.position.y = 0.08;
          this.yolkLanded = true;
          this.yolkLandTimer = 0;
          const dx = this.yolkMesh.position.x - this.yolkBaseX;
          const dz = this.yolkMesh.position.z - this.yolkBaseZ;
          for (const lobe of this.albumenLobes) {
            lobe.mesh.position.x += dx;
            lobe.mesh.position.z += dz;
          }
        }
      } else {
        this.yolkLandTimer += dt;
        const lt = this.yolkLandTimer;
        const yolkGrow = Math.min(1, lt / 0.16);
        const yolkEase = 1 - (1 - yolkGrow) * (1 - yolkGrow);
        const wobble = Math.sin(lt * 22) * Math.exp(-lt * 4.5) * 0.28;
        const yolkXZ = 0.84 + (0.46 + wobble) * yolkEase;
        const yolkY = Math.max(0.20, 0.78 - (0.34 + wobble * 0.45) * yolkEase);
        this.yolkMesh.scale.set(yolkXZ, yolkY, yolkXZ);

        this.yolkHighlight.position.set(
          this.yolkMesh.position.x - 0.10,
          0.08 + yolkY * 0.24,
          this.yolkMesh.position.z + 0.06,
        );
        this.yolkHighlight.scale.set(1.08 * yolkEase + 0.25, 0.36, 0.72);
      }

      // Multi-lobe organic translucent albumen puddle spreads gracefully once yolk/white splashes down
      const puddleT = this.yolkLanded ? this.yolkLandTimer : t * 0.28;
      for (const lobe of this.albumenLobes) {
        const lt = Math.max(0, puddleT - lobe.delay);
        const s = Math.min(1, lt / 0.32);
        const ease = 1 - Math.pow(1 - s, 3);
        lobe.mesh.scale.set(
          0.08 + ease * lobe.targetScaleX,
          0.08 + ease * lobe.targetScaleZ,
          1,
        );
      }

      // 3D liquid splash crown blooms upward & dissolves gracefully in slow motion
      if (this.splashCrown.visible) {
        const ct = t / 0.34;
        if (ct >= 1) {
          this.splashCrown.visible = false;
        } else {
          const ce = 1 - Math.pow(1 - ct, 2);
          this.splashCrown.scale.set(0.42 + ce * 1.95, 0.28 + Math.sin(ct * Math.PI) * 0.92, 0.42 + ce * 1.95);
          this.splashCrown.position.y = 0.14 + Math.sin(ct * Math.PI) * 0.22;
          this.splashCrownMat.opacity = (1 - ct) * 0.56;
        }
      }

      // Dual counter impact shockwave rings
      if (this.crackRingInner.visible) {
        const rt = t / 0.38;
        if (rt >= 1) {
          this.crackRingInner.visible = false;
        } else {
          const re = 1 - Math.pow(1 - rt, 3);
          this.crackRingInner.scale.setScalar(0.35 + re * 4.4);
          this.crackRingInnerMat.opacity = (1 - rt) * 0.58;
        }
      }

      if (this.crackRingOuter.visible) {
        const rt2 = t / 0.56;
        if (rt2 >= 1) {
          this.crackRingOuter.visible = false;
        } else {
          const re2 = 1 - Math.pow(1 - rt2, 3);
          this.crackRingOuter.scale.setScalar(0.45 + re2 * 6.4);
          this.crackRingOuterMat.opacity = (1 - rt2) * 0.46;
        }
      }

      // 2 hero shell halves + 42 varied 3D eggshell shards with graceful spin, gravity, and multi-bounce settling
      for (const s of this.shards) {
        if (!s.active) continue;
        s.vy -= 13.8 * dt;
        s.mesh.position.x += s.vx * dt;
        s.mesh.position.y += s.vy * dt;
        s.mesh.position.z += s.vz * dt;
        s.mesh.rotation.x += s.rx * dt;
        s.mesh.rotation.y += s.ry * dt;
        s.mesh.rotation.z += s.rz * dt;

        if (s.mesh.position.y < s.restY) {
          s.mesh.position.y = s.restY;
          s.bounces += 1;
          if (Math.abs(s.vy) > 0.72 && s.bounces <= 3) {
            s.vy *= -0.38;
            s.vx *= 0.70;
            s.vz *= 0.70;
            s.rx *= 0.58;
            s.ry *= 0.58;
            s.rz *= 0.58;
          } else {
            s.vy = 0;
            s.vx *= Math.max(0, 1 - dt * 8.5);
            s.vz *= Math.max(0, 1 - dt * 8.5);
            s.rx *= Math.max(0, 1 - dt * 9.5);
            s.ry *= Math.max(0, 1 - dt * 9.5);
            s.rz *= Math.max(0, 1 - dt * 9.5);
            if (Math.hypot(s.vx, s.vz) < 0.04) {
              s.active = false;
            }
          }
        }
      }

      // 28 glossy 3D yolk & albumen droplets arching out in slow motion & splatting flat onto the wooden counter
      for (const d of this.droplets) {
        if (!d.active || d.splatted) continue;
        d.vy -= 14.5 * dt;
        d.mesh.position.x += d.vx * dt;
        d.mesh.position.y += d.vy * dt;
        d.mesh.position.z += d.vz * dt;

        if (d.mesh.position.y <= 0.018) {
          d.mesh.position.y = 0.018;
          d.splatted = true;
          d.active = false;
          d.mesh.rotation.set(0, Math.random() * 6.28, 0);
          const splatR = d.baseScale * (1.45 + Math.random() * 0.55);
          d.mesh.scale.set(splatR, d.baseScale * 0.16, splatR * (0.85 + Math.random() * 0.3));
        } else {
          // Subtle stretch along velocity while airborne
          const stretch = Math.min(1.85, 1.0 + Math.hypot(d.vx, d.vy, d.vz) * 0.09);
          const inv = 1 / Math.sqrt(stretch);
          d.mesh.scale.set(d.baseScale * inv, d.baseScale * stretch, d.baseScale * inv);
        }
      }
    }
  }
}
