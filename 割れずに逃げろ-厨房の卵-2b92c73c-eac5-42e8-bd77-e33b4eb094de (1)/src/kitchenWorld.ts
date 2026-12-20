import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { LoadedAssets, PropKey } from './assets.js';
import type { CoverZone, DensityStats } from './types.js';

export const COUNTER_HALF_WIDTH = 2.75;
export const CHUNK_LENGTH = 16;
// Opaque backWall sits at playerZ - 35; 4 chunks (64m) covers [-56..+8] with ample margin
const NUM_CHUNKS = 4;
const MAX_PROPS_PER_CHUNK = 14;

const LANE_X = [-1.62, 0.0, 1.62] as const;

interface DecorativeInstanceRef {
  instMesh: THREE.InstancedMesh;
  instanceIndex: number;
  localMatrix: THREE.Matrix4;
}

interface ActiveChunk {
  index: number;
  zCenter: number;
  group: THREE.Group;
  obstacleGroup: THREE.Group;
  colliders: RAPIER.Collider[];
  coverZones: CoverZone[];
  decorRefs: DecorativeInstanceRef[];
}

interface RollingKnife {
  active: boolean;
  launched: boolean;
  scored: boolean;
  chunkIndex: number;
  x: number;
  z: number;
  speed: number;
  spinAngle: number;
  pivot: THREE.Group;
  bladeGroup: THREE.Group;
  warningStrip: THREE.Mesh;
  warningMat: THREE.MeshBasicMaterial;
}

interface SteamVentHazard {
  active: boolean;
  scored: boolean;
  eruptSoundPlayed: boolean;
  chunkIndex: number;
  x: number;
  z: number;
  phaseOffset: number;
  cycleDuration: number;
  state: 'idle' | 'warning' | 'erupting';
  root: THREE.Group;
  glowRing: THREE.Mesh;
  glowMat: THREE.MeshBasicMaterial;
  puffs: Array<{ mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; seed: number }>;
}

interface StoveBurnerHazard {
  active: boolean;
  scored: boolean;
  eruptSoundPlayed: boolean;
  chunkIndex: number;
  x: number;
  z: number;
  phaseOffset: number;
  cycleDuration: number;
  state: 'idle' | 'warning' | 'erupting';
  root: THREE.Group;
  coilMat: THREE.MeshStandardMaterial;
  glowRing: THREE.Mesh;
  glowMat: THREE.MeshBasicMaterial;
  shimmerRing: THREE.Mesh;
  shimmerMat: THREE.MeshBasicMaterial;
  coreCone: THREE.Mesh;
  coreMat: THREE.MeshBasicMaterial;
  flames: Array<{ mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; baseAngle: number; seed: number }>;
  embers: Array<{ mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; seed: number; radius: number }>;
}

interface FallingPanHazard {
  active: boolean;
  scored: boolean;
  chunkIndex: number;
  side: 1 | -1;
  state: 'idle' | 'telegraph' | 'falling' | 'rolling';
  stateTimer: number;
  startX: number;
  targetX: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  speed: number;
  bounceCount: number;
  spinAngle: number;
  tumbleRoll: number;
  root: THREE.Group;
  panSpinGroup: THREE.Group;
  shadowGroup: THREE.Group;
  shadowDisc: THREE.Mesh;
  shadowDiscMat: THREE.MeshBasicMaterial;
  targetRing: THREE.Mesh;
  targetRingMat: THREE.MeshBasicMaterial;
  warningStrip: THREE.Mesh;
  warningMat: THREE.MeshBasicMaterial;
}

export interface HazardCallbacks {
  onKnifeLaunch: () => void;
  onKnifeHit: () => void;
  onKnifeDodge: (justDodge: boolean) => void;
  onSteamErupt: () => void;
  onSteamHit: () => void;
  onSteamDodge: (justDodge: boolean) => void;
  onFireErupt: () => void;
  onFireHit: () => void;
  onFireDodge: (justDodge: boolean) => void;
  onPanWarn: () => void;
  onPanBounce: () => void;
  onPanHit: () => void;
  onPanDodge: (justDodge: boolean) => void;
}

export interface HazardStatus {
  hazardDanger: number;
  knifeApproaching: boolean;
  panApproaching: boolean;
  fireApproaching: boolean;
}

export class KitchenWorld {
  private readonly scene: THREE.Scene;
  private readonly world: RAPIER.World;
  private readonly rapier: typeof RAPIER;
  private readonly assets: LoadedAssets;

  private readonly chunks: ActiveChunk[] = [];
  private readonly obstaclePool = new Map<PropKey, THREE.Object3D[]>();
  private readonly decorInstancedMeshes: THREE.InstancedMesh[] = [];
  private readonly tmpMat4 = new THREE.Matrix4();
  private readonly hazardStatus: HazardStatus = {
    hazardDanger: 0,
    knifeApproaching: false,
    panApproaching: false,
    fireApproaching: false,
  };

  private readonly backdropGroup = new THREE.Group();
  private readonly chefBustPivot = new THREE.Group();
  private chefHeadPivot: THREE.Object3D | null = null;
  private chefLeftArmPivot: THREE.Object3D | null = null;
  private chefRightArmPivot: THREE.Object3D | null = null;
  private readonly burnerFlames: THREE.Mesh[] = [];
  private readonly knives: RollingKnife[] = [];
  private readonly steamVents: SteamVentHazard[] = [];
  private readonly stoveBurners: StoveBurnerHazard[] = [];
  private readonly fallingPans: FallingPanHazard[] = [];

  private nextChunkIndex = 0;
  private safeLane = 1; // 0 = left, 1 = center, 2 = right
  private lastStage = 0;

  // Shared materials & merged geometries for low draw-call chunks
  private readonly woodMat: THREE.MeshStandardMaterial;
  private readonly steelMat: THREE.MeshStandardMaterial;
  private readonly darkMetalMat: THREE.MeshLambertMaterial;
  private readonly tileMat: THREE.MeshLambertMaterial;
  private readonly lampShadeMat: THREE.MeshLambertMaterial;
  private readonly lampGlowMat: THREE.MeshBasicMaterial;
  private readonly steamPuffTex: THREE.CanvasTexture;
  private readonly flameJetTex: THREE.CanvasTexture;
  private readonly panShadowTex: THREE.CanvasTexture;

  private readonly sharedCounterGeo: THREE.BufferGeometry;
  private readonly sharedWingsGeo: THREE.BufferGeometry;
  private readonly sharedWallsGeo: THREE.BufferGeometry;
  private readonly sharedDarkMetalGeo: THREE.BufferGeometry;
  private readonly sharedShadeGeo: THREE.BufferGeometry;
  private readonly sharedBulbGeo: THREE.BufferGeometry;

  constructor(
    scene: THREE.Scene,
    world: RAPIER.World,
    rapier: typeof RAPIER,
    assets: LoadedAssets,
  ) {
    this.scene = scene;
    this.world = world;
    this.rapier = rapier;
    this.assets = assets;

    this.woodMat = new THREE.MeshStandardMaterial({
      map: assets.woodTex,
      roughness: 0.26,
      metalness: 0.04,
    });

    this.steelMat = new THREE.MeshStandardMaterial({
      map: assets.steelTex,
      roughness: 0.34,
      metalness: 0.82,
    });

    this.darkMetalMat = new THREE.MeshLambertMaterial({
      color: 0x262426,
    });

    this.tileMat = new THREE.MeshLambertMaterial({
      map: assets.tileTex,
      color: 0xe6dfd7,
    });

    this.lampShadeMat = new THREE.MeshLambertMaterial({
      color: 0x2a2420,
    });

    this.lampGlowMat = new THREE.MeshBasicMaterial({
      color: 0xffe4ad,
    });

    this.steamPuffTex = this.createSteamTexture();
    this.flameJetTex = this.createFlameTexture();
    this.panShadowTex = this.createPanShadowTexture();

    // Build shared merged architectural geometries once for all chunks (175 -> 30 draw calls)
    const merged = this.buildSharedChunkGeometries();
    this.sharedCounterGeo = merged.counter;
    this.sharedWingsGeo = merged.wings;
    this.sharedWallsGeo = merged.walls;
    this.sharedDarkMetalGeo = merged.darkMetal;
    this.sharedShadeGeo = merged.shade;
    this.sharedBulbGeo = merged.bulb;

    this.buildStaticCounterFloorCollider();
    this.buildBackdrop(assets);
    this.buildHazardPools();

    for (let i = 0; i < NUM_CHUNKS; i++) {
      this.chunks.push(this.createChunkShell());
    }
    this.buildDecorativePropInstances();
    this.reset();
  }

  private buildSharedChunkGeometries(): {
    counter: THREE.BufferGeometry;
    wings: THREE.BufferGeometry;
    walls: THREE.BufferGeometry;
    darkMetal: THREE.BufferGeometry;
    shade: THREE.BufferGeometry;
    bulb: THREE.BufferGeometry;
  } {
    const counter = new THREE.BoxGeometry(COUNTER_HALF_WIDTH * 2, 0.44, CHUNK_LENGTH);
    counter.translate(0, -0.22, 0);

    const wingParts: THREE.BufferGeometry[] = [];
    const wallParts: THREE.BufferGeometry[] = [];
    const darkParts: THREE.BufferGeometry[] = [];

    for (const sx of [-1, 1]) {
      const trim = new THREE.BoxGeometry(0.12, 0.46, CHUNK_LENGTH);
      trim.translate(sx * (COUNTER_HALF_WIDTH + 0.06), -0.23, 0);
      darkParts.push(trim);

      const wing = new THREE.BoxGeometry(3.6, 0.3, CHUNK_LENGTH);
      wing.translate(sx * (COUNTER_HALF_WIDTH + 1.9), -0.35, 0);
      wingParts.push(wing);

      const wall = new THREE.BoxGeometry(0.3, 10, CHUNK_LENGTH);
      wall.translate(sx * 6.4, 3.8, 0);
      wallParts.push(wall);

      for (const shelfY of [1.5, 3.2, 4.9]) {
        const shelf = new THREE.BoxGeometry(1.15, 0.08, CHUNK_LENGTH);
        shelf.translate(sx * 5.65, shelfY, 0);
        darkParts.push(shelf);
      }

      const hangRail = new THREE.CylinderGeometry(0.025, 0.025, CHUNK_LENGTH, 6);
      hangRail.rotateX(Math.PI / 2);
      hangRail.translate(sx * 5.15, 4.42, 0);
      darkParts.push(hangRail);

      for (const pz of [-5.5, 0, 5.5]) {
        const post = new THREE.BoxGeometry(0.08, 6.2, 0.08);
        post.translate(sx * 5.15, 2.8, pz);
        darkParts.push(post);
      }
    }

    const ceiling = new THREE.BoxGeometry(13.2, 0.3, CHUNK_LENGTH);
    ceiling.translate(0, 8.6, 0);
    darkParts.push(ceiling);

    const rod = new THREE.CylinderGeometry(0.03, 0.03, 2.2, 6);
    rod.translate(0, 7.4, 0);
    darkParts.push(rod);

    const wings = mergeGeometries(wingParts, false);
    const walls = mergeGeometries(wallParts, false);
    const darkMetal = mergeGeometries(darkParts, false);
    for (const g of wingParts) g.dispose();
    for (const g of wallParts) g.dispose();
    for (const g of darkParts) g.dispose();

    const shade = new THREE.ConeGeometry(0.65, 0.42, 12);
    shade.translate(0, 6.25, 0);

    const bulb = new THREE.SphereGeometry(0.18, 10, 8);
    bulb.translate(0, 6.02, 0);

    return { counter, wings, walls, darkMetal, shade, bulb };
  }

  private createSteamTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext('2d')!;
    const g = ctx.createRadialGradient(64, 64, 6, 64, 64, 60);
    g.addColorStop(0, 'rgba(255, 252, 245, 0.95)');
    g.addColorStop(0.45, 'rgba(245, 232, 218, 0.55)');
    g.addColorStop(1, 'rgba(240, 220, 200, 0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private createFlameTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 256;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, 128, 256);

    // Outer fiery orange-red teardrop plume
    const outer = ctx.createRadialGradient(64, 188, 10, 64, 148, 96);
    outer.addColorStop(0.0, 'rgba(255, 248, 210, 1.0)');
    outer.addColorStop(0.28, 'rgba(255, 168, 36, 0.94)');
    outer.addColorStop(0.62, 'rgba(255, 72, 12, 0.65)');
    outer.addColorStop(1.0, 'rgba(180, 20, 0, 0.0)');
    ctx.save();
    ctx.scale(0.66, 1.0);
    ctx.fillStyle = outer;
    ctx.beginPath();
    ctx.arc(64 / 0.66, 152, 92, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Tall bright inner flame tongue
    const tongue = ctx.createLinearGradient(64, 244, 64, 16);
    tongue.addColorStop(0.0, 'rgba(140, 220, 255, 0.92)');
    tongue.addColorStop(0.18, 'rgba(255, 250, 214, 0.98)');
    tongue.addColorStop(0.55, 'rgba(255, 138, 22, 0.85)');
    tongue.addColorStop(0.85, 'rgba(255, 52, 8, 0.42)');
    tongue.addColorStop(1.0, 'rgba(255, 30, 0, 0.0)');
    ctx.fillStyle = tongue;
    ctx.beginPath();
    ctx.moveTo(64, 14);
    ctx.bezierCurveTo(96, 86, 108, 180, 92, 236);
    ctx.quadraticCurveTo(64, 254, 36, 236);
    ctx.bezierCurveTo(20, 180, 32, 86, 64, 14);
    ctx.fill();

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private createPanShadowTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext('2d')!;
    const g = ctx.createRadialGradient(64, 64, 8, 64, 64, 58);
    g.addColorStop(0, 'rgba(8, 5, 4, 0.92)');
    g.addColorStop(0.55, 'rgba(12, 8, 6, 0.52)');
    g.addColorStop(1, 'rgba(12, 8, 6, 0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private buildHazardPools(): void {
    // Pool 4 rolling chef knives
    const stripGeo = new THREE.PlaneGeometry(0.92, 11.0);
    for (let i = 0; i < 4; i++) {
      const pivot = new THREE.Group();
      pivot.visible = false;

      const bladeGroup = new THREE.Group();
      const knifeMesh = this.assets.props.ChefKnife.clone();
      knifeMesh.position.set(0, -0.12, 0);
      knifeMesh.scale.setScalar(0.95);
      bladeGroup.add(knifeMesh);
      bladeGroup.position.y = 0.34;
      pivot.add(bladeGroup);

      const warningMat = new THREE.MeshBasicMaterial({
        color: 0xff3b24,
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const warningStrip = new THREE.Mesh(stripGeo, warningMat);
      warningStrip.rotation.x = -Math.PI / 2;
      warningStrip.position.set(0, 0.016, 5.2);
      pivot.add(warningStrip);

      this.scene.add(pivot);
      this.knives.push({
        active: false,
        launched: false,
        scored: false,
        chunkIndex: -1,
        x: 0,
        z: 0,
        speed: 8.5,
        spinAngle: 0,
        pivot,
        bladeGroup,
        warningStrip,
        warningMat,
      });
    }

    // Pool 6 hot steam vents (4 puffs each instead of 6)
    const puffGeo = new THREE.PlaneGeometry(0.95, 0.95);
    const ringGeo = new THREE.RingGeometry(0.46, 0.64, 20);
    for (let i = 0; i < 6; i++) {
      const root = new THREE.Group();
      root.visible = false;

      const grate = this.assets.props.SteamVent.clone();
      grate.position.set(0, 0.0, 0);
      root.add(grate);

      const glowMat = new THREE.MeshBasicMaterial({
        color: 0xff5a1f,
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const glowRing = new THREE.Mesh(ringGeo, glowMat);
      glowRing.rotation.x = -Math.PI / 2;
      glowRing.position.y = 0.022;
      root.add(glowRing);

      const puffs: Array<{ mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; seed: number }> = [];
      for (let j = 0; j < 4; j++) {
        const mat = new THREE.MeshBasicMaterial({
          map: this.steamPuffTex,
          color: j % 2 === 0 ? 0xfff8f0 : 0xffdfbf,
          transparent: true,
          opacity: 0.0,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const mesh = new THREE.Mesh(puffGeo, mat);
        mesh.visible = false;
        root.add(mesh);
        puffs.push({ mesh, mat, seed: j * 1.37 + i * 0.73 });
      }

      this.scene.add(root);
      this.steamVents.push({
        active: false,
        scored: false,
        eruptSoundPlayed: false,
        chunkIndex: -1,
        x: 0,
        z: 0,
        phaseOffset: 0,
        cycleDuration: 4.1,
        state: 'idle',
        root,
        glowRing,
        glowMat,
        puffs,
      });
    }

    // Pool 6 embedded gas stove fire-burst burners (コンロから飛び出る炎)
    const plateGeo = new THREE.BoxGeometry(1.18, 0.032, 1.18);
    // Merge well + trivetRing + 4 prongs into ONE shared cast-iron geometry per burner (6 meshes -> 1)
    const ironParts: THREE.BufferGeometry[] = [];
    const wellPart = new THREE.CylinderGeometry(0.46, 0.48, 0.038, 16);
    wellPart.translate(0, 0.024, 0);
    ironParts.push(wellPart);
    const trivetRingPart = new THREE.TorusGeometry(0.45, 0.03, 6, 18);
    trivetRingPart.rotateX(Math.PI / 2);
    trivetRingPart.translate(0, 0.062, 0);
    ironParts.push(trivetRingPart);
    for (let p = 0; p < 4; p++) {
      const ang = (p * Math.PI) / 2 + Math.PI / 4;
      const prongPart = new THREE.BoxGeometry(0.095, 0.052, 0.42);
      prongPart.rotateY(-ang + Math.PI / 2);
      prongPart.translate(Math.cos(ang) * 0.31, 0.064, Math.sin(ang) * 0.31);
      ironParts.push(prongPart);
    }
    const burnerIronGeo = mergeGeometries(ironParts, false);
    for (const g of ironParts) g.dispose();

    const coilGeo = new THREE.TorusGeometry(0.28, 0.036, 8, 18);
    const capGeo = new THREE.CylinderGeometry(0.15, 0.18, 0.042, 14);
    const burnerGlowRingGeo = new THREE.RingGeometry(0.55, 0.72, 22);
    const shimmerRingGeo = new THREE.TorusGeometry(0.42, 0.022, 6, 18);
    const coreConeGeo = new THREE.ConeGeometry(0.26, 1.45, 12, 1, true);
    const flamePlaneGeo = new THREE.PlaneGeometry(1.18, 2.35);
    const emberGeo = new THREE.BoxGeometry(0.055, 0.095, 0.055);
    const brassCapMat = new THREE.MeshStandardMaterial({
      color: 0x3b2c20,
      roughness: 0.38,
      metalness: 0.84,
    });

    for (let i = 0; i < 6; i++) {
      const root = new THREE.Group();
      root.visible = false;

      // Brushed stainless drip plate flush on counter
      const plate = new THREE.Mesh(plateGeo, this.steelMat);
      plate.position.y = 0.016;
      plate.receiveShadow = true;
      root.add(plate);

      // Merged dark cast-iron burner well + trivet ring + 4 prongs (五徳)
      const ironMesh = new THREE.Mesh(burnerIronGeo, this.darkMetalMat);
      root.add(ironMesh);

      // Emissive gas burner coil ring (glows orange-red during telegraph, blazing during eruption)
      const coilMat = new THREE.MeshStandardMaterial({
        color: 0x2b221e,
        emissive: 0xff4408,
        emissiveIntensity: 0.15,
        roughness: 0.4,
        metalness: 0.68,
      });
      const coil = new THREE.Mesh(coilGeo, coilMat);
      coil.rotation.x = Math.PI / 2;
      coil.position.y = 0.058;
      root.add(coil);

      const cap = new THREE.Mesh(capGeo, brassCapMat);
      cap.position.y = 0.068;
      root.add(cap);

      // Counter telegraph warning ring
      const glowMat = new THREE.MeshBasicMaterial({
        color: 0xff5a12,
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
      });
      const glowRing = new THREE.Mesh(burnerGlowRingGeo, glowMat);
      glowRing.rotation.x = -Math.PI / 2;
      glowRing.position.y = 0.028;
      root.add(glowRing);

      // Rising heat shimmer telegraph ring
      const shimmerMat = new THREE.MeshBasicMaterial({
        color: 0xff9a36,
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const shimmerRing = new THREE.Mesh(shimmerRingGeo, shimmerMat);
      shimmerRing.rotation.x = Math.PI / 2;
      shimmerRing.visible = false;
      root.add(shimmerRing);

      // Hot inner flame jet core cone
      const coreMat = new THREE.MeshBasicMaterial({
        color: 0xfff0b8,
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
      });
      const coreCone = new THREE.Mesh(coreConeGeo, coreMat);
      coreCone.position.y = 0.78;
      coreCone.visible = false;
      root.add(coreCone);

      // 4 crossed vertical flame tongues for full 3D volumetric fire jet with lower overdraw
      const flames: Array<{ mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; baseAngle: number; seed: number }> = [];
      for (let f = 0; f < 4; f++) {
        const mat = new THREE.MeshBasicMaterial({
          map: this.flameJetTex,
          color: f % 2 === 0 ? 0xffbb52 : 0xff7728,
          transparent: true,
          opacity: 0.0,
          depthWrite: false,
          side: THREE.DoubleSide,
          blending: THREE.AdditiveBlending,
        });
        const mesh = new THREE.Mesh(flamePlaneGeo, mat);
        const baseAngle = (f / 4) * Math.PI;
        mesh.rotation.y = baseAngle;
        mesh.position.y = 1.15;
        mesh.visible = false;
        root.add(mesh);
        flames.push({ mesh, mat, baseAngle, seed: f * 1.37 + i * 0.89 });
      }

      // 5 glowing sparks / rising embers (pilot sparks during telegraph, fiery embers during burst)
      const embers: Array<{ mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; seed: number; radius: number }> = [];
      for (let e = 0; e < 5; e++) {
        const mat = new THREE.MeshBasicMaterial({
          color: e % 3 === 0 ? 0xffe478 : e % 3 === 1 ? 0xff7b1c : 0xff3b0a,
          transparent: true,
          opacity: 0.0,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
        });
        const mesh = new THREE.Mesh(emberGeo, mat);
        mesh.visible = false;
        root.add(mesh);
        embers.push({ mesh, mat, seed: e * 0.91 + i * 1.43, radius: 0.24 + (e % 3) * 0.14 });
      }

      this.scene.add(root);
      this.stoveBurners.push({
        active: false,
        scored: false,
        eruptSoundPlayed: false,
        chunkIndex: -1,
        x: 0,
        z: 0,
        phaseOffset: 0,
        cycleDuration: 4.0,
        state: 'idle',
        root,
        coilMat,
        glowRing,
        glowMat,
        shimmerRing,
        shimmerMat,
        coreCone,
        coreMat,
        flames,
        embers,
      });
    }

    // Pool 4 rolling / falling cast-iron frying pans (転がり落ちるフライパン)
    const panShadowGeo = new THREE.CircleGeometry(0.68, 20);
    const panTargetRingGeo = new THREE.RingGeometry(0.56, 0.74, 24);
    const panStripGeo = new THREE.PlaneGeometry(1.06, 11.5);
    for (let i = 0; i < 4; i++) {
      const root = new THREE.Group();
      root.visible = false;

      const panSpinGroup = new THREE.Group();
      const panMesh = this.assets.props.CastIronSkillet.clone();
      panMesh.position.set(0, -0.1, 0);
      panMesh.scale.setScalar(1.12);
      panSpinGroup.add(panMesh);
      root.add(panSpinGroup);

      // Ground landing shadow + danger telegraph ring + rolling lane strip
      const shadowGroup = new THREE.Group();
      shadowGroup.visible = false;

      const shadowDiscMat = new THREE.MeshBasicMaterial({
        map: this.panShadowTex,
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
      });
      const shadowDisc = new THREE.Mesh(panShadowGeo, shadowDiscMat);
      shadowDisc.rotation.x = -Math.PI / 2;
      shadowDisc.position.y = 0.018;
      shadowGroup.add(shadowDisc);

      const targetRingMat = new THREE.MeshBasicMaterial({
        color: 0xff5a1f,
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
      });
      const targetRing = new THREE.Mesh(panTargetRingGeo, targetRingMat);
      targetRing.rotation.x = -Math.PI / 2;
      targetRing.position.y = 0.024;
      shadowGroup.add(targetRing);

      const warningMat = new THREE.MeshBasicMaterial({
        color: 0xff6b24,
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const warningStrip = new THREE.Mesh(panStripGeo, warningMat);
      warningStrip.rotation.x = -Math.PI / 2;
      warningStrip.position.set(0, 0.017, 5.4);
      shadowGroup.add(warningStrip);

      this.scene.add(root);
      this.scene.add(shadowGroup);
      this.fallingPans.push({
        active: false,
        scored: false,
        chunkIndex: -1,
        side: 1,
        state: 'idle',
        stateTimer: 0,
        startX: 4.5,
        targetX: 0,
        x: 0,
        y: 2.75,
        z: 0,
        vx: 0,
        vy: 0,
        speed: 6.2,
        bounceCount: 0,
        spinAngle: 0,
        tumbleRoll: 0,
        root,
        panSpinGroup,
        shadowGroup,
        shadowDisc,
        shadowDiscMat,
        targetRing,
        targetRingMat,
        warningStrip,
        warningMat,
      });
    }
  }

  private buildStaticCounterFloorCollider(): void {
    const floorBody = this.world.createRigidBody(this.rapier.RigidBodyDesc.fixed());
    this.world.createCollider(
      this.rapier.ColliderDesc.cuboid(COUNTER_HALF_WIDTH + 0.4, 0.5, 5000)
        .setTranslation(0, -0.5, -2500)
        .setFriction(0.6)
        .setRestitution(0.15),
      floorBody,
    );
  }

  private disableSubtreeShadows(root: THREE.Object3D): void {
    root.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.castShadow = false;
        o.receiveShadow = false;
      }
    });
  }

  private buildBackdrop(assets: LoadedAssets): void {
    const backWall = new THREE.Mesh(new THREE.PlaneGeometry(24, 14), this.tileMat);
    backWall.position.set(0, 4.5, -6.0);
    this.backdropGroup.add(backWall);

    const hood = new THREE.Mesh(new THREE.BoxGeometry(14, 2.2, 3.2), this.steelMat);
    hood.position.set(0, 7.6, -4.4);
    this.backdropGroup.add(hood);

    const hoodLight = new THREE.Mesh(new THREE.PlaneGeometry(11.5, 0.45), this.lampGlowMat);
    hoodLight.position.set(0, 6.48, -3.9);
    hoodLight.rotation.x = Math.PI / 2;
    this.backdropGroup.add(hoodLight);

    const stove = new THREE.Mesh(new THREE.BoxGeometry(12, 2.2, 2.4), this.steelMat);
    stove.position.set(0, -0.2, -3.8);
    this.backdropGroup.add(stove);

    const flameMat = new THREE.MeshBasicMaterial({
      color: 0x38b6ff,
      transparent: true,
      opacity: 0.85,
    });
    const backFlameGeo = new THREE.TorusGeometry(0.68, 0.08, 6, 16);
    for (const sx of [-3.6, 3.5]) {
      const pot = assets.props.CopperPotTall.clone();
      pot.scale.setScalar(1.35);
      pot.position.set(sx, 0.9, -3.5);
      this.disableSubtreeShadows(pot);
      this.backdropGroup.add(pot);

      const flame = new THREE.Mesh(backFlameGeo, flameMat);
      flame.rotation.x = Math.PI / 2;
      flame.position.set(sx, 0.94, -3.5);
      this.backdropGroup.add(flame);
      this.burnerFlames.push(flame);
    }

    const backKettle = assets.props.CopperKettle.clone();
    backKettle.scale.setScalar(1.2);
    backKettle.position.set(-1.95, 0.9, -3.35);
    backKettle.rotation.y = 0.55;
    this.disableSubtreeShadows(backKettle);
    this.backdropGroup.add(backKettle);

    const backSkillet = assets.props.CastIronSkillet.clone();
    backSkillet.scale.setScalar(1.15);
    backSkillet.position.set(1.95, 0.9, -3.25);
    backSkillet.rotation.y = -2.2;
    this.disableSubtreeShadows(backSkillet);
    this.backdropGroup.add(backSkillet);

    const backCrock = assets.props.UtensilCrock.clone();
    backCrock.scale.setScalar(1.15);
    backCrock.position.set(-5.1, 0.9, -3.4);
    this.disableSubtreeShadows(backCrock);
    this.backdropGroup.add(backCrock);

    const backSpices = assets.props.SpiceJarRack.clone();
    backSpices.scale.setScalar(1.25);
    backSpices.position.set(5.05, 0.9, -3.3);
    backSpices.rotation.y = -0.35;
    this.disableSubtreeShadows(backSpices);
    this.backdropGroup.add(backSpices);

    const bust = assets.chefBustModel.clone();
    bust.scale.setScalar(1.75);
    this.chefHeadPivot = bust.getObjectByName('ChefHeadPivot') ?? null;
    this.chefLeftArmPivot = bust.getObjectByName('ChefArmLeftPivot') ?? null;
    this.chefRightArmPivot = bust.getObjectByName('ChefArmRightPivot') ?? null;
    this.chefBustPivot.add(bust);
    this.chefBustPivot.position.set(0, 0.25, -1.2);
    this.backdropGroup.add(this.chefBustPivot);

    this.scene.add(this.backdropGroup);
  }

  private createChunkShell(): ActiveChunk {
    const group = new THREE.Group();

    const counter = new THREE.Mesh(this.sharedCounterGeo, this.woodMat);
    counter.receiveShadow = true;
    group.add(counter);

    const wings = new THREE.Mesh(this.sharedWingsGeo, this.steelMat);
    group.add(wings);

    const walls = new THREE.Mesh(this.sharedWallsGeo, this.tileMat);
    group.add(walls);

    const darkMetal = new THREE.Mesh(this.sharedDarkMetalGeo, this.darkMetalMat);
    group.add(darkMetal);

    const shade = new THREE.Mesh(this.sharedShadeGeo, this.lampShadeMat);
    group.add(shade);

    const bulb = new THREE.Mesh(this.sharedBulbGeo, this.lampGlowMat);
    group.add(bulb);

    const obstacleGroup = new THREE.Group();
    group.add(obstacleGroup);
    this.scene.add(group);

    return {
      index: -1,
      zCenter: 0,
      group,
      obstacleGroup,
      colliders: [],
      coverZones: [],
      decorRefs: [],
    };
  }

  private buildDecorativePropInstances(): void {
    type Placement = { chunkIdx: number; key: PropKey; matrix: THREE.Matrix4 };
    const byKey = new Map<PropKey, Placement[]>();

    const dummy = new THREE.Object3D();
    const record = (
      chunkIdx: number,
      key: PropKey,
      x: number,
      y: number,
      z: number,
      s: number,
      rx = 0,
      ry = 0,
      rz = 0,
    ) => {
      dummy.position.set(x, y, z);
      dummy.rotation.set(rx, ry, rz);
      dummy.scale.setScalar(s);
      dummy.updateMatrix();
      let list = byKey.get(key);
      if (!list) {
        list = [];
        byKey.set(key, list);
      }
      list.push({ chunkIdx, key, matrix: dummy.matrix.clone() });
    };

    for (let c = 0; c < this.chunks.length; c++) {
      const variant = c % 3;
      for (const sx of [-1, 1]) {
        const sideLayouts: Array<Array<{ key: PropKey; xOff: number; y: number; z: number; s: number; rotY?: number }>> = [
          [
            // Stainless side wing props
            { key: 'GlassBottle', xOff: 3.45, y: -0.2, z: -5.2, s: 1.05 },
            { key: 'SpiceJarRack', xOff: 3.65, y: -0.2, z: -2.6, s: 1.05, rotY: sx * 0.45 },
            { key: 'CopperPot', xOff: 4.15, y: -0.2, z: -0.2, s: 0.95 },
            { key: 'PlateStack', xOff: 3.75, y: -0.2, z: 2.5, s: 0.96, rotY: sx * 0.2 },
            { key: 'UtensilCrock', xOff: 3.42, y: -0.2, z: 5.2, s: 0.98, rotY: sx * 0.8 },
            // Shelf tier 1 (y = 1.54)
            { key: 'CeramicBowlStack', xOff: 5.55, y: 1.54, z: -5.4, s: 0.90 },
            { key: 'CopperKettle', xOff: 5.50, y: 1.54, z: -1.6, s: 0.95, rotY: sx > 0 ? Math.PI : 0 },
            { key: 'GlassBottle', xOff: 5.55, y: 1.54, z: 2.4, s: 0.95 },
            { key: 'BlueCup', xOff: 5.55, y: 1.54, z: 5.4, s: 1.05 },
            // Shelf tier 2 (y = 3.24)
            { key: 'PlateStack', xOff: 5.55, y: 3.24, z: -4.2, s: 0.88 },
            { key: 'CopperPot', xOff: 5.55, y: 3.24, z: -0.4, s: 0.88 },
            { key: 'SpiceJarRack', xOff: 5.55, y: 3.24, z: 3.6, s: 0.96, rotY: Math.PI * 0.5 },
            // Shelf tier 3 (y = 4.94)
            { key: 'CopperPotTall', xOff: 5.55, y: 4.94, z: -2.0, s: 0.82 },
          ],
          [
            // Stainless side wing props
            { key: 'CastIronSkillet', xOff: 3.85, y: -0.2, z: -5.0, s: 0.95, rotY: sx * 1.15 },
            { key: 'UtensilCrock', xOff: 3.48, y: -0.2, z: -2.0, s: 1.02, rotY: sx * -0.4 },
            { key: 'CopperKettle', xOff: 3.92, y: -0.2, z: 1.1, s: 0.96, rotY: sx * 2.2 },
            { key: 'VeggieCuttingBoard', xOff: 3.85, y: -0.2, z: 4.4, s: 0.86, rotY: Math.PI * 0.5 },
            // Shelf tier 1 (y = 1.54)
            { key: 'SpiceJarRack', xOff: 5.55, y: 1.54, z: -4.6, s: 1.0, rotY: Math.PI * 0.5 },
            { key: 'PlateStack', xOff: 5.55, y: 1.54, z: -0.8, s: 0.90 },
            { key: 'UtensilCrock', xOff: 5.55, y: 1.54, z: 3.2, s: 0.92 },
            // Shelf tier 2 (y = 3.24)
            { key: 'CopperKettle', xOff: 5.52, y: 3.24, z: -3.5, s: 0.92, rotY: sx > 0 ? 2.6 : 0.4 },
            { key: 'GlassBottle', xOff: 5.55, y: 3.24, z: 0.6, s: 0.95 },
            { key: 'CeramicBowlStack', xOff: 5.55, y: 3.24, z: 4.4, s: 0.88 },
            // Shelf tier 3 (y = 4.94)
            { key: 'CopperPot', xOff: 5.55, y: 4.94, z: 1.0, s: 0.85 },
          ],
          [
            // Stainless side wing props
            { key: 'PlateStack', xOff: 3.82, y: -0.2, z: -4.8, s: 0.95 },
            { key: 'BlueCup', xOff: 3.32, y: -0.2, z: -1.8, s: 1.05 },
            { key: 'CastIronSkillet', xOff: 3.95, y: -0.2, z: 1.0, s: 0.95, rotY: sx * -0.9 },
            { key: 'SpiceJarRack', xOff: 3.55, y: -0.2, z: 4.6, s: 1.02, rotY: sx * -0.35 },
            // Shelf tier 1 (y = 1.54)
            { key: 'GlassBottle', xOff: 5.55, y: 1.54, z: -5.0, s: 0.98 },
            { key: 'CopperPot', xOff: 5.55, y: 1.54, z: -1.2, s: 0.90 },
            { key: 'SpiceJarRack', xOff: 5.55, y: 1.54, z: 2.8, s: 0.96, rotY: Math.PI * 0.5 },
            // Shelf tier 2 (y = 3.24)
            { key: 'UtensilCrock', xOff: 5.55, y: 3.24, z: -4.0, s: 0.90 },
            { key: 'CeramicBowlStack', xOff: 5.55, y: 3.24, z: 0.4, s: 0.88 },
            { key: 'CopperKettle', xOff: 5.52, y: 3.24, z: 4.4, s: 0.90, rotY: sx > 0 ? Math.PI : 0 },
            // Shelf tier 3 (y = 4.94)
            { key: 'CopperPotTall', xOff: 5.55, y: 4.94, z: -2.0, s: 0.82 },
          ],
        ];

        const chosenLayout = sideLayouts[(variant + (sx > 0 ? 1 : 0)) % sideLayouts.length];
        for (const dp of chosenLayout) {
          record(c, dp.key, sx * dp.xOff, dp.y, dp.z, dp.s, 0, dp.rotY ?? 0, 0);
        }

        // Hanging cast-iron skillet suspended along the upper rail
        record(
          c,
          'CastIronSkillet',
          sx * 5.02,
          3.65,
          0,
          0.76,
          0,
          sx > 0 ? -Math.PI * 0.5 : Math.PI * 0.5,
          Math.PI * 0.5,
        );
      }
    }

    // Build ONE InstancedMesh per (propKey, leafMesh) across all chunks (~350 -> ~20 draw calls)
    for (const [key, placements] of byKey.entries()) {
      const template = this.assets.props[key];
      template.updateMatrixWorld(true);
      const invRoot = template.matrixWorld.clone().invert();

      const leaves: Array<{ mesh: THREE.Mesh; localMatrix: THREE.Matrix4 }> = [];
      template.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          const localMatrix = invRoot.clone().multiply(obj.matrixWorld);
          leaves.push({ mesh: obj, localMatrix });
        }
      });

      for (const leaf of leaves) {
        const instMesh = new THREE.InstancedMesh(leaf.mesh.geometry, leaf.mesh.material, placements.length);
        instMesh.castShadow = false;
        instMesh.receiveShadow = false;
        instMesh.frustumCulled = false;

        for (let idx = 0; idx < placements.length; idx++) {
          const p = placements[idx];
          const localMatrix = p.matrix.clone().multiply(leaf.localMatrix);
          instMesh.setMatrixAt(idx, localMatrix);
          this.chunks[p.chunkIdx].decorRefs.push({
            instMesh,
            instanceIndex: idx,
            localMatrix,
          });
        }
        instMesh.instanceMatrix.needsUpdate = true;
        this.scene.add(instMesh);
        this.decorInstancedMeshes.push(instMesh);
      }
    }
  }

  private syncChunkDecorInstances(chunk: ActiveChunk): void {
    const zOff = chunk.zCenter;
    for (let i = 0; i < chunk.decorRefs.length; i++) {
      const ref = chunk.decorRefs[i];
      this.tmpMat4.copy(ref.localMatrix);
      this.tmpMat4.elements[14] += zOff;
      ref.instMesh.setMatrixAt(ref.instanceIndex, this.tmpMat4);
      ref.instMesh.instanceMatrix.needsUpdate = true;
    }
  }

  private acquirePropMesh(prop: PropKey): THREE.Object3D {
    const pool = this.obstaclePool.get(prop);
    if (pool && pool.length > 0) {
      const reused = pool.pop()!;
      reused.rotation.set(0, 0, 0);
      reused.scale.set(1, 1, 1);
      return reused;
    }
    const created = this.assets.props[prop].clone();
    created.userData.propKey = prop;
    return created;
  }

  private releasePropMesh(mesh: THREE.Object3D): void {
    const key = mesh.userData.propKey as PropKey | undefined;
    if (!key) return;
    let pool = this.obstaclePool.get(key);
    if (!pool) {
      pool = [];
      this.obstaclePool.set(key, pool);
    }
    pool.push(mesh);
  }

  private clearChunkObstacles(chunk: ActiveChunk): void {
    while (chunk.obstacleGroup.children.length > 0) {
      const child = chunk.obstacleGroup.children[chunk.obstacleGroup.children.length - 1];
      chunk.obstacleGroup.remove(child);
      this.releasePropMesh(child);
    }
    for (const col of chunk.colliders) {
      this.world.removeCollider(col, false);
    }
    chunk.colliders.length = 0;
    chunk.coverZones.length = 0;

    // Release any hazards bound to this recycled chunk index
    if (chunk.index >= 0) {
      for (const k of this.knives) {
        if (k.chunkIndex === chunk.index) {
          k.active = false;
          k.pivot.visible = false;
          k.chunkIndex = -1;
        }
      }
      for (const v of this.steamVents) {
        if (v.chunkIndex === chunk.index) {
          v.active = false;
          v.root.visible = false;
          v.chunkIndex = -1;
        }
      }
      for (const f of this.stoveBurners) {
        if (f.chunkIndex === chunk.index) {
          f.active = false;
          f.root.visible = false;
          f.chunkIndex = -1;
        }
      }
      for (const p of this.fallingPans) {
        if (p.chunkIndex === chunk.index) {
          p.active = false;
          p.root.visible = false;
          p.shadowGroup.visible = false;
          p.chunkIndex = -1;
        }
      }
    }
  }

  private placeStaticProp(
    chunk: ActiveChunk,
    prop: PropKey,
    worldX: number,
    localZ: number,
    rotY = 0,
    scale = 1.0,
  ): void {
    const worldZ = chunk.zCenter + localZ;
    const mesh = this.acquirePropMesh(prop);
    mesh.position.set(worldX, 0, localZ);
    if (rotY !== 0) mesh.rotation.y = rotY;
    if (scale !== 1.0) mesh.scale.setScalar(scale);
    chunk.obstacleGroup.add(mesh);
    this.addObstacleColliders(chunk, prop, worldX, worldZ, scale);
  }

  private spawnSteamVent(chunkIndex: number, worldX: number, worldZ: number): boolean {
    const slot = this.steamVents.find((v) => !v.active);
    if (!slot) return false;
    slot.active = true;
    slot.scored = false;
    slot.eruptSoundPlayed = false;
    slot.chunkIndex = chunkIndex;
    slot.x = worldX;
    slot.z = worldZ;
    slot.phaseOffset = Math.random() * 4.0;
    slot.cycleDuration = 3.8 + Math.random() * 0.7;
    slot.state = 'idle';
    slot.root.position.set(worldX, 0, worldZ);
    slot.root.visible = true;
    return true;
  }

  private spawnStoveBurner(
    chunkIndex: number,
    worldX: number,
    worldZ: number,
    difficulty: number,
  ): boolean {
    const slot = this.stoveBurners.find((f) => !f.active);
    if (!slot) return false;
    slot.active = true;
    slot.scored = false;
    slot.eruptSoundPlayed = false;
    slot.chunkIndex = chunkIndex;
    slot.x = worldX;
    slot.z = worldZ;
    slot.phaseOffset = Math.random() * 4.0;
    slot.cycleDuration = Math.max(2.9, 4.0 - difficulty * 0.65) + Math.random() * 0.45;
    slot.state = 'idle';
    slot.root.position.set(worldX, 0, worldZ);
    slot.root.visible = true;
    slot.coilMat.emissiveIntensity = 0.2;
    slot.glowMat.opacity = 0.08;
    slot.shimmerRing.visible = false;
    slot.coreCone.visible = false;
    for (const fl of slot.flames) fl.mesh.visible = false;
    for (const em of slot.embers) em.mesh.visible = false;
    return true;
  }

  private spawnFallingPan(
    chunkIndex: number,
    targetLaneX: number,
    worldZ: number,
    difficulty: number,
  ): boolean {
    const slot = this.fallingPans.find((p) => !p.active);
    if (!slot) return false;
    const side: 1 | -1 = targetLaneX < 0 ? -1 : targetLaneX > 0 ? 1 : Math.random() < 0.5 ? -1 : 1;
    slot.active = true;
    slot.scored = false;
    slot.chunkIndex = chunkIndex;
    slot.side = side;
    slot.state = 'idle';
    slot.stateTimer = 0;
    slot.startX = side * 4.55;
    slot.targetX = targetLaneX;
    slot.x = slot.startX;
    slot.y = 2.85;
    slot.z = worldZ;
    slot.vx = 0;
    slot.vy = 0;
    slot.speed = 5.4 + difficulty * 3.4 + Math.random() * 1.1;
    slot.bounceCount = 0;
    slot.spinAngle = Math.random() * Math.PI * 2;
    slot.tumbleRoll = 0;

    slot.root.position.set(slot.x, slot.y, slot.z);
    slot.panSpinGroup.rotation.set(0.25, side > 0 ? Math.PI : 0, side * 0.35);
    slot.root.visible = true;

    slot.shadowGroup.position.set(slot.targetX, 0, slot.z);
    slot.shadowGroup.visible = false;
    slot.shadowDiscMat.opacity = 0;
    slot.targetRingMat.opacity = 0;
    slot.warningMat.opacity = 0;
    return true;
  }

  private spawnRollingKnife(chunkIndex: number, worldX: number, worldZ: number, difficulty: number): boolean {
    const slot = this.knives.find((k) => !k.active);
    if (!slot) return false;
    slot.active = true;
    slot.launched = false;
    slot.scored = false;
    slot.chunkIndex = chunkIndex;
    slot.x = worldX;
    slot.z = worldZ;
    slot.speed = 6.2 + difficulty * 3.8 + Math.random() * 1.4;
    slot.spinAngle = Math.random() * Math.PI * 2;
    slot.pivot.position.set(worldX, 0, worldZ);
    slot.pivot.visible = true;
    slot.warningMat.opacity = 0;
    return true;
  }

  private pickRandomObstacle(effectiveIndex: number, allowTall: boolean): PropKey {
    // Gradually unlock kitchen prop variety as distance/level increases
    // Tier 1 (chunk 1+): approachable low/medium everyday kitchenware
    const pool: PropKey[] = ['CuttingBoard', 'PlateStack', 'GlassBottle', 'BlueCup', 'CeramicBowlStack'];
    // Tier 2 (chunk 3+): classic cookware
    if (effectiveIndex >= 3) {
      pool.push('CopperPot', 'CastIronSkillet', 'VeggieCuttingBoard');
    }
    // Tier 3 (chunk 5+): bulkier/taller station props
    if (effectiveIndex >= 5) {
      pool.push('CopperKettle', 'SpiceJarRack', 'UtensilCrock');
    }
    // Tier 4 (chunk 7+): tall hero stockpot
    if (allowTall && effectiveIndex >= 7) {
      pool.push('CopperPotTall', 'CopperPot');
    }
    return pool[Math.floor(Math.random() * pool.length)];
  }

  private pickEdgeClutterProp(effectiveIndex: number): PropKey {
    const pool: PropKey[] =
      effectiveIndex >= 5
        ? ['GlassBottle', 'BlueCup', 'SpiceJarRack', 'UtensilCrock']
        : ['GlassBottle', 'BlueCup'];
    return pool[Math.floor(Math.random() * pool.length)];
  }

  private populateChunk(chunk: ActiveChunk, chunkIndex: number, speedLevel = 1): void {
    this.clearChunkObstacles(chunk);
    chunk.index = chunkIndex;
    chunk.zCenter = -chunkIndex * CHUNK_LENGTH;
    chunk.group.position.set(0, 0, chunk.zCenter);
    this.syncChunkDecorInstances(chunk);

    // Chunk 0 is always clear down the center so the spawn & title sightline is wide open!
    if (chunkIndex === 0) {
      this.lastStage = 0;
      const leftCrock = this.acquirePropMesh('UtensilCrock');
      leftCrock.position.set(-2.32, 0, -4.4);
      leftCrock.rotation.y = 0.4;
      chunk.obstacleGroup.add(leftCrock);

      const rightBottle = this.acquirePropMesh('GlassBottle');
      rightBottle.position.set(2.35, 0, -4.5);
      chunk.obstacleGroup.add(rightBottle);

      const leftSpices = this.acquirePropMesh('SpiceJarRack');
      leftSpices.position.set(-2.28, 0, -1.5);
      leftSpices.rotation.y = 1.35;
      chunk.obstacleGroup.add(leftSpices);

      const rightKettle = this.acquirePropMesh('CopperKettle');
      rightKettle.position.set(2.26, 0, -1.9);
      rightKettle.scale.setScalar(0.85);
      rightKettle.rotation.y = 2.4;
      chunk.obstacleGroup.add(rightKettle);
      return;
    }

    // Progression scales gently up to ~2000m, then ramps up to full bustling intensity after 2000m
    const chunkDistMeters = chunkIndex * CHUNK_LENGTH;
    const pre2000Progress = THREE.MathUtils.clamp(chunkDistMeters / 2000, 0, 1);
    const post2000Progress = THREE.MathUtils.clamp((chunkDistMeters - 2000) / 1200, 0, 1);
    const earlyEase = 1 - pre2000Progress; // 1.0 at 0m -> 0.0 at 2000m+

    const effectiveIndex = Math.max(chunkIndex, Math.floor((speedLevel - 1) * 2.8) + 1);
    const difficulty = Math.min(1, pre2000Progress * 0.68 + post2000Progress * 0.32);

    // Stage pacing: slightly easier and more spacious before 2000m, reaching peak (stage 4) at 2000m+
    const stage =
      chunkDistMeters < 160
        ? 0
        : chunkDistMeters < 640
          ? 1
          : chunkDistMeters < 1360
            ? 2
            : chunkDistMeters < 2000
              ? 3
              : 4;
    this.lastStage = stage;

    // Progressively shorten Z-spacing and increase rows per 16m chunk as the run advances
    let sliceZs: number[];
    if (stage === 0) {
      // Early start (0..160m): 2 spacious rows (~7.2m apart)
      sliceZs = [3.4, -3.8];
    } else if (stage === 1) {
      // Early-mid (160..640m): 3 balanced rows (~5.0m apart)
      sliceZs = [5.0, 0.0, -5.0];
    } else if (stage === 2) {
      // Mid (640..1360m): mostly 3 rows, occasionally 4 rows
      sliceZs = chunkIndex % 3 === 0 ? [5.8, 2.0, -1.9, -5.8] : [5.1, 0.1, -4.9];
    } else if (stage === 3) {
      // High (1360..2000m): alternate 3 and 4 rows before hitting peak at 2000m
      sliceZs = chunkIndex % 2 === 0 ? [5.8, 2.0, -1.9, -5.8] : [5.1, 0.1, -4.9];
    } else {
      // Peak (2000m+): bustling 4 and 5 rows (~3.05m apart)
      sliceZs = chunkIndex % 2 === 0 ? [6.1, 3.05, 0.0, -3.05, -6.1] : [5.8, 2.0, -1.9, -5.8];
    }

    const isDenseSliceLayout = sliceZs.length >= 4;
    const zJitter = sliceZs.length >= 5 ? 0.32 : sliceZs.length === 4 ? 0.52 : 0.85;
    let propsPlaced = 0;
    const canPlaceMoreProps = (): boolean => propsPlaced < MAX_PROPS_PER_CHUNK;
    const placeCappedProp = (
      prop: PropKey,
      worldX: number,
      localZ: number,
      rotY = 0,
      scale = 1.0,
    ): boolean => {
      if (!canPlaceMoreProps()) return false;
      this.placeStaticProp(chunk, prop, worldX, localZ, rotY, scale);
      propsPlaced += 1;
      return true;
    };

    let archPlacedInChunk = false;
    let ventsPlacedInChunk = 0;
    let stovesPlacedInChunk = 0;
    const maxVentsInChunk = chunkDistMeters >= 1600 ? 2 : 1;
    const maxStovesInChunk = chunkDistMeters >= 1800 ? 2 : 1;
    let knifeLaneUsed = -1;
    let panLaneUsed = -1;

    // Gradual hazard unlocking (slightly more forgiving frequency before 2000m):
    // - Falling frying pan unlocks from chunkIndex >= 5 (~80m)
    // - Rolling chef knife unlocks from chunkIndex >= 9 (~144m)
    // - Simultaneous knife + pan combo unlocks from chunkDistMeters >= 480m (always on distinct lanes)
    const hazardRateMult = 1 - earlyEase * 0.24;
    const panChance = chunkIndex >= 5 ? Math.min(0.64, (0.24 + difficulty * 0.42) * hazardRateMult) : 0;
    if (Math.random() < panChance) {
      const pLane = Math.floor(Math.random() * 3);
      const panZ = chunk.zCenter - 2.6 + (Math.random() - 0.5) * 2.0;
      if (this.spawnFallingPan(chunkIndex, LANE_X[pLane], panZ, difficulty)) {
        panLaneUsed = pLane;
      }
    }

    const allowKnifeWithPan = chunkDistMeters >= 480;
    const knifeChance =
      chunkIndex >= 9 && (panLaneUsed === -1 || allowKnifeWithPan)
        ? Math.min(0.62, (0.22 + difficulty * 0.44) * hazardRateMult)
        : 0;
    if (Math.random() < knifeChance) {
      const candidateLanes = [0, 1, 2].filter((l) => l !== panLaneUsed);
      const kLane = candidateLanes[Math.floor(Math.random() * candidateLanes.length)];
      // Stagger Z deeper than the falling pan so both rollers never form a synchronized wall
      const knifeZ = chunk.zCenter - (panLaneUsed !== -1 ? 6.2 : 5.4);
      if (this.spawnRollingKnife(chunkIndex, LANE_X[kLane], knifeZ, difficulty)) {
        knifeLaneUsed = kLane;
      }
    }

    let justShiftedSafeLane = false;
    let prevSafeHadLowProp = false;

    for (let s = 0; s < sliceZs.length; s++) {
      const localZ = sliceZs[s] + (Math.random() - 0.5) * zJitter;

      // Shift guaranteed safe lane by at most 1 step.
      // On dense 4-5 row layouts, prevent back-to-back lane shifts so every path remains comfortably navigable at top speed.
      if (isDenseSliceLayout && justShiftedSafeLane) {
        justShiftedSafeLane = false;
      } else {
        const stepOptions = [0];
        if (this.safeLane > 0) stepOptions.push(-1);
        if (this.safeLane < 2) stepOptions.push(1);
        const delta = stepOptions[Math.floor(Math.random() * stepOptions.length)];
        this.safeLane = Math.max(0, Math.min(2, this.safeLane + delta));
        justShiftedSafeLane = delta !== 0;
      }

      // Chance to place a PotArch cover tunnel from chunk 2 onward (only on <= 4-row layouts so entry/exit stay clean)
      const archChance = effectiveIndex >= 2 ? 0.34 + difficulty * 0.18 : 0;
      if (!archPlacedInChunk && sliceZs.length <= 4 && s === 1 && Math.random() < archChance) {
        archPlacedInChunk = true;
        prevSafeHadLowProp = false;
        const archX = this.safeLane === 0 ? -0.95 : this.safeLane === 2 ? 0.95 : 0.0;
        placeCappedProp('PotArch', archX, localZ);
        const flankPool: PropKey[] =
          effectiveIndex >= 5
            ? ['GlassBottle', 'CeramicBowlStack', 'UtensilCrock', 'SpiceJarRack', 'CopperKettle']
            : ['GlassBottle', 'BlueCup', 'CeramicBowlStack'];
        if (archX !== 0) {
          const flankX = archX > 0 ? -2.05 : 2.05;
          const pick = flankPool[Math.floor(Math.random() * flankPool.length)];
          placeCappedProp(pick, flankX, localZ);
        } else if (effectiveIndex >= 3) {
          placeCappedProp(Math.random() < 0.5 ? 'GlassBottle' : 'UtensilCrock', -2.18, localZ);
          placeCappedProp(Math.random() < 0.5 ? 'GlassBottle' : 'BlueCup', 2.18, localZ);
        }
        continue;
      }

      // Non-safe lane fill rate & per-row cap ramp up gently before 2000m, then full density at 2000m+
      const baseFillChance =
        stage === 0
          ? 0.38 + pre2000Progress * 0.12
          : stage === 1
            ? 0.48 + difficulty * 0.18
            : stage === 2
              ? 0.58 + difficulty * 0.20
              : stage === 3
                ? 0.68 + difficulty * 0.20
                : Math.min(0.94, 0.74 + difficulty * 0.22);
      const fillChance = baseFillChance * (1 - earlyEase * 0.10);
      const maxNonSafePerSlice = chunkIndex <= 2 ? 1 : 2;
      let nonSafePlacedInSlice = 0;
      let sliceHadSafeLowProp = false;

      // Populate the 3 lanes for this slice
      const laneOrder = Math.random() < 0.5 ? [0, 1, 2] : [2, 1, 0];
      const lastNonSafeLane = laneOrder[2] === this.safeLane ? laneOrder[1] : laneOrder[2];
      for (let li = 0; li < 3; li++) {
        const lane = laneOrder[li];
        // Leave rolling knife & rolling pan lanes clear of tall solid props so they roll cleanly
        if ((lane === knifeLaneUsed || lane === panLaneUsed) && s >= 1) continue;

        const baseX = LANE_X[lane] + (Math.random() - 0.5) * 0.30;
        const clampedX = THREE.MathUtils.clamp(baseX, -2.02, 2.02);

        if (lane === this.safeLane) {
          // On the safe lane: completely open at the start, then occasionally a jumpable low prop (never back-to-back or on a roller lane)
          const lowPropChance = stage === 0 ? 0 : (0.10 + difficulty * 0.18) * (1 - earlyEase * 0.22);
          if (
            !prevSafeHadLowProp &&
            lane !== knifeLaneUsed &&
            lane !== panLaneUsed &&
            Math.random() < lowPropChance
          ) {
            const lowRoll = Math.random();
            const lowProp: PropKey =
              effectiveIndex >= 3
                ? lowRoll < 0.40
                  ? 'VeggieCuttingBoard'
                  : lowRoll < 0.72
                    ? 'CuttingBoard'
                    : 'CastIronSkillet'
                : 'CuttingBoard';
            const lowRot = lowProp === 'CastIronSkillet' ? (clampedX < 0 ? 0.35 : Math.PI - 0.35) : 0;
            if (placeCappedProp(lowProp, clampedX, localZ, lowRot)) {
              sliceHadSafeLowProp = true;
            }
          }
          continue;
        }

        if (nonSafePlacedInSlice >= maxNonSafePerSlice) continue;

        const laneFreeOfRollers = lane !== knifeLaneUsed && lane !== panLaneUsed;

        // Stove fire burner unlocks at chunkIndex >= 6 (~96m)
        if (laneFreeOfRollers && chunkIndex >= 6 && stovesPlacedInChunk < maxStovesInChunk) {
          const stoveChance =
            (stovesPlacedInChunk === 0 ? 0.20 + difficulty * 0.26 : 0.08 + difficulty * 0.14) * hazardRateMult;
          if (Math.random() < stoveChance) {
            if (this.spawnStoveBurner(chunkIndex, clampedX, chunk.zCenter + localZ, difficulty)) {
              stovesPlacedInChunk += 1;
              nonSafePlacedInSlice += 1;
              continue;
            }
          }
        }

        // Hot steam vent unlocks at chunkIndex >= 4 (~64m)
        if (laneFreeOfRollers && chunkIndex >= 4 && ventsPlacedInChunk < maxVentsInChunk) {
          const ventChance =
            (ventsPlacedInChunk === 0 ? 0.19 + difficulty * 0.22 : 0.08 + difficulty * 0.12) * hazardRateMult;
          if (Math.random() < ventChance) {
            if (this.spawnSteamVent(chunkIndex, clampedX, chunk.zCenter + localZ)) {
              ventsPlacedInChunk += 1;
              nonSafePlacedInSlice += 1;
              continue;
            }
          }
        }

        const shouldForceFill =
          stage >= 2 && nonSafePlacedInSlice === 0 && lane === lastNonSafeLane && laneFreeOfRollers;
        if (shouldForceFill || Math.random() < fillChance) {
          const prop = this.pickRandomObstacle(effectiveIndex, true);
          let rotY = (Math.random() - 0.5) * 1.4;
          if (prop === 'CuttingBoard' || prop === 'VeggieCuttingBoard' || prop === 'SpiceJarRack') {
            rotY = 0;
          } else if (prop === 'CastIronSkillet') {
            // Point the skillet handle toward the nearest counter edge so it doesn't visually poke across another lane
            rotY = clampedX < 0 ? Math.PI + (Math.random() - 0.5) * 0.5 : (Math.random() - 0.5) * 0.5;
          }
          if (placeCappedProp(prop, clampedX, localZ, rotY)) {
            nonSafePlacedInSlice += 1;
          }
        }
      }

      prevSafeHadLowProp = sliceHadSafeLowProp;

      // From mid-game onward (stage >= 2), add small peripheral counter-edge clutter on non-safe outer margins
      // to heighten the visual feeling of a progressively more crowded kitchen without narrowing playable lanes.
      if (stage >= 2 && canPlaceMoreProps()) {
        const edgeChance = 0.18 + difficulty * 0.36;
        for (const side of [-1, 1] as const) {
          if (!canPlaceMoreProps()) break;
          const outerLane = side < 0 ? 0 : 2;
          if (this.safeLane === outerLane || knifeLaneUsed === outerLane || panLaneUsed === outerLane) {
            continue;
          }
          if (Math.random() < edgeChance) {
            const edgeProp = this.pickEdgeClutterProp(effectiveIndex);
            const edgeX = side * (2.34 + Math.random() * 0.08);
            const edgeZ = localZ + (side < 0 ? 0.65 : -0.65);
            const edgeRot = edgeProp === 'SpiceJarRack' ? side * Math.PI * 0.5 : (Math.random() - 0.5) * 1.2;
            const edgeScale = 0.74 + Math.random() * 0.08;
            placeCappedProp(edgeProp, edgeX, edgeZ, edgeRot, edgeScale);
          }
        }
      }
    }
  }

  private addObstacleColliders(
    chunk: ActiveChunk,
    prop: PropKey,
    worldX: number,
    worldZ: number,
    scale: number,
  ): void {
    const addBox = (hx: number, hy: number, hz: number, cx: number, cy: number, cz: number) => {
      const col = this.world.createCollider(
        this.rapier.ColliderDesc.cuboid(hx, hy, hz)
          .setTranslation(cx, cy, cz)
          .setFriction(0.35)
          .setRestitution(0.2),
      );
      chunk.colliders.push(col);
    };

    const addCyl = (hy: number, r: number, cx: number, cy: number, cz: number) => {
      const col = this.world.createCollider(
        this.rapier.ColliderDesc.cylinder(hy, r)
          .setTranslation(cx, cy, cz)
          .setFriction(0.35)
          .setRestitution(0.25),
      );
      chunk.colliders.push(col);
    };

    switch (prop) {
      case 'CopperPot':
        addCyl(0.38 * scale, 0.50 * scale, worldX, 0.38 * scale, worldZ);
        break;
      case 'CopperPotTall':
        addCyl(0.68 * scale, 0.53 * scale, worldX, 0.68 * scale, worldZ);
        break;
      case 'CeramicBowlStack':
        addCyl(0.39 * scale, 0.44 * scale, worldX, 0.39 * scale, worldZ);
        break;
      case 'GlassBottle':
        addCyl(0.70 * scale, 0.21 * scale, worldX, 0.70 * scale, worldZ);
        break;
      case 'BlueCup':
        addCyl(0.21 * scale, 0.20 * scale, worldX, 0.21 * scale, worldZ);
        break;
      case 'CuttingBoard':
        addBox(0.82 * scale, 0.13 * scale, 0.46 * scale, worldX, 0.13 * scale, worldZ);
        break;
      case 'VeggieCuttingBoard':
        addBox(0.80 * scale, 0.13 * scale, 0.45 * scale, worldX, 0.13 * scale, worldZ);
        break;
      case 'CastIronSkillet':
        addCyl(0.11 * scale, 0.50 * scale, worldX, 0.11 * scale, worldZ);
        break;
      case 'CopperKettle':
        addCyl(0.46 * scale, 0.44 * scale, worldX, 0.46 * scale, worldZ);
        break;
      case 'SpiceJarRack':
        addBox(0.46 * scale, 0.30 * scale, 0.19 * scale, worldX, 0.30 * scale, worldZ);
        break;
      case 'PlateStack':
        addCyl(0.23 * scale, 0.48 * scale, worldX, 0.23 * scale, worldZ);
        break;
      case 'UtensilCrock':
        addCyl(0.48 * scale, 0.27 * scale, worldX, 0.48 * scale, worldZ);
        break;
      case 'PotArch': {
        addCyl(0.51 * scale, 0.36 * scale, worldX - 1.05 * scale, 0.51 * scale, worldZ);
        addCyl(0.51 * scale, 0.36 * scale, worldX + 1.05 * scale, 0.51 * scale, worldZ);
        addBox(1.46 * scale, 0.09 * scale, 0.64 * scale, worldX, 1.12 * scale, worldZ);
        chunk.coverZones.push({
          minX: worldX - 0.82 * scale,
          maxX: worldX + 0.82 * scale,
          minZ: worldZ - 0.88 * scale,
          maxZ: worldZ + 0.88 * scale,
          roofY: 1.25 * scale,
        });
        break;
      }
      default:
        break;
    }
  }

  public reset(): void {
    this.nextChunkIndex = 0;
    this.safeLane = 1;
    this.lastStage = 0;
    for (const k of this.knives) {
      k.active = false;
      k.launched = false;
      k.scored = false;
      k.chunkIndex = -1;
      k.pivot.visible = false;
    }
    for (const v of this.steamVents) {
      v.active = false;
      v.scored = false;
      v.eruptSoundPlayed = false;
      v.chunkIndex = -1;
      v.root.visible = false;
    }
    for (const f of this.stoveBurners) {
      f.active = false;
      f.scored = false;
      f.eruptSoundPlayed = false;
      f.chunkIndex = -1;
      f.root.visible = false;
    }
    for (const p of this.fallingPans) {
      p.active = false;
      p.scored = false;
      p.chunkIndex = -1;
      p.state = 'idle';
      p.root.visible = false;
      p.shadowGroup.visible = false;
    }
    for (let i = 0; i < this.chunks.length; i++) {
      this.populateChunk(this.chunks[i], this.nextChunkIndex++, 1);
    }
    this.backdropGroup.position.set(0, 0, -29);
  }

  public update(playerX: number, playerZ: number, time: number, speedLevel: number): void {
    for (const chunk of this.chunks) {
      if (chunk.zCenter - playerZ > CHUNK_LENGTH * 0.9) {
        this.populateChunk(chunk, this.nextChunkIndex++, speedLevel);
      }
    }

    this.backdropGroup.position.z = playerZ - 29;
    this.chefBustPivot.position.x = THREE.MathUtils.lerp(
      this.chefBustPivot.position.x,
      playerX * 0.52,
      0.055,
    );
    const breathPhase = time * (2.0 + speedLevel * 0.22);
    this.chefBustPivot.position.y = 0.25 + Math.sin(breathPhase) * 0.055;
    this.chefBustPivot.rotation.y = Math.sin(time * 0.85) * 0.045 + playerX * 0.035;

    // Articulated head tracks the egg down the counter with focused intensity
    if (this.chefHeadPivot) {
      const targetHeadYaw = THREE.MathUtils.clamp(playerX * 0.14, -0.35, 0.35);
      const targetHeadPitch = 0.08 + Math.sin(breathPhase * 0.5) * 0.035;
      const targetHeadRoll = Math.sin(time * 0.7) * 0.03 - playerX * 0.025;
      this.chefHeadPivot.rotation.y = THREE.MathUtils.lerp(this.chefHeadPivot.rotation.y, targetHeadYaw, 0.09);
      this.chefHeadPivot.rotation.x = THREE.MathUtils.lerp(this.chefHeadPivot.rotation.x, targetHeadPitch, 0.08);
      this.chefHeadPivot.rotation.z = THREE.MathUtils.lerp(this.chefHeadPivot.rotation.z, targetHeadRoll, 0.08);
    }
    if (this.chefLeftArmPivot) {
      this.chefLeftArmPivot.rotation.x = Math.sin(breathPhase * 0.8) * 0.04;
      this.chefLeftArmPivot.rotation.z = Math.sin(time * 1.1) * 0.025;
    }
    if (this.chefRightArmPivot) {
      this.chefRightArmPivot.rotation.x = -0.06 + Math.sin(breathPhase * 0.9 + 0.8) * 0.06;
      this.chefRightArmPivot.rotation.z = -Math.sin(time * 1.2) * 0.03;
    }

    for (let i = 0; i < this.burnerFlames.length; i++) {
      const s = 0.95 + Math.sin(time * 14 + i * 2.1) * 0.06;
      this.burnerFlames[i].scale.set(s, s, 1);
    }
  }

  public updateHazards(
    dt: number,
    time: number,
    playerX: number,
    playerY: number,
    playerZ: number,
    isInvincible: boolean,
    checkCollisions: boolean,
    callbacks: HazardCallbacks,
  ): HazardStatus {
    const out = this.hazardStatus;
    out.hazardDanger = 0;
    out.knifeApproaching = false;
    out.panApproaching = false;
    out.fireApproaching = false;

    // 1. Update Rolling Chef Knives
    for (const k of this.knives) {
      if (!k.active) continue;

      const dz = playerZ - k.z; // positive when knife is ahead of player
      if (!k.launched && dz > 0 && dz < 22.0) {
        k.launched = true;
        if (checkCollisions) callbacks.onKnifeLaunch();
      }

      if (k.launched) {
        k.z += k.speed * dt;
        k.spinAngle += dt * 15.0;
        k.pivot.position.set(k.x, 0, k.z);
        // Tumbling/spinning blade rotation across the counter
        k.bladeGroup.rotation.set(k.spinAngle, 0.22, Math.sin(k.spinAngle * 0.5) * 0.18);
        k.bladeGroup.position.y = 0.34 + Math.abs(Math.sin(k.spinAngle)) * 0.12;

        // Pulsing danger lane strip ahead of the blade
        const pulse = 0.24 + Math.sin(time * 24) * 0.12;
        k.warningMat.opacity = dz > -1.0 ? pulse : Math.max(0, k.warningMat.opacity - dt * 2);

        if (dz > -0.5 && dz < 13.0) {
          const laneProx = THREE.MathUtils.clamp(1.2 - Math.abs(playerX - k.x) * 0.55, 0, 1);
          const distProx = THREE.MathUtils.clamp(1 - dz / 13.0, 0, 1);
          out.hazardDanger = Math.max(out.hazardDanger, laneProx * distProx * 0.92);
          if (laneProx > 0.35 && dz < 11.0) out.knifeApproaching = true;
        }

        if (checkCollisions) {
          const absDz = Math.abs(playerZ - k.z);
          const absDx = Math.abs(playerX - k.x);
          if (absDz < 0.46 && absDx < 0.62 && playerY < 0.68) {
            if (isInvincible) {
              if (!k.scored) {
                k.scored = true;
                callbacks.onKnifeDodge(true);
              }
            } else {
              callbacks.onKnifeHit();
              out.hazardDanger = 1;
              out.knifeApproaching = true;
              return out;
            }
          } else if (!k.scored && k.z > playerZ + 0.55 && absDx < 1.38) {
            k.scored = true;
            callbacks.onKnifeDodge(false);
          }
        }

        if (k.z > playerZ + 12.0) {
          k.active = false;
          k.pivot.visible = false;
        }
      } else {
        k.bladeGroup.rotation.set(0, Math.sin(time * 4) * 0.12, 0);
        k.warningMat.opacity = 0;
      }
    }

    // 2. Update Hot Steam Vents
    for (const v of this.steamVents) {
      if (!v.active) continue;

      // Skip animating vents behind the opaque back wall or far behind camera
      if (Math.abs(playerZ - v.z) > 36) {
        if (v.state !== 'idle') {
          v.state = 'idle';
          for (const p of v.puffs) p.mesh.visible = false;
        }
        continue;
      }

      const phase = ((time + v.phaseOffset) % v.cycleDuration) / v.cycleDuration;
      // 0.00..0.44 idle | 0.44..0.70 warning | 0.70..1.00 erupting
      const prevState = v.state;
      if (phase < 0.44) {
        v.state = 'idle';
        v.eruptSoundPlayed = false;
      } else if (phase < 0.70) {
        v.state = 'warning';
      } else {
        v.state = 'erupting';
      }

      const dist = Math.hypot(playerX - v.x, playerZ - v.z);

      if (v.state === 'erupting' && prevState !== 'erupting' && !v.eruptSoundPlayed) {
        v.eruptSoundPlayed = true;
        if (checkCollisions && dist < 13.5) {
          callbacks.onSteamErupt();
        }
      }

      // Visual animation per phase
      if (v.state === 'idle') {
        v.glowMat.opacity = 0.06;
        if (prevState !== 'idle') {
          for (const p of v.puffs) p.mesh.visible = false;
        }
      } else if (v.state === 'warning') {
        const wt = (phase - 0.44) / 0.26;
        v.glowMat.color.setHex(0xff7426);
        v.glowMat.opacity = 0.35 + Math.sin(time * 26) * 0.22 + wt * 0.25;
        v.glowRing.scale.setScalar(0.92 + Math.sin(time * 26) * 0.08);
        for (let i = 0; i < v.puffs.length; i++) {
          const p = v.puffs[i];
          if (i < 2) {
            p.mesh.visible = true;
            const cyc = (time * 2.2 + p.seed) % 1;
            p.mesh.position.set(
              Math.sin(time * 6 + p.seed) * 0.16,
              0.15 + cyc * 0.55,
              Math.cos(time * 5 + p.seed) * 0.16,
            );
            p.mesh.scale.setScalar(0.28 + cyc * 0.35);
            p.mat.opacity = (1 - cyc) * 0.45;
          } else {
            p.mesh.visible = false;
          }
        }
        if (dist < 4.5) {
          out.hazardDanger = Math.max(out.hazardDanger, (1 - dist / 4.5) * 0.55);
        }
      } else {
        // Erupting hot pressurized steam column!
        v.glowMat.color.setHex(0xff3814);
        v.glowMat.opacity = 0.85;
        v.glowRing.scale.setScalar(1.08 + Math.sin(time * 32) * 0.1);
        for (let i = 0; i < v.puffs.length; i++) {
          const p = v.puffs[i];
          p.mesh.visible = true;
          const cyc = (time * 3.4 + p.seed * 0.4) % 1;
          p.mesh.position.set(
            Math.sin(time * 9 + p.seed) * (0.14 + cyc * 0.28),
            0.22 + cyc * 2.35,
            Math.cos(time * 8 + p.seed) * (0.14 + cyc * 0.28),
          );
          const sc = 0.52 + cyc * 0.95;
          p.mesh.scale.setScalar(sc);
          p.mat.opacity = Math.sin(cyc * Math.PI) * 0.82;
        }

        if (dist < 5.0) {
          out.hazardDanger = Math.max(out.hazardDanger, (1 - dist / 5.0) * 0.88);
        }

        if (checkCollisions) {
          if (dist < 0.56 && playerY < 2.1) {
            if (isInvincible) {
              if (!v.scored) {
                v.scored = true;
                callbacks.onSteamDodge(true);
              }
            } else {
              callbacks.onSteamHit();
              out.hazardDanger = 1;
              return out;
            }
          } else if (!v.scored && dist < 1.48 && playerZ < v.z - 0.15) {
            v.scored = true;
            callbacks.onSteamDodge(false);
          }
        }
      }
    }

    // 3. Update Stove Fire Burst Burners (コンロから飛び出る炎)
    for (const f of this.stoveBurners) {
      if (!f.active) continue;

      // Skip animating burners behind the opaque back wall or far behind camera
      const dz = playerZ - f.z;
      if (Math.abs(dz) > 36) {
        if (f.state !== 'idle') {
          f.state = 'idle';
          f.shimmerRing.visible = false;
          f.coreCone.visible = false;
          for (const fl of f.flames) fl.mesh.visible = false;
          for (const em of f.embers) em.mesh.visible = false;
        }
        continue;
      }

      const phase = ((time + f.phaseOffset) % f.cycleDuration) / f.cycleDuration;
      // 0.00..0.42 idle (pilot glow) | 0.42..0.72 warning (glowing coils + pilot sparks + heat shimmer) | 0.72..1.00 erupting
      const prevState = f.state;
      if (phase < 0.42) {
        f.state = 'idle';
        f.eruptSoundPlayed = false;
      } else if (phase < 0.72) {
        f.state = 'warning';
      } else {
        f.state = 'erupting';
      }

      const dist = Math.hypot(playerX - f.x, dz);

      if (f.state === 'erupting' && prevState !== 'erupting' && !f.eruptSoundPlayed) {
        f.eruptSoundPlayed = true;
        if (checkCollisions && dist < 16.0) {
          callbacks.onFireErupt();
        }
      }

      if (f.state === 'idle') {
        // Subtle blue-orange pilot indicator so the player spots the gas ring early
        f.coilMat.emissive.setHex(0x2888ff);
        f.coilMat.emissiveIntensity = 0.28 + Math.sin(time * 9 + f.phaseOffset) * 0.08;
        f.glowMat.color.setHex(0x2b9cff);
        f.glowMat.opacity = 0.12;
        f.glowRing.scale.setScalar(0.88);
        if (prevState !== 'idle') {
          f.shimmerRing.visible = false;
          f.coreCone.visible = false;
          for (const fl of f.flames) fl.mesh.visible = false;
          for (const em of f.embers) em.mesh.visible = false;
        }
      } else if (f.state === 'warning') {
        // Unmistakable telegraph: glowing red-orange coils, rising heat shimmer ring, & dancing pilot sparks!
        const wt = (phase - 0.42) / 0.30;
        const pulse = 0.5 + 0.5 * Math.sin(time * (18 + wt * 22));
        f.coilMat.emissive.setHex(0xff3e06);
        f.coilMat.emissiveIntensity = 0.9 + wt * 2.2 + pulse * 0.85;

        f.glowMat.color.setHex(0xff6214);
        f.glowMat.opacity = 0.34 + wt * 0.42 + pulse * 0.22;
        f.glowRing.scale.setScalar(0.92 + pulse * 0.14);

        // Rising heat shimmer ring
        const shimCyc = (time * 2.6 + f.phaseOffset) % 1;
        f.shimmerRing.visible = true;
        f.shimmerRing.position.y = 0.10 + shimCyc * 1.15;
        f.shimmerRing.scale.setScalar(0.78 + shimCyc * 0.48);
        f.shimmerMat.opacity = Math.sin(shimCyc * Math.PI) * (0.35 + wt * 0.42);

        f.coreCone.visible = false;
        for (const fl of f.flames) fl.mesh.visible = false;

        // Flickering pilot sparks hopping around the burner coils
        for (let i = 0; i < f.embers.length; i++) {
          const em = f.embers[i];
          if (i < 3) {
            em.mesh.visible = true;
            const cyc = (time * 3.8 + em.seed) % 1;
            const ang = time * 4.5 + em.seed * 3.1;
            em.mesh.position.set(
              Math.cos(ang) * (em.radius * (0.8 + cyc * 0.5)),
              0.09 + cyc * (0.42 + wt * 0.45),
              Math.sin(ang) * (em.radius * (0.8 + cyc * 0.5)),
            );
            em.mesh.scale.setScalar(0.55 + (1 - cyc) * 0.55);
            em.mat.opacity = (1 - cyc) * (0.55 + wt * 0.4);
          } else {
            em.mesh.visible = false;
          }
        }

        if (dist < 5.5) {
          out.hazardDanger = Math.max(out.hazardDanger, (1 - dist / 5.5) * 0.62);
        }
        if (dz > -0.4 && dz < 9.5 && Math.abs(playerX - f.x) < 1.1 && wt > 0.45) {
          out.fireApproaching = true;
        }
      } else {
        // Erupting tall 3D flame jet + blazing coils + swirling embers!
        const et = (phase - 0.72) / 0.28;
        const burstEnv = et < 0.14 ? et / 0.14 : et > 0.84 ? (1 - et) / 0.16 : 1.0;
        const flicker = 0.88 + Math.sin(time * 38 + f.phaseOffset) * 0.14;

        f.coilMat.emissive.setHex(0xffaa24);
        f.coilMat.emissiveIntensity = 3.2 * burstEnv;

        f.glowMat.color.setHex(0xff3808);
        f.glowMat.opacity = 0.88 * burstEnv;
        f.glowRing.scale.setScalar(1.06 + Math.sin(time * 36) * 0.12);

        f.shimmerRing.visible = false;

        // Blazing inner jet core cone
        f.coreCone.visible = true;
        f.coreCone.scale.set(
          0.92 + Math.sin(time * 42) * 0.14,
          Math.max(0.15, burstEnv * flicker * 1.18),
          0.92 + Math.cos(time * 39) * 0.14,
        );
        f.coreCone.position.y = 0.72 * burstEnv * flicker;
        f.coreMat.opacity = 0.78 * burstEnv;

        // 4 volumetric crossed flame tongues roaring upward
        for (let i = 0; i < f.flames.length; i++) {
          const fl = f.flames[i];
          fl.mesh.visible = true;
          const hScale = Math.max(0.18, burstEnv * (0.92 + Math.sin(time * 28 + fl.seed) * 0.18));
          const wScale = 0.84 + Math.cos(time * 24 + fl.seed) * 0.16;
          fl.mesh.scale.set(wScale, hScale, 1);
          fl.mesh.position.set(
            Math.sin(time * 16 + fl.seed) * 0.08,
            1.12 * hScale,
            Math.cos(time * 14 + fl.seed) * 0.08,
          );
          fl.mesh.rotation.y = fl.baseAngle + Math.sin(time * 6 + fl.seed) * 0.18;
          fl.mat.opacity = 0.82 * burstEnv;
        }

        // 5 glowing embers shooting upward & swirling out of the fire jet
        for (let i = 0; i < f.embers.length; i++) {
          const em = f.embers[i];
          em.mesh.visible = true;
          const cyc = (time * 2.8 + em.seed * 0.37) % 1;
          const ang = time * 6.5 + em.seed * 4.2 + cyc * 3.0;
          const rad = em.radius * (0.55 + cyc * 1.45);
          em.mesh.position.set(
            Math.cos(ang) * rad,
            0.18 + cyc * 2.55 * burstEnv,
            Math.sin(ang) * rad,
          );
          em.mesh.rotation.set(time * 8 + em.seed, time * 6, em.seed);
          em.mesh.scale.setScalar((1.15 - cyc * 0.75) * burstEnv);
          em.mat.opacity = Math.sin(cyc * Math.PI) * 0.95 * burstEnv;
        }

        if (dist < 6.0) {
          out.hazardDanger = Math.max(out.hazardDanger, (1 - dist / 6.0) * 0.92);
        }
        if (dz > -0.4 && dz < 11.0 && Math.abs(playerX - f.x) < 1.15) {
          out.fireApproaching = true;
        }

        if (checkCollisions && burstEnv > 0.35) {
          if (dist < 0.60 && playerY < 2.25) {
            if (isInvincible) {
              if (!f.scored) {
                f.scored = true;
                callbacks.onFireDodge(true);
              }
            } else {
              callbacks.onFireHit();
              out.hazardDanger = 1;
              out.fireApproaching = true;
              return out;
            }
          } else if (!f.scored && dist < 1.55 && playerZ < f.z - 0.15) {
            f.scored = true;
            callbacks.onFireDodge(false);
          }
        }
      }
    }

    // 4. Update Rolling / Falling Cast-Iron Frying Pans (転がり落ちるフライパン)
    for (const p of this.fallingPans) {
      if (!p.active) continue;

      const dz = playerZ - p.z; // positive when pan is ahead of player
      if (p.state === 'idle' && dz > 0 && dz < 25.0) {
        p.state = 'telegraph';
        p.stateTimer = 0;
        p.shadowGroup.visible = true;
        p.shadowGroup.position.set(p.targetX, 0, p.z);
        if (checkCollisions) callbacks.onPanWarn();
      }

      if (p.state === 'idle') {
        p.panSpinGroup.rotation.set(0.25, p.side > 0 ? Math.PI : 0, p.side * (0.35 + Math.sin(time * 4) * 0.04));
        continue;
      }

      p.stateTimer += dt;

      if (p.state === 'telegraph') {
        const dur = 0.42;
        const kt = Math.min(1, p.stateTimer / dur);
        // Rattle precariously on the side shelf edge before tumbling down
        const rattle = Math.sin(time * 54) * (0.14 + kt * 0.14);
        p.root.position.set(p.startX - p.side * kt * 0.35, p.y - kt * 0.12, p.z);
        p.panSpinGroup.rotation.set(0.32 + rattle, p.side > 0 ? Math.PI : 0, p.side * (0.45 + kt * 0.35) + rattle);

        // Telegraph shadow & pulsing landing ring on target lane
        const pulse = 0.5 + 0.5 * Math.sin(time * 28);
        p.shadowGroup.position.set(p.targetX, 0, p.z);
        p.shadowDisc.scale.setScalar(1.35 - kt * 0.25);
        p.shadowDiscMat.opacity = 0.22 + kt * 0.26;
        p.targetRing.scale.setScalar(0.95 + pulse * 0.16);
        p.targetRingMat.opacity = 0.42 + pulse * 0.42;
        p.warningMat.opacity = 0.16 + pulse * 0.14;

        if (dz > -0.5 && dz < 16.0) {
          const laneProx = THREE.MathUtils.clamp(1.25 - Math.abs(playerX - p.targetX) * 0.55, 0, 1);
          if (laneProx > 0.35) out.panApproaching = true;
          out.hazardDanger = Math.max(out.hazardDanger, laneProx * 0.55);
        }

        if (p.stateTimer >= dur) {
          p.state = 'falling';
          p.stateTimer = 0;
          const fallDur = 0.48;
          p.x = p.root.position.x;
          p.y = p.root.position.y;
          p.vx = (p.targetX - p.x) / fallDur;
          p.vy = 2.4; // slight upward hop off the shelf before gravity pulls it down
        }
      } else if (p.state === 'falling') {
        p.vy -= 26.0 * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.z += p.speed * 0.24 * dt;
        p.spinAngle += dt * 11.5;
        p.tumbleRoll += dt * 7.5 * p.side;

        p.root.position.set(p.x, Math.max(0.42, p.y), p.z);
        p.panSpinGroup.rotation.set(p.spinAngle, p.side > 0 ? Math.PI * 0.5 : -Math.PI * 0.5, p.tumbleRoll);

        // Shadow tracks pan X/Z and sharpens as it drops
        const heightNorm = THREE.MathUtils.clamp((p.y - 0.42) / 2.4, 0, 1);
        const pulse = 0.5 + 0.5 * Math.sin(time * 32);
        p.shadowGroup.position.set(p.x, 0, p.z);
        p.shadowDisc.scale.setScalar(0.95 + heightNorm * 0.42);
        p.shadowDiscMat.opacity = 0.68 - heightNorm * 0.36;
        p.targetRing.scale.setScalar(0.88 + heightNorm * 0.32);
        p.targetRingMat.opacity = 0.55 + pulse * 0.35;
        p.warningMat.opacity = 0.24 + pulse * 0.14;

        if (dz > -0.5 && dz < 16.0) {
          const laneProx = THREE.MathUtils.clamp(1.25 - Math.abs(playerX - p.x) * 0.55, 0, 1);
          if (laneProx > 0.3) out.panApproaching = true;
          out.hazardDanger = Math.max(out.hazardDanger, laneProx * 0.78);
        }

        // Check mid-air collision if pan is already low
        if (checkCollisions && p.y < 1.15) {
          const absDz = Math.abs(playerZ - p.z);
          const absDx = Math.abs(playerX - p.x);
          if (absDz < 0.54 && absDx < 0.64 && Math.abs(playerY - p.y) < 0.62) {
            if (isInvincible) {
              if (!p.scored) {
                p.scored = true;
                callbacks.onPanDodge(true);
              }
            } else {
              callbacks.onPanHit();
              out.hazardDanger = 1;
              out.panApproaching = true;
              return out;
            }
          }
        }

        if (p.y <= 0.42) {
          p.y = 0.42;
          p.state = 'rolling';
          p.stateTimer = 0;
          p.bounceCount = 1;
          p.vy = 4.6; // lively metallic bounce off wooden counter!
          p.vx *= 0.22; // gently damp sideways drift while rolling down counter
          if (checkCollisions && dz > -4.0 && dz < 24.0) {
            callbacks.onPanBounce();
          }
        }
      } else {
        // Rolling / tumbling down the counter lane toward the player!
        p.z += p.speed * dt;
        p.x = THREE.MathUtils.clamp(p.x + p.vx * dt, -(COUNTER_HALF_WIDTH - 0.62), COUNTER_HALF_WIDTH - 0.62);
        p.vx *= Math.max(0, 1 - dt * 2.4);

        if (p.y > 0.42 || p.vy > 0) {
          p.vy -= 22.0 * dt;
          p.y += p.vy * dt;
          if (p.y <= 0.42) {
            p.y = 0.42;
            if (p.bounceCount < 2) {
              p.bounceCount += 1;
              p.vy = 2.0;
              if (checkCollisions && dz > -3.0 && dz < 18.0) {
                callbacks.onPanBounce();
              }
            } else {
              p.vy = 0;
            }
          }
        }

        p.spinAngle += dt * 11.8;
        p.tumbleRoll = Math.sin(p.spinAngle * 0.7) * 0.36;
        const rimHop = p.y <= 0.43 ? Math.abs(Math.sin(p.spinAngle)) * 0.11 : 0;
        p.root.position.set(p.x, p.y + rimHop, p.z);
        // Roll forward on its cast-iron rim with realistic handle tumble
        p.panSpinGroup.rotation.set(p.spinAngle, p.tumbleRoll, Math.PI * 0.46 + Math.cos(p.spinAngle) * 0.16);

        const pulse = 0.22 + Math.sin(time * 24) * 0.12;
        p.shadowGroup.position.set(p.x, 0, p.z);
        p.shadowDisc.scale.setScalar(1.0);
        p.shadowDiscMat.opacity = 0.62;
        p.targetRingMat.opacity = Math.max(0, p.targetRingMat.opacity - dt * 3.5);
        p.warningMat.opacity = dz > -1.0 ? pulse : Math.max(0, p.warningMat.opacity - dt * 2.5);

        if (dz > -0.6 && dz < 14.0) {
          const laneProx = THREE.MathUtils.clamp(1.25 - Math.abs(playerX - p.x) * 0.55, 0, 1);
          const distProx = THREE.MathUtils.clamp(1 - dz / 14.0, 0, 1);
          out.hazardDanger = Math.max(out.hazardDanger, laneProx * distProx * 0.94);
          if (laneProx > 0.35 && dz < 12.0) out.panApproaching = true;
        }

        if (checkCollisions) {
          const absDz = Math.abs(playerZ - p.z);
          const absDx = Math.abs(playerX - p.x);
          const panCenterY = p.y + rimHop;
          if (absDz < 0.54 && absDx < 0.64 && Math.abs(playerY - panCenterY) < 0.58) {
            if (isInvincible) {
              if (!p.scored) {
                p.scored = true;
                callbacks.onPanDodge(true);
              }
            } else {
              callbacks.onPanHit();
              out.hazardDanger = 1;
              out.panApproaching = true;
              return out;
            }
          } else if (!p.scored && p.z > playerZ + 0.55 && absDx < 1.48) {
            p.scored = true;
            callbacks.onPanDodge(false);
          }
        }

        if (p.z > playerZ + 12.0) {
          p.active = false;
          p.root.visible = false;
          p.shadowGroup.visible = false;
        }
      }
    }

    return out;
  }

  public getCoverZoneAt(x: number, y: number, z: number): CoverZone | null {
    for (const chunk of this.chunks) {
      for (const zone of chunk.coverZones) {
        if (
          x >= zone.minX &&
          x <= zone.maxX &&
          z >= zone.minZ &&
          z <= zone.maxZ &&
          y <= zone.roofY
        ) {
          return zone;
        }
      }
    }
    return null;
  }

  public getDensityStats(): DensityStats {
    let activeStaticProps = 0;
    const chunkPropCounts: Array<{ chunkIndex: number; props: number }> = [];
    for (const chunk of this.chunks) {
      const count = chunk.obstacleGroup.children.length;
      activeStaticProps += count;
      chunkPropCounts.push({ chunkIndex: chunk.index, props: count });
    }
    let activeHazards = 0;
    for (const k of this.knives) if (k.active) activeHazards++;
    for (const v of this.steamVents) if (v.active) activeHazards++;
    for (const f of this.stoveBurners) if (f.active) activeHazards++;
    for (const p of this.fallingPans) if (p.active) activeHazards++;
    return {
      stage: this.lastStage,
      nextChunkIndex: this.nextChunkIndex,
      activeStaticProps,
      activeHazards,
      chunkPropCounts,
    };
  }
}
