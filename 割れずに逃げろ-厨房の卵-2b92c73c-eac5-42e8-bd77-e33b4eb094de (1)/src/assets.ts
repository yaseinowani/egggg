import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

export type PropKey =
  | 'CopperPot'
  | 'CopperPotTall'
  | 'CeramicBowlStack'
  | 'GlassBottle'
  | 'BlueCup'
  | 'CuttingBoard'
  | 'PotArch'
  | 'ChefKnife'
  | 'SteamVent'
  | 'CastIronSkillet'
  | 'VeggieCuttingBoard'
  | 'CopperKettle'
  | 'SpiceJarRack'
  | 'PlateStack'
  | 'UtensilCrock';

export interface LoadedAssets {
  woodTex: THREE.Texture;
  steelTex: THREE.Texture;
  tileTex: THREE.Texture;
  eggModel: THREE.Group;
  chefHandModel: THREE.Group;
  chefBustModel: THREE.Group;
  props: Record<PropKey, THREE.Object3D>;
  envTexture: THREE.Texture;
  allTextures: THREE.Texture[];
}

function configureTexture(
  tex: THREE.Texture,
  repeatX: number,
  repeatY: number,
  maxAnisotropy: number,
): THREE.Texture {
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = Math.min(2, maxAnisotropy);
  tex.needsUpdate = true;
  return tex;
}

function enableShadows(root: THREE.Object3D, cast = true, receive = true): void {
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.castShadow = cast;
      obj.receiveShadow = receive;
    }
  });
}

/**
 * Downgrades expensive MeshPhysicalMaterial (clearcoat dual-BRDF) from GLTF exports
 * to MeshStandardMaterial while preserving visual sheen, sharing converted instances.
 */
function optimizeGltfMaterials(
  root: THREE.Object3D,
  opts: { stripNormalMap?: boolean; emissiveHex?: number; emissiveIntensity?: number } = {},
): void {
  const converted = new Map<THREE.Material, THREE.Material>();
  const convertOne = (mat: THREE.Material): THREE.Material => {
    const cached = converted.get(mat);
    if (cached) return cached;

    let out: THREE.Material = mat;
    if (mat instanceof THREE.MeshPhysicalMaterial) {
      const std = new THREE.MeshStandardMaterial({
        name: mat.name,
        color: mat.color.clone(),
        map: mat.map,
        normalMap: opts.stripNormalMap ? null : mat.normalMap,
        normalScale: mat.normalScale.clone(),
        roughnessMap: opts.stripNormalMap ? null : mat.roughnessMap,
        metalnessMap: opts.stripNormalMap ? null : mat.metalnessMap,
        roughness: Math.max(0.08, mat.roughness - (mat.clearcoat > 0 ? 0.04 : 0)),
        metalness: mat.metalness,
        emissive: mat.emissive.clone(),
        emissiveMap: mat.emissiveMap,
        emissiveIntensity: mat.emissiveIntensity,
        transparent: mat.transparent,
        opacity: mat.opacity,
        alphaTest: mat.alphaTest,
        side: mat.side,
        vertexColors: mat.vertexColors,
        envMapIntensity: mat.envMapIntensity,
      });
      mat.dispose();
      out = std;
    } else if (mat instanceof THREE.MeshStandardMaterial && opts.stripNormalMap) {
      mat.normalMap = null;
      mat.roughnessMap = null;
      mat.metalnessMap = null;
      mat.needsUpdate = true;
    }

    if (out instanceof THREE.MeshStandardMaterial && opts.emissiveHex !== undefined) {
      out.emissive.setHex(opts.emissiveHex);
      out.emissiveIntensity = opts.emissiveIntensity ?? 0.24;
    }

    converted.set(mat, out);
    return out;
  };

  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      if (Array.isArray(obj.material)) {
        obj.material = obj.material.map(convertOne);
      } else if (obj.material) {
        obj.material = convertOne(obj.material);
      }
    }
  });
}

function buildKitchenEnvMap(renderer: THREE.WebGLRenderer): THREE.Texture {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x1f1914);

  const tempGeos: THREE.BufferGeometry[] = [];

  // Warm overhead kitchen light strips
  const warmMat = new THREE.MeshBasicMaterial({ color: 0xffd296 });
  const stripGeo = new THREE.PlaneGeometry(3.5, 14);
  tempGeos.push(stripGeo);
  for (let i = -2; i <= 2; i++) {
    const strip = new THREE.Mesh(stripGeo, warmMat);
    strip.position.set(0, 8, i * 6);
    strip.rotation.x = Math.PI / 2;
    envScene.add(strip);
  }

  // Cool stainless side bounces
  const coolMat = new THREE.MeshBasicMaterial({ color: 0x5c7288 });
  const wallGeo = new THREE.PlaneGeometry(30, 10);
  tempGeos.push(wallGeo);
  const leftWall = new THREE.Mesh(wallGeo, coolMat);
  leftWall.position.set(-10, 2, 0);
  leftWall.rotation.y = Math.PI / 2;
  envScene.add(leftWall);

  const rightWall = new THREE.Mesh(wallGeo, coolMat);
  rightWall.position.set(10, 2, 0);
  rightWall.rotation.y = -Math.PI / 2;
  envScene.add(rightWall);

  // Warm wood floor bounce
  const floorMat = new THREE.MeshBasicMaterial({ color: 0x6b4728 });
  const floorGeo = new THREE.PlaneGeometry(24, 30);
  tempGeos.push(floorGeo);
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.position.set(0, -6, 0);
  floor.rotation.x = -Math.PI / 2;
  envScene.add(floor);

  const rt = pmrem.fromScene(envScene, 0.04);
  pmrem.dispose();
  warmMat.dispose();
  coolMat.dispose();
  floorMat.dispose();
  for (const g of tempGeos) g.dispose();
  return rt.texture;
}

// Skip shadow-casting on low/small/flat props to keep the shadow pass lean while preserving tall hero shadows
const NO_CAST_SHADOW_PROPS = new Set<PropKey>([
  'SteamVent',
  'BlueCup',
  'GlassBottle',
  'CuttingBoard',
  'VeggieCuttingBoard',
  'PlateStack',
  'SpiceJarRack',
  'CastIronSkillet',
]);
const RECEIVE_SHADOW_PROPS = new Set<PropKey>(['CuttingBoard', 'VeggieCuttingBoard', 'PotArch']);

export async function loadAllAssets(renderer: THREE.WebGLRenderer): Promise<LoadedAssets> {
  const texLoader = new THREE.TextureLoader();
  const gltfLoader = new GLTFLoader();
  const maxAniso = renderer.capabilities.getMaxAnisotropy();

  const [woodTex, steelTex, tileTex, eggGltf, handGltf, bustGltf, propsGltf] = await Promise.all([
    texLoader.loadAsync('assets/textures/wood_counter.jpg'),
    texLoader.loadAsync('assets/textures/stainless_steel.jpg'),
    texLoader.loadAsync('assets/textures/kitchen_tile.jpg'),
    gltfLoader.loadAsync('assets/models/egg.glb'),
    gltfLoader.loadAsync('assets/models/chef_hand.glb'),
    gltfLoader.loadAsync('assets/models/chef_bust.glb'),
    gltfLoader.loadAsync('assets/models/kitchen_props.glb'),
  ]);

  configureTexture(woodTex, 1.5, 4.0, maxAniso);
  configureTexture(steelTex, 1.5, 4.0, maxAniso);
  configureTexture(tileTex, 4.0, 2.0, maxAniso);

  // Eliminate expensive MeshPhysicalMaterial clearcoat shaders across all GLB assets
  optimizeGltfMaterials(eggGltf.scene);
  optimizeGltfMaterials(handGltf.scene);
  // Distant chef bust (35m away) doesn't need normal/roughness maps and gets warm emissive fill
  optimizeGltfMaterials(bustGltf.scene, {
    stripNormalMap: true,
    emissiveHex: 0x281e16,
    emissiveIntensity: 0.24,
  });
  optimizeGltfMaterials(propsGltf.scene);

  enableShadows(eggGltf.scene, true, true);
  enableShadows(handGltf.scene, true, false);
  enableShadows(bustGltf.scene, false, false);

  const propKeys: PropKey[] = [
    'CopperPot',
    'CopperPotTall',
    'CeramicBowlStack',
    'GlassBottle',
    'BlueCup',
    'CuttingBoard',
    'PotArch',
    'ChefKnife',
    'SteamVent',
    'CastIronSkillet',
    'VeggieCuttingBoard',
    'CopperKettle',
    'SpiceJarRack',
    'PlateStack',
    'UtensilCrock',
  ];

  const props = {} as Record<PropKey, THREE.Object3D>;
  for (const key of propKeys) {
    const found = propsGltf.scene.getObjectByName(key);
    if (!found) {
      throw new Error(`Missing prop "${key}" in assets/models/kitchen_props.glb`);
    }
    found.position.set(0, 0, 0);
    enableShadows(found, !NO_CAST_SHADOW_PROPS.has(key), RECEIVE_SHADOW_PROPS.has(key));
    props[key] = found;
  }

  const envTexture = buildKitchenEnvMap(renderer);

  return {
    woodTex,
    steelTex,
    tileTex,
    eggModel: eggGltf.scene,
    chefHandModel: handGltf.scene,
    chefBustModel: bustGltf.scene,
    props,
    envTexture,
    allTextures: [woodTex, steelTex, tileTex],
  };
}
