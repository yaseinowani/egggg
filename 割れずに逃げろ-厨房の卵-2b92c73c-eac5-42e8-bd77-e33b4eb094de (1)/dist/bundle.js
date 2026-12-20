// src/main.ts
import * as THREE6 from "three";
import RAPIER from "@dimforge/rapier3d-compat";

// ../opt/pillowfort/web-kit/platform.ts
var HOST_STORAGE_TIMEOUT_MS = 2e3;
var timedOutStorages = /* @__PURE__ */ new WeakSet();
function getPillowfort() {
  return globalThis.pillowfort;
}
function callHostStorage(storage, fn) {
  if (timedOutStorages.has(storage)) {
    return Promise.reject(new Error("Host storage timed out"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timedOutStorages.add(storage);
      console.warn(
        "[web-kit] host storage timed out; falling back to localStorage for this session."
      );
      reject(new Error("Host storage timed out"));
    }, HOST_STORAGE_TIMEOUT_MS);
    Promise.resolve().then(fn).then(
      (value) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve(value);
        }
      },
      (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    );
  });
}
function readLocalStorage(key, defaultValue) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw === null || raw === void 0) return defaultValue;
    return JSON.parse(raw);
  } catch {
    return defaultValue;
  }
}
function writeLocalStorage(key, value) {
  try {
    if (value === void 0) {
      globalThis.localStorage?.removeItem(key);
      return;
    }
    const serialized = JSON.stringify(value);
    if (serialized !== void 0) {
      globalThis.localStorage?.setItem(key, serialized);
    }
  } catch {
  }
}
async function loadState(key, defaultValue) {
  const storage = getPillowfort()?.storage;
  if (storage?.get) {
    try {
      const value = await callHostStorage(
        storage,
        () => storage.get(key, defaultValue)
      );
      return value === null || value === void 0 ? defaultValue : value;
    } catch {
    }
  }
  return readLocalStorage(key, defaultValue);
}
async function saveState(key, value) {
  const storage = getPillowfort()?.storage;
  if (storage?.set) {
    try {
      return await callHostStorage(storage, () => storage.set(key, value));
    } catch {
    }
  }
  writeLocalStorage(key, value);
  return value;
}

// ../opt/pillowfort/web-kit/audio.ts
function clamp01(v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}
async function readSavedMute(key) {
  const val = await loadState(key, null);
  return typeof val === "boolean" ? val : null;
}
function writeSavedMute(key, muted) {
  void saveState(key, muted);
}
function createAudio(options = {}) {
  let bgmVolume = clamp01(options.bgmVolume ?? 0.5);
  let sfxVolume = clamp01(options.sfxVolume ?? 0.8);
  let muted = Boolean(options.muted ?? false);
  const muteStorageKey = options.muteStorageKey;
  const defaultSfxMinGapMs = Math.max(0, options.defaultSfxMinGapMs ?? 40);
  const now = options.now ?? (() => performance.now());
  let ctx = null;
  let masterGain = null;
  let bgmGain = null;
  let sfxGain = null;
  let disposed = false;
  let muteExplicitlySet = false;
  const rawBytes = /* @__PURE__ */ new Map();
  const decoded = /* @__PURE__ */ new Map();
  const pendingLoads = /* @__PURE__ */ new Map();
  const registeredKeys = /* @__PURE__ */ new Set();
  const pendingDecodes = /* @__PURE__ */ new Map();
  const lastSfxAt = /* @__PURE__ */ new Map();
  let currentBgm = null;
  let pendingBgm = null;
  let loadingBgmKey = null;
  let bgmGeneration = 0;
  if (muteStorageKey) {
    void readSavedMute(muteStorageKey).then((saved) => {
      if (!disposed && !muteExplicitlySet && saved !== null) {
        muted = saved;
        syncGains();
      }
    });
  }
  function syncGains() {
    if (masterGain) masterGain.gain.value = muted ? 0 : 1;
    if (bgmGain) bgmGain.gain.value = bgmVolume;
    if (sfxGain) sfxGain.gain.value = sfxVolume;
  }
  function ensureContext() {
    if (disposed) return null;
    if (ctx) return ctx;
    const ctor = options.createContext ?? (() => {
      const AudioCtx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
      if (!AudioCtx) throw new Error("AudioContext unavailable");
      return new AudioCtx();
    });
    try {
      ctx = ctor();
      masterGain = ctx.createGain();
      bgmGain = ctx.createGain();
      sfxGain = ctx.createGain();
      bgmGain.connect(masterGain);
      sfxGain.connect(masterGain);
      masterGain.connect(ctx.destination);
      syncGains();
      return ctx;
    } catch {
      ctx = null;
      return null;
    }
  }
  async function fetchBytes(url) {
    try {
      const res = await fetch(String(url));
      if (!res.ok) return null;
      return await res.arrayBuffer();
    } catch {
      return null;
    }
  }
  async function resolveBuffer(keyOrUrl) {
    if (disposed) return null;
    const cached = decoded.get(keyOrUrl);
    if (cached) return cached;
    const inflight = pendingDecodes.get(keyOrUrl);
    if (inflight) return inflight;
    const task = (async () => {
      try {
        const pendingLoad = pendingLoads.get(keyOrUrl);
        if (pendingLoad) {
          await pendingLoad;
          if (disposed) return null;
          const afterLoad = decoded.get(keyOrUrl);
          if (afterLoad) return afterLoad;
        }
        const audioCtx = ensureContext();
        if (!audioCtx) return null;
        let bytes = rawBytes.get(keyOrUrl);
        if (!bytes) {
          if (registeredKeys.has(keyOrUrl)) return null;
          const fetched = await fetchBytes(keyOrUrl);
          if (!fetched || disposed) return null;
          bytes = fetched;
        }
        const buf = await audioCtx.decodeAudioData(bytes.slice(0));
        if (disposed) return null;
        rawBytes.delete(keyOrUrl);
        decoded.set(keyOrUrl, buf);
        return buf;
      } catch {
        rawBytes.delete(keyOrUrl);
        return null;
      } finally {
        pendingDecodes.delete(keyOrUrl);
      }
    })();
    pendingDecodes.set(keyOrUrl, task);
    return task;
  }
  function stopBgm(fadeMs = 0) {
    bgmGeneration++;
    pendingBgm = null;
    loadingBgmKey = null;
    if (!currentBgm) return;
    const active = currentBgm;
    currentBgm = null;
    try {
      if (fadeMs > 0 && ctx && active.gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        active.gain.gain.cancelScheduledValues?.(t);
        active.gain.gain.setValueAtTime?.(active.gain.gain.value, t);
        active.gain.gain.linearRampToValueAtTime(0, t + fadeMs / 1e3);
        active.source.stop(t + fadeMs / 1e3);
      } else {
        active.source.stop();
      }
    } catch {
    }
  }
  function startBgmNow(key, opts, gen) {
    loadingBgmKey = key;
    void resolveBuffer(key).then((buffer) => {
      if (gen === bgmGeneration && loadingBgmKey === key) {
        loadingBgmKey = null;
      }
      if (disposed || gen !== bgmGeneration || !buffer || !ctx || !bgmGain) {
        return;
      }
      if (ctx.state === "suspended") {
        pendingBgm = { key, opts };
        return;
      }
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      const targetVol = clamp01(opts.volume ?? 1);
      source.buffer = buffer;
      source.loop = opts.loop ?? true;
      source.connect(gain);
      gain.connect(bgmGain);
      const fadeMs = Math.max(0, opts.fadeMs ?? 0);
      if (fadeMs > 0 && gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        gain.gain.setValueAtTime?.(0, t);
        gain.gain.linearRampToValueAtTime(targetVol, t + fadeMs / 1e3);
      } else {
        gain.gain.value = targetVol;
      }
      source.onended = () => {
        if (currentBgm?.source === source) {
          currentBgm = null;
        }
      };
      source.start();
      currentBgm = { key, source, gain };
    });
  }
  function playBgm(keyOrUrl, opts = {}) {
    if (disposed) return;
    if (currentBgm?.key === keyOrUrl || loadingBgmKey === keyOrUrl) return;
    stopBgm(opts.fadeMs ?? 0);
    const gen = ++bgmGeneration;
    const audioCtx = ensureContext();
    if (!audioCtx || audioCtx.state === "suspended") {
      pendingBgm = { key: keyOrUrl, opts };
      return;
    }
    startBgmNow(keyOrUrl, opts, gen);
  }
  async function unlock() {
    if (disposed) return;
    const audioCtx = ensureContext();
    if (!audioCtx) return;
    if (audioCtx.state === "suspended") {
      try {
        await audioCtx.resume();
      } catch {
        return;
      }
    }
    if (audioCtx.state === "running") {
      abort.abort();
      if (pendingBgm && !disposed) {
        const { key, opts } = pendingBgm;
        pendingBgm = null;
        startBgmNow(key, opts, bgmGeneration);
      }
    }
  }
  const abort = new AbortController();
  const win = globalThis.window;
  if (win?.addEventListener) {
    const onGesture = () => {
      void unlock();
    };
    win.addEventListener("pointerdown", onGesture, { signal: abort.signal });
    win.addEventListener("keydown", onGesture, { signal: abort.signal });
  }
  return {
    get context() {
      return ctx;
    },
    get bgmGain() {
      return bgmGain;
    },
    get sfxGain() {
      return sfxGain;
    },
    unlock,
    async load(tracks) {
      if (disposed) return { loaded: [], failed: Object.keys(tracks) };
      const loaded = [];
      const failed = [];
      await Promise.all(
        Object.entries(tracks).map(([key, url]) => {
          registeredKeys.add(key);
          const task = (async () => {
            const bytes = await fetchBytes(url);
            if (!bytes || disposed) {
              failed.push(key);
              return;
            }
            if (ctx) {
              try {
                const buf = await ctx.decodeAudioData(bytes.slice(0));
                if (disposed) {
                  failed.push(key);
                  return;
                }
                decoded.set(key, buf);
                loaded.push(key);
                return;
              } catch {
                failed.push(key);
                return;
              }
            }
            rawBytes.set(key, bytes);
            loaded.push(key);
          })();
          const tracked = task.finally(() => {
            if (pendingLoads.get(key) === tracked) {
              pendingLoads.delete(key);
            }
          });
          pendingLoads.set(key, tracked);
          return tracked;
        })
      );
      return { loaded, failed };
    },
    playBgm,
    stopBgm,
    playSfx(keyOrUrl, opts = {}) {
      if (disposed || muted) return;
      const audioCtx = ensureContext();
      if (!audioCtx || audioCtx.state === "suspended" || !sfxGain) return;
      const minGap = opts.minGapMs ?? defaultSfxMinGapMs;
      const t = now();
      const prev = lastSfxAt.get(keyOrUrl);
      if (minGap > 0 && prev !== void 0 && t - prev < minGap) return;
      lastSfxAt.set(keyOrUrl, t);
      void resolveBuffer(keyOrUrl).then((buffer) => {
        if (disposed || muted || !buffer || !ctx || !sfxGain) return;
        const source = ctx.createBufferSource();
        const gain = ctx.createGain();
        source.buffer = buffer;
        const baseRate = opts.rate ?? 1;
        const jitter = opts.jitter ?? 0;
        if (source.playbackRate) {
          source.playbackRate.value = jitter > 0 ? Math.max(0.25, baseRate + (Math.random() * 2 - 1) * jitter) : baseRate;
        }
        gain.gain.value = clamp01(opts.volume ?? 1);
        source.connect(gain);
        gain.connect(sfxGain);
        source.start();
      });
    },
    setMuted(next) {
      muteExplicitlySet = true;
      muted = Boolean(next);
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
    },
    toggleMute() {
      muteExplicitlySet = true;
      muted = !muted;
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
      return muted;
    },
    isMuted: () => muted,
    setBgmVolume(volume) {
      bgmVolume = clamp01(volume);
      syncGains();
    },
    setSfxVolume(volume) {
      sfxVolume = clamp01(volume);
      syncGains();
    },
    dispose() {
      disposed = true;
      stopBgm();
      abort.abort();
      const toClose = ctx;
      ctx = null;
      masterGain = null;
      bgmGain = null;
      sfxGain = null;
      void toClose?.close?.().catch(() => {
      });
    }
  };
}

// src/assets.ts
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
function configureTexture(tex, repeatX, repeatY, maxAnisotropy) {
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = Math.min(2, maxAnisotropy);
  tex.needsUpdate = true;
  return tex;
}
function enableShadows(root, cast = true, receive = true) {
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.castShadow = cast;
      obj.receiveShadow = receive;
    }
  });
}
function optimizeGltfMaterials(root, opts = {}) {
  const converted = /* @__PURE__ */ new Map();
  const convertOne = (mat) => {
    const cached = converted.get(mat);
    if (cached) return cached;
    let out = mat;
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
        envMapIntensity: mat.envMapIntensity
      });
      mat.dispose();
      out = std;
    } else if (mat instanceof THREE.MeshStandardMaterial && opts.stripNormalMap) {
      mat.normalMap = null;
      mat.roughnessMap = null;
      mat.metalnessMap = null;
      mat.needsUpdate = true;
    }
    if (out instanceof THREE.MeshStandardMaterial && opts.emissiveHex !== void 0) {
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
function buildKitchenEnvMap(renderer) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(2038036);
  const tempGeos = [];
  const warmMat = new THREE.MeshBasicMaterial({ color: 16765590 });
  const stripGeo = new THREE.PlaneGeometry(3.5, 14);
  tempGeos.push(stripGeo);
  for (let i = -2; i <= 2; i++) {
    const strip = new THREE.Mesh(stripGeo, warmMat);
    strip.position.set(0, 8, i * 6);
    strip.rotation.x = Math.PI / 2;
    envScene.add(strip);
  }
  const coolMat = new THREE.MeshBasicMaterial({ color: 6058632 });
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
  const floorMat = new THREE.MeshBasicMaterial({ color: 7030568 });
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
var NO_CAST_SHADOW_PROPS = /* @__PURE__ */ new Set([
  "SteamVent",
  "BlueCup",
  "GlassBottle",
  "CuttingBoard",
  "VeggieCuttingBoard",
  "PlateStack",
  "SpiceJarRack",
  "CastIronSkillet"
]);
var RECEIVE_SHADOW_PROPS = /* @__PURE__ */ new Set(["CuttingBoard", "VeggieCuttingBoard", "PotArch"]);
async function loadAllAssets(renderer) {
  const texLoader = new THREE.TextureLoader();
  const gltfLoader = new GLTFLoader();
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  const [woodTex, steelTex, tileTex, eggGltf, handGltf, bustGltf, propsGltf] = await Promise.all([
    texLoader.loadAsync("assets/textures/wood_counter.jpg"),
    texLoader.loadAsync("assets/textures/stainless_steel.jpg"),
    texLoader.loadAsync("assets/textures/kitchen_tile.jpg"),
    gltfLoader.loadAsync("assets/models/egg.glb"),
    gltfLoader.loadAsync("assets/models/chef_hand.glb"),
    gltfLoader.loadAsync("assets/models/chef_bust.glb"),
    gltfLoader.loadAsync("assets/models/kitchen_props.glb")
  ]);
  configureTexture(woodTex, 1.5, 4, maxAniso);
  configureTexture(steelTex, 1.5, 4, maxAniso);
  configureTexture(tileTex, 4, 2, maxAniso);
  optimizeGltfMaterials(eggGltf.scene);
  optimizeGltfMaterials(handGltf.scene);
  optimizeGltfMaterials(bustGltf.scene, {
    stripNormalMap: true,
    emissiveHex: 2629142,
    emissiveIntensity: 0.24
  });
  optimizeGltfMaterials(propsGltf.scene);
  enableShadows(eggGltf.scene, true, true);
  enableShadows(handGltf.scene, true, false);
  enableShadows(bustGltf.scene, false, false);
  const propKeys = [
    "CopperPot",
    "CopperPotTall",
    "CeramicBowlStack",
    "GlassBottle",
    "BlueCup",
    "CuttingBoard",
    "PotArch",
    "ChefKnife",
    "SteamVent",
    "CastIronSkillet",
    "VeggieCuttingBoard",
    "CopperKettle",
    "SpiceJarRack",
    "PlateStack",
    "UtensilCrock"
  ];
  const props = {};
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
    allTextures: [woodTex, steelTex, tileTex]
  };
}

// src/kitchenWorld.ts
import * as THREE2 from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
var COUNTER_HALF_WIDTH = 2.75;
var CHUNK_LENGTH = 16;
var NUM_CHUNKS = 4;
var MAX_PROPS_PER_CHUNK = 14;
var LANE_X = [-1.62, 0, 1.62];
var KitchenWorld = class {
  scene;
  world;
  rapier;
  assets;
  chunks = [];
  obstaclePool = /* @__PURE__ */ new Map();
  decorInstancedMeshes = [];
  tmpMat4 = new THREE2.Matrix4();
  hazardStatus = {
    hazardDanger: 0,
    knifeApproaching: false,
    panApproaching: false,
    fireApproaching: false
  };
  backdropGroup = new THREE2.Group();
  chefBustPivot = new THREE2.Group();
  chefHeadPivot = null;
  chefLeftArmPivot = null;
  chefRightArmPivot = null;
  burnerFlames = [];
  knives = [];
  steamVents = [];
  stoveBurners = [];
  fallingPans = [];
  nextChunkIndex = 0;
  safeLane = 1;
  // 0 = left, 1 = center, 2 = right
  lastStage = 0;
  // Shared materials & merged geometries for low draw-call chunks
  woodMat;
  steelMat;
  darkMetalMat;
  tileMat;
  lampShadeMat;
  lampGlowMat;
  steamPuffTex;
  flameJetTex;
  panShadowTex;
  sharedCounterGeo;
  sharedWingsGeo;
  sharedWallsGeo;
  sharedDarkMetalGeo;
  sharedShadeGeo;
  sharedBulbGeo;
  constructor(scene, world, rapier, assets) {
    this.scene = scene;
    this.world = world;
    this.rapier = rapier;
    this.assets = assets;
    this.woodMat = new THREE2.MeshStandardMaterial({
      map: assets.woodTex,
      roughness: 0.26,
      metalness: 0.04
    });
    this.steelMat = new THREE2.MeshStandardMaterial({
      map: assets.steelTex,
      roughness: 0.34,
      metalness: 0.82
    });
    this.darkMetalMat = new THREE2.MeshLambertMaterial({
      color: 2499622
    });
    this.tileMat = new THREE2.MeshLambertMaterial({
      map: assets.tileTex,
      color: 15130583
    });
    this.lampShadeMat = new THREE2.MeshLambertMaterial({
      color: 2761760
    });
    this.lampGlowMat = new THREE2.MeshBasicMaterial({
      color: 16770221
    });
    this.steamPuffTex = this.createSteamTexture();
    this.flameJetTex = this.createFlameTexture();
    this.panShadowTex = this.createPanShadowTexture();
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
  buildSharedChunkGeometries() {
    const counter = new THREE2.BoxGeometry(COUNTER_HALF_WIDTH * 2, 0.44, CHUNK_LENGTH);
    counter.translate(0, -0.22, 0);
    const wingParts = [];
    const wallParts = [];
    const darkParts = [];
    for (const sx of [-1, 1]) {
      const trim = new THREE2.BoxGeometry(0.12, 0.46, CHUNK_LENGTH);
      trim.translate(sx * (COUNTER_HALF_WIDTH + 0.06), -0.23, 0);
      darkParts.push(trim);
      const wing = new THREE2.BoxGeometry(3.6, 0.3, CHUNK_LENGTH);
      wing.translate(sx * (COUNTER_HALF_WIDTH + 1.9), -0.35, 0);
      wingParts.push(wing);
      const wall = new THREE2.BoxGeometry(0.3, 10, CHUNK_LENGTH);
      wall.translate(sx * 6.4, 3.8, 0);
      wallParts.push(wall);
      for (const shelfY of [1.5, 3.2, 4.9]) {
        const shelf = new THREE2.BoxGeometry(1.15, 0.08, CHUNK_LENGTH);
        shelf.translate(sx * 5.65, shelfY, 0);
        darkParts.push(shelf);
      }
      const hangRail = new THREE2.CylinderGeometry(0.025, 0.025, CHUNK_LENGTH, 6);
      hangRail.rotateX(Math.PI / 2);
      hangRail.translate(sx * 5.15, 4.42, 0);
      darkParts.push(hangRail);
      for (const pz of [-5.5, 0, 5.5]) {
        const post = new THREE2.BoxGeometry(0.08, 6.2, 0.08);
        post.translate(sx * 5.15, 2.8, pz);
        darkParts.push(post);
      }
    }
    const ceiling = new THREE2.BoxGeometry(13.2, 0.3, CHUNK_LENGTH);
    ceiling.translate(0, 8.6, 0);
    darkParts.push(ceiling);
    const rod = new THREE2.CylinderGeometry(0.03, 0.03, 2.2, 6);
    rod.translate(0, 7.4, 0);
    darkParts.push(rod);
    const wings = mergeGeometries(wingParts, false);
    const walls = mergeGeometries(wallParts, false);
    const darkMetal = mergeGeometries(darkParts, false);
    for (const g of wingParts) g.dispose();
    for (const g of wallParts) g.dispose();
    for (const g of darkParts) g.dispose();
    const shade = new THREE2.ConeGeometry(0.65, 0.42, 12);
    shade.translate(0, 6.25, 0);
    const bulb = new THREE2.SphereGeometry(0.18, 10, 8);
    bulb.translate(0, 6.02, 0);
    return { counter, wings, walls, darkMetal, shade, bulb };
  }
  createSteamTexture() {
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext("2d");
    const g = ctx.createRadialGradient(64, 64, 6, 64, 64, 60);
    g.addColorStop(0, "rgba(255, 252, 245, 0.95)");
    g.addColorStop(0.45, "rgba(245, 232, 218, 0.55)");
    g.addColorStop(1, "rgba(240, 220, 200, 0.0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    const tex = new THREE2.CanvasTexture(c);
    tex.colorSpace = THREE2.SRGBColorSpace;
    return tex;
  }
  createFlameTexture() {
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 256;
    const ctx = c.getContext("2d");
    ctx.clearRect(0, 0, 128, 256);
    const outer = ctx.createRadialGradient(64, 188, 10, 64, 148, 96);
    outer.addColorStop(0, "rgba(255, 248, 210, 1.0)");
    outer.addColorStop(0.28, "rgba(255, 168, 36, 0.94)");
    outer.addColorStop(0.62, "rgba(255, 72, 12, 0.65)");
    outer.addColorStop(1, "rgba(180, 20, 0, 0.0)");
    ctx.save();
    ctx.scale(0.66, 1);
    ctx.fillStyle = outer;
    ctx.beginPath();
    ctx.arc(64 / 0.66, 152, 92, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    const tongue = ctx.createLinearGradient(64, 244, 64, 16);
    tongue.addColorStop(0, "rgba(140, 220, 255, 0.92)");
    tongue.addColorStop(0.18, "rgba(255, 250, 214, 0.98)");
    tongue.addColorStop(0.55, "rgba(255, 138, 22, 0.85)");
    tongue.addColorStop(0.85, "rgba(255, 52, 8, 0.42)");
    tongue.addColorStop(1, "rgba(255, 30, 0, 0.0)");
    ctx.fillStyle = tongue;
    ctx.beginPath();
    ctx.moveTo(64, 14);
    ctx.bezierCurveTo(96, 86, 108, 180, 92, 236);
    ctx.quadraticCurveTo(64, 254, 36, 236);
    ctx.bezierCurveTo(20, 180, 32, 86, 64, 14);
    ctx.fill();
    const tex = new THREE2.CanvasTexture(c);
    tex.colorSpace = THREE2.SRGBColorSpace;
    return tex;
  }
  createPanShadowTexture() {
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext("2d");
    const g = ctx.createRadialGradient(64, 64, 8, 64, 64, 58);
    g.addColorStop(0, "rgba(8, 5, 4, 0.92)");
    g.addColorStop(0.55, "rgba(12, 8, 6, 0.52)");
    g.addColorStop(1, "rgba(12, 8, 6, 0.0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    const tex = new THREE2.CanvasTexture(c);
    tex.colorSpace = THREE2.SRGBColorSpace;
    return tex;
  }
  buildHazardPools() {
    const stripGeo = new THREE2.PlaneGeometry(0.92, 11);
    for (let i = 0; i < 4; i++) {
      const pivot = new THREE2.Group();
      pivot.visible = false;
      const bladeGroup = new THREE2.Group();
      const knifeMesh = this.assets.props.ChefKnife.clone();
      knifeMesh.position.set(0, -0.12, 0);
      knifeMesh.scale.setScalar(0.95);
      bladeGroup.add(knifeMesh);
      bladeGroup.position.y = 0.34;
      pivot.add(bladeGroup);
      const warningMat = new THREE2.MeshBasicMaterial({
        color: 16726820,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE2.DoubleSide
      });
      const warningStrip = new THREE2.Mesh(stripGeo, warningMat);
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
        warningMat
      });
    }
    const puffGeo = new THREE2.PlaneGeometry(0.95, 0.95);
    const ringGeo = new THREE2.RingGeometry(0.46, 0.64, 20);
    for (let i = 0; i < 6; i++) {
      const root = new THREE2.Group();
      root.visible = false;
      const grate = this.assets.props.SteamVent.clone();
      grate.position.set(0, 0, 0);
      root.add(grate);
      const glowMat = new THREE2.MeshBasicMaterial({
        color: 16734751,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE2.DoubleSide
      });
      const glowRing = new THREE2.Mesh(ringGeo, glowMat);
      glowRing.rotation.x = -Math.PI / 2;
      glowRing.position.y = 0.022;
      root.add(glowRing);
      const puffs = [];
      for (let j = 0; j < 4; j++) {
        const mat = new THREE2.MeshBasicMaterial({
          map: this.steamPuffTex,
          color: j % 2 === 0 ? 16775408 : 16768959,
          transparent: true,
          opacity: 0,
          depthWrite: false,
          side: THREE2.DoubleSide
        });
        const mesh = new THREE2.Mesh(puffGeo, mat);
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
        state: "idle",
        root,
        glowRing,
        glowMat,
        puffs
      });
    }
    const plateGeo = new THREE2.BoxGeometry(1.18, 0.032, 1.18);
    const ironParts = [];
    const wellPart = new THREE2.CylinderGeometry(0.46, 0.48, 0.038, 16);
    wellPart.translate(0, 0.024, 0);
    ironParts.push(wellPart);
    const trivetRingPart = new THREE2.TorusGeometry(0.45, 0.03, 6, 18);
    trivetRingPart.rotateX(Math.PI / 2);
    trivetRingPart.translate(0, 0.062, 0);
    ironParts.push(trivetRingPart);
    for (let p = 0; p < 4; p++) {
      const ang = p * Math.PI / 2 + Math.PI / 4;
      const prongPart = new THREE2.BoxGeometry(0.095, 0.052, 0.42);
      prongPart.rotateY(-ang + Math.PI / 2);
      prongPart.translate(Math.cos(ang) * 0.31, 0.064, Math.sin(ang) * 0.31);
      ironParts.push(prongPart);
    }
    const burnerIronGeo = mergeGeometries(ironParts, false);
    for (const g of ironParts) g.dispose();
    const coilGeo = new THREE2.TorusGeometry(0.28, 0.036, 8, 18);
    const capGeo = new THREE2.CylinderGeometry(0.15, 0.18, 0.042, 14);
    const burnerGlowRingGeo = new THREE2.RingGeometry(0.55, 0.72, 22);
    const shimmerRingGeo = new THREE2.TorusGeometry(0.42, 0.022, 6, 18);
    const coreConeGeo = new THREE2.ConeGeometry(0.26, 1.45, 12, 1, true);
    const flamePlaneGeo = new THREE2.PlaneGeometry(1.18, 2.35);
    const emberGeo = new THREE2.BoxGeometry(0.055, 0.095, 0.055);
    const brassCapMat = new THREE2.MeshStandardMaterial({
      color: 3877920,
      roughness: 0.38,
      metalness: 0.84
    });
    for (let i = 0; i < 6; i++) {
      const root = new THREE2.Group();
      root.visible = false;
      const plate = new THREE2.Mesh(plateGeo, this.steelMat);
      plate.position.y = 0.016;
      plate.receiveShadow = true;
      root.add(plate);
      const ironMesh = new THREE2.Mesh(burnerIronGeo, this.darkMetalMat);
      root.add(ironMesh);
      const coilMat = new THREE2.MeshStandardMaterial({
        color: 2826782,
        emissive: 16729096,
        emissiveIntensity: 0.15,
        roughness: 0.4,
        metalness: 0.68
      });
      const coil = new THREE2.Mesh(coilGeo, coilMat);
      coil.rotation.x = Math.PI / 2;
      coil.position.y = 0.058;
      root.add(coil);
      const cap = new THREE2.Mesh(capGeo, brassCapMat);
      cap.position.y = 0.068;
      root.add(cap);
      const glowMat = new THREE2.MeshBasicMaterial({
        color: 16734738,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE2.DoubleSide,
        blending: THREE2.AdditiveBlending
      });
      const glowRing = new THREE2.Mesh(burnerGlowRingGeo, glowMat);
      glowRing.rotation.x = -Math.PI / 2;
      glowRing.position.y = 0.028;
      root.add(glowRing);
      const shimmerMat = new THREE2.MeshBasicMaterial({
        color: 16751158,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        blending: THREE2.AdditiveBlending
      });
      const shimmerRing = new THREE2.Mesh(shimmerRingGeo, shimmerMat);
      shimmerRing.rotation.x = Math.PI / 2;
      shimmerRing.visible = false;
      root.add(shimmerRing);
      const coreMat = new THREE2.MeshBasicMaterial({
        color: 16773304,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE2.DoubleSide,
        blending: THREE2.AdditiveBlending
      });
      const coreCone = new THREE2.Mesh(coreConeGeo, coreMat);
      coreCone.position.y = 0.78;
      coreCone.visible = false;
      root.add(coreCone);
      const flames = [];
      for (let f = 0; f < 4; f++) {
        const mat = new THREE2.MeshBasicMaterial({
          map: this.flameJetTex,
          color: f % 2 === 0 ? 16759634 : 16742184,
          transparent: true,
          opacity: 0,
          depthWrite: false,
          side: THREE2.DoubleSide,
          blending: THREE2.AdditiveBlending
        });
        const mesh = new THREE2.Mesh(flamePlaneGeo, mat);
        const baseAngle = f / 4 * Math.PI;
        mesh.rotation.y = baseAngle;
        mesh.position.y = 1.15;
        mesh.visible = false;
        root.add(mesh);
        flames.push({ mesh, mat, baseAngle, seed: f * 1.37 + i * 0.89 });
      }
      const embers = [];
      for (let e = 0; e < 5; e++) {
        const mat = new THREE2.MeshBasicMaterial({
          color: e % 3 === 0 ? 16770168 : e % 3 === 1 ? 16743196 : 16726794,
          transparent: true,
          opacity: 0,
          depthWrite: false,
          blending: THREE2.AdditiveBlending
        });
        const mesh = new THREE2.Mesh(emberGeo, mat);
        mesh.visible = false;
        root.add(mesh);
        embers.push({ mesh, mat, seed: e * 0.91 + i * 1.43, radius: 0.24 + e % 3 * 0.14 });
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
        cycleDuration: 4,
        state: "idle",
        root,
        coilMat,
        glowRing,
        glowMat,
        shimmerRing,
        shimmerMat,
        coreCone,
        coreMat,
        flames,
        embers
      });
    }
    const panShadowGeo = new THREE2.CircleGeometry(0.68, 20);
    const panTargetRingGeo = new THREE2.RingGeometry(0.56, 0.74, 24);
    const panStripGeo = new THREE2.PlaneGeometry(1.06, 11.5);
    for (let i = 0; i < 4; i++) {
      const root = new THREE2.Group();
      root.visible = false;
      const panSpinGroup = new THREE2.Group();
      const panMesh = this.assets.props.CastIronSkillet.clone();
      panMesh.position.set(0, -0.1, 0);
      panMesh.scale.setScalar(1.12);
      panSpinGroup.add(panMesh);
      root.add(panSpinGroup);
      const shadowGroup = new THREE2.Group();
      shadowGroup.visible = false;
      const shadowDiscMat = new THREE2.MeshBasicMaterial({
        map: this.panShadowTex,
        transparent: true,
        opacity: 0,
        depthWrite: false
      });
      const shadowDisc = new THREE2.Mesh(panShadowGeo, shadowDiscMat);
      shadowDisc.rotation.x = -Math.PI / 2;
      shadowDisc.position.y = 0.018;
      shadowGroup.add(shadowDisc);
      const targetRingMat = new THREE2.MeshBasicMaterial({
        color: 16734751,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE2.DoubleSide,
        blending: THREE2.AdditiveBlending
      });
      const targetRing = new THREE2.Mesh(panTargetRingGeo, targetRingMat);
      targetRing.rotation.x = -Math.PI / 2;
      targetRing.position.y = 0.024;
      shadowGroup.add(targetRing);
      const warningMat = new THREE2.MeshBasicMaterial({
        color: 16739108,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE2.DoubleSide
      });
      const warningStrip = new THREE2.Mesh(panStripGeo, warningMat);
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
        state: "idle",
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
        warningMat
      });
    }
  }
  buildStaticCounterFloorCollider() {
    const floorBody = this.world.createRigidBody(this.rapier.RigidBodyDesc.fixed());
    this.world.createCollider(
      this.rapier.ColliderDesc.cuboid(COUNTER_HALF_WIDTH + 0.4, 0.5, 5e3).setTranslation(0, -0.5, -2500).setFriction(0.6).setRestitution(0.15),
      floorBody
    );
  }
  disableSubtreeShadows(root) {
    root.traverse((o) => {
      if (o instanceof THREE2.Mesh) {
        o.castShadow = false;
        o.receiveShadow = false;
      }
    });
  }
  buildBackdrop(assets) {
    const backWall = new THREE2.Mesh(new THREE2.PlaneGeometry(24, 14), this.tileMat);
    backWall.position.set(0, 4.5, -6);
    this.backdropGroup.add(backWall);
    const hood = new THREE2.Mesh(new THREE2.BoxGeometry(14, 2.2, 3.2), this.steelMat);
    hood.position.set(0, 7.6, -4.4);
    this.backdropGroup.add(hood);
    const hoodLight = new THREE2.Mesh(new THREE2.PlaneGeometry(11.5, 0.45), this.lampGlowMat);
    hoodLight.position.set(0, 6.48, -3.9);
    hoodLight.rotation.x = Math.PI / 2;
    this.backdropGroup.add(hoodLight);
    const stove = new THREE2.Mesh(new THREE2.BoxGeometry(12, 2.2, 2.4), this.steelMat);
    stove.position.set(0, -0.2, -3.8);
    this.backdropGroup.add(stove);
    const flameMat = new THREE2.MeshBasicMaterial({
      color: 3716863,
      transparent: true,
      opacity: 0.85
    });
    const backFlameGeo = new THREE2.TorusGeometry(0.68, 0.08, 6, 16);
    for (const sx of [-3.6, 3.5]) {
      const pot = assets.props.CopperPotTall.clone();
      pot.scale.setScalar(1.35);
      pot.position.set(sx, 0.9, -3.5);
      this.disableSubtreeShadows(pot);
      this.backdropGroup.add(pot);
      const flame = new THREE2.Mesh(backFlameGeo, flameMat);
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
    this.chefHeadPivot = bust.getObjectByName("ChefHeadPivot") ?? null;
    this.chefLeftArmPivot = bust.getObjectByName("ChefArmLeftPivot") ?? null;
    this.chefRightArmPivot = bust.getObjectByName("ChefArmRightPivot") ?? null;
    this.chefBustPivot.add(bust);
    this.chefBustPivot.position.set(0, 0.25, -1.2);
    this.backdropGroup.add(this.chefBustPivot);
    this.scene.add(this.backdropGroup);
  }
  createChunkShell() {
    const group = new THREE2.Group();
    const counter = new THREE2.Mesh(this.sharedCounterGeo, this.woodMat);
    counter.receiveShadow = true;
    group.add(counter);
    const wings = new THREE2.Mesh(this.sharedWingsGeo, this.steelMat);
    group.add(wings);
    const walls = new THREE2.Mesh(this.sharedWallsGeo, this.tileMat);
    group.add(walls);
    const darkMetal = new THREE2.Mesh(this.sharedDarkMetalGeo, this.darkMetalMat);
    group.add(darkMetal);
    const shade = new THREE2.Mesh(this.sharedShadeGeo, this.lampShadeMat);
    group.add(shade);
    const bulb = new THREE2.Mesh(this.sharedBulbGeo, this.lampGlowMat);
    group.add(bulb);
    const obstacleGroup = new THREE2.Group();
    group.add(obstacleGroup);
    this.scene.add(group);
    return {
      index: -1,
      zCenter: 0,
      group,
      obstacleGroup,
      colliders: [],
      coverZones: [],
      decorRefs: []
    };
  }
  buildDecorativePropInstances() {
    const byKey = /* @__PURE__ */ new Map();
    const dummy = new THREE2.Object3D();
    const record = (chunkIdx, key, x, y, z, s, rx = 0, ry = 0, rz = 0) => {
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
        const sideLayouts = [
          [
            // Stainless side wing props
            { key: "GlassBottle", xOff: 3.45, y: -0.2, z: -5.2, s: 1.05 },
            { key: "SpiceJarRack", xOff: 3.65, y: -0.2, z: -2.6, s: 1.05, rotY: sx * 0.45 },
            { key: "CopperPot", xOff: 4.15, y: -0.2, z: -0.2, s: 0.95 },
            { key: "PlateStack", xOff: 3.75, y: -0.2, z: 2.5, s: 0.96, rotY: sx * 0.2 },
            { key: "UtensilCrock", xOff: 3.42, y: -0.2, z: 5.2, s: 0.98, rotY: sx * 0.8 },
            // Shelf tier 1 (y = 1.54)
            { key: "CeramicBowlStack", xOff: 5.55, y: 1.54, z: -5.4, s: 0.9 },
            { key: "CopperKettle", xOff: 5.5, y: 1.54, z: -1.6, s: 0.95, rotY: sx > 0 ? Math.PI : 0 },
            { key: "GlassBottle", xOff: 5.55, y: 1.54, z: 2.4, s: 0.95 },
            { key: "BlueCup", xOff: 5.55, y: 1.54, z: 5.4, s: 1.05 },
            // Shelf tier 2 (y = 3.24)
            { key: "PlateStack", xOff: 5.55, y: 3.24, z: -4.2, s: 0.88 },
            { key: "CopperPot", xOff: 5.55, y: 3.24, z: -0.4, s: 0.88 },
            { key: "SpiceJarRack", xOff: 5.55, y: 3.24, z: 3.6, s: 0.96, rotY: Math.PI * 0.5 },
            // Shelf tier 3 (y = 4.94)
            { key: "CopperPotTall", xOff: 5.55, y: 4.94, z: -2, s: 0.82 }
          ],
          [
            // Stainless side wing props
            { key: "CastIronSkillet", xOff: 3.85, y: -0.2, z: -5, s: 0.95, rotY: sx * 1.15 },
            { key: "UtensilCrock", xOff: 3.48, y: -0.2, z: -2, s: 1.02, rotY: sx * -0.4 },
            { key: "CopperKettle", xOff: 3.92, y: -0.2, z: 1.1, s: 0.96, rotY: sx * 2.2 },
            { key: "VeggieCuttingBoard", xOff: 3.85, y: -0.2, z: 4.4, s: 0.86, rotY: Math.PI * 0.5 },
            // Shelf tier 1 (y = 1.54)
            { key: "SpiceJarRack", xOff: 5.55, y: 1.54, z: -4.6, s: 1, rotY: Math.PI * 0.5 },
            { key: "PlateStack", xOff: 5.55, y: 1.54, z: -0.8, s: 0.9 },
            { key: "UtensilCrock", xOff: 5.55, y: 1.54, z: 3.2, s: 0.92 },
            // Shelf tier 2 (y = 3.24)
            { key: "CopperKettle", xOff: 5.52, y: 3.24, z: -3.5, s: 0.92, rotY: sx > 0 ? 2.6 : 0.4 },
            { key: "GlassBottle", xOff: 5.55, y: 3.24, z: 0.6, s: 0.95 },
            { key: "CeramicBowlStack", xOff: 5.55, y: 3.24, z: 4.4, s: 0.88 },
            // Shelf tier 3 (y = 4.94)
            { key: "CopperPot", xOff: 5.55, y: 4.94, z: 1, s: 0.85 }
          ],
          [
            // Stainless side wing props
            { key: "PlateStack", xOff: 3.82, y: -0.2, z: -4.8, s: 0.95 },
            { key: "BlueCup", xOff: 3.32, y: -0.2, z: -1.8, s: 1.05 },
            { key: "CastIronSkillet", xOff: 3.95, y: -0.2, z: 1, s: 0.95, rotY: sx * -0.9 },
            { key: "SpiceJarRack", xOff: 3.55, y: -0.2, z: 4.6, s: 1.02, rotY: sx * -0.35 },
            // Shelf tier 1 (y = 1.54)
            { key: "GlassBottle", xOff: 5.55, y: 1.54, z: -5, s: 0.98 },
            { key: "CopperPot", xOff: 5.55, y: 1.54, z: -1.2, s: 0.9 },
            { key: "SpiceJarRack", xOff: 5.55, y: 1.54, z: 2.8, s: 0.96, rotY: Math.PI * 0.5 },
            // Shelf tier 2 (y = 3.24)
            { key: "UtensilCrock", xOff: 5.55, y: 3.24, z: -4, s: 0.9 },
            { key: "CeramicBowlStack", xOff: 5.55, y: 3.24, z: 0.4, s: 0.88 },
            { key: "CopperKettle", xOff: 5.52, y: 3.24, z: 4.4, s: 0.9, rotY: sx > 0 ? Math.PI : 0 },
            // Shelf tier 3 (y = 4.94)
            { key: "CopperPotTall", xOff: 5.55, y: 4.94, z: -2, s: 0.82 }
          ]
        ];
        const chosenLayout = sideLayouts[(variant + (sx > 0 ? 1 : 0)) % sideLayouts.length];
        for (const dp of chosenLayout) {
          record(c, dp.key, sx * dp.xOff, dp.y, dp.z, dp.s, 0, dp.rotY ?? 0, 0);
        }
        record(
          c,
          "CastIronSkillet",
          sx * 5.02,
          3.65,
          0,
          0.76,
          0,
          sx > 0 ? -Math.PI * 0.5 : Math.PI * 0.5,
          Math.PI * 0.5
        );
      }
    }
    for (const [key, placements] of byKey.entries()) {
      const template = this.assets.props[key];
      template.updateMatrixWorld(true);
      const invRoot = template.matrixWorld.clone().invert();
      const leaves = [];
      template.traverse((obj) => {
        if (obj instanceof THREE2.Mesh) {
          const localMatrix = invRoot.clone().multiply(obj.matrixWorld);
          leaves.push({ mesh: obj, localMatrix });
        }
      });
      for (const leaf of leaves) {
        const instMesh = new THREE2.InstancedMesh(leaf.mesh.geometry, leaf.mesh.material, placements.length);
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
            localMatrix
          });
        }
        instMesh.instanceMatrix.needsUpdate = true;
        this.scene.add(instMesh);
        this.decorInstancedMeshes.push(instMesh);
      }
    }
  }
  syncChunkDecorInstances(chunk) {
    const zOff = chunk.zCenter;
    for (let i = 0; i < chunk.decorRefs.length; i++) {
      const ref = chunk.decorRefs[i];
      this.tmpMat4.copy(ref.localMatrix);
      this.tmpMat4.elements[14] += zOff;
      ref.instMesh.setMatrixAt(ref.instanceIndex, this.tmpMat4);
      ref.instMesh.instanceMatrix.needsUpdate = true;
    }
  }
  acquirePropMesh(prop) {
    const pool = this.obstaclePool.get(prop);
    if (pool && pool.length > 0) {
      const reused = pool.pop();
      reused.rotation.set(0, 0, 0);
      reused.scale.set(1, 1, 1);
      return reused;
    }
    const created = this.assets.props[prop].clone();
    created.userData.propKey = prop;
    return created;
  }
  releasePropMesh(mesh) {
    const key = mesh.userData.propKey;
    if (!key) return;
    let pool = this.obstaclePool.get(key);
    if (!pool) {
      pool = [];
      this.obstaclePool.set(key, pool);
    }
    pool.push(mesh);
  }
  clearChunkObstacles(chunk) {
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
  placeStaticProp(chunk, prop, worldX, localZ, rotY = 0, scale = 1) {
    const worldZ = chunk.zCenter + localZ;
    const mesh = this.acquirePropMesh(prop);
    mesh.position.set(worldX, 0, localZ);
    if (rotY !== 0) mesh.rotation.y = rotY;
    if (scale !== 1) mesh.scale.setScalar(scale);
    chunk.obstacleGroup.add(mesh);
    this.addObstacleColliders(chunk, prop, worldX, worldZ, scale);
  }
  spawnSteamVent(chunkIndex, worldX, worldZ) {
    const slot = this.steamVents.find((v) => !v.active);
    if (!slot) return false;
    slot.active = true;
    slot.scored = false;
    slot.eruptSoundPlayed = false;
    slot.chunkIndex = chunkIndex;
    slot.x = worldX;
    slot.z = worldZ;
    slot.phaseOffset = Math.random() * 4;
    slot.cycleDuration = 3.8 + Math.random() * 0.7;
    slot.state = "idle";
    slot.root.position.set(worldX, 0, worldZ);
    slot.root.visible = true;
    return true;
  }
  spawnStoveBurner(chunkIndex, worldX, worldZ, difficulty) {
    const slot = this.stoveBurners.find((f) => !f.active);
    if (!slot) return false;
    slot.active = true;
    slot.scored = false;
    slot.eruptSoundPlayed = false;
    slot.chunkIndex = chunkIndex;
    slot.x = worldX;
    slot.z = worldZ;
    slot.phaseOffset = Math.random() * 4;
    slot.cycleDuration = Math.max(2.9, 4 - difficulty * 0.65) + Math.random() * 0.45;
    slot.state = "idle";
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
  spawnFallingPan(chunkIndex, targetLaneX, worldZ, difficulty) {
    const slot = this.fallingPans.find((p) => !p.active);
    if (!slot) return false;
    const side = targetLaneX < 0 ? -1 : targetLaneX > 0 ? 1 : Math.random() < 0.5 ? -1 : 1;
    slot.active = true;
    slot.scored = false;
    slot.chunkIndex = chunkIndex;
    slot.side = side;
    slot.state = "idle";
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
  spawnRollingKnife(chunkIndex, worldX, worldZ, difficulty) {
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
  pickRandomObstacle(effectiveIndex, allowTall) {
    const pool = ["CuttingBoard", "PlateStack", "GlassBottle", "BlueCup", "CeramicBowlStack"];
    if (effectiveIndex >= 3) {
      pool.push("CopperPot", "CastIronSkillet", "VeggieCuttingBoard");
    }
    if (effectiveIndex >= 5) {
      pool.push("CopperKettle", "SpiceJarRack", "UtensilCrock");
    }
    if (allowTall && effectiveIndex >= 7) {
      pool.push("CopperPotTall", "CopperPot");
    }
    return pool[Math.floor(Math.random() * pool.length)];
  }
  pickEdgeClutterProp(effectiveIndex) {
    const pool = effectiveIndex >= 5 ? ["GlassBottle", "BlueCup", "SpiceJarRack", "UtensilCrock"] : ["GlassBottle", "BlueCup"];
    return pool[Math.floor(Math.random() * pool.length)];
  }
  populateChunk(chunk, chunkIndex, speedLevel = 1) {
    this.clearChunkObstacles(chunk);
    chunk.index = chunkIndex;
    chunk.zCenter = -chunkIndex * CHUNK_LENGTH;
    chunk.group.position.set(0, 0, chunk.zCenter);
    this.syncChunkDecorInstances(chunk);
    if (chunkIndex === 0) {
      this.lastStage = 0;
      const leftCrock = this.acquirePropMesh("UtensilCrock");
      leftCrock.position.set(-2.32, 0, -4.4);
      leftCrock.rotation.y = 0.4;
      chunk.obstacleGroup.add(leftCrock);
      const rightBottle = this.acquirePropMesh("GlassBottle");
      rightBottle.position.set(2.35, 0, -4.5);
      chunk.obstacleGroup.add(rightBottle);
      const leftSpices = this.acquirePropMesh("SpiceJarRack");
      leftSpices.position.set(-2.28, 0, -1.5);
      leftSpices.rotation.y = 1.35;
      chunk.obstacleGroup.add(leftSpices);
      const rightKettle = this.acquirePropMesh("CopperKettle");
      rightKettle.position.set(2.26, 0, -1.9);
      rightKettle.scale.setScalar(0.85);
      rightKettle.rotation.y = 2.4;
      chunk.obstacleGroup.add(rightKettle);
      return;
    }
    const chunkDistMeters = chunkIndex * CHUNK_LENGTH;
    const pre2000Progress = THREE2.MathUtils.clamp(chunkDistMeters / 2e3, 0, 1);
    const post2000Progress = THREE2.MathUtils.clamp((chunkDistMeters - 2e3) / 1200, 0, 1);
    const earlyEase = 1 - pre2000Progress;
    const effectiveIndex = Math.max(chunkIndex, Math.floor((speedLevel - 1) * 2.8) + 1);
    const difficulty = Math.min(1, pre2000Progress * 0.68 + post2000Progress * 0.32);
    const stage = chunkDistMeters < 160 ? 0 : chunkDistMeters < 640 ? 1 : chunkDistMeters < 1360 ? 2 : chunkDistMeters < 2e3 ? 3 : 4;
    this.lastStage = stage;
    let sliceZs;
    if (stage === 0) {
      sliceZs = [3.4, -3.8];
    } else if (stage === 1) {
      sliceZs = [5, 0, -5];
    } else if (stage === 2) {
      sliceZs = chunkIndex % 3 === 0 ? [5.8, 2, -1.9, -5.8] : [5.1, 0.1, -4.9];
    } else if (stage === 3) {
      sliceZs = chunkIndex % 2 === 0 ? [5.8, 2, -1.9, -5.8] : [5.1, 0.1, -4.9];
    } else {
      sliceZs = chunkIndex % 2 === 0 ? [6.1, 3.05, 0, -3.05, -6.1] : [5.8, 2, -1.9, -5.8];
    }
    const isDenseSliceLayout = sliceZs.length >= 4;
    const zJitter = sliceZs.length >= 5 ? 0.32 : sliceZs.length === 4 ? 0.52 : 0.85;
    let propsPlaced = 0;
    const canPlaceMoreProps = () => propsPlaced < MAX_PROPS_PER_CHUNK;
    const placeCappedProp = (prop, worldX, localZ, rotY = 0, scale = 1) => {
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
    const hazardRateMult = 1 - earlyEase * 0.24;
    const panChance = chunkIndex >= 5 ? Math.min(0.64, (0.24 + difficulty * 0.42) * hazardRateMult) : 0;
    if (Math.random() < panChance) {
      const pLane = Math.floor(Math.random() * 3);
      const panZ = chunk.zCenter - 2.6 + (Math.random() - 0.5) * 2;
      if (this.spawnFallingPan(chunkIndex, LANE_X[pLane], panZ, difficulty)) {
        panLaneUsed = pLane;
      }
    }
    const allowKnifeWithPan = chunkDistMeters >= 480;
    const knifeChance = chunkIndex >= 9 && (panLaneUsed === -1 || allowKnifeWithPan) ? Math.min(0.62, (0.22 + difficulty * 0.44) * hazardRateMult) : 0;
    if (Math.random() < knifeChance) {
      const candidateLanes = [0, 1, 2].filter((l) => l !== panLaneUsed);
      const kLane = candidateLanes[Math.floor(Math.random() * candidateLanes.length)];
      const knifeZ = chunk.zCenter - (panLaneUsed !== -1 ? 6.2 : 5.4);
      if (this.spawnRollingKnife(chunkIndex, LANE_X[kLane], knifeZ, difficulty)) {
        knifeLaneUsed = kLane;
      }
    }
    let justShiftedSafeLane = false;
    let prevSafeHadLowProp = false;
    for (let s = 0; s < sliceZs.length; s++) {
      const localZ = sliceZs[s] + (Math.random() - 0.5) * zJitter;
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
      const archChance = effectiveIndex >= 2 ? 0.34 + difficulty * 0.18 : 0;
      if (!archPlacedInChunk && sliceZs.length <= 4 && s === 1 && Math.random() < archChance) {
        archPlacedInChunk = true;
        prevSafeHadLowProp = false;
        const archX = this.safeLane === 0 ? -0.95 : this.safeLane === 2 ? 0.95 : 0;
        placeCappedProp("PotArch", archX, localZ);
        const flankPool = effectiveIndex >= 5 ? ["GlassBottle", "CeramicBowlStack", "UtensilCrock", "SpiceJarRack", "CopperKettle"] : ["GlassBottle", "BlueCup", "CeramicBowlStack"];
        if (archX !== 0) {
          const flankX = archX > 0 ? -2.05 : 2.05;
          const pick = flankPool[Math.floor(Math.random() * flankPool.length)];
          placeCappedProp(pick, flankX, localZ);
        } else if (effectiveIndex >= 3) {
          placeCappedProp(Math.random() < 0.5 ? "GlassBottle" : "UtensilCrock", -2.18, localZ);
          placeCappedProp(Math.random() < 0.5 ? "GlassBottle" : "BlueCup", 2.18, localZ);
        }
        continue;
      }
      const baseFillChance = stage === 0 ? 0.38 + pre2000Progress * 0.12 : stage === 1 ? 0.48 + difficulty * 0.18 : stage === 2 ? 0.58 + difficulty * 0.2 : stage === 3 ? 0.68 + difficulty * 0.2 : Math.min(0.94, 0.74 + difficulty * 0.22);
      const fillChance = baseFillChance * (1 - earlyEase * 0.1);
      const maxNonSafePerSlice = chunkIndex <= 2 ? 1 : 2;
      let nonSafePlacedInSlice = 0;
      let sliceHadSafeLowProp = false;
      const laneOrder = Math.random() < 0.5 ? [0, 1, 2] : [2, 1, 0];
      const lastNonSafeLane = laneOrder[2] === this.safeLane ? laneOrder[1] : laneOrder[2];
      for (let li = 0; li < 3; li++) {
        const lane = laneOrder[li];
        if ((lane === knifeLaneUsed || lane === panLaneUsed) && s >= 1) continue;
        const baseX = LANE_X[lane] + (Math.random() - 0.5) * 0.3;
        const clampedX = THREE2.MathUtils.clamp(baseX, -2.02, 2.02);
        if (lane === this.safeLane) {
          const lowPropChance = stage === 0 ? 0 : (0.1 + difficulty * 0.18) * (1 - earlyEase * 0.22);
          if (!prevSafeHadLowProp && lane !== knifeLaneUsed && lane !== panLaneUsed && Math.random() < lowPropChance) {
            const lowRoll = Math.random();
            const lowProp = effectiveIndex >= 3 ? lowRoll < 0.4 ? "VeggieCuttingBoard" : lowRoll < 0.72 ? "CuttingBoard" : "CastIronSkillet" : "CuttingBoard";
            const lowRot = lowProp === "CastIronSkillet" ? clampedX < 0 ? 0.35 : Math.PI - 0.35 : 0;
            if (placeCappedProp(lowProp, clampedX, localZ, lowRot)) {
              sliceHadSafeLowProp = true;
            }
          }
          continue;
        }
        if (nonSafePlacedInSlice >= maxNonSafePerSlice) continue;
        const laneFreeOfRollers = lane !== knifeLaneUsed && lane !== panLaneUsed;
        if (laneFreeOfRollers && chunkIndex >= 6 && stovesPlacedInChunk < maxStovesInChunk) {
          const stoveChance = (stovesPlacedInChunk === 0 ? 0.2 + difficulty * 0.26 : 0.08 + difficulty * 0.14) * hazardRateMult;
          if (Math.random() < stoveChance) {
            if (this.spawnStoveBurner(chunkIndex, clampedX, chunk.zCenter + localZ, difficulty)) {
              stovesPlacedInChunk += 1;
              nonSafePlacedInSlice += 1;
              continue;
            }
          }
        }
        if (laneFreeOfRollers && chunkIndex >= 4 && ventsPlacedInChunk < maxVentsInChunk) {
          const ventChance = (ventsPlacedInChunk === 0 ? 0.19 + difficulty * 0.22 : 0.08 + difficulty * 0.12) * hazardRateMult;
          if (Math.random() < ventChance) {
            if (this.spawnSteamVent(chunkIndex, clampedX, chunk.zCenter + localZ)) {
              ventsPlacedInChunk += 1;
              nonSafePlacedInSlice += 1;
              continue;
            }
          }
        }
        const shouldForceFill = stage >= 2 && nonSafePlacedInSlice === 0 && lane === lastNonSafeLane && laneFreeOfRollers;
        if (shouldForceFill || Math.random() < fillChance) {
          const prop = this.pickRandomObstacle(effectiveIndex, true);
          let rotY = (Math.random() - 0.5) * 1.4;
          if (prop === "CuttingBoard" || prop === "VeggieCuttingBoard" || prop === "SpiceJarRack") {
            rotY = 0;
          } else if (prop === "CastIronSkillet") {
            rotY = clampedX < 0 ? Math.PI + (Math.random() - 0.5) * 0.5 : (Math.random() - 0.5) * 0.5;
          }
          if (placeCappedProp(prop, clampedX, localZ, rotY)) {
            nonSafePlacedInSlice += 1;
          }
        }
      }
      prevSafeHadLowProp = sliceHadSafeLowProp;
      if (stage >= 2 && canPlaceMoreProps()) {
        const edgeChance = 0.18 + difficulty * 0.36;
        for (const side of [-1, 1]) {
          if (!canPlaceMoreProps()) break;
          const outerLane = side < 0 ? 0 : 2;
          if (this.safeLane === outerLane || knifeLaneUsed === outerLane || panLaneUsed === outerLane) {
            continue;
          }
          if (Math.random() < edgeChance) {
            const edgeProp = this.pickEdgeClutterProp(effectiveIndex);
            const edgeX = side * (2.34 + Math.random() * 0.08);
            const edgeZ = localZ + (side < 0 ? 0.65 : -0.65);
            const edgeRot = edgeProp === "SpiceJarRack" ? side * Math.PI * 0.5 : (Math.random() - 0.5) * 1.2;
            const edgeScale = 0.74 + Math.random() * 0.08;
            placeCappedProp(edgeProp, edgeX, edgeZ, edgeRot, edgeScale);
          }
        }
      }
    }
  }
  addObstacleColliders(chunk, prop, worldX, worldZ, scale) {
    const addBox = (hx, hy, hz, cx, cy, cz) => {
      const col = this.world.createCollider(
        this.rapier.ColliderDesc.cuboid(hx, hy, hz).setTranslation(cx, cy, cz).setFriction(0.35).setRestitution(0.2)
      );
      chunk.colliders.push(col);
    };
    const addCyl = (hy, r, cx, cy, cz) => {
      const col = this.world.createCollider(
        this.rapier.ColliderDesc.cylinder(hy, r).setTranslation(cx, cy, cz).setFriction(0.35).setRestitution(0.25)
      );
      chunk.colliders.push(col);
    };
    switch (prop) {
      case "CopperPot":
        addCyl(0.38 * scale, 0.5 * scale, worldX, 0.38 * scale, worldZ);
        break;
      case "CopperPotTall":
        addCyl(0.68 * scale, 0.53 * scale, worldX, 0.68 * scale, worldZ);
        break;
      case "CeramicBowlStack":
        addCyl(0.39 * scale, 0.44 * scale, worldX, 0.39 * scale, worldZ);
        break;
      case "GlassBottle":
        addCyl(0.7 * scale, 0.21 * scale, worldX, 0.7 * scale, worldZ);
        break;
      case "BlueCup":
        addCyl(0.21 * scale, 0.2 * scale, worldX, 0.21 * scale, worldZ);
        break;
      case "CuttingBoard":
        addBox(0.82 * scale, 0.13 * scale, 0.46 * scale, worldX, 0.13 * scale, worldZ);
        break;
      case "VeggieCuttingBoard":
        addBox(0.8 * scale, 0.13 * scale, 0.45 * scale, worldX, 0.13 * scale, worldZ);
        break;
      case "CastIronSkillet":
        addCyl(0.11 * scale, 0.5 * scale, worldX, 0.11 * scale, worldZ);
        break;
      case "CopperKettle":
        addCyl(0.46 * scale, 0.44 * scale, worldX, 0.46 * scale, worldZ);
        break;
      case "SpiceJarRack":
        addBox(0.46 * scale, 0.3 * scale, 0.19 * scale, worldX, 0.3 * scale, worldZ);
        break;
      case "PlateStack":
        addCyl(0.23 * scale, 0.48 * scale, worldX, 0.23 * scale, worldZ);
        break;
      case "UtensilCrock":
        addCyl(0.48 * scale, 0.27 * scale, worldX, 0.48 * scale, worldZ);
        break;
      case "PotArch": {
        addCyl(0.51 * scale, 0.36 * scale, worldX - 1.05 * scale, 0.51 * scale, worldZ);
        addCyl(0.51 * scale, 0.36 * scale, worldX + 1.05 * scale, 0.51 * scale, worldZ);
        addBox(1.46 * scale, 0.09 * scale, 0.64 * scale, worldX, 1.12 * scale, worldZ);
        chunk.coverZones.push({
          minX: worldX - 0.82 * scale,
          maxX: worldX + 0.82 * scale,
          minZ: worldZ - 0.88 * scale,
          maxZ: worldZ + 0.88 * scale,
          roofY: 1.25 * scale
        });
        break;
      }
      default:
        break;
    }
  }
  reset() {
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
      p.state = "idle";
      p.root.visible = false;
      p.shadowGroup.visible = false;
    }
    for (let i = 0; i < this.chunks.length; i++) {
      this.populateChunk(this.chunks[i], this.nextChunkIndex++, 1);
    }
    this.backdropGroup.position.set(0, 0, -29);
  }
  update(playerX, playerZ, time, speedLevel) {
    for (const chunk of this.chunks) {
      if (chunk.zCenter - playerZ > CHUNK_LENGTH * 0.9) {
        this.populateChunk(chunk, this.nextChunkIndex++, speedLevel);
      }
    }
    this.backdropGroup.position.z = playerZ - 29;
    this.chefBustPivot.position.x = THREE2.MathUtils.lerp(
      this.chefBustPivot.position.x,
      playerX * 0.52,
      0.055
    );
    const breathPhase = time * (2 + speedLevel * 0.22);
    this.chefBustPivot.position.y = 0.25 + Math.sin(breathPhase) * 0.055;
    this.chefBustPivot.rotation.y = Math.sin(time * 0.85) * 0.045 + playerX * 0.035;
    if (this.chefHeadPivot) {
      const targetHeadYaw = THREE2.MathUtils.clamp(playerX * 0.14, -0.35, 0.35);
      const targetHeadPitch = 0.08 + Math.sin(breathPhase * 0.5) * 0.035;
      const targetHeadRoll = Math.sin(time * 0.7) * 0.03 - playerX * 0.025;
      this.chefHeadPivot.rotation.y = THREE2.MathUtils.lerp(this.chefHeadPivot.rotation.y, targetHeadYaw, 0.09);
      this.chefHeadPivot.rotation.x = THREE2.MathUtils.lerp(this.chefHeadPivot.rotation.x, targetHeadPitch, 0.08);
      this.chefHeadPivot.rotation.z = THREE2.MathUtils.lerp(this.chefHeadPivot.rotation.z, targetHeadRoll, 0.08);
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
  updateHazards(dt, time, playerX, playerY, playerZ, isInvincible, checkCollisions, callbacks) {
    const out = this.hazardStatus;
    out.hazardDanger = 0;
    out.knifeApproaching = false;
    out.panApproaching = false;
    out.fireApproaching = false;
    for (const k of this.knives) {
      if (!k.active) continue;
      const dz = playerZ - k.z;
      if (!k.launched && dz > 0 && dz < 22) {
        k.launched = true;
        if (checkCollisions) callbacks.onKnifeLaunch();
      }
      if (k.launched) {
        k.z += k.speed * dt;
        k.spinAngle += dt * 15;
        k.pivot.position.set(k.x, 0, k.z);
        k.bladeGroup.rotation.set(k.spinAngle, 0.22, Math.sin(k.spinAngle * 0.5) * 0.18);
        k.bladeGroup.position.y = 0.34 + Math.abs(Math.sin(k.spinAngle)) * 0.12;
        const pulse = 0.24 + Math.sin(time * 24) * 0.12;
        k.warningMat.opacity = dz > -1 ? pulse : Math.max(0, k.warningMat.opacity - dt * 2);
        if (dz > -0.5 && dz < 13) {
          const laneProx = THREE2.MathUtils.clamp(1.2 - Math.abs(playerX - k.x) * 0.55, 0, 1);
          const distProx = THREE2.MathUtils.clamp(1 - dz / 13, 0, 1);
          out.hazardDanger = Math.max(out.hazardDanger, laneProx * distProx * 0.92);
          if (laneProx > 0.35 && dz < 11) out.knifeApproaching = true;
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
        if (k.z > playerZ + 12) {
          k.active = false;
          k.pivot.visible = false;
        }
      } else {
        k.bladeGroup.rotation.set(0, Math.sin(time * 4) * 0.12, 0);
        k.warningMat.opacity = 0;
      }
    }
    for (const v of this.steamVents) {
      if (!v.active) continue;
      if (Math.abs(playerZ - v.z) > 36) {
        if (v.state !== "idle") {
          v.state = "idle";
          for (const p of v.puffs) p.mesh.visible = false;
        }
        continue;
      }
      const phase = (time + v.phaseOffset) % v.cycleDuration / v.cycleDuration;
      const prevState = v.state;
      if (phase < 0.44) {
        v.state = "idle";
        v.eruptSoundPlayed = false;
      } else if (phase < 0.7) {
        v.state = "warning";
      } else {
        v.state = "erupting";
      }
      const dist = Math.hypot(playerX - v.x, playerZ - v.z);
      if (v.state === "erupting" && prevState !== "erupting" && !v.eruptSoundPlayed) {
        v.eruptSoundPlayed = true;
        if (checkCollisions && dist < 13.5) {
          callbacks.onSteamErupt();
        }
      }
      if (v.state === "idle") {
        v.glowMat.opacity = 0.06;
        if (prevState !== "idle") {
          for (const p of v.puffs) p.mesh.visible = false;
        }
      } else if (v.state === "warning") {
        const wt = (phase - 0.44) / 0.26;
        v.glowMat.color.setHex(16741414);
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
              Math.cos(time * 5 + p.seed) * 0.16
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
        v.glowMat.color.setHex(16726036);
        v.glowMat.opacity = 0.85;
        v.glowRing.scale.setScalar(1.08 + Math.sin(time * 32) * 0.1);
        for (let i = 0; i < v.puffs.length; i++) {
          const p = v.puffs[i];
          p.mesh.visible = true;
          const cyc = (time * 3.4 + p.seed * 0.4) % 1;
          p.mesh.position.set(
            Math.sin(time * 9 + p.seed) * (0.14 + cyc * 0.28),
            0.22 + cyc * 2.35,
            Math.cos(time * 8 + p.seed) * (0.14 + cyc * 0.28)
          );
          const sc = 0.52 + cyc * 0.95;
          p.mesh.scale.setScalar(sc);
          p.mat.opacity = Math.sin(cyc * Math.PI) * 0.82;
        }
        if (dist < 5) {
          out.hazardDanger = Math.max(out.hazardDanger, (1 - dist / 5) * 0.88);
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
    for (const f of this.stoveBurners) {
      if (!f.active) continue;
      const dz = playerZ - f.z;
      if (Math.abs(dz) > 36) {
        if (f.state !== "idle") {
          f.state = "idle";
          f.shimmerRing.visible = false;
          f.coreCone.visible = false;
          for (const fl of f.flames) fl.mesh.visible = false;
          for (const em of f.embers) em.mesh.visible = false;
        }
        continue;
      }
      const phase = (time + f.phaseOffset) % f.cycleDuration / f.cycleDuration;
      const prevState = f.state;
      if (phase < 0.42) {
        f.state = "idle";
        f.eruptSoundPlayed = false;
      } else if (phase < 0.72) {
        f.state = "warning";
      } else {
        f.state = "erupting";
      }
      const dist = Math.hypot(playerX - f.x, dz);
      if (f.state === "erupting" && prevState !== "erupting" && !f.eruptSoundPlayed) {
        f.eruptSoundPlayed = true;
        if (checkCollisions && dist < 16) {
          callbacks.onFireErupt();
        }
      }
      if (f.state === "idle") {
        f.coilMat.emissive.setHex(2656511);
        f.coilMat.emissiveIntensity = 0.28 + Math.sin(time * 9 + f.phaseOffset) * 0.08;
        f.glowMat.color.setHex(2858239);
        f.glowMat.opacity = 0.12;
        f.glowRing.scale.setScalar(0.88);
        if (prevState !== "idle") {
          f.shimmerRing.visible = false;
          f.coreCone.visible = false;
          for (const fl of f.flames) fl.mesh.visible = false;
          for (const em of f.embers) em.mesh.visible = false;
        }
      } else if (f.state === "warning") {
        const wt = (phase - 0.42) / 0.3;
        const pulse = 0.5 + 0.5 * Math.sin(time * (18 + wt * 22));
        f.coilMat.emissive.setHex(16727558);
        f.coilMat.emissiveIntensity = 0.9 + wt * 2.2 + pulse * 0.85;
        f.glowMat.color.setHex(16736788);
        f.glowMat.opacity = 0.34 + wt * 0.42 + pulse * 0.22;
        f.glowRing.scale.setScalar(0.92 + pulse * 0.14);
        const shimCyc = (time * 2.6 + f.phaseOffset) % 1;
        f.shimmerRing.visible = true;
        f.shimmerRing.position.y = 0.1 + shimCyc * 1.15;
        f.shimmerRing.scale.setScalar(0.78 + shimCyc * 0.48);
        f.shimmerMat.opacity = Math.sin(shimCyc * Math.PI) * (0.35 + wt * 0.42);
        f.coreCone.visible = false;
        for (const fl of f.flames) fl.mesh.visible = false;
        for (let i = 0; i < f.embers.length; i++) {
          const em = f.embers[i];
          if (i < 3) {
            em.mesh.visible = true;
            const cyc = (time * 3.8 + em.seed) % 1;
            const ang = time * 4.5 + em.seed * 3.1;
            em.mesh.position.set(
              Math.cos(ang) * (em.radius * (0.8 + cyc * 0.5)),
              0.09 + cyc * (0.42 + wt * 0.45),
              Math.sin(ang) * (em.radius * (0.8 + cyc * 0.5))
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
        const et = (phase - 0.72) / 0.28;
        const burstEnv = et < 0.14 ? et / 0.14 : et > 0.84 ? (1 - et) / 0.16 : 1;
        const flicker = 0.88 + Math.sin(time * 38 + f.phaseOffset) * 0.14;
        f.coilMat.emissive.setHex(16755236);
        f.coilMat.emissiveIntensity = 3.2 * burstEnv;
        f.glowMat.color.setHex(16726024);
        f.glowMat.opacity = 0.88 * burstEnv;
        f.glowRing.scale.setScalar(1.06 + Math.sin(time * 36) * 0.12);
        f.shimmerRing.visible = false;
        f.coreCone.visible = true;
        f.coreCone.scale.set(
          0.92 + Math.sin(time * 42) * 0.14,
          Math.max(0.15, burstEnv * flicker * 1.18),
          0.92 + Math.cos(time * 39) * 0.14
        );
        f.coreCone.position.y = 0.72 * burstEnv * flicker;
        f.coreMat.opacity = 0.78 * burstEnv;
        for (let i = 0; i < f.flames.length; i++) {
          const fl = f.flames[i];
          fl.mesh.visible = true;
          const hScale = Math.max(0.18, burstEnv * (0.92 + Math.sin(time * 28 + fl.seed) * 0.18));
          const wScale = 0.84 + Math.cos(time * 24 + fl.seed) * 0.16;
          fl.mesh.scale.set(wScale, hScale, 1);
          fl.mesh.position.set(
            Math.sin(time * 16 + fl.seed) * 0.08,
            1.12 * hScale,
            Math.cos(time * 14 + fl.seed) * 0.08
          );
          fl.mesh.rotation.y = fl.baseAngle + Math.sin(time * 6 + fl.seed) * 0.18;
          fl.mat.opacity = 0.82 * burstEnv;
        }
        for (let i = 0; i < f.embers.length; i++) {
          const em = f.embers[i];
          em.mesh.visible = true;
          const cyc = (time * 2.8 + em.seed * 0.37) % 1;
          const ang = time * 6.5 + em.seed * 4.2 + cyc * 3;
          const rad = em.radius * (0.55 + cyc * 1.45);
          em.mesh.position.set(
            Math.cos(ang) * rad,
            0.18 + cyc * 2.55 * burstEnv,
            Math.sin(ang) * rad
          );
          em.mesh.rotation.set(time * 8 + em.seed, time * 6, em.seed);
          em.mesh.scale.setScalar((1.15 - cyc * 0.75) * burstEnv);
          em.mat.opacity = Math.sin(cyc * Math.PI) * 0.95 * burstEnv;
        }
        if (dist < 6) {
          out.hazardDanger = Math.max(out.hazardDanger, (1 - dist / 6) * 0.92);
        }
        if (dz > -0.4 && dz < 11 && Math.abs(playerX - f.x) < 1.15) {
          out.fireApproaching = true;
        }
        if (checkCollisions && burstEnv > 0.35) {
          if (dist < 0.6 && playerY < 2.25) {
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
    for (const p of this.fallingPans) {
      if (!p.active) continue;
      const dz = playerZ - p.z;
      if (p.state === "idle" && dz > 0 && dz < 25) {
        p.state = "telegraph";
        p.stateTimer = 0;
        p.shadowGroup.visible = true;
        p.shadowGroup.position.set(p.targetX, 0, p.z);
        if (checkCollisions) callbacks.onPanWarn();
      }
      if (p.state === "idle") {
        p.panSpinGroup.rotation.set(0.25, p.side > 0 ? Math.PI : 0, p.side * (0.35 + Math.sin(time * 4) * 0.04));
        continue;
      }
      p.stateTimer += dt;
      if (p.state === "telegraph") {
        const dur = 0.42;
        const kt = Math.min(1, p.stateTimer / dur);
        const rattle = Math.sin(time * 54) * (0.14 + kt * 0.14);
        p.root.position.set(p.startX - p.side * kt * 0.35, p.y - kt * 0.12, p.z);
        p.panSpinGroup.rotation.set(0.32 + rattle, p.side > 0 ? Math.PI : 0, p.side * (0.45 + kt * 0.35) + rattle);
        const pulse = 0.5 + 0.5 * Math.sin(time * 28);
        p.shadowGroup.position.set(p.targetX, 0, p.z);
        p.shadowDisc.scale.setScalar(1.35 - kt * 0.25);
        p.shadowDiscMat.opacity = 0.22 + kt * 0.26;
        p.targetRing.scale.setScalar(0.95 + pulse * 0.16);
        p.targetRingMat.opacity = 0.42 + pulse * 0.42;
        p.warningMat.opacity = 0.16 + pulse * 0.14;
        if (dz > -0.5 && dz < 16) {
          const laneProx = THREE2.MathUtils.clamp(1.25 - Math.abs(playerX - p.targetX) * 0.55, 0, 1);
          if (laneProx > 0.35) out.panApproaching = true;
          out.hazardDanger = Math.max(out.hazardDanger, laneProx * 0.55);
        }
        if (p.stateTimer >= dur) {
          p.state = "falling";
          p.stateTimer = 0;
          const fallDur = 0.48;
          p.x = p.root.position.x;
          p.y = p.root.position.y;
          p.vx = (p.targetX - p.x) / fallDur;
          p.vy = 2.4;
        }
      } else if (p.state === "falling") {
        p.vy -= 26 * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.z += p.speed * 0.24 * dt;
        p.spinAngle += dt * 11.5;
        p.tumbleRoll += dt * 7.5 * p.side;
        p.root.position.set(p.x, Math.max(0.42, p.y), p.z);
        p.panSpinGroup.rotation.set(p.spinAngle, p.side > 0 ? Math.PI * 0.5 : -Math.PI * 0.5, p.tumbleRoll);
        const heightNorm = THREE2.MathUtils.clamp((p.y - 0.42) / 2.4, 0, 1);
        const pulse = 0.5 + 0.5 * Math.sin(time * 32);
        p.shadowGroup.position.set(p.x, 0, p.z);
        p.shadowDisc.scale.setScalar(0.95 + heightNorm * 0.42);
        p.shadowDiscMat.opacity = 0.68 - heightNorm * 0.36;
        p.targetRing.scale.setScalar(0.88 + heightNorm * 0.32);
        p.targetRingMat.opacity = 0.55 + pulse * 0.35;
        p.warningMat.opacity = 0.24 + pulse * 0.14;
        if (dz > -0.5 && dz < 16) {
          const laneProx = THREE2.MathUtils.clamp(1.25 - Math.abs(playerX - p.x) * 0.55, 0, 1);
          if (laneProx > 0.3) out.panApproaching = true;
          out.hazardDanger = Math.max(out.hazardDanger, laneProx * 0.78);
        }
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
          p.state = "rolling";
          p.stateTimer = 0;
          p.bounceCount = 1;
          p.vy = 4.6;
          p.vx *= 0.22;
          if (checkCollisions && dz > -4 && dz < 24) {
            callbacks.onPanBounce();
          }
        }
      } else {
        p.z += p.speed * dt;
        p.x = THREE2.MathUtils.clamp(p.x + p.vx * dt, -(COUNTER_HALF_WIDTH - 0.62), COUNTER_HALF_WIDTH - 0.62);
        p.vx *= Math.max(0, 1 - dt * 2.4);
        if (p.y > 0.42 || p.vy > 0) {
          p.vy -= 22 * dt;
          p.y += p.vy * dt;
          if (p.y <= 0.42) {
            p.y = 0.42;
            if (p.bounceCount < 2) {
              p.bounceCount += 1;
              p.vy = 2;
              if (checkCollisions && dz > -3 && dz < 18) {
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
        p.panSpinGroup.rotation.set(p.spinAngle, p.tumbleRoll, Math.PI * 0.46 + Math.cos(p.spinAngle) * 0.16);
        const pulse = 0.22 + Math.sin(time * 24) * 0.12;
        p.shadowGroup.position.set(p.x, 0, p.z);
        p.shadowDisc.scale.setScalar(1);
        p.shadowDiscMat.opacity = 0.62;
        p.targetRingMat.opacity = Math.max(0, p.targetRingMat.opacity - dt * 3.5);
        p.warningMat.opacity = dz > -1 ? pulse : Math.max(0, p.warningMat.opacity - dt * 2.5);
        if (dz > -0.6 && dz < 14) {
          const laneProx = THREE2.MathUtils.clamp(1.25 - Math.abs(playerX - p.x) * 0.55, 0, 1);
          const distProx = THREE2.MathUtils.clamp(1 - dz / 14, 0, 1);
          out.hazardDanger = Math.max(out.hazardDanger, laneProx * distProx * 0.94);
          if (laneProx > 0.35 && dz < 12) out.panApproaching = true;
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
        if (p.z > playerZ + 12) {
          p.active = false;
          p.root.visible = false;
          p.shadowGroup.visible = false;
        }
      }
    }
    return out;
  }
  getCoverZoneAt(x, y, z) {
    for (const chunk of this.chunks) {
      for (const zone of chunk.coverZones) {
        if (x >= zone.minX && x <= zone.maxX && z >= zone.minZ && z <= zone.maxZ && y <= zone.roofY) {
          return zone;
        }
      }
    }
    return null;
  }
  getDensityStats() {
    let activeStaticProps = 0;
    const chunkPropCounts = [];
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
      chunkPropCounts
    };
  }
};

// src/chefHand.ts
import * as THREE3 from "three";
import * as SkeletonUtils from "three/addons/utils/SkeletonUtils.js";
var DUAL_HANDS_SCORE_THRESHOLD = 5e3;
var LANE_X2 = [-1.62, 0, 1.62];
function randRange(min, max) {
  return min + Math.random() * (max - min);
}
var SingleChefHand = class {
  root = new THREE3.Group();
  warningGroup = new THREE3.Group();
  active = true;
  state = "stalking";
  slamStyle = "normal";
  side;
  lockSide = false;
  lockedTarget = false;
  currentTelegraphDuration = 0.54;
  currentLungeDuration = 0.115;
  distanceBehind = 1.15;
  dangerLevel = 0;
  lungeCooldown = 2.1;
  handMesh;
  wristPivot;
  fingerRig = [];
  thumbProx;
  thumbDistal;
  tmpEuler = new THREE3.Euler();
  tmpQuat = new THREE3.Quaternion();
  warningRing;
  shadowDisc;
  ringMat;
  shadowMat;
  stateTimer = 0;
  nextSide;
  sameSideStreak = 0;
  currentRecoveryDuration = 0.5;
  currentWindupHeight = 3.45;
  currentSlamPower = 1;
  currentTrackCutoff = 0.32;
  currentRingPulseFreq = 30;
  currentRingBaseScale = 1;
  currentAngleRoll = 0;
  currentAngleYawOffset = 0;
  currentEaseExponent = 3.2;
  feintDipAmp = 0;
  feintAdjusted = false;
  targetX = 0;
  targetZ = 0;
  startX = 0;
  startY = 2.6;
  startZ = 3.5;
  slamHitChecked = false;
  currentCurl = 0;
  currentSpread = 0;
  currentWristPitch = 0;
  constructor(scene, handMesh, defaultSide) {
    this.side = defaultSide;
    this.nextSide = defaultSide;
    this.handMesh = handMesh;
    this.handMesh.scale.set(defaultSide * 0.76, 0.76, 0.76);
    this.handMesh.traverse((obj) => {
      if (obj instanceof THREE3.SkinnedMesh) {
        obj.frustumCulled = false;
      }
    });
    this.root.add(this.handMesh);
    scene.add(this.root);
    const wBone = this.handMesh.getObjectByName("WristPivot");
    this.wristPivot = wBone ? { bone: wBone, restQuat: wBone.quaternion.clone() } : null;
    const fingerSpecs = [
      { name: "Index", splaySign: 1, phase: 0 },
      { name: "Middle", splaySign: 0.25, phase: 0.85 },
      { name: "Ring", splaySign: -0.45, phase: 1.7 },
      { name: "Pinky", splaySign: -1.15, phase: 2.55 }
    ];
    for (const spec of fingerSpecs) {
      const prox = this.handMesh.getObjectByName(`Finger_${spec.name}_Pivot`);
      if (prox) {
        const mid = prox.getObjectByName(`Finger_${spec.name}_MidPivot`) ?? null;
        this.fingerRig.push({
          prox,
          proxRest: prox.quaternion.clone(),
          mid,
          midRest: mid ? mid.quaternion.clone() : new THREE3.Quaternion(),
          splaySign: spec.splaySign,
          phase: spec.phase
        });
      }
    }
    const tProx = this.handMesh.getObjectByName("Thumb_Pivot");
    this.thumbProx = tProx ? { bone: tProx, restQuat: tProx.quaternion.clone() } : null;
    const tDist = tProx?.getObjectByName("Thumb_DistalPivot");
    this.thumbDistal = tDist ? { bone: tDist, restQuat: tDist.quaternion.clone() } : null;
    this.ringMat = new THREE3.MeshBasicMaterial({
      color: 16727080,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      side: THREE3.DoubleSide
    });
    this.warningRing = new THREE3.Mesh(new THREE3.RingGeometry(0.75, 1.08, 32), this.ringMat);
    this.warningRing.rotation.x = -Math.PI / 2;
    this.warningRing.position.y = 0.018;
    this.shadowMat = new THREE3.MeshBasicMaterial({
      color: 722179,
      transparent: true,
      opacity: 0,
      depthWrite: false
    });
    this.shadowDisc = new THREE3.Mesh(new THREE3.CircleGeometry(0.95, 28), this.shadowMat);
    this.shadowDisc.rotation.x = -Math.PI / 2;
    this.shadowDisc.position.y = 0.012;
    this.warningGroup.add(this.shadowDisc, this.warningRing);
    scene.add(this.warningGroup);
  }
  setVisible(visible) {
    this.active = visible;
    this.root.visible = visible;
    this.warningGroup.visible = visible;
    if (!visible) {
      this.ringMat.opacity = 0;
      this.shadowMat.opacity = 0;
      this.dangerLevel = 0;
    }
  }
  setSide(side) {
    this.side = side;
    this.nextSide = side;
    this.sameSideStreak = 0;
    this.handMesh.scale.set(side * 0.76, 0.76, 0.76);
  }
  snapToEntryPose(playerZ) {
    this.root.position.set(this.side * 4.5, 4.1, playerZ + this.distanceBehind + 0.5);
    this.root.rotation.set(0.32, this.side * 0.58, this.side * -0.22);
    this.ringMat.opacity = 0;
    this.shadowMat.opacity = 0;
  }
  reset(defaultSide, visible) {
    this.setSide(defaultSide);
    this.lockSide = false;
    this.lockedTarget = false;
    this.state = "stalking";
    this.slamStyle = "normal";
    this.sameSideStreak = 0;
    this.currentTelegraphDuration = 0.54;
    this.currentLungeDuration = 0.115;
    this.currentRecoveryDuration = 0.5;
    this.currentWindupHeight = 3.45;
    this.currentSlamPower = 1;
    this.currentTrackCutoff = 0.32;
    this.currentRingPulseFreq = 30;
    this.currentRingBaseScale = 1;
    this.currentAngleRoll = 0;
    this.currentAngleYawOffset = 0;
    this.currentEaseExponent = 3.2;
    this.feintDipAmp = 0;
    this.feintAdjusted = false;
    this.distanceBehind = 1.15;
    this.dangerLevel = 0;
    this.stateTimer = 0;
    this.lungeCooldown = randRange(2.05, 2.85);
    this.slamHitChecked = false;
    this.currentCurl = 0.05;
    this.currentSpread = 0.1;
    this.currentWristPitch = 0;
    this.root.position.set(defaultSide * 2.45, 2.75, 1.05);
    this.root.rotation.set(0.32, defaultSide * 0.56, defaultSide * -0.22);
    this.animateFingers(1, 0, 0.05, 0.1, 0, 0, 1);
    this.ringMat.color.setHex(16727080);
    this.ringMat.opacity = 0;
    this.shadowMat.opacity = 0;
    this.setVisible(visible);
  }
  pickSlamProfile(difficulty, speedLevel, forcedStyle) {
    const levelIndex = Math.max(0, speedLevel - 1);
    let style;
    if (forcedStyle) {
      style = forcedStyle;
    } else {
      const roll = Math.random();
      if (difficulty < 0.14) {
        if (roll < 0.28) style = "quick";
        else if (roll < 0.74) style = "normal";
        else style = "heavy";
      } else {
        const quickChance = 0.3 + difficulty * 0.08;
        const normalChance = 0.3 - difficulty * 0.08;
        const heavyChance = 0.24;
        if (roll < quickChance) style = "quick";
        else if (roll < quickChance + normalChance) style = "normal";
        else if (roll < quickChance + normalChance + heavyChance) style = "heavy";
        else style = "feint";
      }
    }
    this.slamStyle = style;
    const teleLevelScale = Math.max(0.38, Math.pow(0.885, levelIndex));
    const lungeLevelScale = Math.max(0.44, Math.pow(0.9, levelIndex));
    const recLevelScale = Math.max(0.45, Math.pow(0.91, levelIndex));
    const pulseLevelBoost = 1 + Math.min(0.75, levelIndex * 0.085);
    const baseTele = 0.55 * teleLevelScale;
    const baseRec = 0.52 * recLevelScale;
    this.currentAngleRoll = randRange(-0.15, 0.15);
    this.currentAngleYawOffset = randRange(-0.14, 0.14);
    this.feintAdjusted = false;
    if (style === "quick") {
      this.currentTelegraphDuration = Math.max(0.18, baseTele * randRange(0.74, 0.86));
      this.currentLungeDuration = Math.max(0.05, randRange(0.078, 0.102) * lungeLevelScale);
      this.currentRecoveryDuration = Math.max(0.2, baseRec * randRange(0.74, 0.9));
      this.currentWindupHeight = randRange(3.05, 3.28);
      this.currentSlamPower = randRange(0.78, 0.92);
      this.currentTrackCutoff = 0.28;
      this.currentRingPulseFreq = 40 * pulseLevelBoost;
      this.currentRingBaseScale = 0.96;
      this.currentEaseExponent = 2.7;
      this.feintDipAmp = 0;
      this.ringMat.color.setHex(16739108);
    } else if (style === "heavy") {
      this.currentTelegraphDuration = Math.max(0.3, baseTele * randRange(1.22, 1.44));
      this.currentLungeDuration = Math.max(0.078, randRange(0.145, 0.188) * lungeLevelScale);
      this.currentRecoveryDuration = Math.max(0.28, baseRec * randRange(1.1, 1.32));
      this.currentWindupHeight = randRange(3.72, 4.04);
      this.currentSlamPower = randRange(1.18, 1.35);
      this.currentTrackCutoff = 0.36;
      this.currentRingPulseFreq = 22 * pulseLevelBoost;
      this.currentRingBaseScale = 1.12;
      this.currentEaseExponent = 4.4;
      this.feintDipAmp = 0;
      this.ringMat.color.setHex(14226998);
    } else if (style === "feint") {
      this.currentTelegraphDuration = Math.max(0.32, baseTele * randRange(1.22, 1.42));
      this.currentLungeDuration = Math.max(0.052, randRange(0.088, 0.115) * lungeLevelScale);
      this.currentRecoveryDuration = Math.max(0.22, baseRec * randRange(0.84, 1.05));
      this.currentWindupHeight = randRange(3.35, 3.62);
      this.currentSlamPower = randRange(0.96, 1.12);
      this.currentTrackCutoff = 0.36;
      this.currentRingPulseFreq = 36 * pulseLevelBoost;
      this.currentRingBaseScale = 1.02;
      this.currentEaseExponent = 3.4;
      this.feintDipAmp = randRange(0.55, 0.85);
      this.ringMat.color.setHex(16731192);
    } else {
      this.currentTelegraphDuration = Math.max(0.22, baseTele * randRange(0.92, 1.1));
      this.currentLungeDuration = Math.max(0.058, randRange(0.108, 0.14) * lungeLevelScale);
      this.currentRecoveryDuration = Math.max(0.24, baseRec * randRange(0.88, 1.08));
      this.currentWindupHeight = randRange(3.36, 3.58);
      this.currentSlamPower = randRange(0.95, 1.08);
      this.currentTrackCutoff = 0.32;
      this.currentRingPulseFreq = 30 * pulseLevelBoost;
      this.currentRingBaseScale = 1;
      this.currentEaseExponent = 3.2;
      this.feintDipAmp = 0;
      this.ringMat.color.setHex(16727080);
    }
  }
  startTelegraph(targetX, targetZ, lockedTarget, telegraphDurationOverride, lungeDurationOverride) {
    if (telegraphDurationOverride !== void 0) {
      this.currentTelegraphDuration = telegraphDurationOverride;
    }
    if (lungeDurationOverride !== void 0) {
      this.currentLungeDuration = lungeDurationOverride;
    }
    this.lockedTarget = lockedTarget;
    this.state = "telegraph";
    this.stateTimer = this.currentTelegraphDuration;
    this.targetX = THREE3.MathUtils.clamp(targetX, -2.15, 2.15);
    this.targetZ = targetZ;
    this.startX = this.root.position.x;
    this.startY = this.root.position.y;
    this.startZ = this.root.position.z;
    this.slamHitChecked = false;
  }
  pickNextCooldown(difficulty, speedLevel, earlyEaseFactor) {
    const levelIndex = Math.max(0, speedLevel - 1);
    const levelScale = Math.max(0.38, Math.pow(0.9, levelIndex));
    const baseCd = Math.min(THREE3.MathUtils.lerp(2.35, 0.9, difficulty), 2.35 * levelScale);
    const cadenceRoll = Math.random();
    let mult;
    if (difficulty > 0.14 && cadenceRoll < 0.22) {
      mult = randRange(0.5, 0.74);
    } else if (cadenceRoll > 0.8) {
      mult = randRange(1.24, 1.52);
    } else {
      mult = randRange(0.78, 1.22);
    }
    const easeMult = 1 + earlyEaseFactor * 0.14;
    return Math.max(0.4, baseCd * mult * easeMult);
  }
  pickNextSide() {
    if (this.lockSide) return this.side;
    const switchChance = this.sameSideStreak >= 2 ? 0.85 : 0.52;
    if (Math.random() < switchChance) {
      return this.side === 1 ? -1 : 1;
    }
    return this.side;
  }
  applyBoneDelta(bone, restQuat, rx, ry, rz) {
    this.tmpEuler.set(rx, ry, rz);
    this.tmpQuat.setFromEuler(this.tmpEuler);
    bone.quaternion.copy(restQuat).multiply(this.tmpQuat);
  }
  animateFingers(dt, time, targetCurl, targetSpread, targetWristPitch, waveAmp, waveSpeed) {
    const blend = Math.min(1, dt * 14);
    this.currentCurl = THREE3.MathUtils.lerp(this.currentCurl, targetCurl, blend);
    this.currentSpread = THREE3.MathUtils.lerp(this.currentSpread, targetSpread, blend);
    this.currentWristPitch = THREE3.MathUtils.lerp(this.currentWristPitch, targetWristPitch, blend);
    if (this.wristPivot) {
      this.applyBoneDelta(
        this.wristPivot.bone,
        this.wristPivot.restQuat,
        this.currentWristPitch,
        Math.sin(time * 2.1) * 0.04,
        0
      );
    }
    for (const f of this.fingerRig) {
      const wave = Math.sin(time * waveSpeed + f.phase) * waveAmp;
      const proxCurl = -(this.currentCurl * 0.42 + wave * 0.6);
      const proxSplay = f.splaySign * this.currentSpread * 0.14;
      this.applyBoneDelta(f.prox, f.proxRest, proxCurl, 0, proxSplay);
      if (f.mid) {
        const midCurl = -(this.currentCurl * 0.65 + wave * 0.85);
        this.applyBoneDelta(f.mid, f.midRest, midCurl, 0, 0);
      }
    }
    if (this.thumbProx) {
      const tw = Math.sin(time * waveSpeed * 0.8 + 0.5) * waveAmp * 0.5;
      this.applyBoneDelta(
        this.thumbProx.bone,
        this.thumbProx.restQuat,
        -(this.currentCurl * 0.22 + tw),
        0,
        this.currentSpread * 0.2
      );
    }
    if (this.thumbDistal) {
      this.applyBoneDelta(
        this.thumbDistal.bone,
        this.thumbDistal.restQuat,
        -(this.currentCurl * 0.42),
        0,
        0
      );
    }
  }
  pushBack(amount) {
    this.distanceBehind = Math.min(2.25, this.distanceBehind + amount * 0.52);
  }
  pullCloser(amount) {
    this.distanceBehind = Math.max(0.35, this.distanceBehind - amount * 0.65);
  }
  updateIdle(time) {
    this.dangerLevel = 0;
    this.handMesh.scale.set(0.76, 0.76, 0.76);
    this.root.position.set(
      2.45 + Math.sin(time * 1.1) * 0.3,
      2.65 + Math.sin(time * 2.1) * 0.14,
      0.85 + Math.cos(time * 1.3) * 0.22
    );
    this.root.rotation.set(0.34 + Math.sin(time * 1.8) * 0.06, 0.6, -0.22 + Math.sin(time * 1.1) * 0.06);
    this.animateFingers(0.05, time, 0.12, 0.18, 0.06, 0.1, 3.2);
    this.ringMat.opacity = 0;
    this.shadowMat.opacity = 0;
  }
  /**
   * Advances this hand's state machine. Returns `'caught'` if it caught the player,
   * `'slammed'` on the frame a slam lands, `'ready_to_attack'` when stalking cooldown hits 0,
   * or `'ok'` otherwise.
   */
  update(dt, elapsed, difficulty, speedLevel, earlyEaseFactor, playerX, playerY, playerZ, coverZone, isInvincible, callbacks) {
    if (!this.active) return "ok";
    const trackSpeed = 4.8 + difficulty * 5.2;
    const s = this.side;
    if (this.state === "stalking") {
      const targetTrail = THREE3.MathUtils.lerp(1.05, 0.35, difficulty);
      this.distanceBehind = THREE3.MathUtils.lerp(this.distanceBehind, targetTrail, dt * 0.45);
      const rawDesiredX = playerX + s * 2.35;
      const desiredX = s === 1 ? THREE3.MathUtils.clamp(rawDesiredX, 1.65, 3.35) : THREE3.MathUtils.clamp(rawDesiredX, -3.35, -1.65);
      const desiredZ = playerZ + this.distanceBehind;
      const phaseOffset = s === 1 ? 0 : 1.7;
      const desiredY = 2.75 + Math.sin(elapsed * (3.5 + difficulty * 3) + phaseOffset) * 0.15;
      this.root.position.x = THREE3.MathUtils.lerp(this.root.position.x, desiredX, Math.min(1, dt * trackSpeed));
      this.root.position.y = THREE3.MathUtils.lerp(this.root.position.y, desiredY, Math.min(1, dt * 5));
      this.root.position.z = THREE3.MathUtils.lerp(this.root.position.z, desiredZ, Math.min(1, dt * 6));
      this.root.rotation.set(
        0.32 + Math.sin(elapsed * 4 + phaseOffset) * 0.06,
        s * 0.58,
        s * -0.22 + (desiredX - this.root.position.x) * -0.08
      );
      this.animateFingers(dt, elapsed + phaseOffset, 0.14 + difficulty * 0.08, 0.16, 0.05, 0.12, 3.8 + difficulty * 2.2);
      this.ringMat.opacity = THREE3.MathUtils.lerp(this.ringMat.opacity, 0, dt * 10);
      this.shadowMat.opacity = THREE3.MathUtils.lerp(this.shadowMat.opacity, 0.18, dt * 6);
      this.warningGroup.position.set(this.root.position.x - s * 0.55, 0, this.root.position.z - 0.75);
      this.shadowDisc.scale.setScalar(0.6);
      const prox = THREE3.MathUtils.clamp((1.55 - this.distanceBehind) / 1.25, 0, 1);
      const imminent = this.lungeCooldown < 0.7 ? (0.7 - this.lungeCooldown) / 0.7 : 0;
      this.dangerLevel = THREE3.MathUtils.clamp(prox * 0.52 + imminent * 0.28, 0, 0.75);
      this.lungeCooldown -= dt;
      if (this.lungeCooldown <= 0) {
        return "ready_to_attack";
      }
      return "ok";
    }
    if (this.state === "telegraph") {
      this.stateTimer -= dt;
      const t = 1 - Math.max(0, this.stateTimer / this.currentTelegraphDuration);
      if (!this.lockedTarget) {
        if (t < this.currentTrackCutoff) {
          const trackRate = this.slamStyle === "heavy" ? 5.2 : 4.5;
          this.targetX = THREE3.MathUtils.lerp(this.targetX, THREE3.MathUtils.clamp(playerX, -2.15, 2.15), dt * trackRate);
          this.targetZ = THREE3.MathUtils.lerp(this.targetZ, playerZ - 1.1, dt * trackRate);
        } else if (this.slamStyle === "feint" && !this.feintAdjusted && t >= 0.48) {
          this.feintAdjusted = true;
          this.targetX = THREE3.MathUtils.lerp(this.targetX, THREE3.MathUtils.clamp(playerX, -2.15, 2.15), 0.35);
        }
      } else if (t < 0.25) {
        this.targetZ = THREE3.MathUtils.lerp(this.targetZ, playerZ - 1.05, dt * 4.5);
      }
      let feintDip = 0;
      if (this.feintDipAmp > 0 && t > 0.34 && t < 0.72) {
        const ft = (t - 0.34) / 0.38;
        feintDip = Math.sin(ft * Math.PI) * this.feintDipAmp;
      }
      this.root.position.x = THREE3.MathUtils.lerp(this.startX, this.targetX + s * 0.35, t * 0.85);
      this.root.position.y = THREE3.MathUtils.lerp(this.startY, this.currentWindupHeight, t) - feintDip;
      this.root.position.z = THREE3.MathUtils.lerp(this.startZ, this.targetZ + 0.75, t);
      this.root.rotation.set(
        THREE3.MathUtils.lerp(0.24, -0.26, t) + feintDip * 0.25,
        THREE3.MathUtils.lerp(s * 0.58, s * 0.24 + this.currentAngleYawOffset, t),
        s * -0.1 * (1 - t) + this.currentAngleRoll * t
      );
      this.animateFingers(
        dt,
        elapsed,
        THREE3.MathUtils.lerp(0.1, this.slamStyle === "heavy" ? -0.45 : -0.35, t),
        0.75 + t * (this.slamStyle === "heavy" ? 0.5 : 0.35),
        -0.22 * t,
        0.05,
        8
      );
      this.warningGroup.position.set(this.targetX, 0, this.targetZ);
      const pulse = 0.88 + Math.sin(elapsed * this.currentRingPulseFreq) * 0.14;
      this.warningRing.scale.setScalar((1.28 - t * 0.34) * pulse * this.currentRingBaseScale);
      this.shadowDisc.scale.setScalar((0.55 + t * 0.55) * this.currentRingBaseScale);
      this.ringMat.opacity = 0.68 + t * 0.32;
      this.shadowMat.opacity = 0.32 + t * 0.36;
      const distToTarget = Math.hypot(playerX - this.targetX, playerZ - this.targetZ);
      const onTargetFactor = THREE3.MathUtils.clamp(1.25 - distToTarget * 0.4, 0.35, 1);
      this.dangerLevel = THREE3.MathUtils.clamp((0.72 + t * 0.28) * onTargetFactor, 0.35, 1);
      if (this.stateTimer <= 0) {
        this.state = "lunging";
        this.stateTimer = this.currentLungeDuration;
        this.startX = this.root.position.x;
        this.startY = this.root.position.y;
        this.startZ = this.root.position.z;
      }
      return "ok";
    }
    if (this.state === "lunging") {
      this.stateTimer -= dt;
      const t = 1 - Math.max(0, this.stateTimer / this.currentLungeDuration);
      const ease = Math.pow(t, this.currentEaseExponent);
      const blockedByCover = coverZone !== null && this.targetX >= coverZone.minX - 0.55 && this.targetX <= coverZone.maxX + 0.55 && this.targetZ >= coverZone.minZ - 0.65 && this.targetZ <= coverZone.maxZ + 0.65;
      const landY = blockedByCover ? 1.25 : 0.08;
      this.root.position.x = THREE3.MathUtils.lerp(this.startX, this.targetX, ease);
      this.root.position.y = THREE3.MathUtils.lerp(this.startY, landY, ease);
      this.root.position.z = THREE3.MathUtils.lerp(this.startZ, this.targetZ + 0.3, ease);
      this.root.rotation.set(
        THREE3.MathUtils.lerp(-0.26, 0.24, ease),
        THREE3.MathUtils.lerp(s * 0.24 + this.currentAngleYawOffset, s * 0.22 + this.currentAngleYawOffset * 0.5, ease),
        this.currentAngleRoll * (1 - ease * 0.7)
      );
      this.animateFingers(dt * 2.2, elapsed, THREE3.MathUtils.lerp(-0.3, 0.72, ease), THREE3.MathUtils.lerp(0.95, 0.05, ease), 0.18 * ease, 0, 1);
      this.ringMat.opacity = (1 - t) * 0.85;
      this.shadowMat.opacity = 0.62;
      this.dangerLevel = 1;
      if (this.stateTimer <= 0 && !this.slamHitChecked) {
        this.slamHitChecked = true;
        const slamIntensity = (blockedByCover ? 0.5 : 1) * this.currentSlamPower;
        callbacks.onSlam(slamIntensity, this.slamStyle);
        const dx = playerX - this.targetX;
        const dz = playerZ - this.targetZ;
        const horizDist = Math.hypot(dx, dz);
        if (coverZone !== null) {
          callbacks.onCoverBlock();
          this.pushBack(1.4);
        } else if (horizDist < 0.92 && playerY < 1.05) {
          if (isInvincible) {
            callbacks.onJustDodge();
            this.pushBack(1.25);
          } else {
            this.ringMat.opacity = 0;
            callbacks.onCatch();
            return "caught";
          }
        } else if (horizDist < 2.55) {
          if (isInvincible && horizDist < 1.75) {
            callbacks.onJustDodge();
            this.pushBack(1);
          } else {
            callbacks.onNearMiss();
            this.pushBack(0.75);
          }
        }
        this.nextSide = this.pickNextSide();
        this.state = "recovering";
        this.stateTimer = this.currentRecoveryDuration;
        return "slammed";
      }
      return "ok";
    }
    if (this.state === "recovering") {
      this.stateTimer -= dt;
      const t = 1 - Math.max(0, this.stateTimer / this.currentRecoveryDuration);
      const switchingSide = !this.lockSide && this.nextSide !== this.side;
      if (switchingSide) {
        this.root.position.x = THREE3.MathUtils.lerp(this.root.position.x, s * 4.65, Math.min(1, dt * 6.5));
        this.root.position.y = THREE3.MathUtils.lerp(this.root.position.y, 4.35, Math.min(1, dt * 6.5));
        this.root.position.z = THREE3.MathUtils.lerp(this.root.position.z, playerZ + this.distanceBehind + 0.6, Math.min(1, dt * 5));
      } else {
        this.root.position.y = THREE3.MathUtils.lerp(this.root.position.y, 2.55, Math.min(1, dt * 6));
        this.root.position.z = THREE3.MathUtils.lerp(this.root.position.z, playerZ + this.distanceBehind, Math.min(1, dt * 4.5));
      }
      this.root.rotation.x = THREE3.MathUtils.lerp(this.root.rotation.x, 0.2, Math.min(1, dt * 6));
      this.root.rotation.y = THREE3.MathUtils.lerp(this.root.rotation.y, s * 0.52, Math.min(1, dt * 5));
      this.root.rotation.z = THREE3.MathUtils.lerp(this.root.rotation.z, s * -0.18, Math.min(1, dt * 5));
      this.animateFingers(dt, elapsed, THREE3.MathUtils.lerp(0.65, 0.14, t), THREE3.MathUtils.lerp(0.05, 0.18, t), 0.04, 0.06, 3);
      this.ringMat.opacity = 0;
      this.shadowMat.opacity = THREE3.MathUtils.lerp(0.55, switchingSide ? 0 : 0.2, t);
      this.dangerLevel = THREE3.MathUtils.lerp(0.5, 0.15, t);
      if (this.stateTimer <= 0) {
        if (switchingSide) {
          this.setSide(this.nextSide);
          this.snapToEntryPose(playerZ);
        } else {
          this.sameSideStreak += 1;
        }
        this.state = "stalking";
        this.lockedTarget = false;
        this.lungeCooldown = this.pickNextCooldown(difficulty, speedLevel, earlyEaseFactor);
      }
    }
    return "ok";
  }
};
var ChefHandController = class {
  primary;
  secondary;
  speedLevel = 1;
  dualHandsActive = false;
  isDoubleSlamTelegraph = false;
  dangerLevel = 0;
  caught = false;
  constructor(scene, handTemplate) {
    const secondaryClone = SkeletonUtils.clone(handTemplate);
    this.primary = new SingleChefHand(scene, handTemplate, 1);
    this.secondary = new SingleChefHand(scene, secondaryClone, -1);
    this.reset();
  }
  // Compatibility getters reflecting the most urgent active hand
  get root() {
    return this.getLeadHand().root;
  }
  get state() {
    if (this.primary.state === "lunging" || this.secondary.active && this.secondary.state === "lunging") {
      return "lunging";
    }
    if (this.primary.state === "telegraph" || this.secondary.active && this.secondary.state === "telegraph") {
      return "telegraph";
    }
    return this.primary.state;
  }
  get slamStyle() {
    return this.getLeadHand().slamStyle;
  }
  get side() {
    return this.getLeadHand().side;
  }
  get currentTelegraphDuration() {
    return this.getLeadHand().currentTelegraphDuration;
  }
  get currentLungeDuration() {
    return this.getLeadHand().currentLungeDuration;
  }
  get distanceBehind() {
    return this.secondary.active ? Math.min(this.primary.distanceBehind, this.secondary.distanceBehind) : this.primary.distanceBehind;
  }
  get activeHandsCount() {
    return this.dualHandsActive ? 2 : 1;
  }
  getLeadHand() {
    if (!this.secondary.active) return this.primary;
    if (this.secondary.state === "telegraph" && this.primary.state !== "telegraph") return this.secondary;
    if (this.secondary.state === "lunging" && this.primary.state !== "lunging") return this.secondary;
    return this.primary;
  }
  reset() {
    this.speedLevel = 1;
    this.dualHandsActive = false;
    this.isDoubleSlamTelegraph = false;
    this.dangerLevel = 0;
    this.caught = false;
    this.primary.reset(1, true);
    this.secondary.reset(-1, false);
  }
  pushBack(amount) {
    this.primary.pushBack(amount);
    if (this.secondary.active) this.secondary.pushBack(amount * 0.85);
  }
  pullCloser(amount) {
    this.primary.pullCloser(amount);
    if (this.secondary.active) this.secondary.pullCloser(amount);
  }
  updateIdle(time) {
    this.dangerLevel = 0;
    this.primary.updateIdle(time);
    this.secondary.setVisible(false);
  }
  launchSingleAttack(hand, other, difficulty, playerX, playerZ, playerVz, callbacks) {
    hand.pickSlamProfile(difficulty, this.speedLevel);
    const leadTime = randRange(0.16, 0.3);
    const lateralJitter = randRange(-0.18, 0.18);
    let targetX = THREE3.MathUtils.clamp(playerX + lateralJitter, -2.15, 2.15);
    if (other.active && (other.state === "telegraph" || other.state === "lunging")) {
      const otherX = other.warningGroup.position.x;
      if (Math.abs(targetX - otherX) < 1.45) {
        targetX = otherX >= 0 ? THREE3.MathUtils.clamp(otherX - 1.62, -2, 2) : THREE3.MathUtils.clamp(otherX + 1.62, -2, 2);
      }
    }
    const targetZ = playerZ + Math.min(-0.55, playerVz * leadTime);
    hand.startTelegraph(targetX, targetZ, false);
    callbacks.onWarning(hand.slamStyle, false);
  }
  launchDoubleSlam(difficulty, playerX, playerZ, playerVz, callbacks) {
    const formations = [
      [LANE_X2[0], LANE_X2[2], LANE_X2[1]],
      // Outer pincer: center safe
      [LANE_X2[0], LANE_X2[1], LANE_X2[2]],
      // Left+Center: right safe
      [LANE_X2[1], LANE_X2[2], LANE_X2[0]]
      // Center+Right: left safe
    ];
    const playerLane = playerX < -0.75 ? 0 : playerX > 0.75 ? 2 : 1;
    const threatening = formations.filter(([, , safeX]) => safeX !== LANE_X2[playerLane]);
    const pool = threatening.length > 0 ? threatening : formations;
    const [leftX, rightX] = pool[Math.floor(Math.random() * pool.length)];
    const style = Math.random() < 0.35 ? "heavy" : "normal";
    this.primary.pickSlamProfile(difficulty, this.speedLevel, style);
    this.secondary.pickSlamProfile(difficulty, this.speedLevel, style);
    const syncedTele = Math.max(0.32, this.primary.currentTelegraphDuration + 0.08);
    const syncedLunge = this.primary.currentLungeDuration;
    const leadTime = randRange(0.18, 0.28);
    const targetZ = playerZ + Math.min(-0.55, playerVz * leadTime);
    this.primary.startTelegraph(rightX, targetZ, true, syncedTele, syncedLunge);
    this.secondary.startTelegraph(leftX, targetZ, true, syncedTele, syncedLunge);
    callbacks.onWarning(style, true);
  }
  update(dt, elapsed, distanceMeters, score, playerX, playerY, playerZ, playerVz, coverZone, isInvincible, callbacks) {
    if (this.caught) return;
    const earlyEaseFactor = 1 - THREE3.MathUtils.clamp(distanceMeters / 2e3, 0, 1);
    const effectiveLevelTime = distanceMeters < 2e3 ? elapsed * 0.72 : elapsed - 40 + (distanceMeters - 2e3) * 0.02;
    this.speedLevel = 1 + Math.max(0, Math.floor(effectiveLevelTime / 12));
    const difficulty = Math.min(1, Math.max(elapsed / 115, distanceMeters / 2600));
    if (!this.dualHandsActive && score >= DUAL_HANDS_SCORE_THRESHOLD) {
      this.dualHandsActive = true;
      this.primary.lockSide = true;
      if (this.primary.side !== 1 && this.primary.state === "stalking") {
        this.primary.setSide(1);
        this.primary.snapToEntryPose(playerZ);
      }
      this.secondary.reset(-1, true);
      this.secondary.lockSide = true;
      this.secondary.snapToEntryPose(playerZ);
      this.secondary.lungeCooldown = randRange(0.95, 1.35);
      callbacks.onDualHandsActivate?.();
    }
    if (this.dualHandsActive && this.primary.side !== 1 && this.primary.state === "stalking") {
      this.primary.setSide(1);
      this.primary.snapToEntryPose(playerZ);
    }
    const res1 = this.primary.update(
      dt,
      elapsed,
      difficulty,
      this.speedLevel,
      earlyEaseFactor,
      playerX,
      playerY,
      playerZ,
      coverZone,
      isInvincible,
      callbacks
    );
    if (res1 === "caught") {
      this.caught = true;
      return;
    }
    let res2 = "ok";
    if (this.dualHandsActive) {
      res2 = this.secondary.update(
        dt,
        elapsed,
        difficulty,
        this.speedLevel,
        earlyEaseFactor,
        playerX,
        playerY,
        playerZ,
        coverZone,
        isInvincible,
        callbacks
      );
      if (res2 === "caught") {
        this.caught = true;
        return;
      }
    }
    if (!this.dualHandsActive) {
      if (res1 === "ready_to_attack") {
        this.launchSingleAttack(this.primary, this.secondary, difficulty, playerX, playerZ, playerVz, callbacks);
      }
    } else {
      const primaryReady = res1 === "ready_to_attack";
      const secondaryReady = res2 === "ready_to_attack";
      if (primaryReady && secondaryReady) {
        this.launchDoubleSlam(difficulty, playerX, playerZ, playerVz, callbacks);
      } else if (primaryReady) {
        if (this.secondary.state === "stalking" && Math.random() < 0.38) {
          this.launchDoubleSlam(difficulty, playerX, playerZ, playerVz, callbacks);
        } else {
          this.launchSingleAttack(this.primary, this.secondary, difficulty, playerX, playerZ, playerVz, callbacks);
          if (this.secondary.state === "stalking") {
            this.secondary.lungeCooldown = Math.max(0.46, Math.min(this.secondary.lungeCooldown, randRange(0.52, 0.85)));
          }
        }
      } else if (secondaryReady) {
        if (this.primary.state === "stalking" && Math.random() < 0.38) {
          this.launchDoubleSlam(difficulty, playerX, playerZ, playerVz, callbacks);
        } else {
          this.launchSingleAttack(this.secondary, this.primary, difficulty, playerX, playerZ, playerVz, callbacks);
          if (this.primary.state === "stalking") {
            this.primary.lungeCooldown = Math.max(0.46, Math.min(this.primary.lungeCooldown, randRange(0.52, 0.85)));
          }
        }
      }
    }
    this.isDoubleSlamTelegraph = this.dualHandsActive && this.primary.state === "telegraph" && this.secondary.state === "telegraph";
    this.dangerLevel = this.dualHandsActive ? Math.max(this.primary.dangerLevel, this.secondary.dangerLevel) : this.primary.dangerLevel;
  }
};

// src/eggEffects.ts
import * as THREE4 from "three";
var EggEffects = class {
  group = new THREE4.Group();
  shards = [];
  droplets = [];
  albumenLobes = [];
  yolkMesh;
  yolkHighlight;
  splashCrown;
  splashCrownMat;
  crackRingInner;
  crackRingInnerMat;
  crackRingOuter;
  crackRingOuterMat;
  crackSlashPlane;
  crackSlashMat;
  dashPuffs = [];
  afterimages = [];
  sparks = [];
  sweatDrops = [];
  steamPuffs = [];
  steamInstanced;
  tmpMat4 = new THREE4.Matrix4();
  tmpPos = new THREE4.Vector3();
  tmpQuat = new THREE4.Quaternion();
  tmpScale = new THREE4.Vector3();
  shockRing;
  shockRingMat;
  shockLife = 0;
  shockMaxLife = 0.38;
  eggAura;
  eggAuraMat;
  eggShellGlow;
  eggShellGlowMat;
  eggShadow;
  eggShadowMat;
  splatTimer = 0;
  splatActive = false;
  yolkLanded = false;
  yolkLandTimer = 0;
  yolkVx = 0;
  yolkVy = 0;
  yolkVz = 0;
  yolkBaseX = 0;
  yolkBaseZ = 0;
  dashCursor = 0;
  afterimageCursor = 0;
  sweatCursor = 0;
  sweatCooldown = 0;
  constructor(scene) {
    const heroHalfGeo = new THREE4.SphereGeometry(0.31, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.54);
    heroHalfGeo.scale(0.95, 1.24, 0.95);
    const largeShardGeo = new THREE4.SphereGeometry(0.24, 7, 5, 0, Math.PI * 0.85, 0.25, Math.PI * 0.62);
    const medShardGeo = new THREE4.SphereGeometry(0.17, 5, 4, 0, Math.PI * 0.58, 0.35, Math.PI * 0.52);
    const chipGeo = new THREE4.TetrahedronGeometry(0.085, 0);
    chipGeo.scale(1.25, 0.32, 1);
    const shardMat = new THREE4.MeshStandardMaterial({
      color: 16512230,
      roughness: 0.3,
      metalness: 0,
      side: THREE4.DoubleSide
    });
    const innerShardMat = new THREE4.MeshStandardMaterial({
      color: 16775920,
      roughness: 0.24,
      metalness: 0.02,
      side: THREE4.DoubleSide
    });
    for (let i = 0; i < 30; i++) {
      const geo = i < 2 ? heroHalfGeo : i < 8 ? largeShardGeo : i < 20 ? medShardGeo : chipGeo;
      const mat = i < 2 ? innerShardMat : i % 3 === 0 ? innerShardMat : shardMat;
      const mesh = new THREE4.Mesh(geo, mat);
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
        active: false
      });
    }
    const yolkGeo = new THREE4.SphereGeometry(0.28, 18, 14);
    const yolkMat = new THREE4.MeshStandardMaterial({
      color: 16753682,
      emissive: 8139776,
      emissiveIntensity: 0.28,
      roughness: 0.06,
      metalness: 0.08
    });
    this.yolkMesh = new THREE4.Mesh(yolkGeo, yolkMat);
    this.yolkMesh.castShadow = true;
    this.yolkMesh.visible = false;
    this.group.add(this.yolkMesh);
    const highlightGeo = new THREE4.SphereGeometry(0.085, 10, 8);
    const highlightMat = new THREE4.MeshBasicMaterial({
      color: 16774870,
      transparent: true,
      opacity: 0.72,
      depthWrite: false
    });
    this.yolkHighlight = new THREE4.Mesh(highlightGeo, highlightMat);
    this.yolkHighlight.visible = false;
    this.group.add(this.yolkHighlight);
    const whiteGeo = new THREE4.CircleGeometry(0.62, 20);
    const whiteMat = new THREE4.MeshStandardMaterial({
      color: 16776694,
      emissive: 3813928,
      emissiveIntensity: 0.14,
      transparent: true,
      opacity: 0.78,
      roughness: 0.05,
      metalness: 0.08,
      depthWrite: false
    });
    const lobeConfigs = [
      { ox: 0, oz: 0, sx: 1.48, sz: 1.38, delay: 0 },
      { ox: 0.42, oz: -0.26, sx: 0.92, sz: 0.76, delay: 0.03 },
      { ox: -0.45, oz: 0.22, sx: 0.88, sz: 0.72, delay: 0.04 },
      { ox: 0.24, oz: 0.44, sx: 0.78, sz: 0.64, delay: 0.06 },
      { ox: -0.28, oz: -0.42, sx: 0.82, sz: 0.68, delay: 0.05 }
    ];
    for (const cfg of lobeConfigs) {
      const mesh = new THREE4.Mesh(whiteGeo, whiteMat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.visible = false;
      this.group.add(mesh);
      this.albumenLobes.push({
        mesh,
        offsetX: cfg.ox,
        offsetZ: cfg.oz,
        targetScaleX: cfg.sx,
        targetScaleZ: cfg.sz,
        delay: cfg.delay
      });
    }
    const dropletGeo = new THREE4.SphereGeometry(0.085, 8, 6);
    const yolkDropMat = new THREE4.MeshStandardMaterial({
      color: 16756760,
      emissive: 8402944,
      emissiveIntensity: 0.24,
      roughness: 0.06,
      metalness: 0.08
    });
    const whiteDropMat = new THREE4.MeshStandardMaterial({
      color: 16776434,
      emissive: 4537132,
      emissiveIntensity: 0.16,
      transparent: true,
      opacity: 0.84,
      roughness: 0.05,
      metalness: 0.06
    });
    for (let i = 0; i < 20; i++) {
      const isYolk = i < 12;
      const mesh = new THREE4.Mesh(dropletGeo, isYolk ? yolkDropMat : whiteDropMat);
      mesh.castShadow = false;
      mesh.visible = false;
      this.group.add(mesh);
      this.droplets.push({
        mesh,
        vx: 0,
        vy: 0,
        vz: 0,
        baseScale: isYolk ? 0.65 + i % 4 * 0.22 : 0.72 + i % 3 * 0.25,
        splatted: false,
        active: false
      });
    }
    this.splashCrownMat = new THREE4.MeshStandardMaterial({
      color: 16765016,
      emissive: 10045952,
      emissiveIntensity: 0.35,
      transparent: true,
      opacity: 0,
      roughness: 0.08,
      metalness: 0.05,
      side: THREE4.DoubleSide,
      depthWrite: false
    });
    this.splashCrown = new THREE4.Mesh(
      new THREE4.CylinderGeometry(0.68, 0.24, 0.56, 16, 1, true),
      this.splashCrownMat
    );
    this.splashCrown.visible = false;
    this.group.add(this.splashCrown);
    this.crackRingInnerMat = new THREE4.MeshBasicMaterial({
      color: 16754232,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      side: THREE4.DoubleSide,
      blending: THREE4.AdditiveBlending
    });
    this.crackRingInner = new THREE4.Mesh(new THREE4.RingGeometry(0.42, 0.5, 24), this.crackRingInnerMat);
    this.crackRingInner.rotation.x = -Math.PI / 2;
    this.crackRingInner.visible = false;
    this.group.add(this.crackRingInner);
    this.crackRingOuterMat = new THREE4.MeshBasicMaterial({
      color: 16773316,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      side: THREE4.DoubleSide,
      blending: THREE4.AdditiveBlending
    });
    this.crackRingOuter = new THREE4.Mesh(new THREE4.RingGeometry(0.48, 0.53, 24), this.crackRingOuterMat);
    this.crackRingOuter.rotation.x = -Math.PI / 2;
    this.crackRingOuter.visible = false;
    this.group.add(this.crackRingOuter);
    this.crackSlashMat = new THREE4.MeshBasicMaterial({
      color: 16774348,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      side: THREE4.DoubleSide,
      blending: THREE4.AdditiveBlending
    });
    this.crackSlashPlane = new THREE4.Mesh(new THREE4.PlaneGeometry(2.6, 0.24), this.crackSlashMat);
    this.crackSlashPlane.visible = false;
    this.group.add(this.crackSlashPlane);
    const puffGeo = new THREE4.SphereGeometry(0.16, 8, 6);
    for (let i = 0; i < 12; i++) {
      const mat = new THREE4.MeshBasicMaterial({
        color: 16770216,
        transparent: true,
        opacity: 0.55,
        depthWrite: false
      });
      const mesh = new THREE4.Mesh(puffGeo, mat);
      mesh.visible = false;
      this.group.add(mesh);
      this.dashPuffs.push({ mesh, mat, life: 0, maxLife: 0.3 });
    }
    const ghostGeo = new THREE4.SphereGeometry(0.31, 12, 10);
    ghostGeo.scale(0.95, 1.28, 0.95);
    for (let i = 0; i < 5; i++) {
      const mat = new THREE4.MeshBasicMaterial({
        color: 16769162,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        blending: THREE4.AdditiveBlending
      });
      const mesh = new THREE4.Mesh(ghostGeo, mat);
      mesh.visible = false;
      this.group.add(mesh);
      this.afterimages.push({ mesh, mat, life: 0, maxLife: 0.24 });
    }
    this.shockRingMat = new THREE4.MeshBasicMaterial({
      color: 16770180,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      side: THREE4.DoubleSide,
      blending: THREE4.AdditiveBlending
    });
    this.shockRing = new THREE4.Mesh(new THREE4.RingGeometry(0.32, 0.52, 24), this.shockRingMat);
    this.shockRing.rotation.x = -Math.PI / 2;
    this.shockRing.visible = false;
    this.group.add(this.shockRing);
    const sparkGeo = new THREE4.BoxGeometry(0.05, 0.05, 0.34);
    for (let i = 0; i < 10; i++) {
      const mat = new THREE4.MeshBasicMaterial({
        color: i % 2 === 0 ? 16770952 : 16777215,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        blending: THREE4.AdditiveBlending
      });
      const mesh = new THREE4.Mesh(sparkGeo, mat);
      mesh.visible = false;
      this.group.add(mesh);
      this.sparks.push({ mesh, mat, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 0.36 });
    }
    const sweatGeo = new THREE4.SphereGeometry(0.052, 8, 6);
    sweatGeo.scale(0.75, 1.45, 0.75);
    for (let i = 0; i < 4; i++) {
      const mat = new THREE4.MeshBasicMaterial({
        color: 14219263,
        transparent: true,
        opacity: 0.9,
        depthWrite: false
      });
      const mesh = new THREE4.Mesh(sweatGeo, mat);
      mesh.visible = false;
      this.group.add(mesh);
      this.sweatDrops.push({ mesh, mat, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 0.42 });
    }
    this.eggAuraMat = new THREE4.MeshBasicMaterial({
      color: 16766832,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      side: THREE4.DoubleSide,
      blending: THREE4.AdditiveBlending
    });
    this.eggAura = new THREE4.Mesh(new THREE4.RingGeometry(0.36, 0.56, 20), this.eggAuraMat);
    this.eggAura.rotation.x = -Math.PI / 2;
    this.eggAura.visible = false;
    this.group.add(this.eggAura);
    this.eggShellGlowMat = new THREE4.MeshBasicMaterial({
      color: 16773296,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE4.AdditiveBlending
    });
    this.eggShellGlow = new THREE4.Mesh(ghostGeo, this.eggShellGlowMat);
    this.eggShellGlow.scale.setScalar(1.16);
    this.eggShellGlow.visible = false;
    this.group.add(this.eggShellGlow);
    const shadowTex = this.createContactShadowTexture();
    this.eggShadowMat = new THREE4.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      opacity: 0.46,
      depthWrite: false
    });
    this.eggShadow = new THREE4.Mesh(new THREE4.PlaneGeometry(1.05, 1.05), this.eggShadowMat);
    this.eggShadow.rotation.x = -Math.PI / 2;
    this.eggShadow.position.y = 0.015;
    this.eggShadow.visible = false;
    this.group.add(this.eggShadow);
    const steamTex = this.createSoftPuffTexture();
    const steamGeo = new THREE4.PlaneGeometry(3.2, 3.2);
    const steamMat = new THREE4.MeshBasicMaterial({
      map: steamTex,
      transparent: true,
      opacity: 0.14,
      depthWrite: false
    });
    const steamCount = 14;
    this.steamInstanced = new THREE4.InstancedMesh(steamGeo, steamMat, steamCount);
    this.steamInstanced.frustumCulled = false;
    for (let i = 0; i < steamCount; i++) {
      const baseX = (i % 2 === 0 ? -3.4 : 3.4) + (Math.random() - 0.5) * 2.2;
      const zOffset = i % 3 * 1.1;
      this.steamPuffs.push({
        baseX,
        phase: Math.random() * Math.PI * 2,
        speed: 0.55 + Math.random() * 0.45,
        zOffset
      });
      this.tmpPos.set(baseX, 1.5 + Math.random() * 5, -34);
      this.tmpScale.setScalar(1);
      this.tmpMat4.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      this.steamInstanced.setMatrixAt(i, this.tmpMat4);
    }
    this.steamInstanced.instanceMatrix.needsUpdate = true;
    this.group.add(this.steamInstanced);
    scene.add(this.group);
  }
  createSoftPuffTexture() {
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext("2d");
    const g = ctx.createRadialGradient(64, 64, 8, 64, 64, 60);
    g.addColorStop(0, "rgba(255, 248, 238, 0.85)");
    g.addColorStop(0.5, "rgba(235, 228, 218, 0.35)");
    g.addColorStop(1, "rgba(235, 228, 218, 0.0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    const tex = new THREE4.CanvasTexture(c);
    tex.colorSpace = THREE4.SRGBColorSpace;
    return tex;
  }
  createContactShadowTexture() {
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext("2d");
    const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 58);
    g.addColorStop(0, "rgba(12, 7, 4, 0.82)");
    g.addColorStop(0.48, "rgba(18, 10, 6, 0.42)");
    g.addColorStop(1, "rgba(18, 10, 6, 0.0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    const tex = new THREE4.CanvasTexture(c);
    tex.colorSpace = THREE4.SRGBColorSpace;
    return tex;
  }
  reset() {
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
  triggerEggCrack(x, y, z, cause = "hand") {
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
    this.crackSlashPlane.visible = true;
    this.crackSlashPlane.position.set(x, impactY + 0.04, z);
    this.crackSlashPlane.rotation.set(
      cause === "hand" || cause === "pan" ? -0.38 : -0.12,
      cause === "knife" ? 0.18 : cause === "pan" ? -0.22 : 0,
      cause === "knife" ? 0.56 : cause === "steam" ? -0.42 : cause === "fire" ? -0.68 : cause === "pan" ? 0.34 : -0.22
    );
    this.crackSlashPlane.scale.set(cause === "fire" ? 0.48 : 0.35, cause === "fire" ? 1.55 : 1.25, 1);
    this.crackSlashMat.color.setHex(
      cause === "knife" ? 16775388 : cause === "steam" ? 16765562 : cause === "fire" ? 16735764 : cause === "pan" ? 16773826 : 16770204
    );
    this.crackSlashMat.opacity = 1;
    this.yolkMesh.visible = true;
    this.yolkMesh.position.set(x, impactY, z);
    this.yolkMesh.scale.set(0.76, 0.76, 0.76);
    this.yolkVx = (Math.random() - 0.5) * (cause === "pan" ? 0.85 : 0.45);
    this.yolkVy = cause === "fire" ? 2.85 : cause === "steam" ? 2.4 : cause === "knife" ? 1.55 : cause === "pan" ? 0.92 : 1.15;
    this.yolkVz = (Math.random() - 0.5) * (cause === "pan" ? 0.85 : 0.45);
    this.yolkHighlight.visible = true;
    this.yolkHighlight.position.set(x - 0.08, impactY + 0.12, z + 0.06);
    this.yolkHighlight.scale.set(0.65, 0.45, 0.55);
    const baseRot = Math.random() * Math.PI * 2;
    const cosR = Math.cos(baseRot);
    const sinR = Math.sin(baseRot);
    for (let i = 0; i < this.albumenLobes.length; i++) {
      const lobe = this.albumenLobes[i];
      const rx = lobe.offsetX * cosR - lobe.offsetZ * sinR;
      const rz = lobe.offsetX * sinR + lobe.offsetZ * cosR;
      lobe.mesh.visible = true;
      lobe.mesh.position.set(x + rx, 0.014 + i * 1e-3, z + rz);
      lobe.mesh.rotation.z = baseRot + i * 0.9;
      lobe.mesh.scale.set(0.05, 0.05, 1);
    }
    this.splashCrown.visible = true;
    this.splashCrown.position.set(x, impactY * 0.6, z);
    this.splashCrown.scale.set(0.32, 0.24, 0.32);
    this.splashCrownMat.color.setHex(cause === "fire" ? 16743208 : 16765016);
    this.splashCrownMat.emissive.setHex(cause === "fire" ? 13380352 : 10045952);
    this.splashCrownMat.opacity = 0.88;
    this.crackRingInner.visible = true;
    this.crackRingInner.position.set(x, 0.032, z);
    this.crackRingInner.scale.setScalar(0.35);
    this.crackRingInnerMat.color.setHex(cause === "fire" ? 16728590 : cause === "pan" ? 16764784 : 16754232);
    this.crackRingInnerMat.opacity = 0.96;
    this.crackRingOuter.visible = true;
    this.crackRingOuter.position.set(x, 0.028, z);
    this.crackRingOuter.scale.setScalar(0.45);
    this.crackRingOuterMat.color.setHex(cause === "fire" ? 16756276 : 16773316);
    this.crackRingOuterMat.opacity = 0.92;
    for (let h = 0; h < 2; h++) {
      const s = this.shards[h];
      const dir = h === 0 ? 1 : -1;
      s.active = true;
      s.bounces = 0;
      s.mesh.visible = true;
      s.mesh.scale.setScalar(1);
      s.mesh.position.set(x + dir * 0.04, impactY + (h === 0 ? 0.03 : -0.03), z);
      s.mesh.rotation.set(h === 0 ? 0.12 : Math.PI - 0.12, 0, cause === "knife" ? dir * 0.38 : dir * 0.18);
      if (cause === "knife") {
        s.vx = dir * 2.15;
        s.vy = h === 0 ? 2.85 : 1.75;
        s.vz = dir * -0.45;
        s.rx = dir * 3.6;
        s.ry = dir * 2.4;
        s.rz = -dir * 5.2;
      } else if (cause === "steam" || cause === "fire") {
        const fireBoost = cause === "fire" ? 1.22 : 1;
        s.vx = dir * 1.95 * fireBoost;
        s.vy = (3.6 + h * 0.75) * fireBoost;
        s.vz = (h === 0 ? -0.75 : 0.75) * fireBoost;
        s.rx = dir * 5.8 * fireBoost;
        s.ry = dir * 4.2 * fireBoost;
        s.rz = -dir * 4.8 * fireBoost;
      } else if (cause === "pan") {
        s.vx = dir * 3.15;
        s.vy = 1.95 + (h === 0 ? 0.45 : 0);
        s.vz = h === 0 ? 0.95 : -0.95;
        s.rx = dir * 6.2;
        s.ry = dir * 4.4;
        s.rz = -dir * 6.4;
      } else {
        s.vx = dir * 2.35;
        s.vy = 2.45 + (h === 0 ? 0.55 : 0);
        s.vz = h === 0 ? 0.55 : -0.65;
        s.rx = dir * 4.5;
        s.ry = dir * 3;
        s.rz = -dir * 4.6;
      }
    }
    for (let i = 2; i < this.shards.length; i++) {
      const s = this.shards[i];
      const isLarge = i < 8;
      const isMed = i >= 8 && i < 20;
      const ang = (i - 2) / (this.shards.length - 2) * Math.PI * 2 + (Math.random() - 0.5) * 0.55;
      const lateralBoost = cause === "pan" ? 1.32 : 1;
      const spd = (isLarge ? 1.8 + Math.random() * 2.1 : isMed ? 2.4 + Math.random() * 3.1 : 3.1 + Math.random() * 4.2) * lateralBoost;
      s.active = true;
      s.bounces = 0;
      s.mesh.visible = true;
      s.mesh.position.set(
        x + (Math.random() - 0.5) * 0.22,
        impactY + (Math.random() - 0.5) * 0.24,
        z + (Math.random() - 0.5) * 0.22
      );
      s.mesh.rotation.set(Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28);
      const sc = isLarge ? 0.9 + Math.random() * 0.4 : isMed ? 0.78 + Math.random() * 0.46 : 0.72 + Math.random() * 0.64;
      s.mesh.scale.setScalar(sc);
      const upwardBoost = cause === "fire" ? 1.65 : cause === "steam" ? 1.45 : cause === "pan" ? 0.88 : 1;
      s.vx = Math.cos(ang) * spd;
      s.vy = (isLarge ? 2.8 + Math.random() * 2.8 : isMed ? 3.2 + Math.random() * 3.4 : 2.5 + Math.random() * 4.6) * upwardBoost;
      s.vz = Math.sin(ang) * spd;
      const spin = isLarge ? 9 : isMed ? 14 : 20;
      s.rx = (Math.random() - 0.5) * spin;
      s.ry = (Math.random() - 0.5) * spin;
      s.rz = (Math.random() - 0.5) * spin;
    }
    for (let i = 0; i < this.droplets.length; i++) {
      const d = this.droplets[i];
      const ang = i / this.droplets.length * Math.PI * 2 + (Math.random() - 0.5) * 0.48;
      const spd = (1.4 + Math.random() * 3.8) * (cause === "pan" ? 1.25 : 1);
      d.active = true;
      d.splatted = false;
      d.mesh.visible = true;
      d.mesh.position.set(
        x + (Math.random() - 0.5) * 0.16,
        impactY + (Math.random() - 0.5) * 0.16,
        z + (Math.random() - 0.5) * 0.16
      );
      d.vx = Math.cos(ang) * spd;
      d.vy = (2.6 + Math.random() * 3.9) * (cause === "fire" ? 1.35 : 1);
      d.vz = Math.sin(ang) * spd;
      d.mesh.scale.setScalar(d.baseScale);
    }
    for (let i = 0; i < this.sparks.length; i++) {
      const sp = this.sparks[i];
      const ang = i / this.sparks.length * Math.PI * 2 + (Math.random() - 0.5) * 0.25;
      const spd = (cause === "fire" ? 6.2 : 5.4) + Math.random() * 3.4;
      sp.life = (cause === "fire" ? 0.62 : 0.48) * (0.75 + Math.random() * 0.35);
      sp.mesh.visible = true;
      sp.mesh.position.set(x, impactY + 0.06, z);
      sp.vx = Math.cos(ang) * spd;
      sp.vy = (cause === "fire" ? 3.4 : 1.8) + Math.random() * 3.6;
      sp.vz = Math.sin(ang) * spd;
      sp.mesh.lookAt(x + sp.vx, impactY + 0.06 + sp.vy, z + sp.vz);
      if (cause === "fire") {
        sp.mat.color.setHex(i % 3 === 0 ? 16726794 : i % 3 === 1 ? 16751134 : 16769638);
      } else if (cause === "pan") {
        sp.mat.color.setHex(i % 3 === 0 ? 16777215 : i % 3 === 1 ? 16771228 : 13164016);
      } else {
        sp.mat.color.setHex(i % 3 === 0 ? 16734754 : i % 3 === 1 ? 16768098 : 16777215);
      }
      sp.mat.opacity = 1;
    }
  }
  spawnDashPuff(x, y, z) {
    const p = this.dashPuffs[this.dashCursor];
    this.dashCursor = (this.dashCursor + 1) % this.dashPuffs.length;
    p.life = p.maxLife;
    p.mesh.visible = true;
    p.mesh.position.set(
      x + (Math.random() - 0.5) * 0.26,
      y + 0.26 + (Math.random() - 0.5) * 0.14,
      z + 0.28
    );
    p.mesh.scale.setScalar(0.95);
    p.mat.opacity = 0.62;
  }
  spawnDashAfterimage(x, y, z, quat) {
    const a = this.afterimages[this.afterimageCursor];
    this.afterimageCursor = (this.afterimageCursor + 1) % this.afterimages.length;
    a.life = a.maxLife;
    a.mesh.visible = true;
    a.mesh.position.set(x, y, z);
    a.mesh.quaternion.copy(quat);
    a.mesh.scale.set(1.04, 1.04, 1.04);
    a.mat.opacity = 0.48;
  }
  triggerNearMissBurst(x, y, z, highImpact) {
    this.shockLife = this.shockMaxLife;
    this.shockRing.visible = true;
    this.shockRing.position.set(x, Math.max(0.06, y - 0.15), z);
    this.shockRing.scale.setScalar(0.5);
    this.shockRingMat.color.setHex(highImpact ? 16770168 : 16773824);
    this.shockRingMat.opacity = 0.9;
    const count = highImpact ? this.sparks.length : Math.min(7, this.sparks.length);
    for (let i = 0; i < count; i++) {
      const sp = this.sparks[i];
      const ang = i / count * Math.PI * 2 + (Math.random() - 0.5) * 0.35;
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
  updatePlayerAura(dt, time, px, py, pz, dangerIntensity, invincible, visible, eggQuat, centerY = py) {
    if (!visible) {
      this.eggAura.visible = false;
      this.eggShellGlow.visible = false;
      this.eggShadow.visible = false;
      return;
    }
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
      this.eggAuraMat.color.setHex(16770682);
      this.eggAuraMat.opacity = 0.72;
      this.eggShellGlow.visible = true;
      this.eggShellGlow.position.set(px, centerY, pz);
      if (eggQuat) this.eggShellGlow.quaternion.copy(eggQuat);
      this.eggShellGlowMat.color.setHex(16773290);
      this.eggShellGlowMat.opacity = 0.24 + Math.sin(time * 32) * 0.08;
    } else if (dangerIntensity > 0.35) {
      const k = (dangerIntensity - 0.35) / 0.65;
      this.eggAura.visible = true;
      this.eggAura.position.set(px, 0.03, pz);
      const pulse = 0.95 + Math.sin(time * (14 + k * 14)) * 0.16;
      this.eggAura.scale.setScalar(pulse);
      this.eggAuraMat.color.setHex(16728616);
      this.eggAuraMat.opacity = k * 0.48;
      this.eggShellGlow.visible = false;
    } else {
      this.eggAura.visible = false;
      this.eggShellGlow.visible = false;
    }
    if (dangerIntensity > 0.44 && !invincible) {
      this.sweatCooldown -= dt;
      if (this.sweatCooldown <= 0) {
        this.sweatCooldown = THREE4.MathUtils.lerp(0.32, 0.11, Math.min(1, (dangerIntensity - 0.44) / 0.56));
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
  update(dt, time, playerZ) {
    for (let i = 0; i < this.steamPuffs.length; i++) {
      const sp = this.steamPuffs[i];
      const cycle = (time * sp.speed + sp.phase) % 5.5;
      this.tmpPos.set(
        sp.baseX + Math.sin(time * 0.9 + sp.phase) * 0.55,
        1.1 + cycle * 1.15,
        playerZ - 35.5 + sp.zOffset
      );
      const s = 0.75 + cycle * 0.22;
      this.tmpScale.setScalar(s);
      this.tmpMat4.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      this.steamInstanced.setMatrixAt(i, this.tmpMat4);
    }
    this.steamInstanced.instanceMatrix.needsUpdate = true;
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
    if (this.splatActive) {
      this.splatTimer += dt;
      const t = this.splatTimer;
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
          this.yolkMesh.position.z + 0.06
        );
        this.yolkHighlight.scale.set(0.68, 0.44, 0.54);
        if (this.yolkMesh.position.y <= 0.1) {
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
        const yolkY = Math.max(0.2, 0.78 - (0.34 + wobble * 0.45) * yolkEase);
        this.yolkMesh.scale.set(yolkXZ, yolkY, yolkXZ);
        this.yolkHighlight.position.set(
          this.yolkMesh.position.x - 0.1,
          0.08 + yolkY * 0.24,
          this.yolkMesh.position.z + 0.06
        );
        this.yolkHighlight.scale.set(1.08 * yolkEase + 0.25, 0.36, 0.72);
      }
      const puddleT = this.yolkLanded ? this.yolkLandTimer : t * 0.28;
      for (const lobe of this.albumenLobes) {
        const lt = Math.max(0, puddleT - lobe.delay);
        const s = Math.min(1, lt / 0.32);
        const ease = 1 - Math.pow(1 - s, 3);
        lobe.mesh.scale.set(
          0.08 + ease * lobe.targetScaleX,
          0.08 + ease * lobe.targetScaleZ,
          1
        );
      }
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
            s.vx *= 0.7;
            s.vz *= 0.7;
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
          const stretch = Math.min(1.85, 1 + Math.hypot(d.vx, d.vy, d.vz) * 0.09);
          const inv = 1 / Math.sqrt(stretch);
          d.mesh.scale.set(d.baseScale * inv, d.baseScale * stretch, d.baseScale * inv);
        }
      }
    }
  }
};

// src/brushScore.ts
var BRUSH_GLYPHS = {
  "0": {
    advance: 54,
    d: "M36 9 C22 10 11 22 9 40 C7 58 16 71 31 72 C46 73 56 59 56 41 C56 23 47 10 36 9 Z M34 18 C42 19 46 28 45 41 C44 54 38 63 30 63 C22 62 18 53 19 40 C20 27 26 17 34 18 Z"
  },
  "1": {
    advance: 48,
    d: "M20 23 C26 19 32 14 37 8 C40 7 44 10 43 15 C40 31 39 49 41 64 C42 68 45 70 43 72 C39 74 31 73 29 69 C28 65 30 56 30 44 C30 33 30 25 29 22 C26 24 22 27 19 26 C17 25 18 24 20 23 Z"
  },
  "2": {
    advance: 54,
    d: "M16 25 C17 16 26 9 37 9 C48 9 55 16 54 26 C53 36 45 44 33 54 C28 58 24 61 23 62 C32 61 43 60 51 59 C55 59 57 63 55 67 C53 70 47 71 36 71 C24 71 15 72 12 69 C9 66 11 61 16 56 C27 46 41 35 42 25 C43 19 39 16 33 17 C27 17 22 21 19 27 C17 29 15 28 16 25 Z"
  },
  "3": {
    advance: 54,
    d: "M18 20 C21 13 29 9 39 9 C49 9 55 15 54 23 C53 30 47 35 40 38 C49 40 56 46 55 56 C54 66 44 73 30 73 C21 73 14 69 12 64 C11 60 15 58 19 60 C23 63 27 65 33 64 C40 63 44 59 44 53 C44 47 38 43 29 43 C26 43 24 41 25 38 C26 36 29 35 33 34 C39 32 43 28 43 23 C43 18 39 16 34 16 C28 16 24 19 21 23 C19 25 16 23 18 20 Z"
  },
  "4": {
    advance: 54,
    d: "M39 9 C42 8 46 11 45 16 C44 26 44 37 44 45 C48 45 52 44 55 44 C58 44 59 49 56 52 C53 54 48 54 44 54 C44 60 44 65 45 69 C45 72 41 74 37 73 C33 72 33 68 34 62 C34 59 34 56 34 54 C24 54 15 55 10 54 C7 53 6 48 9 44 C17 33 28 19 36 10 Z M34 45 C34 38 34 29 35 23 C29 30 22 38 17 45 Z"
  },
  "5": {
    advance: 54,
    d: "M20 12 C28 11 41 10 49 9 C53 9 55 13 53 16 C51 19 45 19 37 20 C31 20 27 20 25 21 C24 25 23 30 22 34 C26 32 31 31 36 31 C48 31 56 39 55 51 C54 64 44 73 29 73 C20 73 13 69 11 63 C10 59 14 57 18 59 C22 62 26 64 32 63 C40 62 44 57 44 50 C44 42 39 38 31 39 C26 39 22 41 19 44 C16 46 13 44 13 40 C14 31 16 21 17 15 C17 13 18 12 20 12 Z"
  },
  "6": {
    advance: 54,
    d: "M43 9 C47 9 49 13 46 16 C37 21 28 29 24 39 C28 36 33 35 38 35 C49 36 56 44 55 55 C54 66 45 73 33 73 C19 73 11 63 11 47 C11 29 24 14 43 9 Z M33 43 C26 43 21 48 21 55 C21 61 26 65 33 65 C40 65 45 60 45 54 C45 47 40 43 33 43 Z"
  },
  "7": {
    advance: 54,
    d: "M13 15 C14 11 18 10 25 10 C35 10 46 9 52 9 C56 9 58 13 55 18 C46 31 36 50 32 68 C31 72 27 74 23 72 C20 71 20 67 22 61 C26 46 34 31 43 19 C34 19 24 20 18 21 C14 21 12 18 13 15 Z"
  },
  "8": {
    advance: 54,
    d: "M33 9 C45 9 52 15 51 24 C51 30 46 35 41 38 C49 42 55 48 54 57 C53 67 44 73 32 73 C19 73 11 66 11 56 C11 48 16 42 23 39 C17 35 14 30 14 23 C15 15 22 9 33 9 Z M33 17 C27 17 24 20 24 25 C24 29 28 33 33 34 C38 32 41 29 41 24 C41 20 38 17 33 17 Z M32 43 C25 45 21 49 21 55 C21 61 26 65 32 65 C39 65 44 61 44 55 C44 49 39 45 32 43 Z"
  },
  "9": {
    advance: 54,
    d: "M33 9 C46 9 55 19 55 36 C55 55 42 69 24 73 C20 74 17 70 20 67 C29 62 37 54 41 44 C37 47 32 48 27 48 C17 47 10 39 11 28 C12 17 21 9 33 9 Z M32 17 C25 17 21 22 21 28 C21 35 25 39 32 39 C39 39 43 34 43 28 C43 21 39 17 32 17 Z"
  },
  "L": {
    advance: 48,
    d: "M16 12 C20 10 26 11 26 16 C25 31 24 47 25 60 C32 60 42 59 50 58 C54 58 56 62 54 66 C52 69 44 70 33 70 C22 70 15 71 13 68 C11 65 13 55 14 39 C14 27 14 18 14 14 C14 13 15 12 16 12 Z"
  },
  "v": {
    advance: 44,
    d: "M8 31 C11 29 17 31 19 37 C22 46 25 54 27 59 C30 52 34 43 37 33 C39 29 44 29 46 33 C47 37 43 46 37 57 C33 65 29 72 25 72 C21 72 17 65 13 54 C9 44 6 36 6 33 C6 32 7 31 8 31 Z"
  },
  "m": {
    advance: 64,
    d: "M8 33 C11 31 16 32 16 37 C17 38 17 40 17 41 C20 35 25 31 31 31 C36 31 40 34 41 39 C45 34 50 31 55 31 C62 31 66 37 66 47 C66 55 65 62 65 67 C65 71 60 73 57 71 C55 69 56 61 56 50 C56 43 54 40 50 40 C46 40 43 44 42 51 C42 58 42 63 42 67 C42 71 37 73 34 71 C32 69 33 61 33 50 C33 43 31 40 27 40 C23 40 19 45 18 52 C18 59 18 64 18 68 C18 71 13 73 10 71 C8 69 9 59 9 47 C9 40 7 35 8 33 Z"
  },
  "s": {
    advance: 44,
    d: "M39 32 C43 34 43 39 39 40 C34 39 29 38 24 39 C20 40 18 42 19 44 C20 46 25 47 31 48 C40 50 45 54 45 60 C44 68 37 73 25 73 C18 73 12 70 10 66 C9 62 13 60 17 62 C20 64 24 65 28 65 C33 64 36 62 35 59 C35 56 30 55 24 54 C15 52 10 48 10 42 C11 35 18 30 28 30 C33 30 37 31 39 32 Z"
  },
  ".": {
    advance: 22,
    d: "M12 58 C17 58 20 61 19 66 C19 71 15 73 11 72 C7 71 5 67 6 63 C7 60 9 58 12 58 Z"
  },
  "+": {
    advance: 46,
    d: "M24 22 C28 21 31 24 31 29 C30 34 30 38 30 41 C35 41 40 40 44 40 C48 40 49 45 46 48 C43 50 37 49 30 49 C30 55 30 60 31 64 C31 68 27 70 23 68 C20 67 21 61 21 50 C16 50 10 51 7 49 C4 47 5 42 9 41 C13 41 17 41 21 41 C21 35 21 29 21 26 C21 24 22 22 24 22 Z"
  }
};
function renderBrushText(container, text, svgClass = "brush-score-svg") {
  if (container.dataset.brushStr === text) return;
  container.dataset.brushStr = text;
  container.setAttribute("aria-label", text);
  let xOff = 4;
  let paths = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const glyph = BRUSH_GLYPHS[ch];
    if (!glyph) continue;
    const tilt = ((i % 2 === 0 ? -1 : 1) * 1.3).toFixed(1);
    const cx = (glyph.advance * 0.55).toFixed(1);
    paths += `<g transform="translate(${xOff}, 0) rotate(${tilt} ${cx} 40)"><path d="${glyph.d}" fill="currentColor" fill-rule="evenodd"/></g>`;
    xOff += glyph.advance;
  }
  const totalW = Math.max(48, xOff + 8);
  container.innerHTML = `<svg class="${svgClass}" viewBox="0 0 ${totalW} 80" preserveAspectRatio="xMidYMid meet" aria-hidden="true"><g>${paths}</g></svg>`;
}
function renderBrushScore(container, value) {
  renderBrushText(container, String(Math.max(0, Math.floor(value))), "brush-score-svg");
}

// src/ranking.ts
var DEFAULT_PLAYER_NAME = "\u306A\u306A\u3057\u306E\u5375";
var MAX_PLAYER_NAME_LENGTH = 12;
var MAX_RANKING_ENTRIES = 10;
var PLAYER_NAME_KEY = "player_name";
var RANKING_STORAGE_KEY = "score_ranking";
function sanitizePlayerName(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replace(/[\r\n\t\u0000-\u001F\u007F]/g, "").trim();
  if (!cleaned) return "";
  return Array.from(cleaned).slice(0, MAX_PLAYER_NAME_LENGTH).join("");
}
function resolveDisplayName(raw) {
  return sanitizePlayerName(raw) || DEFAULT_PLAYER_NAME;
}
function sortRanking(entries) {
  return [...entries].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.distanceMeters !== a.distanceMeters) return b.distanceMeters - a.distanceMeters;
    return a.createdAt - b.createdAt;
  });
}
function hydrateRanking(raw) {
  if (!Array.isArray(raw)) return [];
  const valid = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const rec = item;
    const score = Number(rec.score);
    const distanceMeters = Number(rec.distanceMeters);
    if (!Number.isFinite(score) || score < 0) continue;
    const safeDist = Number.isFinite(distanceMeters) && distanceMeters >= 0 ? Math.floor(distanceMeters) : 0;
    const createdAt = Number(rec.createdAt);
    const safeCreatedAt = Number.isFinite(createdAt) ? createdAt : i;
    const id = typeof rec.id === "string" && rec.id ? rec.id : `r_${safeCreatedAt}_${i}`;
    valid.push({
      id,
      name: resolveDisplayName(typeof rec.name === "string" ? rec.name : ""),
      score: Math.floor(score),
      distanceMeters: safeDist,
      createdAt: safeCreatedAt
    });
  }
  return sortRanking(valid).slice(0, MAX_RANKING_ENTRIES);
}
async function loadRankingData() {
  const [rawName, rawRanking] = await Promise.all([
    loadState(PLAYER_NAME_KEY, ""),
    loadState(RANKING_STORAGE_KEY, [])
  ]);
  return {
    playerName: sanitizePlayerName(rawName),
    ranking: hydrateRanking(rawRanking)
  };
}
async function savePlayerName(rawName) {
  const sanitized = sanitizePlayerName(rawName);
  await saveState(PLAYER_NAME_KEY, sanitized);
  return sanitized;
}
function recordRankingScore(currentEntries, playerName, score, distanceMeters) {
  const now = Date.now();
  const recordedEntry = {
    id: `run_${now}_${Math.random().toString(36).slice(2, 7)}`,
    name: resolveDisplayName(playerName),
    score: Math.max(0, Math.floor(score)),
    distanceMeters: Math.max(0, Math.floor(distanceMeters)),
    createdAt: now
  };
  const updated = sortRanking([...currentEntries, recordedEntry]).slice(0, MAX_RANKING_ENTRIES);
  const rankIndex = updated.findIndex((entry) => entry.id === recordedEntry.id);
  void saveState(RANKING_STORAGE_KEY, updated);
  return {
    entries: updated,
    recordedEntry,
    rankIndex
  };
}
function updateRankingEntryName(currentEntries, entryId, newName) {
  const resolved = resolveDisplayName(newName);
  let changed = false;
  const updated = currentEntries.map((entry) => {
    if (entry.id !== entryId) return entry;
    if (entry.name === resolved) return entry;
    changed = true;
    return { ...entry, name: resolved };
  });
  if (changed) {
    void saveState(RANKING_STORAGE_KEY, updated);
  }
  return updated;
}

// src/ui.ts
var GameUI = class {
  hudEl = document.getElementById("hud");
  titleOverlay = document.getElementById("title-overlay");
  rankingOverlay = document.getElementById("ranking-overlay");
  gameoverOverlay = document.getElementById("gameover-overlay");
  startBtn = document.getElementById("start-btn");
  retryBtn = document.getElementById("retry-btn");
  rankingOpenBtn = document.getElementById("ranking-open-btn");
  rankingCloseBtn = document.getElementById("ranking-close-btn");
  muteBtn = document.getElementById("mute-btn");
  mobileDashBtn = document.getElementById("mobile-dash-btn");
  titleNameInput = document.getElementById("title-name-input");
  gameoverNameInput = document.getElementById("gameover-name-input");
  titleRankingList = document.getElementById("title-ranking-list");
  goRankingList = document.getElementById("go-ranking-list");
  hudScore = document.getElementById("hud-score");
  hudDist = document.getElementById("hud-dist");
  hudBest = document.getElementById("hud-best");
  hudSpeed = document.getElementById("hud-speed");
  threatDot = document.getElementById("threat-dot");
  warningBanner = document.getElementById("warning-banner");
  toastBanner = document.getElementById("toast-banner");
  dashPlate = document.getElementById("dash-plate");
  dashFill = document.getElementById("dash-fill");
  dashStatus = document.getElementById("dash-status");
  dashLabel = document.getElementById("dash-label");
  controlsHint = document.getElementById("controls-hint");
  retryHint = document.getElementById("retry-hint");
  dangerVignette = document.getElementById("danger-vignette");
  nearMissFlash = document.getElementById("nearmiss-flash");
  speedLines = document.getElementById("speed-lines");
  crackFlash = document.getElementById("crack-flash");
  crackSlowMoVignette = document.getElementById("crack-slowmo-vignette");
  crackBarTop = document.getElementById("crack-bar-top");
  crackBarBottom = document.getElementById("crack-bar-bottom");
  crackBurstLines = document.getElementById("crack-burst-lines");
  crackSlashFx = document.getElementById("crack-slash-fx");
  crackSplatterGroup = document.getElementById("crack-splatter-group");
  crackCallout = document.getElementById("crack-callout");
  crackCalloutText = document.getElementById("crack-callout-text");
  titleBestVal = document.getElementById("title-best-val");
  goCause = document.getElementById("go-cause");
  goScore = document.getElementById("go-score");
  goDist = document.getElementById("go-dist");
  goBonus = document.getElementById("go-bonus");
  goBest = document.getElementById("go-best");
  goNewRecord = document.getElementById("go-new-record");
  gameoverPanel = this.gameoverOverlay.querySelector(".panel");
  toastTimer = 0;
  flashTimer = 0;
  speedLinesBoostTimer = 0;
  crackFxElapsed = 0;
  crackFxActive = false;
  crackCause = null;
  gameoverRevealElapsed = 1;
  touchModeEnabled = false;
  rankingModalOpen = false;
  // Cached DOM state to avoid redundant per-frame style/text mutations
  scoreRenderAccum = 0;
  lastRenderedScore = -1;
  lastDashScale = "";
  lastDashStatus = "";
  lastDashReady = true;
  lastInvincible = false;
  lastIsHot = false;
  lastWarningText = null;
  lastDangerOpacity = "0";
  lastFlashOpacity = "0";
  lastSpeedLineOpacity = "0";
  lastSpeedLineActive = false;
  constructor(callbacks) {
    this.startBtn.addEventListener("click", () => {
      if (this.startBtn.disabled) return;
      callbacks.onStart();
    });
    this.retryBtn.addEventListener("click", () => callbacks.onRetry());
    this.muteBtn.addEventListener("click", () => callbacks.onToggleMute());
    this.rankingOpenBtn.addEventListener("click", () => {
      this.openRankingModal();
      callbacks.onOpenRanking?.();
    });
    this.rankingCloseBtn.addEventListener("click", () => {
      this.closeRankingModal();
      callbacks.onCloseRanking?.();
    });
    this.rankingOverlay.addEventListener("click", (e) => {
      if (e.target === this.rankingOverlay) {
        this.closeRankingModal();
        callbacks.onCloseRanking?.();
      }
    });
    const wireNicknameInput = (input, peer) => {
      let composing = false;
      const syncValue = (commit) => {
        const clamped = Array.from(input.value).slice(0, MAX_PLAYER_NAME_LENGTH).join("");
        if (commit) {
          const cleaned = sanitizePlayerName(clamped);
          if (input.value !== cleaned) input.value = cleaned;
          if (peer.value !== cleaned) peer.value = cleaned;
          callbacks.onNameChange?.(cleaned, true);
        } else {
          if (input.value !== clamped) input.value = clamped;
          if (peer.value !== clamped) peer.value = clamped;
          callbacks.onNameChange?.(clamped, false);
        }
      };
      input.addEventListener("compositionstart", () => {
        composing = true;
      });
      input.addEventListener("compositionend", () => {
        composing = false;
        syncValue(false);
      });
      input.addEventListener("input", () => {
        if (composing) return;
        syncValue(false);
      });
      input.addEventListener("blur", () => {
        composing = false;
        syncValue(true);
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !composing && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          e.stopPropagation();
          input.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          input.blur();
        }
      });
    };
    wireNicknameInput(this.titleNameInput, this.gameoverNameInput);
    wireNicknameInput(this.gameoverNameInput, this.titleNameInput);
    if (this.mobileDashBtn && callbacks.onDash) {
      const fireDash = (e) => {
        e.preventDefault();
        e.stopPropagation();
        callbacks.onDash?.();
      };
      this.mobileDashBtn.addEventListener("touchstart", fireDash, { passive: false });
      this.mobileDashBtn.addEventListener("pointerdown", (e) => {
        if (e.pointerType !== "touch") fireDash(e);
      });
    }
    const isTouch = window.matchMedia("(pointer: coarse)").matches || navigator.maxTouchPoints > 0;
    if (isTouch) {
      this.enableTouchMode();
    }
    renderBrushScore(this.hudScore, 0);
    renderBrushText(this.hudDist, "0m", "brush-stat-svg");
    renderBrushText(this.hudBest, "0", "brush-stat-svg");
    renderBrushText(this.hudSpeed, "Lv.1", "brush-stat-svg");
    renderBrushText(this.titleBestVal, "0", "brush-title-best-svg");
  }
  setPlayerName(name) {
    const cleaned = sanitizePlayerName(name);
    if (this.titleNameInput.value !== cleaned) this.titleNameInput.value = cleaned;
    if (this.gameoverNameInput.value !== cleaned) this.gameoverNameInput.value = cleaned;
  }
  isRankingModalOpen() {
    return this.rankingModalOpen;
  }
  openRankingModal() {
    this.rankingModalOpen = true;
    this.titleOverlay.classList.add("ranking-open");
    this.rankingOverlay.classList.add("visible");
  }
  closeRankingModal() {
    this.rankingModalOpen = false;
    this.titleOverlay.classList.remove("ranking-open");
    this.rankingOverlay.classList.remove("visible");
  }
  renderRankingListInto(listEl, entries, highlightEntryId) {
    listEl.textContent = "";
    if (entries.length === 0) {
      const emptyLi = document.createElement("li");
      emptyLi.className = "ranking-empty";
      emptyLi.textContent = "\u307E\u3060\u8A18\u9332\u304C\u3042\u308A\u307E\u305B\u3093\n\u53A8\u623F\u304B\u3089\u9003\u3052\u51FA\u3057\u3066\u6700\u521D\u306E\u8A18\u9332\u3092\u6B8B\u305D\u3046\uFF01";
      listEl.appendChild(emptyLi);
      return;
    }
    let highlightedEl = null;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const rank = i + 1;
      const li = document.createElement("li");
      const isCurrent = Boolean(highlightEntryId && entry.id === highlightEntryId);
      li.className = isCurrent ? "ranking-row is-current" : "ranking-row";
      const rankSpan = document.createElement("span");
      rankSpan.className = rank === 1 ? "ranking-rank rank-1" : rank === 2 ? "ranking-rank rank-2" : rank === 3 ? "ranking-rank rank-3" : "ranking-rank";
      rankSpan.textContent = `${rank}\u4F4D`;
      const nameCell = document.createElement("span");
      nameCell.className = "ranking-name-cell";
      const nameSpan = document.createElement("span");
      nameSpan.className = "ranking-name";
      nameSpan.textContent = entry.name;
      nameCell.appendChild(nameSpan);
      if (isCurrent) {
        const tag = document.createElement("span");
        tag.className = "ranking-new-tag";
        tag.textContent = "\u4ECA\u56DE";
        nameCell.appendChild(tag);
        highlightedEl = li;
      }
      const scoreSpan = document.createElement("span");
      scoreSpan.className = "ranking-score";
      scoreSpan.textContent = `${entry.score.toLocaleString("ja-JP")}\u70B9`;
      const distSpan = document.createElement("span");
      distSpan.className = "ranking-dist";
      distSpan.textContent = `${entry.distanceMeters}m`;
      li.append(rankSpan, nameCell, scoreSpan, distSpan);
      listEl.appendChild(li);
    }
    if (highlightedEl) {
      highlightedEl.scrollIntoView({ block: "nearest" });
    }
  }
  renderRanking(entries, highlightEntryId = null) {
    this.renderRankingListInto(this.titleRankingList, entries, highlightEntryId);
    this.renderRankingListInto(this.goRankingList, entries, highlightEntryId);
  }
  enableTouchMode() {
    if (this.touchModeEnabled) return;
    this.touchModeEnabled = true;
    document.body.classList.add("touch-device");
    this.controlsHint.innerHTML = "<strong>\u79FB\u52D5</strong> \u5DE6\u53F3\u30C9\u30E9\u30C3\u30B0\u3000<strong>\u30B8\u30E3\u30F3\u30D7</strong> \u30BF\u30C3\u30D7 / \u4E0A\u30B9\u30EF\u30A4\u30D7<br><strong>\u7121\u6575\u30C0\u30C3\u30B7\u30E5</strong> \u4E0B\u30B9\u30EF\u30A4\u30D7 / \u30C0\u30D6\u30EB\u30BF\u30C3\u30D7 / \u56DE\u907F\u30DC\u30BF\u30F3";
    this.dashLabel.innerHTML = '\u7121\u6575\u30C0\u30C3\u30B7\u30E5 <span class="keycap">\u4E0B\u30B9\u30EF\u30A4\u30D7</span>';
    this.retryHint.style.display = "none";
  }
  setReady(highScore) {
    this.startBtn.disabled = false;
    this.startBtn.dataset.gate = "ready";
    const label = this.startBtn.querySelector(".btn-label");
    if (label) {
      label.textContent = "\u9003\u3052\u51FA\u3059\uFF01";
    } else {
      this.startBtn.textContent = "\u9003\u3052\u51FA\u3059\uFF01";
    }
    this.updateTitleBest(highScore);
  }
  updateTitleBest(highScore) {
    renderBrushText(this.titleBestVal, String(Math.floor(highScore)), "brush-title-best-svg");
  }
  setMuted(muted) {
    this.muteBtn.textContent = muted ? "\u{1F507}" : "\u{1F50A}";
  }
  clearCrackFx() {
    this.crackFxActive = false;
    this.crackFxElapsed = 0;
    this.crackCause = null;
    this.crackFlash.style.opacity = "0";
    this.crackSlowMoVignette.style.opacity = "0";
    this.crackBarTop.style.opacity = "0";
    this.crackBarTop.style.transform = "translateY(-100%)";
    this.crackBarBottom.style.opacity = "0";
    this.crackBarBottom.style.transform = "translateY(100%)";
    this.crackBurstLines.style.opacity = "0";
    this.crackBurstLines.style.transform = "scale(1.22)";
    this.crackSlashFx.style.opacity = "0";
    this.crackSlashFx.style.transform = "scale(0.85) translateX(-8%)";
    this.crackSplatterGroup.style.transform = "scale(0.65)";
    this.crackSplatterGroup.style.opacity = "0";
    this.crackCallout.style.opacity = "0";
    this.crackCallout.style.transform = "translate(-50%, -50%) scale(2.2) rotate(-10deg)";
    this.hudEl.style.opacity = "1";
  }
  renderOnomatopoeiaChars(word) {
    let html = "";
    for (let i = 0; i < word.length; i++) {
      const ch = word[i];
      const cls = ch === "\u30C3" ? "ono-ch ono-small" : ch === "\uFF01" ? "ono-ch ono-bang" : "ono-ch";
      const tilt = ((i % 2 === 0 ? -1 : 1) * (2.6 + i % 3 * 1.1)).toFixed(1);
      const dy = (i % 2 === 0 ? -2 : 2).toFixed(0);
      html += `<span class="${cls}" style="transform:translateY(${dy}px) rotate(${tilt}deg)">${ch}</span>`;
    }
    this.crackCalloutText.innerHTML = html;
  }
  triggerCrackFx(cause) {
    this.crackFxActive = true;
    this.crackFxElapsed = 0;
    this.crackCause = cause;
    this.hudEl.style.opacity = "0";
    this.warningBanner.classList.remove("active");
    this.toastBanner.classList.remove("active");
    this.speedLines.style.opacity = "0";
    this.speedLines.classList.remove("active");
    this.nearMissFlash.style.opacity = "0";
    if (cause === "knife") {
      this.renderOnomatopoeiaChars("\u30BA\u30D0\u30C3\uFF01");
    } else if (cause === "steam") {
      this.renderOnomatopoeiaChars("\u30D6\u30EF\u30C3\uFF01");
    } else if (cause === "fire") {
      this.renderOnomatopoeiaChars("\u30DC\u30EF\u30C3\uFF01");
    } else if (cause === "pan") {
      this.renderOnomatopoeiaChars("\u30AC\u30B7\u30E3\u30F3\uFF01");
    } else {
      this.renderOnomatopoeiaChars("\u30B0\u30B7\u30E3\u30C3\uFF01");
    }
    this.crackFlash.style.opacity = "0.96";
    this.crackSlowMoVignette.style.opacity = "0.95";
    this.crackBurstLines.style.opacity = "0.92";
    this.crackBurstLines.style.transform = "scale(1.16)";
    this.crackSlashFx.style.opacity = "1";
    this.crackSlashFx.style.transform = cause === "knife" ? "scale(1.02) rotate(0deg)" : cause === "steam" ? "scale(1.06) rotate(-18deg)" : cause === "fire" ? "scale(1.12) rotate(-26deg)" : cause === "pan" ? "scale(1.08) rotate(24deg)" : "scale(1.04) rotate(12deg)";
    this.crackSplatterGroup.style.transform = "scale(0.65)";
    this.crackSplatterGroup.style.opacity = "1";
    this.crackCallout.style.opacity = "1";
    this.crackCallout.style.transform = "translate(-50%, -50%) scale(2.1) rotate(-10deg)";
  }
  updateCrackFx(dt) {
    if (!this.crackFxActive) return;
    this.crackFxElapsed += dt;
    const t = this.crackFxElapsed;
    if (t < 0.08) {
      this.crackFlash.style.opacity = "0.94";
    } else if (t < 0.34) {
      const k = 1 - (t - 0.08) / 0.26;
      this.crackFlash.style.opacity = (k * k * 0.72).toFixed(3);
    } else {
      this.crackFlash.style.opacity = "0";
    }
    let vigAlpha = 0.88;
    if (t < 0.14) {
      vigAlpha = 0.55 + t / 0.14 * 0.35;
    } else if (t < 1.65) {
      vigAlpha = 0.9;
    } else {
      const k = Math.min(1, (t - 1.65) / 0.52);
      vigAlpha = 0.9 * (1 - k * 0.55);
    }
    this.crackSlowMoVignette.style.opacity = vigAlpha.toFixed(3);
    const barIn = Math.min(1, t / 0.18);
    const barOut = t > 1.72 ? Math.max(0, 1 - (t - 1.72) / 0.45) : 1;
    const barEase = (1 - Math.pow(1 - barIn, 3)) * barOut;
    const barOffset = (1 - barEase) * 100;
    this.crackBarTop.style.opacity = barEase.toFixed(3);
    this.crackBarTop.style.transform = `translateY(${(-barOffset).toFixed(1)}%)`;
    this.crackBarBottom.style.opacity = barEase.toFixed(3);
    this.crackBarBottom.style.transform = `translateY(${barOffset.toFixed(1)}%)`;
    const baseSlashRot = this.crackCause === "knife" ? 0 : this.crackCause === "steam" ? -18 : this.crackCause === "fire" ? -26 : this.crackCause === "pan" ? 24 : 12;
    if (t < 0.55) {
      const sk = t / 0.55;
      const sweepEase = 1 - Math.pow(1 - Math.min(1, t / 0.16), 3);
      const slashAlpha = t < 0.14 ? 1 : Math.max(0, 1 - (t - 0.14) / 0.41);
      const tx = -12 + sweepEase * 14 + sk * 4;
      const sy = 1.12 - sk * 0.42;
      this.crackSlashFx.style.opacity = (slashAlpha * slashAlpha).toFixed(3);
      this.crackSlashFx.style.transform = `translateX(${tx.toFixed(1)}%) scale(1.04, ${sy.toFixed(3)}) rotate(${baseSlashRot}deg)`;
    } else {
      this.crackSlashFx.style.opacity = "0";
    }
    if (t < 0.16) {
      const lk = t / 0.16;
      const sc = 1.22 - (1 - Math.pow(1 - lk, 3)) * 0.22;
      this.crackBurstLines.style.opacity = "0.92";
      this.crackBurstLines.style.transform = `scale(${sc.toFixed(3)})`;
    } else if (t < 1.5) {
      const lk = (t - 0.16) / 1.34;
      const alpha = 0.88 - lk * 0.36;
      const sc = 1 + lk * 0.06;
      this.crackBurstLines.style.opacity = alpha.toFixed(3);
      this.crackBurstLines.style.transform = `scale(${sc.toFixed(3)})`;
    } else if (t < 2.05) {
      const lk = (t - 1.5) / 0.55;
      this.crackBurstLines.style.opacity = Math.max(0, 0.52 * (1 - lk)).toFixed(3);
      this.crackBurstLines.style.transform = `scale(${(1.06 + lk * 0.08).toFixed(3)})`;
    } else {
      this.crackBurstLines.style.opacity = "0";
    }
    const splatK = Math.min(1, t / 1.35);
    const splatScale = 0.68 + (1 - Math.pow(1 - Math.min(1, t / 0.22), 3)) * 0.36 + splatK * 0.16;
    const splatAlpha = t < 1.48 ? 1 : Math.max(0, 1 - (t - 1.48) / 0.44);
    this.crackSplatterGroup.style.transform = `scale(${splatScale.toFixed(3)})`;
    this.crackSplatterGroup.style.opacity = splatAlpha.toFixed(3);
    let calloutAlpha = 1;
    let scale = 1;
    let rot = -4.5;
    let shiftX = 0;
    let liftY = 0;
    if (t < 0.1) {
      const k = t / 0.1;
      const ease = 1 - Math.pow(1 - k, 3);
      scale = 2.25 - ease * 1.31;
      rot = -11 + ease * 7.2;
      shiftX = Math.sin(t * 140) * (1 - k) * 10;
      liftY = Math.cos(t * 120) * (1 - k) * 8;
    } else if (t < 0.26) {
      const k = (t - 0.1) / 0.16;
      scale = 0.94 + Math.sin(k * Math.PI) * 0.15 + k * 0.06;
      rot = -3.8 + Math.sin(k * Math.PI * 4) * (1 - k) * 2.2;
      shiftX = Math.sin(t * 85) * (1 - k) * 6;
      liftY = Math.cos(t * 95) * (1 - k) * 4;
    } else if (t < 1.52) {
      const k = (t - 0.26) / 1.26;
      scale = 1 + k * 0.085;
      rot = -4.2 + k * 1.1;
      liftY = -k * 10;
    } else {
      const k = Math.min(1, (t - 1.52) / 0.44);
      calloutAlpha = 1 - k * k;
      scale = 1.085 + k * 0.06;
      rot = -3.1 + k * 1.8;
      liftY = -10 - k * 28;
    }
    this.crackCallout.style.opacity = calloutAlpha.toFixed(3);
    this.crackCallout.style.transform = `translate(calc(-50% + ${shiftX.toFixed(1)}px), calc(-50% + ${liftY.toFixed(1)}px)) scale(${scale.toFixed(3)}) rotate(${rot.toFixed(2)}deg)`;
    const vig = Math.max(0, 0.48 * (1 - t / 0.75));
    this.dangerVignette.style.opacity = vig.toFixed(3);
  }
  setScreen(screen) {
    this.titleOverlay.classList.toggle("visible", screen === "title");
    this.hudEl.classList.toggle("visible", screen === "playing");
    this.gameoverOverlay.classList.toggle("visible", screen === "gameover");
    if (screen !== "title") {
      this.closeRankingModal();
    }
    if (screen === "playing") {
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement && activeEl.tagName === "INPUT") {
        activeEl.blur();
      }
    }
    if (screen !== "playing") {
      this.warningBanner.classList.remove("active");
      this.toastBanner.classList.remove("active");
      this.dangerVignette.style.opacity = "0";
      this.nearMissFlash.style.opacity = "0";
      this.speedLines.style.opacity = "0";
      this.speedLines.classList.remove("active");
      this.lastWarningText = null;
      this.lastDangerOpacity = "0";
      this.lastFlashOpacity = "0";
      this.lastSpeedLineOpacity = "0";
      this.lastSpeedLineActive = false;
    } else {
      this.scoreRenderAccum = 0.1;
      this.lastRenderedScore = -1;
    }
    if (screen === "title" || screen === "playing") {
      this.clearCrackFx();
    }
  }
  showGameOver(score, distMeters, dodgeBonus, highScore, isNewRecord, cause, ranking, highlightEntryId, rankIndex) {
    this.clearCrackFx();
    if (cause === "knife") {
      this.goCause.textContent = "\u8EE2\u304C\u3063\u3066\u304D\u305F\u5305\u4E01\u306E\u5203\u306B\u304B\u304B\u3063\u3066\u3057\u307E\u3063\u305F\uFF01";
    } else if (cause === "steam") {
      this.goCause.textContent = "\u71B1\u3005\u306E\u84B8\u6C17\u306B\u5439\u304D\u98DB\u3070\u3055\u308C\u3066\u3057\u307E\u3063\u305F\uFF01";
    } else if (cause === "fire") {
      this.goCause.textContent = "\u30B3\u30F3\u30ED\u306E\u6FC0\u3057\u3044\u708E\u306B\u713C\u304B\u308C\u3066\u3057\u307E\u3063\u305F\uFF01";
    } else if (cause === "pan") {
      this.goCause.textContent = "\u8EE2\u304C\u308A\u843D\u3061\u305F\u30D5\u30E9\u30A4\u30D1\u30F3\u306B\u53E9\u304D\u5272\u3089\u308C\u3066\u3057\u307E\u3063\u305F\uFF01";
    } else {
      this.goCause.textContent = "\u30B7\u30A7\u30D5\u306E\u624B\u306B\u3064\u304B\u307E\u3063\u3066\u3057\u307E\u3063\u305F\uFF01";
    }
    renderBrushText(this.goScore, String(Math.floor(score)), "brush-go-score-svg");
    renderBrushText(this.goDist, `${Math.floor(distMeters)}m`, "brush-go-stat-svg");
    renderBrushText(this.goBonus, `+${Math.floor(dodgeBonus)}`, "brush-go-stat-svg");
    renderBrushText(this.goBest, String(Math.floor(highScore)), "brush-go-stat-svg");
    if (isNewRecord) {
      this.goNewRecord.textContent = "\u2605 \u65B0\u8A18\u9332\u9054\u6210\uFF01\u7B2C1\u4F4D \u2605";
      this.goNewRecord.classList.add("visible");
    } else if (rankIndex >= 0) {
      this.goNewRecord.textContent = `\u2605 \u7B2C${rankIndex + 1}\u4F4D \u30E9\u30F3\u30AF\u30A4\u30F3\uFF01 \u2605`;
      this.goNewRecord.classList.add("visible");
    } else {
      this.goNewRecord.classList.remove("visible");
    }
    this.renderRanking(ranking, highlightEntryId);
    this.gameoverRevealElapsed = 0;
    this.gameoverOverlay.style.opacity = "0";
    if (this.gameoverPanel) {
      this.gameoverPanel.style.transform = "translateY(22px) scale(0.93)";
    }
    this.setScreen("gameover");
  }
  updateGameOverReveal(dt) {
    if (this.gameoverRevealElapsed >= 0.42) return;
    this.gameoverRevealElapsed = Math.min(0.42, this.gameoverRevealElapsed + dt);
    const k = this.gameoverRevealElapsed / 0.42;
    const ease = 1 - Math.pow(1 - k, 3);
    this.gameoverOverlay.style.opacity = ease.toFixed(3);
    if (this.gameoverPanel) {
      const y = (1 - ease) * 22;
      const sc = 0.93 + ease * 0.07;
      this.gameoverPanel.style.transform = `translateY(${y.toFixed(1)}px) scale(${sc.toFixed(3)})`;
    }
  }
  showToast(text, combo = 1, highImpact = false) {
    if (combo >= 2) {
      this.toastBanner.innerHTML = `${text}<span class="combo-pill">${combo}\u9023\u56DE\u907F\uFF01</span>`;
    } else {
      this.toastBanner.textContent = text;
    }
    this.toastBanner.classList.toggle("high-impact", highImpact);
    this.toastBanner.classList.add("active");
    this.toastTimer = highImpact ? 1.55 : 1.3;
  }
  triggerNearMissFx(highImpact) {
    this.flashTimer = highImpact ? 0.24 : 0.16;
    this.speedLinesBoostTimer = highImpact ? 0.34 : 0.22;
  }
  updateHud(data, dt) {
    const intScore = Math.floor(data.score);
    this.scoreRenderAccum += dt;
    if (intScore !== this.lastRenderedScore && (this.scoreRenderAccum >= 0.085 || Math.abs(intScore - this.lastRenderedScore) >= 30)) {
      this.scoreRenderAccum = 0;
      this.lastRenderedScore = intScore;
      renderBrushScore(this.hudScore, intScore);
      renderBrushText(this.hudBest, String(Math.floor(data.highScore)), "brush-stat-svg");
    }
    renderBrushText(this.hudDist, `${Math.floor(data.distanceMeters)}m`, "brush-stat-svg");
    renderBrushText(this.hudSpeed, `Lv.${data.speedLevel}`, "brush-stat-svg");
    const isHot = data.dangerIntensity > 0.55;
    if (isHot !== this.lastIsHot) {
      this.lastIsHot = isHot;
      this.threatDot.classList.toggle("hot", isHot);
      this.hudSpeed.classList.toggle("hot", isHot);
    }
    const ratio = Math.max(0, Math.min(1, data.dashRatio));
    const scaleStr = ratio.toFixed(3);
    if (scaleStr !== this.lastDashScale) {
      this.lastDashScale = scaleStr;
      this.dashFill.style.transform = `scaleX(${scaleStr})`;
    }
    const ready = ratio >= 0.999;
    if (ready !== this.lastDashReady || data.invincible !== this.lastInvincible) {
      this.lastDashReady = ready;
      this.lastInvincible = data.invincible;
      this.dashFill.classList.toggle("cooldown", !ready && !data.invincible);
      this.dashPlate.classList.toggle("ready", ready && !data.invincible);
      this.dashPlate.classList.toggle("active-iframe", data.invincible);
      if (this.mobileDashBtn) {
        this.mobileDashBtn.classList.toggle("ready", ready && !data.invincible);
        this.mobileDashBtn.classList.toggle("active-iframe", data.invincible);
        this.mobileDashBtn.classList.toggle("cooldown", !ready && !data.invincible);
      }
    }
    const statusText = data.invincible ? "\u7121\u6575\u56DE\u907F\uFF01" : ready ? "\u6E96\u5099OK" : `${Math.max(0.1, data.dashCooldownRemaining).toFixed(1)}s`;
    if (statusText !== this.lastDashStatus) {
      this.lastDashStatus = statusText;
      this.dashStatus.textContent = statusText;
    }
    if (data.warningText !== this.lastWarningText) {
      this.lastWarningText = data.warningText;
      if (data.warningText) {
        this.warningBanner.textContent = data.warningText;
        this.warningBanner.classList.add("active");
      } else {
        this.warningBanner.classList.remove("active");
      }
    }
    let dangerOp = "0";
    if (data.dangerIntensity > 0.12) {
      const pulseSpeed = 6 + data.dangerIntensity * 12;
      const pulse = 0.78 + Math.sin(data.time * pulseSpeed) * 0.22;
      dangerOp = Math.min(0.92, data.dangerIntensity * pulse).toFixed(2);
    }
    if (dangerOp !== this.lastDangerOpacity) {
      this.lastDangerOpacity = dangerOp;
      this.dangerVignette.style.opacity = dangerOp;
    }
    let flashOp = "0";
    if (this.flashTimer > 0) {
      this.flashTimer = Math.max(0, this.flashTimer - dt);
      flashOp = Math.min(0.85, this.flashTimer * 3.6).toFixed(2);
    }
    if (flashOp !== this.lastFlashOpacity) {
      this.lastFlashOpacity = flashOp;
      this.nearMissFlash.style.opacity = flashOp;
    }
    if (this.speedLinesBoostTimer > 0) {
      this.speedLinesBoostTimer = Math.max(0, this.speedLinesBoostTimer - dt);
    }
    const lineAlpha = data.dashing ? 0.58 : this.speedLinesBoostTimer > 0 ? Math.min(0.75, this.speedLinesBoostTimer * 2.4) : 0;
    const lineOp = lineAlpha > 0.01 ? lineAlpha.toFixed(2) : "0";
    if (lineOp !== this.lastSpeedLineOpacity) {
      this.lastSpeedLineOpacity = lineOp;
      this.speedLines.style.opacity = lineOp;
    }
    const lineActive = lineAlpha > 0.05;
    if (lineActive !== this.lastSpeedLineActive) {
      this.lastSpeedLineActive = lineActive;
      this.speedLines.classList.toggle("active", lineActive);
    }
    if (this.toastTimer > 0) {
      this.toastTimer -= dt;
      if (this.toastTimer <= 0) {
        this.toastBanner.classList.remove("active");
      }
    }
  }
};

// src/shaderWarmup.ts
import * as THREE5 from "three";
async function warmupShaders({
  renderer,
  scene,
  camera,
  deferredObjects = [],
  textures = []
}) {
  const savedState = [];
  const liveVisibleLights = /* @__PURE__ */ new Set();
  scene.traverseVisible((obj) => {
    if (obj instanceof THREE5.Light) liveVisibleLights.add(obj);
  });
  const stagingGroup = new THREE5.Group();
  stagingGroup.name = "_ShaderWarmupStaging";
  for (const obj of deferredObjects) {
    if (!obj.parent) stagingGroup.add(obj);
  }
  if (stagingGroup.children.length > 0) scene.add(stagingGroup);
  try {
    scene.traverse((obj) => {
      if (obj instanceof THREE5.Light) {
        if (obj.visible && !liveVisibleLights.has(obj)) {
          savedState.push({
            obj,
            visible: obj.visible,
            frustumCulled: obj.frustumCulled
          });
          obj.visible = false;
        }
        return;
      }
      if (obj instanceof THREE5.Camera) return;
      if (!obj.visible || obj.frustumCulled) {
        savedState.push({
          obj,
          visible: obj.visible,
          frustumCulled: obj.frustumCulled
        });
        obj.visible = true;
        obj.frustumCulled = false;
      }
    });
    for (const tex of textures) {
      renderer.initTexture(tex);
    }
    await renderer.compileAsync(scene, camera);
    renderer.render(scene, camera);
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  } finally {
    for (const entry of savedState) {
      entry.obj.visible = entry.visible;
      entry.obj.frustumCulled = entry.frustumCulled;
    }
    if (stagingGroup.parent) {
      for (const child of [...stagingGroup.children]) stagingGroup.remove(child);
      scene.remove(stagingGroup);
    }
  }
}

// src/main.ts
var FIXED_DT = 1 / 60;
var EGG_RADIUS = 0.31;
var DASH_DURATION = 0.3;
var DASH_IFRAME_DURATION = 0.4;
var DASH_COOLDOWN = 1.65;
async function main() {
  const canvas = document.getElementById("game-canvas");
  const isCoarsePointer = window.matchMedia("(pointer: coarse)").matches;
  const MAX_DPR = isCoarsePointer ? 1 : 1.25;
  const renderer = new THREE6.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_DPR));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.outputColorSpace = THREE6.SRGBColorSpace;
  renderer.toneMapping = THREE6.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE6.PCFShadowMap;
  const scene = new THREE6.Scene();
  scene.background = new THREE6.Color(1446158);
  scene.fog = new THREE6.FogExp2(1774608, 0.013);
  const camera = new THREE6.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.1, 55);
  camera.position.set(0, 2.35, 4.45);
  camera.lookAt(0, 0.65, -8);
  const hemiLight = new THREE6.HemisphereLight(16768952, 4939637, 1.72);
  scene.add(hemiLight);
  const keyLight = new THREE6.DirectionalLight(16766878, 2.85);
  keyLight.position.set(3.5, 9.5, 4.5);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(512, 512);
  keyLight.shadow.camera.near = 2;
  keyLight.shadow.camera.far = 24;
  keyLight.shadow.camera.left = -4.8;
  keyLight.shadow.camera.right = 4.8;
  keyLight.shadow.camera.top = 9.5;
  keyLight.shadow.camera.bottom = -5.5;
  keyLight.shadow.bias = -6e-4;
  scene.add(keyLight);
  scene.add(keyLight.target);
  const audio = createAudio({ bgmVolume: 0.42, sfxVolume: 0.72, muteStorageKey: "egg_escape_muted" });
  const audioLoadPromise = audio.load({
    bgm: "assets/audio/bgm_chase.mp3",
    jump: "assets/audio/sfx_jump.wav",
    land: "assets/audio/sfx_land.wav",
    dash: "assets/audio/sfx_dash.wav",
    warning: "assets/audio/sfx_warning.wav",
    slam: "assets/audio/sfx_slam.wav",
    crack: "assets/audio/sfx_crack.wav",
    nearMiss: "assets/audio/sfx_near_miss.wav",
    justDodge: "assets/audio/sfx_just_dodge.wav",
    knife: "assets/audio/sfx_knife.wav",
    steam: "assets/audio/sfx_steam.wav",
    fireBurst: "assets/audio/sfx_fire_burst.wav",
    panClatter: "assets/audio/sfx_pan_clatter.wav",
    click: "assets/audio/sfx_click.wav"
  });
  const [savedBest, rankingData, , assets] = await Promise.all([
    loadState("high_score", 0),
    loadRankingData(),
    RAPIER.init(),
    loadAllAssets(renderer)
  ]);
  await audioLoadPromise;
  scene.environment = assets.envTexture;
  const rapierWorld = new RAPIER.World({ x: 0, y: -26, z: 0 });
  const kitchen = new KitchenWorld(scene, rapierWorld, RAPIER, assets);
  const chefHand = new ChefHandController(scene, assets.chefHandModel);
  const effects = new EggEffects(scene);
  const eggPivot = new THREE6.Group();
  const eggSpinGroup = new THREE6.Group();
  const eggMesh = assets.eggModel.clone();
  const eggBounds = new THREE6.Box3().setFromObject(eggMesh);
  const eggCenterY = (eggBounds.min.y + eggBounds.max.y) * 0.5;
  const eggHalfMajor = Math.max(EGG_RADIUS, (eggBounds.max.y - eggBounds.min.y) * 0.5);
  const eggHalfMinor = EGG_RADIUS;
  eggMesh.position.y = -eggCenterY;
  eggSpinGroup.add(eggMesh);
  eggPivot.add(eggSpinGroup);
  scene.add(eggPivot);
  const eggBodyDesc = RAPIER.RigidBodyDesc.dynamic().setTranslation(0, EGG_RADIUS + 0.05, 0).setLinearDamping(1.2).lockRotations();
  const eggBody = rapierWorld.createRigidBody(eggBodyDesc);
  rapierWorld.createCollider(
    RAPIER.ColliderDesc.ball(EGG_RADIUS).setFriction(0.25).setRestitution(0.1),
    eggBody
  );
  let screen = "title";
  let paused = false;
  let ranking = rankingData.ranking;
  let playerName = rankingData.playerName;
  let lastRecordedEntryId = null;
  let lastRankIndex = -1;
  let highScore = Math.max(
    Number.isFinite(savedBest) ? savedBest : 0,
    ranking.length > 0 ? ranking[0].score : 0
  );
  let score = 0;
  let distanceMeters = 0;
  let dodgeBonus = 0;
  let combo = 0;
  let maxCombo = 0;
  let comboTimer = 0;
  let dangerIntensity = 0;
  let deathCause = null;
  let elapsed = 0;
  let totalTime = 0;
  let accumulator = 0;
  let grounded = true;
  let wasGrounded = true;
  let coyoteTimer = 0;
  let jumpBufferTimer = 0;
  let dashTimer = 0;
  let invincibleTimer = 0;
  let dashCooldownTimer = 0;
  let dashDirX = 0;
  let dashDirZ = -1;
  const eggRollQuat = new THREE6.Quaternion();
  const rollAxis = new THREE6.Vector3();
  const rollDeltaQuat = new THREE6.Quaternion();
  const eggLocalUp = new THREE6.Vector3();
  const eggTargetScale = new THREE6.Vector3(1, 1, 1);
  const titleEuler = new THREE6.Euler();
  let wobbleTime = 0;
  let camLookX = 0;
  let camRoll = 0;
  let cameraShake = 0;
  let fovKick = 0;
  let slowMoTimer = 0;
  let slowMoFactor = 1;
  let crackDelayTimer = 0;
  let crackElapsed = 0;
  let crackPos = { x: 0, y: 0, z: 0 };
  let crackTiltDir = 1;
  let pendingGameOver = false;
  let isNewRecord = false;
  let inCover = false;
  let dashPuffAccum = 0;
  let afterimageAccum = 0;
  let lastGamepadJump = false;
  let lastGamepadDash = false;
  function computeEggSupportHeight(q) {
    eggLocalUp.set(0, 1, 0).applyQuaternion(q);
    const uy2 = eggLocalUp.y * eggLocalUp.y;
    return Math.sqrt(eggHalfMajor * eggHalfMajor * uy2 + eggHalfMinor * eggHalfMinor * (1 - uy2));
  }
  function computeBaseForwardSpeed() {
    const distFactor = Math.min(1, distanceMeters / 2e3);
    const post2000Factor = Math.min(1, Math.max(0, distanceMeters - 2e3) / 1500);
    const timeBoost = Math.min(2.2, elapsed * 0.025);
    return 5.8 + distFactor * 2.2 + timeBoost * (0.55 + 0.45 * distFactor) + post2000Factor * 1.6;
  }
  const keys = /* @__PURE__ */ new Set();
  let activeTouchId = null;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  let touchMoved = false;
  let touchVerticalHandled = false;
  let touchSteerX = 0;
  let lastTapTime = 0;
  let lastTapX = 0;
  let lastTapY = 0;
  function clearTouchInput() {
    activeTouchId = null;
    touchSteerX = 0;
    touchMoved = false;
    touchVerticalHandled = false;
  }
  function triggerJumpInput() {
    if (screen !== "playing" || pendingGameOver) return;
    jumpBufferTimer = 0.16;
  }
  function triggerDashInput() {
    if (screen !== "playing" || pendingGameOver) return;
    if (dashCooldownTimer > 0 || dashTimer > 0) return;
    const move = readMovementAxes();
    const hasLateral = Math.abs(move.x) > 0.18;
    dashDirX = hasLateral ? move.x * 1.25 : 0;
    dashDirZ = hasLateral ? -0.72 : -1;
    const len = Math.hypot(dashDirX, dashDirZ) || 1;
    dashDirX /= len;
    dashDirZ /= len;
    dashTimer = DASH_DURATION;
    invincibleTimer = DASH_IFRAME_DURATION;
    dashCooldownTimer = DASH_COOLDOWN;
    dashPuffAccum = 0;
    afterimageAccum = 0;
    fovKick = Math.max(fovKick, 8);
    const baseForwardSpeed = computeBaseForwardSpeed();
    const dashSpeed = baseForwardSpeed + 14.5;
    const curVel = eggBody.linvel();
    eggBody.setLinvel(
      {
        x: dashDirX * dashSpeed,
        y: Math.max(curVel.y, 0.8),
        z: dashDirZ * dashSpeed
      },
      true
    );
    const p = eggBody.translation();
    effects.spawnDashAfterimage(p.x, p.y + eggSpinGroup.position.y, p.z, eggSpinGroup.quaternion);
    effects.spawnDashPuff(p.x, p.y - EGG_RADIUS, p.z);
    chefHand.pushBack(0.95);
    audio.playSfx("dash", { volume: 0.88, jitter: 0.08 });
    navigator.vibrate?.(18);
  }
  function triggerEvadeFeedback(label, basePoints, highImpact) {
    combo += 1;
    maxCombo = Math.max(maxCombo, combo);
    comboTimer = 5.5;
    const bonus = basePoints + (combo - 1) * 15;
    dodgeBonus += bonus;
    const p = eggBody.translation();
    effects.triggerNearMissBurst(p.x, p.y, p.z, highImpact);
    ui.showToast(`${label} +${bonus}`, combo, highImpact);
    ui.triggerNearMissFx(highImpact);
    cameraShake = Math.max(cameraShake, highImpact ? 0.32 : 0.18);
    fovKick = Math.max(fovKick, highImpact ? 7.5 : 4.2);
    slowMoTimer = Math.max(slowMoTimer, highImpact ? 0.22 : 0.13);
    slowMoFactor = highImpact ? 0.34 : 0.56;
    if (highImpact) {
      audio.playSfx("justDodge", { volume: 0.9 });
      navigator.vibrate?.([14, 24, 18]);
    } else {
      audio.playSfx("nearMiss", { volume: 0.8 });
      navigator.vibrate?.(12);
    }
  }
  function isTextInputFocused() {
    const el = document.activeElement;
    if (!(el instanceof HTMLElement)) return false;
    return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable;
  }
  window.addEventListener("focusin", (e) => {
    const target = e.target;
    if (target instanceof HTMLElement && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
      keys.clear();
    }
  });
  window.addEventListener("keydown", (e) => {
    if (isTextInputFocused()) return;
    if (ui.isRankingModalOpen()) {
      if (e.code === "Escape") {
        e.preventDefault();
        ui.closeRankingModal();
      }
      return;
    }
    keys.add(e.code);
    if (e.code === "Space" || e.code === "ArrowUp" || e.code === "ArrowDown") {
      e.preventDefault();
    }
    if (screen === "playing") {
      if (e.code === "Space") triggerJumpInput();
      if (e.code === "ShiftLeft" || e.code === "ShiftRight" || e.code === "KeyE") {
        triggerDashInput();
      }
    } else if (screen === "gameover" && (e.code === "Space" || e.code === "Enter")) {
      startGame();
    }
  });
  window.addEventListener("keyup", (e) => {
    keys.delete(e.code);
  });
  canvas.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    triggerDashInput();
  });
  canvas.addEventListener(
    "touchstart",
    (e) => {
      audio.unlock();
      ui.enableTouchMode();
      if (screen !== "playing" || pendingGameOver) return;
      e.preventDefault();
      if (activeTouchId !== null || e.changedTouches.length === 0) return;
      const touch = e.changedTouches[0];
      const now = performance.now();
      activeTouchId = touch.identifier;
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
      touchStartTime = now;
      touchMoved = false;
      touchVerticalHandled = false;
      touchSteerX = 0;
      if (now - lastTapTime < 280 && Math.hypot(touch.clientX - lastTapX, touch.clientY - lastTapY) < 72) {
        lastTapTime = 0;
        touchVerticalHandled = true;
        touchMoved = true;
        triggerDashInput();
      }
    },
    { passive: false }
  );
  canvas.addEventListener(
    "touchmove",
    (e) => {
      if (screen !== "playing" || pendingGameOver) return;
      e.preventDefault();
      if (activeTouchId === null) return;
      let touch = null;
      for (let i = 0; i < e.changedTouches.length; i++) {
        if (e.changedTouches[i].identifier === activeTouchId) {
          touch = e.changedTouches[i];
          break;
        }
      }
      if (!touch) return;
      const dx = touch.clientX - touchStartX;
      const dy = touch.clientY - touchStartY;
      const dragRange = Math.max(48, Math.min(window.innerWidth * 0.17, 88));
      if (Math.abs(dx) > 8) {
        touchMoved = true;
        touchSteerX = THREE6.MathUtils.clamp(dx / dragRange, -1, 1);
        const maxAnchorOffset = dragRange * 1.15;
        if (dx > maxAnchorOffset) touchStartX = touch.clientX - maxAnchorOffset;
        else if (dx < -maxAnchorOffset) touchStartX = touch.clientX + maxAnchorOffset;
      } else {
        touchSteerX = 0;
      }
      if (!touchVerticalHandled) {
        if (dy < -34 && Math.abs(dy) > Math.abs(dx) * 0.72) {
          touchVerticalHandled = true;
          touchMoved = true;
          triggerJumpInput();
        } else if (dy > 38 && Math.abs(dy) > Math.abs(dx) * 0.72) {
          touchVerticalHandled = true;
          touchMoved = true;
          triggerDashInput();
        }
      }
    },
    { passive: false }
  );
  const onTouchEndOrCancel = (e) => {
    if (activeTouchId === null) return;
    let endedTouch = null;
    for (let i = 0; i < e.changedTouches.length; i++) {
      if (e.changedTouches[i].identifier === activeTouchId) {
        endedTouch = e.changedTouches[i];
        break;
      }
    }
    if (!endedTouch) return;
    const now = performance.now();
    const duration = now - touchStartTime;
    const wasTap = !touchMoved && !touchVerticalHandled && duration < 260;
    clearTouchInput();
    if (wasTap && screen === "playing" && !pendingGameOver) {
      triggerJumpInput();
      lastTapTime = now;
      lastTapX = endedTouch.clientX;
      lastTapY = endedTouch.clientY;
    }
  };
  canvas.addEventListener("touchend", onTouchEndOrCancel, { passive: true });
  canvas.addEventListener("touchcancel", onTouchEndOrCancel, { passive: true });
  const unlockOnce = () => {
    audio.unlock();
    window.removeEventListener("pointerdown", unlockOnce);
    window.removeEventListener("keydown", unlockOnce);
  };
  window.addEventListener("pointerdown", unlockOnce, { passive: true });
  window.addEventListener("keydown", unlockOnce, { passive: true });
  let nameSaveTimer = null;
  const ui = new GameUI({
    onStart: () => {
      audio.unlock();
      audio.playSfx("click", { volume: 0.7 });
      if (nameSaveTimer !== null) {
        window.clearTimeout(nameSaveTimer);
        nameSaveTimer = null;
      }
      void savePlayerName(playerName);
      startGame();
    },
    onRetry: () => {
      audio.unlock();
      audio.playSfx("click", { volume: 0.7 });
      if (nameSaveTimer !== null) {
        window.clearTimeout(nameSaveTimer);
        nameSaveTimer = null;
      }
      void savePlayerName(playerName);
      startGame();
    },
    onToggleMute: () => {
      audio.unlock();
      audio.toggleMute();
      ui.setMuted(audio.isMuted());
    },
    onDash: () => {
      audio.unlock();
      triggerDashInput();
    },
    onNameChange: (rawName, commit) => {
      playerName = sanitizePlayerName(rawName);
      if (screen === "gameover" && lastRecordedEntryId) {
        ranking = updateRankingEntryName(ranking, lastRecordedEntryId, playerName);
        ui.renderRanking(ranking, lastRecordedEntryId);
      }
      if (commit) {
        if (nameSaveTimer !== null) {
          window.clearTimeout(nameSaveTimer);
          nameSaveTimer = null;
        }
        void savePlayerName(playerName);
      } else {
        if (nameSaveTimer !== null) window.clearTimeout(nameSaveTimer);
        nameSaveTimer = window.setTimeout(() => {
          nameSaveTimer = null;
          void savePlayerName(playerName);
        }, 250);
      }
      syncSnapshot();
    },
    onOpenRanking: () => {
      audio.unlock();
      audio.playSfx("click", { volume: 0.65 });
      ui.renderRanking(ranking, lastRecordedEntryId);
    },
    onCloseRanking: () => {
      audio.unlock();
      audio.playSfx("click", { volume: 0.55 });
    }
  });
  ui.setMuted(audio.isMuted());
  ui.setPlayerName(playerName);
  ui.renderRanking(ranking, null);
  const moveAxes = { x: 0, z: 0 };
  const rapierVec = { x: 0, y: 0, z: 0 };
  function readMovementAxes() {
    let x = touchSteerX;
    let z = 0;
    if (keys.has("KeyA") || keys.has("ArrowLeft")) x -= 1;
    if (keys.has("KeyD") || keys.has("ArrowRight")) x += 1;
    if (keys.has("KeyW") || keys.has("ArrowUp")) z -= 1;
    if (keys.has("KeyS") || keys.has("ArrowDown")) z += 1;
    const pads = navigator.getGamepads?.();
    if (pads) {
      for (const pad of pads) {
        if (!pad) continue;
        const ax = pad.axes[0] ?? 0;
        const ay = pad.axes[1] ?? 0;
        if (Math.abs(ax) > 0.18) x += ax;
        if (Math.abs(ay) > 0.18) z += ay;
        if (pad.buttons[14]?.pressed) x -= 1;
        if (pad.buttons[15]?.pressed) x += 1;
        if (pad.buttons[12]?.pressed) z -= 1;
        if (pad.buttons[13]?.pressed) z += 1;
        const jumpNow = Boolean(pad.buttons[0]?.pressed);
        const dashNow = Boolean(pad.buttons[1]?.pressed || pad.buttons[5]?.pressed);
        if (jumpNow && !lastGamepadJump) triggerJumpInput();
        if (dashNow && !lastGamepadDash) triggerDashInput();
        lastGamepadJump = jumpNow;
        lastGamepadDash = dashNow;
        break;
      }
    }
    moveAxes.x = THREE6.MathUtils.clamp(x, -1, 1);
    moveAxes.z = THREE6.MathUtils.clamp(z, -1, 1);
    return moveAxes;
  }
  function resetRun() {
    kitchen.reset();
    chefHand.reset();
    effects.reset();
    clearTouchInput();
    eggBody.setTranslation({ x: 0, y: EGG_RADIUS + 0.04, z: 0 }, true);
    eggBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
    eggPivot.visible = true;
    eggPivot.position.set(0, EGG_RADIUS + 0.04, 0);
    eggPivot.scale.set(1, 1, 1);
    eggRollQuat.setFromEuler(titleEuler.set(-0.32, 0, 0.22));
    eggSpinGroup.quaternion.copy(eggRollQuat);
    eggSpinGroup.position.y = computeEggSupportHeight(eggRollQuat) - EGG_RADIUS;
    score = 0;
    distanceMeters = 0;
    dodgeBonus = 0;
    combo = 0;
    maxCombo = 0;
    comboTimer = 0;
    dangerIntensity = 0;
    deathCause = null;
    elapsed = 0;
    grounded = true;
    wasGrounded = true;
    coyoteTimer = 0;
    jumpBufferTimer = 0;
    dashTimer = 0;
    invincibleTimer = 0;
    dashCooldownTimer = 0;
    camLookX = 0;
    camRoll = 0;
    cameraShake = 0;
    fovKick = 0;
    slowMoTimer = 0;
    slowMoFactor = 1;
    crackDelayTimer = 0;
    crackElapsed = 0;
    crackPos = { x: 0, y: 0, z: 0 };
    crackTiltDir = 1;
    pendingGameOver = false;
    isNewRecord = false;
    lastRecordedEntryId = null;
    lastRankIndex = -1;
    inCover = false;
    camera.position.set(0, 2.35, 4.45);
    camera.lookAt(0, 0.65, -8.5);
  }
  function startGame() {
    resetRun();
    screen = "playing";
    ui.setScreen("playing");
    audio.playBgm("bgm", { loop: true, volume: 0.42, fadeMs: 350 });
  }
  function handleCaught(cause = "hand") {
    if (pendingGameOver || screen !== "playing") return;
    pendingGameOver = true;
    clearTouchInput();
    deathCause = cause;
    crackElapsed = 0;
    crackDelayTimer = 2.22;
    cameraShake = 0.72;
    fovKick = 7.5;
    slowMoTimer = 0;
    slowMoFactor = 1;
    const p = eggBody.translation();
    crackPos = { x: p.x, y: p.y, z: p.z };
    crackTiltDir = p.x >= 0 ? -1 : 1;
    eggPivot.visible = false;
    effects.triggerEggCrack(p.x, p.y, p.z, cause);
    ui.triggerCrackFx(cause);
    audio.playSfx("crack", { volume: 1, rate: 0.88 });
    audio.playSfx("slam", { volume: 0.84, rate: 0.56 });
    if (cause === "knife") {
      audio.playSfx("knife", { volume: 0.82, rate: 0.68 });
    } else if (cause === "steam") {
      audio.playSfx("steam", { volume: 0.76, rate: 0.62 });
    } else if (cause === "fire") {
      audio.playSfx("fireBurst", { volume: 0.92, rate: 0.78 });
    } else if (cause === "pan") {
      audio.playSfx("panClatter", { volume: 0.95, rate: 0.84 });
    }
    audio.stopBgm(900);
    navigator.vibrate?.([60, 28, 110]);
    const finalScore = Math.floor(score);
    const finalDist = Math.floor(distanceMeters);
    const record = recordRankingScore(ranking, playerName, finalScore, finalDist);
    ranking = record.entries;
    lastRecordedEntryId = record.rankIndex >= 0 ? record.recordedEntry.id : null;
    lastRankIndex = record.rankIndex;
    isNewRecord = finalScore > highScore;
    if (isNewRecord) {
      highScore = finalScore;
      void saveState("high_score", highScore);
      ui.updateTitleBest(highScore);
    }
  }
  const gameState = {
    screen: "title",
    score: 0,
    highScore,
    playerName,
    ranking,
    distanceMeters: 0,
    dodgeBonus: 0,
    combo: 0,
    maxCombo: 0,
    dangerIntensity: 0,
    deathCause: null,
    lives: 1,
    elapsed: 0,
    dashCooldownRatio: 1,
    player: {
      x: 0,
      y: EGG_RADIUS,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      grounded: true,
      dashing: false,
      invincible: false,
      inCover: false
    },
    chef: {
      state: "stalking",
      slamStyle: "normal",
      side: 1,
      telegraphDuration: 0.54,
      lungeDuration: 0.115,
      speedLevel: 1,
      x: 0,
      y: 2.6,
      z: 4.5,
      distanceBehind: 4.5,
      dualHandsActive: false,
      activeHands: 1
    }
  };
  const round2 = (v) => Math.round(v * 100) / 100;
  const round3 = (v) => Math.round(v * 1e3) / 1e3;
  const chefCallbacks = {
    onWarning: (style, isDoubleSlam) => {
      const levelPitch = Math.min(0.24, Math.max(0, chefHand.speedLevel - 1) * 0.028);
      const baseRate = style === "quick" ? 1.18 : style === "heavy" ? 0.84 : style === "feint" ? 1.08 : 1;
      audio.playSfx("warning", { volume: isDoubleSlam ? 0.82 : 0.65, rate: baseRate + levelPitch, jitter: 0.04 });
    },
    onDualHandsActivate: () => {
      ui.showToast("\u26A0 \u30B7\u30A7\u30D5\u304C\u4E21\u624B\u3067\u8972\u3063\u3066\u304F\u308B\uFF01", 1, true);
      audio.playSfx("warning", { volume: 0.88, rate: 0.82 });
      cameraShake = Math.max(cameraShake, 0.24);
      navigator.vibrate?.([20, 35, 25]);
    },
    onSlam: (intensity, style) => {
      cameraShake = Math.max(cameraShake, 0.34 * intensity);
      const rate = style === "quick" ? 1.16 : style === "heavy" ? 0.82 : 1;
      audio.playSfx("slam", { volume: Math.min(1, 0.85 * intensity), rate, jitter: 0.04 });
      navigator.vibrate?.(style === "heavy" ? 32 : 22);
    },
    onCoverBlock: () => {
      triggerEvadeFeedback("\u7269\u9670\u3067\u56DE\u907F\uFF01", 80, true);
    },
    onJustDodge: () => {
      triggerEvadeFeedback("\u30B8\u30E3\u30B9\u30C8\u56DE\u907F\uFF01", 100, true);
    },
    onNearMiss: () => {
      triggerEvadeFeedback("\u30AE\u30EA\u30AE\u30EA\u56DE\u907F\uFF01", 50, false);
    },
    onCatch: () => {
      handleCaught("hand");
    }
  };
  const hazardCallbacks = {
    onKnifeLaunch: () => {
      audio.playSfx("knife", { volume: 0.72, jitter: 0.08 });
    },
    onKnifeHit: () => {
      handleCaught("knife");
    },
    onKnifeDodge: (justDodge) => {
      triggerEvadeFeedback(justDodge ? "\u5203\u3092\u3059\u308A\u629C\u3051\uFF01" : "\u5203\u3092\u7D19\u4E00\u91CD\uFF01", justDodge ? 90 : 70, justDodge);
    },
    onSteamErupt: () => {
      audio.playSfx("steam", { volume: 0.58, jitter: 0.08 });
    },
    onSteamHit: () => {
      handleCaught("steam");
    },
    onSteamDodge: (justDodge) => {
      triggerEvadeFeedback(justDodge ? "\u84B8\u6C17\u7A81\u7834\uFF01" : "\u84B8\u6C17\u30B9\u30EC\u30B9\u30EC\uFF01", justDodge ? 80 : 60, justDodge);
    },
    onFireErupt: () => {
      audio.playSfx("fireBurst", { volume: 0.72, jitter: 0.08 });
    },
    onFireHit: () => {
      handleCaught("fire");
    },
    onFireDodge: (justDodge) => {
      triggerEvadeFeedback(justDodge ? "\u708E\u3092\u7A81\u7834\uFF01" : "\u708E\u30B9\u30EC\u30B9\u30EC\uFF01", justDodge ? 90 : 65, justDodge);
    },
    onPanWarn: () => {
      audio.playSfx("panClatter", { volume: 0.42, rate: 1.28, jitter: 0.06 });
    },
    onPanBounce: () => {
      audio.playSfx("panClatter", { volume: 0.78, rate: 0.96, jitter: 0.08 });
      cameraShake = Math.max(cameraShake, 0.16);
    },
    onPanHit: () => {
      handleCaught("pan");
    },
    onPanDodge: (justDodge) => {
      triggerEvadeFeedback(justDodge ? "\u30D5\u30E9\u30A4\u30D1\u30F3\u56DE\u907F\uFF01" : "\u30D5\u30E9\u30A4\u30D1\u30F3\u7D19\u4E00\u91CD\uFF01", justDodge ? 95 : 75, justDodge);
    }
  };
  const hudData = {
    score: 0,
    distanceMeters: 0,
    highScore: 0,
    speedLevel: 1,
    dashRatio: 1,
    dashCooldownRemaining: 0,
    invincible: false,
    dashing: false,
    warningText: null,
    dangerIntensity: 0,
    time: 0
  };
  let latestWarningText = null;
  function syncSnapshot() {
    const p = eggBody.translation();
    const v = eggBody.linvel();
    gameState.screen = screen;
    gameState.score = Math.floor(score);
    gameState.highScore = Math.floor(highScore);
    gameState.playerName = playerName;
    gameState.ranking = ranking;
    gameState.distanceMeters = Math.floor(distanceMeters);
    gameState.dodgeBonus = dodgeBonus;
    gameState.combo = combo;
    gameState.maxCombo = maxCombo;
    gameState.dangerIntensity = round2(dangerIntensity);
    gameState.deathCause = deathCause;
    gameState.lives = screen === "gameover" || pendingGameOver ? 0 : 1;
    gameState.elapsed = round2(elapsed);
    gameState.dashCooldownRatio = 1 - Math.max(0, dashCooldownTimer / DASH_COOLDOWN);
    gameState.player.x = round2(p.x);
    gameState.player.y = round2(p.y);
    gameState.player.z = round2(p.z);
    gameState.player.vx = round2(v.x);
    gameState.player.vy = round2(v.y);
    gameState.player.vz = round2(v.z);
    gameState.player.grounded = grounded;
    gameState.player.dashing = dashTimer > 0;
    gameState.player.invincible = invincibleTimer > 0;
    gameState.player.inCover = inCover;
    gameState.chef.state = chefHand.state;
    gameState.chef.slamStyle = chefHand.slamStyle;
    gameState.chef.side = chefHand.side;
    gameState.chef.telegraphDuration = round3(chefHand.currentTelegraphDuration);
    gameState.chef.lungeDuration = round3(chefHand.currentLungeDuration);
    gameState.chef.speedLevel = chefHand.speedLevel;
    gameState.chef.x = round2(chefHand.root.position.x);
    gameState.chef.y = round2(chefHand.root.position.y);
    gameState.chef.z = round2(chefHand.root.position.z);
    gameState.chef.distanceBehind = round2(chefHand.distanceBehind);
    gameState.chef.dualHandsActive = chefHand.dualHandsActive;
    gameState.chef.activeHands = chefHand.activeHandsCount;
  }
  function stepSimulation(dt, allowSlowMo = true) {
    let simDt = dt;
    if (allowSlowMo && screen === "playing" && !pendingGameOver && slowMoTimer > 0) {
      slowMoTimer = Math.max(0, slowMoTimer - dt);
      simDt = dt * slowMoFactor;
      if (slowMoTimer <= 0) {
        slowMoFactor = 1;
      }
    }
    totalTime += simDt;
    if (screen === "title") {
      eggPivot.visible = true;
      const bounce = Math.abs(Math.sin(totalTime * 3.4)) * 0.07;
      eggPivot.position.set(0, EGG_RADIUS + bounce, 0.35);
      titleEuler.set(Math.sin(totalTime * 2.6) * 0.16, Math.PI + Math.sin(totalTime * 2.1) * 0.28, Math.sin(totalTime * 4.6) * 0.24);
      eggSpinGroup.quaternion.setFromEuler(titleEuler);
      const titleSupportH = computeEggSupportHeight(eggSpinGroup.quaternion);
      eggSpinGroup.position.y = titleSupportH - EGG_RADIUS;
      chefHand.updateIdle(totalTime);
      kitchen.update(0, 0, totalTime, 1);
      effects.updatePlayerAura(
        simDt,
        totalTime,
        0,
        EGG_RADIUS + bounce,
        0.35,
        0,
        false,
        true,
        eggSpinGroup.quaternion,
        EGG_RADIUS + bounce + eggSpinGroup.position.y
      );
      effects.update(simDt, totalTime, 0);
      camera.position.set(Math.sin(totalTime * 0.45) * 0.45, 2.45, 4.75);
      camera.lookAt(0, 0.82, -8);
      keyLight.position.set(3.5, 9.5, 4.5);
      keyLight.target.position.set(0, 0, -4);
      syncSnapshot();
      return;
    }
    if (screen === "gameover") {
      effects.update(simDt, totalTime, crackPos.z);
      kitchen.update(crackPos.x, crackPos.z, totalTime, chefHand.speedLevel);
      ui.updateGameOverReveal(dt);
      const driftX = Math.sin(totalTime * 0.65) * 0.18;
      camera.position.x = THREE6.MathUtils.lerp(camera.position.x, crackPos.x * 0.78 + crackTiltDir * 0.55 + driftX, Math.min(1, dt * 3));
      camera.position.y = THREE6.MathUtils.lerp(camera.position.y, 2.25, Math.min(1, dt * 3));
      camera.position.z = THREE6.MathUtils.lerp(camera.position.z, crackPos.z + 3.65, Math.min(1, dt * 3));
      camera.lookAt(crackPos.x, 0.22, crackPos.z - 0.15);
      camera.rotateZ(crackTiltDir * 0.035);
      syncSnapshot();
      return;
    }
    if (pendingGameOver) {
      crackElapsed += dt;
      crackDelayTimer -= dt;
      let vfxScale = 1;
      if (allowSlowMo) {
        if (crackElapsed < 0.12) {
          vfxScale = 0.025;
        } else if (crackElapsed < 1.48) {
          const k = (crackElapsed - 0.12) / 1.36;
          vfxScale = THREE6.MathUtils.lerp(0.15, 0.24, k);
        } else {
          const k = Math.min(1, (crackElapsed - 1.48) / 0.74);
          vfxScale = THREE6.MathUtils.lerp(0.24, 0.78, k * k);
        }
      }
      const slowDt = dt * vfxScale;
      effects.update(slowDt, totalTime, crackPos.z);
      kitchen.update(crackPos.x, crackPos.z, totalTime, chefHand.speedLevel);
      ui.updateCrackFx(dt);
      cameraShake = Math.max(0, cameraShake - dt * 2.8);
      fovKick = Math.max(0, fovKick - dt * 16);
      const shakeX2 = (Math.random() - 0.5) * cameraShake;
      const shakeY2 = (Math.random() - 0.5) * cameraShake;
      const orbitProgress = Math.min(1, crackElapsed / 2.1);
      const orbitEase = 1 - Math.pow(1 - orbitProgress, 2);
      const orbitAngle = crackTiltDir * (0.16 + orbitEase * 0.42);
      const camDist = THREE6.MathUtils.lerp(3.25, 2.72, orbitEase);
      const targetCamX2 = crackPos.x + Math.sin(orbitAngle) * camDist;
      const targetCamY2 = THREE6.MathUtils.lerp(2.05, 1.72, orbitEase);
      const targetCamZ2 = crackPos.z + Math.cos(orbitAngle) * camDist;
      const camLerp = Math.min(1, dt * 4.4);
      camera.position.x = THREE6.MathUtils.lerp(camera.position.x, targetCamX2, camLerp) + shakeX2;
      camera.position.y = THREE6.MathUtils.lerp(camera.position.y, targetCamY2, camLerp) + shakeY2;
      camera.position.z = THREE6.MathUtils.lerp(camera.position.z, targetCamZ2, camLerp);
      camera.lookAt(crackPos.x, 0.34, crackPos.z - 0.08);
      const tiltRamp = Math.min(1, crackElapsed / 0.14);
      const tiltEase = Math.max(0.32, 1 - Math.max(0, crackElapsed - 1.35) * 0.65);
      camera.rotateZ(crackTiltDir * 0.085 * tiltRamp * tiltEase);
      const targetFov2 = 43 + fovKick;
      if (Math.abs(camera.fov - targetFov2) > 0.05) {
        camera.fov = THREE6.MathUtils.lerp(camera.fov, targetFov2, Math.min(1, dt * 8));
        camera.updateProjectionMatrix();
      }
      if (crackDelayTimer <= 0) {
        pendingGameOver = false;
        screen = "gameover";
        clearTouchInput();
        ui.showGameOver(
          score,
          distanceMeters,
          dodgeBonus,
          highScore,
          isNewRecord,
          deathCause,
          ranking,
          lastRecordedEntryId,
          lastRankIndex
        );
      }
      syncSnapshot();
      return;
    }
    elapsed += simDt;
    if (dashCooldownTimer > 0) dashCooldownTimer = Math.max(0, dashCooldownTimer - simDt);
    if (invincibleTimer > 0) invincibleTimer = Math.max(0, invincibleTimer - simDt);
    if (jumpBufferTimer > 0) jumpBufferTimer = Math.max(0, jumpBufferTimer - simDt);
    if (comboTimer > 0) {
      comboTimer -= simDt;
      if (comboTimer <= 0) combo = 0;
    }
    const pos = eggBody.translation();
    const vel = eggBody.linvel();
    grounded = pos.y <= EGG_RADIUS + 0.06 || Math.abs(vel.y) < 0.25 && pos.y < 0.72;
    if (grounded) {
      coyoteTimer = 0.15;
      if (!wasGrounded && vel.y <= 0.1) {
        audio.playSfx("land", { volume: 0.48, jitter: 0.1 });
      }
    } else {
      coyoteTimer = Math.max(0, coyoteTimer - simDt);
    }
    wasGrounded = grounded;
    const baseForwardSpeed = computeBaseForwardSpeed();
    const lateralSpeed = 8.6;
    const move = readMovementAxes();
    let targetVx = move.x * lateralSpeed;
    let targetVz = -(baseForwardSpeed - move.z * 2.8);
    const isDashing = dashTimer > 0;
    const isInvincible = invincibleTimer > 0;
    if (dashTimer > 0) {
      dashTimer = Math.max(0, dashTimer - simDt);
      const dashRatioLeft = dashTimer / DASH_DURATION;
      const dashSpeed = baseForwardSpeed + 10.5 + dashRatioLeft * 5.2;
      targetVx = dashDirX * dashSpeed;
      targetVz = dashDirZ * dashSpeed;
      dashPuffAccum += simDt;
      if (dashPuffAccum >= 0.028) {
        dashPuffAccum = 0;
        effects.spawnDashPuff(pos.x, pos.y - EGG_RADIUS, pos.z);
      }
      afterimageAccum += simDt;
      if (afterimageAccum >= 0.045) {
        afterimageAccum = 0;
        effects.spawnDashAfterimage(
          pos.x,
          pos.y + eggSpinGroup.position.y,
          pos.z,
          eggSpinGroup.quaternion
        );
      }
    }
    const accel = isDashing ? 28 : grounded ? 20 : 12.5;
    const nextVx = THREE6.MathUtils.lerp(vel.x, targetVx, Math.min(1, simDt * accel));
    const nextVz = THREE6.MathUtils.lerp(vel.z, targetVz, Math.min(1, simDt * accel));
    let nextVy = vel.y;
    if (jumpBufferTimer > 0 && coyoteTimer > 0) {
      nextVy = 10.4;
      jumpBufferTimer = 0;
      coyoteTimer = 0;
      grounded = false;
      audio.playSfx("jump", { volume: 0.72, jitter: 0.1 });
      navigator.vibrate?.(10);
    }
    rapierVec.x = nextVx;
    rapierVec.y = nextVy;
    rapierVec.z = nextVz;
    eggBody.setLinvel(rapierVec, true);
    rapierWorld.step();
    const newPos = eggBody.translation();
    const clampedX = THREE6.MathUtils.clamp(newPos.x, -(COUNTER_HALF_WIDTH - 0.36), COUNTER_HALF_WIDTH - 0.36);
    if (clampedX !== newPos.x || newPos.y < EGG_RADIUS) {
      rapierVec.x = clampedX;
      rapierVec.y = newPos.y < EGG_RADIUS ? EGG_RADIUS : newPos.y;
      rapierVec.z = newPos.z;
      eggBody.setTranslation(rapierVec, true);
    }
    const p = eggBody.translation();
    const v = eggBody.linvel();
    if (v.z > -2.2 && !isDashing) {
      chefHand.pullCloser(simDt * 1.35);
    }
    const newDist = Math.max(distanceMeters, -p.z);
    distanceMeters = newDist;
    score = distanceMeters * 10 + dodgeBonus;
    const coverZone = kitchen.getCoverZoneAt(p.x, p.y, p.z);
    inCover = coverZone !== null;
    chefHand.update(
      simDt,
      elapsed,
      distanceMeters,
      score,
      p.x,
      p.y,
      p.z,
      v.z,
      coverZone,
      isInvincible,
      chefCallbacks
    );
    const hazardStatus = kitchen.updateHazards(
      simDt,
      totalTime,
      p.x,
      p.y,
      p.z,
      isInvincible,
      !pendingGameOver,
      hazardCallbacks
    );
    const rawDanger = Math.max(chefHand.dangerLevel, hazardStatus.hazardDanger);
    dangerIntensity = THREE6.MathUtils.lerp(dangerIntensity, rawDanger, Math.min(1, dt * 8));
    const trembleAmp = dangerIntensity > 0.45 && !isInvincible ? (dangerIntensity - 0.45) * 0.055 : 0;
    const jitterX = trembleAmp > 0 ? (Math.random() - 0.5) * trembleAmp : 0;
    const jitterZ = trembleAmp > 0 ? (Math.random() - 0.5) * trembleAmp : 0;
    eggPivot.position.set(p.x + jitterX, p.y, p.z + jitterZ);
    const horizSpeed = Math.hypot(v.x, v.z);
    wobbleTime += simDt * (horizSpeed * 1.4 + 2);
    if (horizSpeed > 0.05) {
      rollAxis.set(v.z / horizSpeed, 0, -v.x / horizSpeed);
      const currentSupportH = computeEggSupportHeight(eggRollQuat);
      const rollFactor = isDashing ? 1.42 : grounded ? 1.12 : 0.75;
      const dTheta = horizSpeed * simDt / currentSupportH * rollFactor;
      rollDeltaQuat.setFromAxisAngle(rollAxis, dTheta);
      eggRollQuat.premultiply(rollDeltaQuat);
      const wobbleYaw = (Math.sin(wobbleTime * 1.35) * 0.45 + v.x * 0.06) * simDt;
      rollAxis.set(0, 1, 0);
      rollDeltaQuat.setFromAxisAngle(rollAxis, wobbleYaw);
      eggRollQuat.premultiply(rollDeltaQuat);
      eggRollQuat.normalize();
    }
    eggSpinGroup.quaternion.copy(eggRollQuat);
    const supportH = computeEggSupportHeight(eggRollQuat);
    eggSpinGroup.position.y = supportH - EGG_RADIUS;
    const stretchY = isDashing ? 0.84 : !grounded ? 1.12 : 1;
    const stretchXZ = 1 / Math.sqrt(stretchY);
    eggTargetScale.set(stretchXZ, stretchY, stretchXZ);
    eggPivot.scale.lerp(eggTargetScale, Math.min(1, dt * 18));
    kitchen.update(p.x, p.z, totalTime, chefHand.speedLevel);
    effects.updatePlayerAura(
      simDt,
      totalTime,
      p.x,
      p.y,
      p.z,
      dangerIntensity,
      isInvincible,
      eggPivot.visible,
      eggSpinGroup.quaternion,
      p.y + eggSpinGroup.position.y
    );
    effects.update(simDt, totalTime, p.z);
    cameraShake = Math.max(0, cameraShake - dt * 1.65);
    fovKick = Math.max(0, fovKick - dt * 18);
    const shakeX = (Math.random() - 0.5) * cameraShake;
    const shakeY = (Math.random() - 0.5) * cameraShake;
    const portraitZBoost = camera.aspect < 0.85 ? (0.85 - camera.aspect) * 2.4 : 0;
    const targetCamX = p.x * 0.78;
    const targetCamY = 2.35 + (p.y - EGG_RADIUS) * 0.42 + portraitZBoost * 0.35;
    const targetCamZ = p.z + 4.45 + portraitZBoost + (isDashing ? 0.35 : 0);
    camera.position.x = THREE6.MathUtils.lerp(camera.position.x, targetCamX, Math.min(1, dt * 9.5)) + shakeX;
    camera.position.y = THREE6.MathUtils.lerp(camera.position.y, targetCamY, Math.min(1, dt * 7.5)) + shakeY;
    camera.position.z = THREE6.MathUtils.lerp(camera.position.z, targetCamZ, Math.min(1, dt * 12));
    camLookX = THREE6.MathUtils.lerp(camLookX, p.x * 0.72, Math.min(1, dt * 10.5));
    const lookY = 0.62 + (p.y - EGG_RADIUS) * 0.28;
    camera.lookAt(camLookX, lookY, p.z - 8.5);
    camRoll = THREE6.MathUtils.lerp(camRoll, -v.x * 55e-4, Math.min(1, dt * 7.5));
    camera.rotateZ(camRoll);
    const aspectBoost = camera.aspect < 1.25 ? (1.25 - camera.aspect) * 14 : 0;
    const targetFov = (isDashing ? 66 : 58 + Math.min(4.5, elapsed * 0.045)) + aspectBoost + fovKick;
    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov = THREE6.MathUtils.lerp(camera.fov, targetFov, Math.min(1, dt * 11));
      camera.updateProjectionMatrix();
    }
    keyLight.position.set(p.x + 3.5, 9.5, p.z + 4.5);
    keyLight.target.position.set(p.x, 0, p.z - 4);
    keyLight.target.updateMatrixWorld();
    latestWarningText = chefHand.isDoubleSlamTelegraph ? "\u26A0 \u4E21\u624B\u306E\u631F\u307F\u6483\u3061\u304C\u6765\u308B\uFF01" : chefHand.state === "telegraph" ? "\u26A0 \u30B7\u30A7\u30D5\u306E\u624B\u304C\u8FEB\u308B\uFF01" : hazardStatus.knifeApproaching ? "\u26A0 \u5305\u4E01\u304C\u8EE2\u304C\u3063\u3066\u304F\u308B\uFF01" : hazardStatus.panApproaching ? "\u26A0 \u30D5\u30E9\u30A4\u30D1\u30F3\u304C\u8EE2\u304C\u308A\u843D\u3061\u308B\uFF01" : hazardStatus.fireApproaching ? "\u26A0 \u30B3\u30F3\u30ED\u306E\u708E\u304C\u5674\u304D\u51FA\u3059\uFF01" : null;
    syncSnapshot();
  }
  function flushHud(dt) {
    if (screen !== "playing" || pendingGameOver) return;
    hudData.score = score;
    hudData.distanceMeters = distanceMeters;
    hudData.highScore = Math.max(highScore, score);
    hudData.speedLevel = chefHand.speedLevel;
    hudData.dashRatio = 1 - dashCooldownTimer / DASH_COOLDOWN;
    hudData.dashCooldownRemaining = dashCooldownTimer;
    hudData.invincible = invincibleTimer > 0;
    hudData.dashing = dashTimer > 0;
    hudData.warningText = latestWarningText;
    hudData.dangerIntensity = dangerIntensity;
    hudData.time = totalTime;
    ui.updateHud(hudData, dt);
  }
  const handle = {
    state: gameState,
    sim(seconds) {
      const steps = Math.max(1, Math.round(seconds / FIXED_DT));
      for (let i = 0; i < steps; i++) {
        stepSimulation(FIXED_DT, false);
      }
      flushHud(seconds);
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
    },
    startGame() {
      startGame();
    },
    triggerCatch(cause) {
      handleCaught(cause ?? "hand");
    },
    debugSetProgress(targetDist, targetScore) {
      distanceMeters = Math.max(0, targetDist);
      if (targetScore !== void 0) {
        dodgeBonus = Math.max(0, targetScore - distanceMeters * 10);
        score = distanceMeters * 10 + dodgeBonus;
      } else {
        score = distanceMeters * 10 + dodgeBonus;
      }
      syncSnapshot();
      flushHud(FIXED_DT);
    },
    getPerfInfo() {
      return {
        calls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        geometries: renderer.info.memory.geometries,
        textures: renderer.info.memory.textures,
        programs: renderer.info.programs?.length ?? 0,
        pixelRatio: renderer.getPixelRatio()
      };
    },
    getDensityStats() {
      return kitchen.getDensityStats();
    }
  };
  window.game = handle;
  const onResize = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (w <= 0 || h <= 0) return;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_DPR));
    renderer.setSize(w, h, false);
  };
  window.addEventListener("resize", onResize);
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    paused = true;
  });
  canvas.addEventListener("webglcontextrestored", () => {
    paused = false;
  });
  await warmupShaders({
    renderer,
    scene,
    camera,
    textures: assets.allTextures
  });
  ui.setReady(highScore);
  ui.setScreen("title");
  syncSnapshot();
  const timer = new THREE6.Timer();
  function animate(now) {
    requestAnimationFrame(animate);
    timer.update(now);
    const dt = Math.min(timer.getDelta(), 0.05);
    if (!paused) {
      accumulator += dt;
      let stepped = false;
      while (accumulator >= FIXED_DT) {
        stepSimulation(FIXED_DT, true);
        accumulator -= FIXED_DT;
        stepped = true;
      }
      if (stepped) {
        flushHud(dt);
      }
    }
    renderer.render(scene, camera);
  }
  requestAnimationFrame(animate);
}
main().catch((err) => {
  console.error("Failed to initialize game:", err);
});
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsiLi4vc3JjL21haW4udHMiLCAiLi4vLi4vb3B0L3BpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybS50cyIsICIuLi8uLi9vcHQvcGlsbG93Zm9ydC93ZWIta2l0L2F1ZGlvLnRzIiwgIi4uL3NyYy9hc3NldHMudHMiLCAiLi4vc3JjL2tpdGNoZW5Xb3JsZC50cyIsICIuLi9zcmMvY2hlZkhhbmQudHMiLCAiLi4vc3JjL2VnZ0VmZmVjdHMudHMiLCAiLi4vc3JjL2JydXNoU2NvcmUudHMiLCAiLi4vc3JjL3JhbmtpbmcudHMiLCAiLi4vc3JjL3VpLnRzIiwgIi4uL3NyYy9zaGFkZXJXYXJtdXAudHMiXSwKICAic291cmNlc0NvbnRlbnQiOiBbImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcbmltcG9ydCBSQVBJRVIgZnJvbSAnQGRpbWZvcmdlL3JhcGllcjNkLWNvbXBhdCc7XG5pbXBvcnQgeyBjcmVhdGVBdWRpbyB9IGZyb20gJ0BwaWxsb3dmb3J0L3dlYi1raXQvYXVkaW8nO1xuaW1wb3J0IHsgbG9hZFN0YXRlLCBzYXZlU3RhdGUgfSBmcm9tICdAcGlsbG93Zm9ydC93ZWIta2l0L3BsYXRmb3JtJztcbmltcG9ydCB7IGxvYWRBbGxBc3NldHMgfSBmcm9tICcuL2Fzc2V0cy5qcyc7XG5pbXBvcnQgeyBLaXRjaGVuV29ybGQsIENPVU5URVJfSEFMRl9XSURUSCB9IGZyb20gJy4va2l0Y2hlbldvcmxkLmpzJztcbmltcG9ydCB7IENoZWZIYW5kQ29udHJvbGxlciB9IGZyb20gJy4vY2hlZkhhbmQuanMnO1xuaW1wb3J0IHsgRWdnRWZmZWN0cyB9IGZyb20gJy4vZWdnRWZmZWN0cy5qcyc7XG5pbXBvcnQgeyBHYW1lVUkgfSBmcm9tICcuL3VpLmpzJztcbmltcG9ydCB7IHdhcm11cFNoYWRlcnMgfSBmcm9tICcuL3NoYWRlcldhcm11cC5qcyc7XG5pbXBvcnQge1xuICBsb2FkUmFua2luZ0RhdGEsXG4gIHJlY29yZFJhbmtpbmdTY29yZSxcbiAgc2FuaXRpemVQbGF5ZXJOYW1lLFxuICBzYXZlUGxheWVyTmFtZSxcbiAgdXBkYXRlUmFua2luZ0VudHJ5TmFtZSxcbn0gZnJvbSAnLi9yYW5raW5nLmpzJztcbmltcG9ydCB0eXBlIHsgRGVhdGhDYXVzZSwgR2FtZUhhbmRsZSwgR2FtZVNjcmVlbiwgR2FtZVN0YXRlLCBSYW5raW5nRW50cnkgfSBmcm9tICcuL3R5cGVzLmpzJztcblxuY29uc3QgRklYRURfRFQgPSAxIC8gNjA7XG5jb25zdCBFR0dfUkFESVVTID0gMC4zMTtcbmNvbnN0IERBU0hfRFVSQVRJT04gPSAwLjMwO1xuY29uc3QgREFTSF9JRlJBTUVfRFVSQVRJT04gPSAwLjQwO1xuY29uc3QgREFTSF9DT09MRE9XTiA9IDEuNjU7XG5cbmFzeW5jIGZ1bmN0aW9uIG1haW4oKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IGNhbnZhcyA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnYW1lLWNhbnZhcycpIGFzIEhUTUxDYW52YXNFbGVtZW50O1xuXG4gIC8vIFJlbmRlcmVyIHNldHVwIChjYXAgRFBSIGF0IDEuMjUgZGVza3RvcCAvIDEuMCBtb2JpbGUgZm9yIGNyaXNwLCBjb25zaXN0ZW50bHkgc21vb3RoIDYwZnBzKVxuICBjb25zdCBpc0NvYXJzZVBvaW50ZXIgPSB3aW5kb3cubWF0Y2hNZWRpYSgnKHBvaW50ZXI6IGNvYXJzZSknKS5tYXRjaGVzO1xuICBjb25zdCBNQVhfRFBSID0gaXNDb2Fyc2VQb2ludGVyID8gMS4wIDogMS4yNTtcbiAgY29uc3QgcmVuZGVyZXIgPSBuZXcgVEhSRUUuV2ViR0xSZW5kZXJlcih7IGNhbnZhcywgYW50aWFsaWFzOiB0cnVlLCBwb3dlclByZWZlcmVuY2U6ICdoaWdoLXBlcmZvcm1hbmNlJyB9KTtcbiAgcmVuZGVyZXIuc2V0UGl4ZWxSYXRpbyhNYXRoLm1pbih3aW5kb3cuZGV2aWNlUGl4ZWxSYXRpbyB8fCAxLCBNQVhfRFBSKSk7XG4gIHJlbmRlcmVyLnNldFNpemUod2luZG93LmlubmVyV2lkdGgsIHdpbmRvdy5pbm5lckhlaWdodCwgZmFsc2UpO1xuICByZW5kZXJlci5vdXRwdXRDb2xvclNwYWNlID0gVEhSRUUuU1JHQkNvbG9yU3BhY2U7XG4gIHJlbmRlcmVyLnRvbmVNYXBwaW5nID0gVEhSRUUuQUNFU0ZpbG1pY1RvbmVNYXBwaW5nO1xuICByZW5kZXJlci50b25lTWFwcGluZ0V4cG9zdXJlID0gMS4xNTtcbiAgcmVuZGVyZXIuc2hhZG93TWFwLmVuYWJsZWQgPSB0cnVlO1xuICByZW5kZXJlci5zaGFkb3dNYXAudHlwZSA9IFRIUkVFLlBDRlNoYWRvd01hcDtcblxuICAvLyBTY2VuZSAmIGF0bW9zcGhlcmljIGtpdGNoZW4gZm9nXG4gIGNvbnN0IHNjZW5lID0gbmV3IFRIUkVFLlNjZW5lKCk7XG4gIHNjZW5lLmJhY2tncm91bmQgPSBuZXcgVEhSRUUuQ29sb3IoMHgxNjExMGUpO1xuICBzY2VuZS5mb2cgPSBuZXcgVEhSRUUuRm9nRXhwMigweDFiMTQxMCwgMC4wMTMpO1xuXG4gIC8vIENhbWVyYSAoZmFyPTU1IHRpZ2h0bHkgYm91bmRzIHRoZSBvcGFxdWUga2l0Y2hlbiBiYWNrIHdhbGwgYXQgfjQwbSBmb3IgYmV0dGVyIGZydXN0dW0gY3VsbGluZyAmIGRlcHRoIHByZWNpc2lvbilcbiAgY29uc3QgY2FtZXJhID0gbmV3IFRIUkVFLlBlcnNwZWN0aXZlQ2FtZXJhKDU4LCB3aW5kb3cuaW5uZXJXaWR0aCAvIHdpbmRvdy5pbm5lckhlaWdodCwgMC4xLCA1NSk7XG4gIGNhbWVyYS5wb3NpdGlvbi5zZXQoMCwgMi4zNSwgNC40NSk7XG4gIGNhbWVyYS5sb29rQXQoMCwgMC42NSwgLTgpO1xuXG4gIC8vIExpZ2h0aW5nOiBzaW5nbGUgc2hhZG93LWNhc3Rpbmcga2V5IERpcmVjdGlvbmFsTGlnaHQgKyBIZW1pc3BoZXJlTGlnaHQgZmlsbCAoY29vbCBib3VuY2UgaGFuZGxlZCBieSBoZW1pICsgZW52TWFwKVxuICBjb25zdCBoZW1pTGlnaHQgPSBuZXcgVEhSRUUuSGVtaXNwaGVyZUxpZ2h0KDB4ZmZkZmI4LCAweDRiNWY3NSwgMS43Mik7XG4gIHNjZW5lLmFkZChoZW1pTGlnaHQpO1xuXG4gIGNvbnN0IGtleUxpZ2h0ID0gbmV3IFRIUkVFLkRpcmVjdGlvbmFsTGlnaHQoMHhmZmQ3OWUsIDIuODUpO1xuICBrZXlMaWdodC5wb3NpdGlvbi5zZXQoMy41LCA5LjUsIDQuNSk7XG4gIGtleUxpZ2h0LmNhc3RTaGFkb3cgPSB0cnVlO1xuICAvLyBUaWdodCBmcnVzdHVtIG92ZXIgdGhlIHBsYXlhYmxlIGNvdW50ZXIgZ2l2ZXMgY3Jpc3Agc2hhZG93cyBhdCA1MTJ4NTEyICg0eCBmZXdlciBzaGFkb3cgcGl4ZWxzKVxuICBrZXlMaWdodC5zaGFkb3cubWFwU2l6ZS5zZXQoNTEyLCA1MTIpO1xuICBrZXlMaWdodC5zaGFkb3cuY2FtZXJhLm5lYXIgPSAyO1xuICBrZXlMaWdodC5zaGFkb3cuY2FtZXJhLmZhciA9IDI0O1xuICBrZXlMaWdodC5zaGFkb3cuY2FtZXJhLmxlZnQgPSAtNC44O1xuICBrZXlMaWdodC5zaGFkb3cuY2FtZXJhLnJpZ2h0ID0gNC44O1xuICBrZXlMaWdodC5zaGFkb3cuY2FtZXJhLnRvcCA9IDkuNTtcbiAga2V5TGlnaHQuc2hhZG93LmNhbWVyYS5ib3R0b20gPSAtNS41O1xuICBrZXlMaWdodC5zaGFkb3cuYmlhcyA9IC0wLjAwMDY7XG4gIHNjZW5lLmFkZChrZXlMaWdodCk7XG4gIHNjZW5lLmFkZChrZXlMaWdodC50YXJnZXQpO1xuXG4gIC8vIEF1ZGlvICYgc3RvcmFnZVxuICBjb25zdCBhdWRpbyA9IGNyZWF0ZUF1ZGlvKHsgYmdtVm9sdW1lOiAwLjQyLCBzZnhWb2x1bWU6IDAuNzIsIG11dGVTdG9yYWdlS2V5OiAnZWdnX2VzY2FwZV9tdXRlZCcgfSk7XG4gIGNvbnN0IGF1ZGlvTG9hZFByb21pc2UgPSBhdWRpby5sb2FkKHtcbiAgICBiZ206ICdhc3NldHMvYXVkaW8vYmdtX2NoYXNlLm1wMycsXG4gICAganVtcDogJ2Fzc2V0cy9hdWRpby9zZnhfanVtcC53YXYnLFxuICAgIGxhbmQ6ICdhc3NldHMvYXVkaW8vc2Z4X2xhbmQud2F2JyxcbiAgICBkYXNoOiAnYXNzZXRzL2F1ZGlvL3NmeF9kYXNoLndhdicsXG4gICAgd2FybmluZzogJ2Fzc2V0cy9hdWRpby9zZnhfd2FybmluZy53YXYnLFxuICAgIHNsYW06ICdhc3NldHMvYXVkaW8vc2Z4X3NsYW0ud2F2JyxcbiAgICBjcmFjazogJ2Fzc2V0cy9hdWRpby9zZnhfY3JhY2sud2F2JyxcbiAgICBuZWFyTWlzczogJ2Fzc2V0cy9hdWRpby9zZnhfbmVhcl9taXNzLndhdicsXG4gICAganVzdERvZGdlOiAnYXNzZXRzL2F1ZGlvL3NmeF9qdXN0X2RvZGdlLndhdicsXG4gICAga25pZmU6ICdhc3NldHMvYXVkaW8vc2Z4X2tuaWZlLndhdicsXG4gICAgc3RlYW06ICdhc3NldHMvYXVkaW8vc2Z4X3N0ZWFtLndhdicsXG4gICAgZmlyZUJ1cnN0OiAnYXNzZXRzL2F1ZGlvL3NmeF9maXJlX2J1cnN0LndhdicsXG4gICAgcGFuQ2xhdHRlcjogJ2Fzc2V0cy9hdWRpby9zZnhfcGFuX2NsYXR0ZXIud2F2JyxcbiAgICBjbGljazogJ2Fzc2V0cy9hdWRpby9zZnhfY2xpY2sud2F2JyxcbiAgfSk7XG5cbiAgLy8gTG9hZCBoaWdoIHNjb3JlLCByYW5raW5nL25pY2tuYW1lLCBSYXBpZXIgV0FTTSwgYW5kIDNEIGFzc2V0cyBpbiBwYXJhbGxlbFxuICBjb25zdCBbc2F2ZWRCZXN0LCByYW5raW5nRGF0YSwgLCBhc3NldHNdID0gYXdhaXQgUHJvbWlzZS5hbGwoW1xuICAgIGxvYWRTdGF0ZTxudW1iZXI+KCdoaWdoX3Njb3JlJywgMCksXG4gICAgbG9hZFJhbmtpbmdEYXRhKCksXG4gICAgUkFQSUVSLmluaXQoKSxcbiAgICBsb2FkQWxsQXNzZXRzKHJlbmRlcmVyKSxcbiAgXSk7XG4gIGF3YWl0IGF1ZGlvTG9hZFByb21pc2U7XG5cbiAgc2NlbmUuZW52aXJvbm1lbnQgPSBhc3NldHMuZW52VGV4dHVyZTtcblxuICAvLyBSYXBpZXIgcGh5c2ljcyB3b3JsZFxuICBjb25zdCByYXBpZXJXb3JsZCA9IG5ldyBSQVBJRVIuV29ybGQoeyB4OiAwLCB5OiAtMjYuMCwgejogMCB9KTtcblxuICAvLyBLaXRjaGVuIHdvcmxkLCBDaGVmIEhhbmQsIEVmZmVjdHNcbiAgY29uc3Qga2l0Y2hlbiA9IG5ldyBLaXRjaGVuV29ybGQoc2NlbmUsIHJhcGllcldvcmxkLCBSQVBJRVIsIGFzc2V0cyk7XG4gIGNvbnN0IGNoZWZIYW5kID0gbmV3IENoZWZIYW5kQ29udHJvbGxlcihzY2VuZSwgYXNzZXRzLmNoZWZIYW5kTW9kZWwpO1xuICBjb25zdCBlZmZlY3RzID0gbmV3IEVnZ0VmZmVjdHMoc2NlbmUpO1xuXG4gIC8vIFBsYXllciBFZ2cgdmlzdWFsIHBpdm90ICsgY2VudGVyLWFuY2hvcmVkIHJvbGxpbmcgZ3JvdXAgKyBSYXBpZXIgZHluYW1pYyByaWdpZCBib2R5XG4gIGNvbnN0IGVnZ1Bpdm90ID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIGNvbnN0IGVnZ1NwaW5Hcm91cCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICBjb25zdCBlZ2dNZXNoID0gYXNzZXRzLmVnZ01vZGVsLmNsb25lKCk7XG4gIGNvbnN0IGVnZ0JvdW5kcyA9IG5ldyBUSFJFRS5Cb3gzKCkuc2V0RnJvbU9iamVjdChlZ2dNZXNoKTtcbiAgY29uc3QgZWdnQ2VudGVyWSA9IChlZ2dCb3VuZHMubWluLnkgKyBlZ2dCb3VuZHMubWF4LnkpICogMC41O1xuICBjb25zdCBlZ2dIYWxmTWFqb3IgPSBNYXRoLm1heChFR0dfUkFESVVTLCAoZWdnQm91bmRzLm1heC55IC0gZWdnQm91bmRzLm1pbi55KSAqIDAuNSk7XG4gIGNvbnN0IGVnZ0hhbGZNaW5vciA9IEVHR19SQURJVVM7XG4gIGVnZ01lc2gucG9zaXRpb24ueSA9IC1lZ2dDZW50ZXJZOyAvLyByb3RhdGUgY2xlYW5seSBhcm91bmQgdGhlIGVnZydzIHRydWUgZ2VvbWV0cmljIGNlbnRlclxuICBlZ2dTcGluR3JvdXAuYWRkKGVnZ01lc2gpO1xuICBlZ2dQaXZvdC5hZGQoZWdnU3Bpbkdyb3VwKTtcbiAgc2NlbmUuYWRkKGVnZ1Bpdm90KTtcblxuICBjb25zdCBlZ2dCb2R5RGVzYyA9IFJBUElFUi5SaWdpZEJvZHlEZXNjLmR5bmFtaWMoKVxuICAgIC5zZXRUcmFuc2xhdGlvbigwLCBFR0dfUkFESVVTICsgMC4wNSwgMClcbiAgICAuc2V0TGluZWFyRGFtcGluZygxLjIpXG4gICAgLmxvY2tSb3RhdGlvbnMoKTtcbiAgY29uc3QgZWdnQm9keSA9IHJhcGllcldvcmxkLmNyZWF0ZVJpZ2lkQm9keShlZ2dCb2R5RGVzYyk7XG4gIHJhcGllcldvcmxkLmNyZWF0ZUNvbGxpZGVyKFxuICAgIFJBUElFUi5Db2xsaWRlckRlc2MuYmFsbChFR0dfUkFESVVTKS5zZXRGcmljdGlvbigwLjI1KS5zZXRSZXN0aXR1dGlvbigwLjEpLFxuICAgIGVnZ0JvZHksXG4gICk7XG5cbiAgLy8gU3RhdGUgdmFyaWFibGVzXG4gIGxldCBzY3JlZW46IEdhbWVTY3JlZW4gPSAndGl0bGUnO1xuICBsZXQgcGF1c2VkID0gZmFsc2U7XG4gIGxldCByYW5raW5nOiBSYW5raW5nRW50cnlbXSA9IHJhbmtpbmdEYXRhLnJhbmtpbmc7XG4gIGxldCBwbGF5ZXJOYW1lID0gcmFua2luZ0RhdGEucGxheWVyTmFtZTtcbiAgbGV0IGxhc3RSZWNvcmRlZEVudHJ5SWQ6IHN0cmluZyB8IG51bGwgPSBudWxsO1xuICBsZXQgbGFzdFJhbmtJbmRleCA9IC0xO1xuICBsZXQgaGlnaFNjb3JlID0gTWF0aC5tYXgoXG4gICAgTnVtYmVyLmlzRmluaXRlKHNhdmVkQmVzdCkgPyBzYXZlZEJlc3QgOiAwLFxuICAgIHJhbmtpbmcubGVuZ3RoID4gMCA/IHJhbmtpbmdbMF0uc2NvcmUgOiAwLFxuICApO1xuICBsZXQgc2NvcmUgPSAwO1xuICBsZXQgZGlzdGFuY2VNZXRlcnMgPSAwO1xuICBsZXQgZG9kZ2VCb251cyA9IDA7XG4gIGxldCBjb21ibyA9IDA7XG4gIGxldCBtYXhDb21ibyA9IDA7XG4gIGxldCBjb21ib1RpbWVyID0gMDtcbiAgbGV0IGRhbmdlckludGVuc2l0eSA9IDA7XG4gIGxldCBkZWF0aENhdXNlOiBEZWF0aENhdXNlID0gbnVsbDtcbiAgbGV0IGVsYXBzZWQgPSAwO1xuICBsZXQgdG90YWxUaW1lID0gMDtcbiAgbGV0IGFjY3VtdWxhdG9yID0gMDtcblxuICAvLyBFZ2cgbW92ZW1lbnQsIGdlbnVpbmUgM0Qgcm9sbGluZywgJiBjYW1lcmEgZmVlbCBzdGF0ZVxuICBsZXQgZ3JvdW5kZWQgPSB0cnVlO1xuICBsZXQgd2FzR3JvdW5kZWQgPSB0cnVlO1xuICBsZXQgY295b3RlVGltZXIgPSAwO1xuICBsZXQganVtcEJ1ZmZlclRpbWVyID0gMDtcbiAgbGV0IGRhc2hUaW1lciA9IDA7XG4gIGxldCBpbnZpbmNpYmxlVGltZXIgPSAwO1xuICBsZXQgZGFzaENvb2xkb3duVGltZXIgPSAwO1xuICBsZXQgZGFzaERpclggPSAwO1xuICBsZXQgZGFzaERpclogPSAtMTtcbiAgY29uc3QgZWdnUm9sbFF1YXQgPSBuZXcgVEhSRUUuUXVhdGVybmlvbigpO1xuICBjb25zdCByb2xsQXhpcyA9IG5ldyBUSFJFRS5WZWN0b3IzKCk7XG4gIGNvbnN0IHJvbGxEZWx0YVF1YXQgPSBuZXcgVEhSRUUuUXVhdGVybmlvbigpO1xuICBjb25zdCBlZ2dMb2NhbFVwID0gbmV3IFRIUkVFLlZlY3RvcjMoKTtcbiAgY29uc3QgZWdnVGFyZ2V0U2NhbGUgPSBuZXcgVEhSRUUuVmVjdG9yMygxLCAxLCAxKTtcbiAgY29uc3QgdGl0bGVFdWxlciA9IG5ldyBUSFJFRS5FdWxlcigpO1xuICBsZXQgd29iYmxlVGltZSA9IDA7XG4gIGxldCBjYW1Mb29rWCA9IDA7XG4gIGxldCBjYW1Sb2xsID0gMDtcbiAgbGV0IGNhbWVyYVNoYWtlID0gMDtcbiAgbGV0IGZvdktpY2sgPSAwO1xuICBsZXQgc2xvd01vVGltZXIgPSAwO1xuICBsZXQgc2xvd01vRmFjdG9yID0gMTtcbiAgbGV0IGNyYWNrRGVsYXlUaW1lciA9IDA7XG4gIGxldCBjcmFja0VsYXBzZWQgPSAwO1xuICBsZXQgY3JhY2tQb3MgPSB7IHg6IDAsIHk6IDAsIHo6IDAgfTtcbiAgbGV0IGNyYWNrVGlsdERpciA9IDE7XG4gIGxldCBwZW5kaW5nR2FtZU92ZXIgPSBmYWxzZTtcbiAgbGV0IGlzTmV3UmVjb3JkID0gZmFsc2U7XG4gIGxldCBpbkNvdmVyID0gZmFsc2U7XG4gIGxldCBkYXNoUHVmZkFjY3VtID0gMDtcbiAgbGV0IGFmdGVyaW1hZ2VBY2N1bSA9IDA7XG4gIGxldCBsYXN0R2FtZXBhZEp1bXAgPSBmYWxzZTtcbiAgbGV0IGxhc3RHYW1lcGFkRGFzaCA9IGZhbHNlO1xuXG4gIC8qKiBFeGFjdCBkaXN0YW5jZSBmcm9tIGVnZyBjZW50ZXIgdG8gaXRzIGxvd2VzdCB0YW5nZW50IHBsYW5lIGZvciBhbnkgM0Qgcm9sbCBvcmllbnRhdGlvbi4gKi9cbiAgZnVuY3Rpb24gY29tcHV0ZUVnZ1N1cHBvcnRIZWlnaHQocTogVEhSRUUuUXVhdGVybmlvbik6IG51bWJlciB7XG4gICAgZWdnTG9jYWxVcC5zZXQoMCwgMSwgMCkuYXBwbHlRdWF0ZXJuaW9uKHEpO1xuICAgIGNvbnN0IHV5MiA9IGVnZ0xvY2FsVXAueSAqIGVnZ0xvY2FsVXAueTtcbiAgICByZXR1cm4gTWF0aC5zcXJ0KGVnZ0hhbGZNYWpvciAqIGVnZ0hhbGZNYWpvciAqIHV5MiArIGVnZ0hhbGZNaW5vciAqIGVnZ0hhbGZNaW5vciAqICgxIC0gdXkyKSk7XG4gIH1cblxuICAvKiogR2VudGx5IHNjYWxlcyBmb3J3YXJkIHNwZWVkIHVwIHRvIH4yMDAwbSwgdGhlbiByYW1wcyB1cCBub3JtYWxseSBhZnRlciAyMDAwbS4gKi9cbiAgZnVuY3Rpb24gY29tcHV0ZUJhc2VGb3J3YXJkU3BlZWQoKTogbnVtYmVyIHtcbiAgICBjb25zdCBkaXN0RmFjdG9yID0gTWF0aC5taW4oMSwgZGlzdGFuY2VNZXRlcnMgLyAyMDAwKTtcbiAgICBjb25zdCBwb3N0MjAwMEZhY3RvciA9IE1hdGgubWluKDEsIE1hdGgubWF4KDAsIGRpc3RhbmNlTWV0ZXJzIC0gMjAwMCkgLyAxNTAwKTtcbiAgICBjb25zdCB0aW1lQm9vc3QgPSBNYXRoLm1pbigyLjIsIGVsYXBzZWQgKiAwLjAyNSk7XG4gICAgcmV0dXJuIDUuOCArIGRpc3RGYWN0b3IgKiAyLjIgKyB0aW1lQm9vc3QgKiAoMC41NSArIDAuNDUgKiBkaXN0RmFjdG9yKSArIHBvc3QyMDAwRmFjdG9yICogMS42O1xuICB9XG5cbiAgLy8gSW5wdXQgc3RhdGUgKGtleWJvYXJkICsgbmF0aXZlIG1vYmlsZSB0b3VjaC9zd2lwZSArIGhhcmR3YXJlIGdhbWVwYWQpXG4gIGNvbnN0IGtleXMgPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgbGV0IGFjdGl2ZVRvdWNoSWQ6IG51bWJlciB8IG51bGwgPSBudWxsO1xuICBsZXQgdG91Y2hTdGFydFggPSAwO1xuICBsZXQgdG91Y2hTdGFydFkgPSAwO1xuICBsZXQgdG91Y2hTdGFydFRpbWUgPSAwO1xuICBsZXQgdG91Y2hNb3ZlZCA9IGZhbHNlO1xuICBsZXQgdG91Y2hWZXJ0aWNhbEhhbmRsZWQgPSBmYWxzZTtcbiAgbGV0IHRvdWNoU3RlZXJYID0gMDtcbiAgbGV0IGxhc3RUYXBUaW1lID0gMDtcbiAgbGV0IGxhc3RUYXBYID0gMDtcbiAgbGV0IGxhc3RUYXBZID0gMDtcblxuICBmdW5jdGlvbiBjbGVhclRvdWNoSW5wdXQoKTogdm9pZCB7XG4gICAgYWN0aXZlVG91Y2hJZCA9IG51bGw7XG4gICAgdG91Y2hTdGVlclggPSAwO1xuICAgIHRvdWNoTW92ZWQgPSBmYWxzZTtcbiAgICB0b3VjaFZlcnRpY2FsSGFuZGxlZCA9IGZhbHNlO1xuICB9XG5cbiAgZnVuY3Rpb24gdHJpZ2dlckp1bXBJbnB1dCgpOiB2b2lkIHtcbiAgICBpZiAoc2NyZWVuICE9PSAncGxheWluZycgfHwgcGVuZGluZ0dhbWVPdmVyKSByZXR1cm47XG4gICAganVtcEJ1ZmZlclRpbWVyID0gMC4xNjtcbiAgfVxuXG4gIGZ1bmN0aW9uIHRyaWdnZXJEYXNoSW5wdXQoKTogdm9pZCB7XG4gICAgaWYgKHNjcmVlbiAhPT0gJ3BsYXlpbmcnIHx8IHBlbmRpbmdHYW1lT3ZlcikgcmV0dXJuO1xuICAgIGlmIChkYXNoQ29vbGRvd25UaW1lciA+IDAgfHwgZGFzaFRpbWVyID4gMCkgcmV0dXJuO1xuXG4gICAgY29uc3QgbW92ZSA9IHJlYWRNb3ZlbWVudEF4ZXMoKTtcbiAgICBjb25zdCBoYXNMYXRlcmFsID0gTWF0aC5hYnMobW92ZS54KSA+IDAuMTg7XG4gICAgZGFzaERpclggPSBoYXNMYXRlcmFsID8gbW92ZS54ICogMS4yNSA6IDA7XG4gICAgZGFzaERpclogPSBoYXNMYXRlcmFsID8gLTAuNzIgOiAtMTtcbiAgICBjb25zdCBsZW4gPSBNYXRoLmh5cG90KGRhc2hEaXJYLCBkYXNoRGlyWikgfHwgMTtcbiAgICBkYXNoRGlyWCAvPSBsZW47XG4gICAgZGFzaERpclogLz0gbGVuO1xuXG4gICAgZGFzaFRpbWVyID0gREFTSF9EVVJBVElPTjtcbiAgICBpbnZpbmNpYmxlVGltZXIgPSBEQVNIX0lGUkFNRV9EVVJBVElPTjtcbiAgICBkYXNoQ29vbGRvd25UaW1lciA9IERBU0hfQ09PTERPV047XG4gICAgZGFzaFB1ZmZBY2N1bSA9IDA7XG4gICAgYWZ0ZXJpbWFnZUFjY3VtID0gMDtcbiAgICBmb3ZLaWNrID0gTWF0aC5tYXgoZm92S2ljaywgOC4wKTtcblxuICAgIC8vIEluc3RhbnQgc25hcHB5IGJ1cnN0IGltcHVsc2Ugc28gZGFzaCBpbW1lZGlhdGVseSBmZWVscyByZXNwb25zaXZlXG4gICAgY29uc3QgYmFzZUZvcndhcmRTcGVlZCA9IGNvbXB1dGVCYXNlRm9yd2FyZFNwZWVkKCk7XG4gICAgY29uc3QgZGFzaFNwZWVkID0gYmFzZUZvcndhcmRTcGVlZCArIDE0LjU7XG4gICAgY29uc3QgY3VyVmVsID0gZWdnQm9keS5saW52ZWwoKTtcbiAgICBlZ2dCb2R5LnNldExpbnZlbChcbiAgICAgIHtcbiAgICAgICAgeDogZGFzaERpclggKiBkYXNoU3BlZWQsXG4gICAgICAgIHk6IE1hdGgubWF4KGN1clZlbC55LCAwLjgpLFxuICAgICAgICB6OiBkYXNoRGlyWiAqIGRhc2hTcGVlZCxcbiAgICAgIH0sXG4gICAgICB0cnVlLFxuICAgICk7XG5cbiAgICBjb25zdCBwID0gZWdnQm9keS50cmFuc2xhdGlvbigpO1xuICAgIGVmZmVjdHMuc3Bhd25EYXNoQWZ0ZXJpbWFnZShwLngsIHAueSArIGVnZ1NwaW5Hcm91cC5wb3NpdGlvbi55LCBwLnosIGVnZ1NwaW5Hcm91cC5xdWF0ZXJuaW9uKTtcbiAgICBlZmZlY3RzLnNwYXduRGFzaFB1ZmYocC54LCBwLnkgLSBFR0dfUkFESVVTLCBwLnopO1xuXG4gICAgY2hlZkhhbmQucHVzaEJhY2soMC45NSk7XG4gICAgYXVkaW8ucGxheVNmeCgnZGFzaCcsIHsgdm9sdW1lOiAwLjg4LCBqaXR0ZXI6IDAuMDggfSk7XG4gICAgbmF2aWdhdG9yLnZpYnJhdGU/LigxOCk7XG4gIH1cblxuICBmdW5jdGlvbiB0cmlnZ2VyRXZhZGVGZWVkYmFjayhsYWJlbDogc3RyaW5nLCBiYXNlUG9pbnRzOiBudW1iZXIsIGhpZ2hJbXBhY3Q6IGJvb2xlYW4pOiB2b2lkIHtcbiAgICBjb21ibyArPSAxO1xuICAgIG1heENvbWJvID0gTWF0aC5tYXgobWF4Q29tYm8sIGNvbWJvKTtcbiAgICBjb21ib1RpbWVyID0gNS41O1xuICAgIGNvbnN0IGJvbnVzID0gYmFzZVBvaW50cyArIChjb21ibyAtIDEpICogMTU7XG4gICAgZG9kZ2VCb251cyArPSBib251cztcblxuICAgIGNvbnN0IHAgPSBlZ2dCb2R5LnRyYW5zbGF0aW9uKCk7XG4gICAgZWZmZWN0cy50cmlnZ2VyTmVhck1pc3NCdXJzdChwLngsIHAueSwgcC56LCBoaWdoSW1wYWN0KTtcbiAgICB1aS5zaG93VG9hc3QoYCR7bGFiZWx9ICske2JvbnVzfWAsIGNvbWJvLCBoaWdoSW1wYWN0KTtcbiAgICB1aS50cmlnZ2VyTmVhck1pc3NGeChoaWdoSW1wYWN0KTtcblxuICAgIGNhbWVyYVNoYWtlID0gTWF0aC5tYXgoY2FtZXJhU2hha2UsIGhpZ2hJbXBhY3QgPyAwLjMyIDogMC4xOCk7XG4gICAgZm92S2ljayA9IE1hdGgubWF4KGZvdktpY2ssIGhpZ2hJbXBhY3QgPyA3LjUgOiA0LjIpO1xuXG4gICAgLy8gRXhoaWxhcmF0aW5nIGJyaWVmIHNsb3ctbW90aW9uIHRpbWUgZGlsYXRpb24gb24gY2xvc2UgZG9kZ2UhXG4gICAgc2xvd01vVGltZXIgPSBNYXRoLm1heChzbG93TW9UaW1lciwgaGlnaEltcGFjdCA/IDAuMjIgOiAwLjEzKTtcbiAgICBzbG93TW9GYWN0b3IgPSBoaWdoSW1wYWN0ID8gMC4zNCA6IDAuNTY7XG5cbiAgICBpZiAoaGlnaEltcGFjdCkge1xuICAgICAgYXVkaW8ucGxheVNmeCgnanVzdERvZGdlJywgeyB2b2x1bWU6IDAuOSB9KTtcbiAgICAgIG5hdmlnYXRvci52aWJyYXRlPy4oWzE0LCAyNCwgMThdKTtcbiAgICB9IGVsc2Uge1xuICAgICAgYXVkaW8ucGxheVNmeCgnbmVhck1pc3MnLCB7IHZvbHVtZTogMC44IH0pO1xuICAgICAgbmF2aWdhdG9yLnZpYnJhdGU/LigxMik7XG4gICAgfVxuICB9XG5cbiAgZnVuY3Rpb24gaXNUZXh0SW5wdXRGb2N1c2VkKCk6IGJvb2xlYW4ge1xuICAgIGNvbnN0IGVsID0gZG9jdW1lbnQuYWN0aXZlRWxlbWVudDtcbiAgICBpZiAoIShlbCBpbnN0YW5jZW9mIEhUTUxFbGVtZW50KSkgcmV0dXJuIGZhbHNlO1xuICAgIHJldHVybiBlbC50YWdOYW1lID09PSAnSU5QVVQnIHx8IGVsLnRhZ05hbWUgPT09ICdURVhUQVJFQScgfHwgZWwuaXNDb250ZW50RWRpdGFibGU7XG4gIH1cblxuICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcignZm9jdXNpbicsIChlKSA9PiB7XG4gICAgY29uc3QgdGFyZ2V0ID0gZS50YXJnZXQ7XG4gICAgaWYgKHRhcmdldCBpbnN0YW5jZW9mIEhUTUxFbGVtZW50ICYmICh0YXJnZXQudGFnTmFtZSA9PT0gJ0lOUFVUJyB8fCB0YXJnZXQudGFnTmFtZSA9PT0gJ1RFWFRBUkVBJykpIHtcbiAgICAgIGtleXMuY2xlYXIoKTtcbiAgICB9XG4gIH0pO1xuXG4gIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdrZXlkb3duJywgKGUpID0+IHtcbiAgICBpZiAoaXNUZXh0SW5wdXRGb2N1c2VkKCkpIHJldHVybjtcbiAgICBpZiAodWkuaXNSYW5raW5nTW9kYWxPcGVuKCkpIHtcbiAgICAgIGlmIChlLmNvZGUgPT09ICdFc2NhcGUnKSB7XG4gICAgICAgIGUucHJldmVudERlZmF1bHQoKTtcbiAgICAgICAgdWkuY2xvc2VSYW5raW5nTW9kYWwoKTtcbiAgICAgIH1cbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAga2V5cy5hZGQoZS5jb2RlKTtcbiAgICBpZiAoZS5jb2RlID09PSAnU3BhY2UnIHx8IGUuY29kZSA9PT0gJ0Fycm93VXAnIHx8IGUuY29kZSA9PT0gJ0Fycm93RG93bicpIHtcbiAgICAgIGUucHJldmVudERlZmF1bHQoKTtcbiAgICB9XG4gICAgaWYgKHNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB7XG4gICAgICBpZiAoZS5jb2RlID09PSAnU3BhY2UnKSB0cmlnZ2VySnVtcElucHV0KCk7XG4gICAgICBpZiAoZS5jb2RlID09PSAnU2hpZnRMZWZ0JyB8fCBlLmNvZGUgPT09ICdTaGlmdFJpZ2h0JyB8fCBlLmNvZGUgPT09ICdLZXlFJykge1xuICAgICAgICB0cmlnZ2VyRGFzaElucHV0KCk7XG4gICAgICB9XG4gICAgfSBlbHNlIGlmIChzY3JlZW4gPT09ICdnYW1lb3ZlcicgJiYgKGUuY29kZSA9PT0gJ1NwYWNlJyB8fCBlLmNvZGUgPT09ICdFbnRlcicpKSB7XG4gICAgICBzdGFydEdhbWUoKTtcbiAgICB9XG4gIH0pO1xuXG4gIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdrZXl1cCcsIChlKSA9PiB7XG4gICAga2V5cy5kZWxldGUoZS5jb2RlKTtcbiAgfSk7XG5cbiAgY2FudmFzLmFkZEV2ZW50TGlzdGVuZXIoJ2NvbnRleHRtZW51JywgKGUpID0+IHtcbiAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgdHJpZ2dlckRhc2hJbnB1dCgpO1xuICB9KTtcblxuICAvLyBJbnR1aXRpdmUgc21hcnRwaG9uZSB0b3VjaC9zd2lwZSBjb250cm9sczpcbiAgLy8gLSBIb3Jpem9udGFsIGRyYWcgLyBzd2lwZSBsZWZ0LXJpZ2h0OiBzbW9vdGggc3RlZXJpbmcgYWNyb3NzIHRoZSBjb3VudGVyIChzbGlkaW5nIGFuY2hvciBmb3IgaW5zdGFudCByZXZlcnNhbClcbiAgLy8gLSBTd2lwZSB1cCBvciB0YXA6IGp1bXBcbiAgLy8gLSBTd2lwZSBkb3duIG9yIGRvdWJsZS10YXAgKG9yIGRlZGljYXRlZCBib3R0b20tcmlnaHQgYnV0dG9uKTogZGFzaC1kb2RnZVxuICBjYW52YXMuYWRkRXZlbnRMaXN0ZW5lcihcbiAgICAndG91Y2hzdGFydCcsXG4gICAgKGUpID0+IHtcbiAgICAgIGF1ZGlvLnVubG9jaygpO1xuICAgICAgdWkuZW5hYmxlVG91Y2hNb2RlKCk7XG4gICAgICBpZiAoc2NyZWVuICE9PSAncGxheWluZycgfHwgcGVuZGluZ0dhbWVPdmVyKSByZXR1cm47XG4gICAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgICBpZiAoYWN0aXZlVG91Y2hJZCAhPT0gbnVsbCB8fCBlLmNoYW5nZWRUb3VjaGVzLmxlbmd0aCA9PT0gMCkgcmV0dXJuO1xuXG4gICAgICBjb25zdCB0b3VjaCA9IGUuY2hhbmdlZFRvdWNoZXNbMF07XG4gICAgICBjb25zdCBub3cgPSBwZXJmb3JtYW5jZS5ub3coKTtcbiAgICAgIGFjdGl2ZVRvdWNoSWQgPSB0b3VjaC5pZGVudGlmaWVyO1xuICAgICAgdG91Y2hTdGFydFggPSB0b3VjaC5jbGllbnRYO1xuICAgICAgdG91Y2hTdGFydFkgPSB0b3VjaC5jbGllbnRZO1xuICAgICAgdG91Y2hTdGFydFRpbWUgPSBub3c7XG4gICAgICB0b3VjaE1vdmVkID0gZmFsc2U7XG4gICAgICB0b3VjaFZlcnRpY2FsSGFuZGxlZCA9IGZhbHNlO1xuICAgICAgdG91Y2hTdGVlclggPSAwO1xuXG4gICAgICAvLyBEb3VibGUtdGFwIGFueXdoZXJlIG9uIHRoZSBjYW52YXMgdHJpZ2dlcnMgZGFzaC1kb2RnZVxuICAgICAgaWYgKG5vdyAtIGxhc3RUYXBUaW1lIDwgMjgwICYmIE1hdGguaHlwb3QodG91Y2guY2xpZW50WCAtIGxhc3RUYXBYLCB0b3VjaC5jbGllbnRZIC0gbGFzdFRhcFkpIDwgNzIpIHtcbiAgICAgICAgbGFzdFRhcFRpbWUgPSAwO1xuICAgICAgICB0b3VjaFZlcnRpY2FsSGFuZGxlZCA9IHRydWU7XG4gICAgICAgIHRvdWNoTW92ZWQgPSB0cnVlO1xuICAgICAgICB0cmlnZ2VyRGFzaElucHV0KCk7XG4gICAgICB9XG4gICAgfSxcbiAgICB7IHBhc3NpdmU6IGZhbHNlIH0sXG4gICk7XG5cbiAgY2FudmFzLmFkZEV2ZW50TGlzdGVuZXIoXG4gICAgJ3RvdWNobW92ZScsXG4gICAgKGUpID0+IHtcbiAgICAgIGlmIChzY3JlZW4gIT09ICdwbGF5aW5nJyB8fCBwZW5kaW5nR2FtZU92ZXIpIHJldHVybjtcbiAgICAgIGUucHJldmVudERlZmF1bHQoKTtcbiAgICAgIGlmIChhY3RpdmVUb3VjaElkID09PSBudWxsKSByZXR1cm47XG5cbiAgICAgIGxldCB0b3VjaDogVG91Y2ggfCBudWxsID0gbnVsbDtcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgZS5jaGFuZ2VkVG91Y2hlcy5sZW5ndGg7IGkrKykge1xuICAgICAgICBpZiAoZS5jaGFuZ2VkVG91Y2hlc1tpXS5pZGVudGlmaWVyID09PSBhY3RpdmVUb3VjaElkKSB7XG4gICAgICAgICAgdG91Y2ggPSBlLmNoYW5nZWRUb3VjaGVzW2ldO1xuICAgICAgICAgIGJyZWFrO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgICBpZiAoIXRvdWNoKSByZXR1cm47XG5cbiAgICAgIGNvbnN0IGR4ID0gdG91Y2guY2xpZW50WCAtIHRvdWNoU3RhcnRYO1xuICAgICAgY29uc3QgZHkgPSB0b3VjaC5jbGllbnRZIC0gdG91Y2hTdGFydFk7XG4gICAgICBjb25zdCBkcmFnUmFuZ2UgPSBNYXRoLm1heCg0OCwgTWF0aC5taW4od2luZG93LmlubmVyV2lkdGggKiAwLjE3LCA4OCkpO1xuXG4gICAgICAvLyBIb3Jpem9udGFsIGRyYWcgc3RlZXJpbmcgd2l0aCBzbGlkaW5nIGFuY2hvciBzbyByZXZlcnNpbmcgZGlyZWN0aW9uIGlzIGluc3RhbnRcbiAgICAgIGlmIChNYXRoLmFicyhkeCkgPiA4KSB7XG4gICAgICAgIHRvdWNoTW92ZWQgPSB0cnVlO1xuICAgICAgICB0b3VjaFN0ZWVyWCA9IFRIUkVFLk1hdGhVdGlscy5jbGFtcChkeCAvIGRyYWdSYW5nZSwgLTEsIDEpO1xuICAgICAgICBjb25zdCBtYXhBbmNob3JPZmZzZXQgPSBkcmFnUmFuZ2UgKiAxLjE1O1xuICAgICAgICBpZiAoZHggPiBtYXhBbmNob3JPZmZzZXQpIHRvdWNoU3RhcnRYID0gdG91Y2guY2xpZW50WCAtIG1heEFuY2hvck9mZnNldDtcbiAgICAgICAgZWxzZSBpZiAoZHggPCAtbWF4QW5jaG9yT2Zmc2V0KSB0b3VjaFN0YXJ0WCA9IHRvdWNoLmNsaWVudFggKyBtYXhBbmNob3JPZmZzZXQ7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICB0b3VjaFN0ZWVyWCA9IDA7XG4gICAgICB9XG5cbiAgICAgIC8vIFZlcnRpY2FsIHN3aXBlIGRldGVjdGlvbiAoc3dpcGUgdXAgLT4ganVtcCwgc3dpcGUgZG93biAtPiBkYXNoKVxuICAgICAgaWYgKCF0b3VjaFZlcnRpY2FsSGFuZGxlZCkge1xuICAgICAgICBpZiAoZHkgPCAtMzQgJiYgTWF0aC5hYnMoZHkpID4gTWF0aC5hYnMoZHgpICogMC43Mikge1xuICAgICAgICAgIHRvdWNoVmVydGljYWxIYW5kbGVkID0gdHJ1ZTtcbiAgICAgICAgICB0b3VjaE1vdmVkID0gdHJ1ZTtcbiAgICAgICAgICB0cmlnZ2VySnVtcElucHV0KCk7XG4gICAgICAgIH0gZWxzZSBpZiAoZHkgPiAzOCAmJiBNYXRoLmFicyhkeSkgPiBNYXRoLmFicyhkeCkgKiAwLjcyKSB7XG4gICAgICAgICAgdG91Y2hWZXJ0aWNhbEhhbmRsZWQgPSB0cnVlO1xuICAgICAgICAgIHRvdWNoTW92ZWQgPSB0cnVlO1xuICAgICAgICAgIHRyaWdnZXJEYXNoSW5wdXQoKTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH0sXG4gICAgeyBwYXNzaXZlOiBmYWxzZSB9LFxuICApO1xuXG4gIGNvbnN0IG9uVG91Y2hFbmRPckNhbmNlbCA9IChlOiBUb3VjaEV2ZW50KSA9PiB7XG4gICAgaWYgKGFjdGl2ZVRvdWNoSWQgPT09IG51bGwpIHJldHVybjtcbiAgICBsZXQgZW5kZWRUb3VjaDogVG91Y2ggfCBudWxsID0gbnVsbDtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IGUuY2hhbmdlZFRvdWNoZXMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGlmIChlLmNoYW5nZWRUb3VjaGVzW2ldLmlkZW50aWZpZXIgPT09IGFjdGl2ZVRvdWNoSWQpIHtcbiAgICAgICAgZW5kZWRUb3VjaCA9IGUuY2hhbmdlZFRvdWNoZXNbaV07XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuICAgIH1cbiAgICBpZiAoIWVuZGVkVG91Y2gpIHJldHVybjtcblxuICAgIGNvbnN0IG5vdyA9IHBlcmZvcm1hbmNlLm5vdygpO1xuICAgIGNvbnN0IGR1cmF0aW9uID0gbm93IC0gdG91Y2hTdGFydFRpbWU7XG4gICAgY29uc3Qgd2FzVGFwID0gIXRvdWNoTW92ZWQgJiYgIXRvdWNoVmVydGljYWxIYW5kbGVkICYmIGR1cmF0aW9uIDwgMjYwO1xuICAgIGNsZWFyVG91Y2hJbnB1dCgpO1xuXG4gICAgaWYgKHdhc1RhcCAmJiBzY3JlZW4gPT09ICdwbGF5aW5nJyAmJiAhcGVuZGluZ0dhbWVPdmVyKSB7XG4gICAgICB0cmlnZ2VySnVtcElucHV0KCk7XG4gICAgICBsYXN0VGFwVGltZSA9IG5vdztcbiAgICAgIGxhc3RUYXBYID0gZW5kZWRUb3VjaC5jbGllbnRYO1xuICAgICAgbGFzdFRhcFkgPSBlbmRlZFRvdWNoLmNsaWVudFk7XG4gICAgfVxuICB9O1xuICBjYW52YXMuYWRkRXZlbnRMaXN0ZW5lcigndG91Y2hlbmQnLCBvblRvdWNoRW5kT3JDYW5jZWwsIHsgcGFzc2l2ZTogdHJ1ZSB9KTtcbiAgY2FudmFzLmFkZEV2ZW50TGlzdGVuZXIoJ3RvdWNoY2FuY2VsJywgb25Ub3VjaEVuZE9yQ2FuY2VsLCB7IHBhc3NpdmU6IHRydWUgfSk7XG5cbiAgLy8gVW5sb2NrIGF1ZGlvIG9uIGZpcnN0IHVzZXIgZ2VzdHVyZVxuICBjb25zdCB1bmxvY2tPbmNlID0gKCkgPT4ge1xuICAgIGF1ZGlvLnVubG9jaygpO1xuICAgIHdpbmRvdy5yZW1vdmVFdmVudExpc3RlbmVyKCdwb2ludGVyZG93bicsIHVubG9ja09uY2UpO1xuICAgIHdpbmRvdy5yZW1vdmVFdmVudExpc3RlbmVyKCdrZXlkb3duJywgdW5sb2NrT25jZSk7XG4gIH07XG4gIHdpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdwb2ludGVyZG93bicsIHVubG9ja09uY2UsIHsgcGFzc2l2ZTogdHJ1ZSB9KTtcbiAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ2tleWRvd24nLCB1bmxvY2tPbmNlLCB7IHBhc3NpdmU6IHRydWUgfSk7XG5cbiAgLy8gVUkgY29udHJvbGxlclxuICBsZXQgbmFtZVNhdmVUaW1lcjogbnVtYmVyIHwgbnVsbCA9IG51bGw7XG4gIGNvbnN0IHVpID0gbmV3IEdhbWVVSSh7XG4gICAgb25TdGFydDogKCkgPT4ge1xuICAgICAgYXVkaW8udW5sb2NrKCk7XG4gICAgICBhdWRpby5wbGF5U2Z4KCdjbGljaycsIHsgdm9sdW1lOiAwLjcgfSk7XG4gICAgICBpZiAobmFtZVNhdmVUaW1lciAhPT0gbnVsbCkge1xuICAgICAgICB3aW5kb3cuY2xlYXJUaW1lb3V0KG5hbWVTYXZlVGltZXIpO1xuICAgICAgICBuYW1lU2F2ZVRpbWVyID0gbnVsbDtcbiAgICAgIH1cbiAgICAgIHZvaWQgc2F2ZVBsYXllck5hbWUocGxheWVyTmFtZSk7XG4gICAgICBzdGFydEdhbWUoKTtcbiAgICB9LFxuICAgIG9uUmV0cnk6ICgpID0+IHtcbiAgICAgIGF1ZGlvLnVubG9jaygpO1xuICAgICAgYXVkaW8ucGxheVNmeCgnY2xpY2snLCB7IHZvbHVtZTogMC43IH0pO1xuICAgICAgaWYgKG5hbWVTYXZlVGltZXIgIT09IG51bGwpIHtcbiAgICAgICAgd2luZG93LmNsZWFyVGltZW91dChuYW1lU2F2ZVRpbWVyKTtcbiAgICAgICAgbmFtZVNhdmVUaW1lciA9IG51bGw7XG4gICAgICB9XG4gICAgICB2b2lkIHNhdmVQbGF5ZXJOYW1lKHBsYXllck5hbWUpO1xuICAgICAgc3RhcnRHYW1lKCk7XG4gICAgfSxcbiAgICBvblRvZ2dsZU11dGU6ICgpID0+IHtcbiAgICAgIGF1ZGlvLnVubG9jaygpO1xuICAgICAgYXVkaW8udG9nZ2xlTXV0ZSgpO1xuICAgICAgdWkuc2V0TXV0ZWQoYXVkaW8uaXNNdXRlZCgpKTtcbiAgICB9LFxuICAgIG9uRGFzaDogKCkgPT4ge1xuICAgICAgYXVkaW8udW5sb2NrKCk7XG4gICAgICB0cmlnZ2VyRGFzaElucHV0KCk7XG4gICAgfSxcbiAgICBvbk5hbWVDaGFuZ2U6IChyYXdOYW1lOiBzdHJpbmcsIGNvbW1pdDogYm9vbGVhbikgPT4ge1xuICAgICAgcGxheWVyTmFtZSA9IHNhbml0aXplUGxheWVyTmFtZShyYXdOYW1lKTtcbiAgICAgIGlmIChzY3JlZW4gPT09ICdnYW1lb3ZlcicgJiYgbGFzdFJlY29yZGVkRW50cnlJZCkge1xuICAgICAgICByYW5raW5nID0gdXBkYXRlUmFua2luZ0VudHJ5TmFtZShyYW5raW5nLCBsYXN0UmVjb3JkZWRFbnRyeUlkLCBwbGF5ZXJOYW1lKTtcbiAgICAgICAgdWkucmVuZGVyUmFua2luZyhyYW5raW5nLCBsYXN0UmVjb3JkZWRFbnRyeUlkKTtcbiAgICAgIH1cbiAgICAgIGlmIChjb21taXQpIHtcbiAgICAgICAgaWYgKG5hbWVTYXZlVGltZXIgIT09IG51bGwpIHtcbiAgICAgICAgICB3aW5kb3cuY2xlYXJUaW1lb3V0KG5hbWVTYXZlVGltZXIpO1xuICAgICAgICAgIG5hbWVTYXZlVGltZXIgPSBudWxsO1xuICAgICAgICB9XG4gICAgICAgIHZvaWQgc2F2ZVBsYXllck5hbWUocGxheWVyTmFtZSk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBpZiAobmFtZVNhdmVUaW1lciAhPT0gbnVsbCkgd2luZG93LmNsZWFyVGltZW91dChuYW1lU2F2ZVRpbWVyKTtcbiAgICAgICAgbmFtZVNhdmVUaW1lciA9IHdpbmRvdy5zZXRUaW1lb3V0KCgpID0+IHtcbiAgICAgICAgICBuYW1lU2F2ZVRpbWVyID0gbnVsbDtcbiAgICAgICAgICB2b2lkIHNhdmVQbGF5ZXJOYW1lKHBsYXllck5hbWUpO1xuICAgICAgICB9LCAyNTApO1xuICAgICAgfVxuICAgICAgc3luY1NuYXBzaG90KCk7XG4gICAgfSxcbiAgICBvbk9wZW5SYW5raW5nOiAoKSA9PiB7XG4gICAgICBhdWRpby51bmxvY2soKTtcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ2NsaWNrJywgeyB2b2x1bWU6IDAuNjUgfSk7XG4gICAgICB1aS5yZW5kZXJSYW5raW5nKHJhbmtpbmcsIGxhc3RSZWNvcmRlZEVudHJ5SWQpO1xuICAgIH0sXG4gICAgb25DbG9zZVJhbmtpbmc6ICgpID0+IHtcbiAgICAgIGF1ZGlvLnVubG9jaygpO1xuICAgICAgYXVkaW8ucGxheVNmeCgnY2xpY2snLCB7IHZvbHVtZTogMC41NSB9KTtcbiAgICB9LFxuICB9KTtcbiAgdWkuc2V0TXV0ZWQoYXVkaW8uaXNNdXRlZCgpKTtcbiAgdWkuc2V0UGxheWVyTmFtZShwbGF5ZXJOYW1lKTtcbiAgdWkucmVuZGVyUmFua2luZyhyYW5raW5nLCBudWxsKTtcblxuICBjb25zdCBtb3ZlQXhlcyA9IHsgeDogMCwgejogMCB9O1xuICBjb25zdCByYXBpZXJWZWMgPSB7IHg6IDAsIHk6IDAsIHo6IDAgfTtcblxuICBmdW5jdGlvbiByZWFkTW92ZW1lbnRBeGVzKCk6IHsgeDogbnVtYmVyOyB6OiBudW1iZXIgfSB7XG4gICAgbGV0IHggPSB0b3VjaFN0ZWVyWDtcbiAgICBsZXQgeiA9IDA7XG4gICAgaWYgKGtleXMuaGFzKCdLZXlBJykgfHwga2V5cy5oYXMoJ0Fycm93TGVmdCcpKSB4IC09IDE7XG4gICAgaWYgKGtleXMuaGFzKCdLZXlEJykgfHwga2V5cy5oYXMoJ0Fycm93UmlnaHQnKSkgeCArPSAxO1xuICAgIGlmIChrZXlzLmhhcygnS2V5VycpIHx8IGtleXMuaGFzKCdBcnJvd1VwJykpIHogLT0gMTtcbiAgICBpZiAoa2V5cy5oYXMoJ0tleVMnKSB8fCBrZXlzLmhhcygnQXJyb3dEb3duJykpIHogKz0gMTtcblxuICAgIC8vIEhhcmR3YXJlIGdhbWVwYWQgc3VwcG9ydFxuICAgIGNvbnN0IHBhZHMgPSBuYXZpZ2F0b3IuZ2V0R2FtZXBhZHM/LigpO1xuICAgIGlmIChwYWRzKSB7XG4gICAgICBmb3IgKGNvbnN0IHBhZCBvZiBwYWRzKSB7XG4gICAgICAgIGlmICghcGFkKSBjb250aW51ZTtcbiAgICAgICAgY29uc3QgYXggPSBwYWQuYXhlc1swXSA/PyAwO1xuICAgICAgICBjb25zdCBheSA9IHBhZC5heGVzWzFdID8/IDA7XG4gICAgICAgIGlmIChNYXRoLmFicyhheCkgPiAwLjE4KSB4ICs9IGF4O1xuICAgICAgICBpZiAoTWF0aC5hYnMoYXkpID4gMC4xOCkgeiArPSBheTtcbiAgICAgICAgaWYgKHBhZC5idXR0b25zWzE0XT8ucHJlc3NlZCkgeCAtPSAxO1xuICAgICAgICBpZiAocGFkLmJ1dHRvbnNbMTVdPy5wcmVzc2VkKSB4ICs9IDE7XG4gICAgICAgIGlmIChwYWQuYnV0dG9uc1sxMl0/LnByZXNzZWQpIHogLT0gMTtcbiAgICAgICAgaWYgKHBhZC5idXR0b25zWzEzXT8ucHJlc3NlZCkgeiArPSAxO1xuXG4gICAgICAgIGNvbnN0IGp1bXBOb3cgPSBCb29sZWFuKHBhZC5idXR0b25zWzBdPy5wcmVzc2VkKTtcbiAgICAgICAgY29uc3QgZGFzaE5vdyA9IEJvb2xlYW4ocGFkLmJ1dHRvbnNbMV0/LnByZXNzZWQgfHwgcGFkLmJ1dHRvbnNbNV0/LnByZXNzZWQpO1xuICAgICAgICBpZiAoanVtcE5vdyAmJiAhbGFzdEdhbWVwYWRKdW1wKSB0cmlnZ2VySnVtcElucHV0KCk7XG4gICAgICAgIGlmIChkYXNoTm93ICYmICFsYXN0R2FtZXBhZERhc2gpIHRyaWdnZXJEYXNoSW5wdXQoKTtcbiAgICAgICAgbGFzdEdhbWVwYWRKdW1wID0ganVtcE5vdztcbiAgICAgICAgbGFzdEdhbWVwYWREYXNoID0gZGFzaE5vdztcbiAgICAgICAgYnJlYWs7XG4gICAgICB9XG4gICAgfVxuXG4gICAgbW92ZUF4ZXMueCA9IFRIUkVFLk1hdGhVdGlscy5jbGFtcCh4LCAtMSwgMSk7XG4gICAgbW92ZUF4ZXMueiA9IFRIUkVFLk1hdGhVdGlscy5jbGFtcCh6LCAtMSwgMSk7XG4gICAgcmV0dXJuIG1vdmVBeGVzO1xuICB9XG5cbiAgZnVuY3Rpb24gcmVzZXRSdW4oKTogdm9pZCB7XG4gICAga2l0Y2hlbi5yZXNldCgpO1xuICAgIGNoZWZIYW5kLnJlc2V0KCk7XG4gICAgZWZmZWN0cy5yZXNldCgpO1xuICAgIGNsZWFyVG91Y2hJbnB1dCgpO1xuXG4gICAgZWdnQm9keS5zZXRUcmFuc2xhdGlvbih7IHg6IDAsIHk6IEVHR19SQURJVVMgKyAwLjA0LCB6OiAwIH0sIHRydWUpO1xuICAgIGVnZ0JvZHkuc2V0TGludmVsKHsgeDogMCwgeTogMCwgejogMCB9LCB0cnVlKTtcbiAgICBlZ2dQaXZvdC52aXNpYmxlID0gdHJ1ZTtcbiAgICBlZ2dQaXZvdC5wb3NpdGlvbi5zZXQoMCwgRUdHX1JBRElVUyArIDAuMDQsIDApO1xuICAgIGVnZ1Bpdm90LnNjYWxlLnNldCgxLCAxLCAxKTtcbiAgICBlZ2dSb2xsUXVhdC5zZXRGcm9tRXVsZXIodGl0bGVFdWxlci5zZXQoLTAuMzIsIDAsIDAuMjIpKTtcbiAgICBlZ2dTcGluR3JvdXAucXVhdGVybmlvbi5jb3B5KGVnZ1JvbGxRdWF0KTtcbiAgICBlZ2dTcGluR3JvdXAucG9zaXRpb24ueSA9IGNvbXB1dGVFZ2dTdXBwb3J0SGVpZ2h0KGVnZ1JvbGxRdWF0KSAtIEVHR19SQURJVVM7XG5cbiAgICBzY29yZSA9IDA7XG4gICAgZGlzdGFuY2VNZXRlcnMgPSAwO1xuICAgIGRvZGdlQm9udXMgPSAwO1xuICAgIGNvbWJvID0gMDtcbiAgICBtYXhDb21ibyA9IDA7XG4gICAgY29tYm9UaW1lciA9IDA7XG4gICAgZGFuZ2VySW50ZW5zaXR5ID0gMDtcbiAgICBkZWF0aENhdXNlID0gbnVsbDtcbiAgICBlbGFwc2VkID0gMDtcbiAgICBncm91bmRlZCA9IHRydWU7XG4gICAgd2FzR3JvdW5kZWQgPSB0cnVlO1xuICAgIGNveW90ZVRpbWVyID0gMDtcbiAgICBqdW1wQnVmZmVyVGltZXIgPSAwO1xuICAgIGRhc2hUaW1lciA9IDA7XG4gICAgaW52aW5jaWJsZVRpbWVyID0gMDtcbiAgICBkYXNoQ29vbGRvd25UaW1lciA9IDA7XG4gICAgY2FtTG9va1ggPSAwO1xuICAgIGNhbVJvbGwgPSAwO1xuICAgIGNhbWVyYVNoYWtlID0gMDtcbiAgICBmb3ZLaWNrID0gMDtcbiAgICBzbG93TW9UaW1lciA9IDA7XG4gICAgc2xvd01vRmFjdG9yID0gMTtcbiAgICBjcmFja0RlbGF5VGltZXIgPSAwO1xuICAgIGNyYWNrRWxhcHNlZCA9IDA7XG4gICAgY3JhY2tQb3MgPSB7IHg6IDAsIHk6IDAsIHo6IDAgfTtcbiAgICBjcmFja1RpbHREaXIgPSAxO1xuICAgIHBlbmRpbmdHYW1lT3ZlciA9IGZhbHNlO1xuICAgIGlzTmV3UmVjb3JkID0gZmFsc2U7XG4gICAgbGFzdFJlY29yZGVkRW50cnlJZCA9IG51bGw7XG4gICAgbGFzdFJhbmtJbmRleCA9IC0xO1xuICAgIGluQ292ZXIgPSBmYWxzZTtcblxuICAgIGNhbWVyYS5wb3NpdGlvbi5zZXQoMCwgMi4zNSwgNC40NSk7XG4gICAgY2FtZXJhLmxvb2tBdCgwLCAwLjY1LCAtOC41KTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHN0YXJ0R2FtZSgpOiB2b2lkIHtcbiAgICByZXNldFJ1bigpO1xuICAgIHNjcmVlbiA9ICdwbGF5aW5nJztcbiAgICB1aS5zZXRTY3JlZW4oJ3BsYXlpbmcnKTtcbiAgICBhdWRpby5wbGF5QmdtKCdiZ20nLCB7IGxvb3A6IHRydWUsIHZvbHVtZTogMC40MiwgZmFkZU1zOiAzNTAgfSk7XG4gIH1cblxuICBmdW5jdGlvbiBoYW5kbGVDYXVnaHQoY2F1c2U6IERlYXRoQ2F1c2UgPSAnaGFuZCcpOiB2b2lkIHtcbiAgICBpZiAocGVuZGluZ0dhbWVPdmVyIHx8IHNjcmVlbiAhPT0gJ3BsYXlpbmcnKSByZXR1cm47XG4gICAgcGVuZGluZ0dhbWVPdmVyID0gdHJ1ZTtcbiAgICBjbGVhclRvdWNoSW5wdXQoKTtcbiAgICBkZWF0aENhdXNlID0gY2F1c2U7XG4gICAgY3JhY2tFbGFwc2VkID0gMDtcbiAgICBjcmFja0RlbGF5VGltZXIgPSAyLjIyO1xuICAgIGNhbWVyYVNoYWtlID0gMC43MjtcbiAgICBmb3ZLaWNrID0gNy41O1xuICAgIHNsb3dNb1RpbWVyID0gMDtcbiAgICBzbG93TW9GYWN0b3IgPSAxO1xuXG4gICAgY29uc3QgcCA9IGVnZ0JvZHkudHJhbnNsYXRpb24oKTtcbiAgICBjcmFja1BvcyA9IHsgeDogcC54LCB5OiBwLnksIHo6IHAueiB9O1xuICAgIGNyYWNrVGlsdERpciA9IHAueCA+PSAwID8gLTEgOiAxO1xuXG4gICAgZWdnUGl2b3QudmlzaWJsZSA9IGZhbHNlO1xuICAgIGVmZmVjdHMudHJpZ2dlckVnZ0NyYWNrKHAueCwgcC55LCBwLnosIGNhdXNlKTtcbiAgICB1aS50cmlnZ2VyQ3JhY2tGeChjYXVzZSk7XG5cbiAgICAvLyBMYXllcmVkIHNsb3ctbW90aW9uIGltcGFjdCBhdWRpbzogc2hhcnAgY3JhY2sgKyBkZWVwIHNsb3dlZCBpbXBhY3QgdGh1ZCArIGNhdXNlIGFjY2VudFxuICAgIGF1ZGlvLnBsYXlTZngoJ2NyYWNrJywgeyB2b2x1bWU6IDEuMCwgcmF0ZTogMC44OCB9KTtcbiAgICBhdWRpby5wbGF5U2Z4KCdzbGFtJywgeyB2b2x1bWU6IDAuODQsIHJhdGU6IDAuNTYgfSk7XG4gICAgaWYgKGNhdXNlID09PSAna25pZmUnKSB7XG4gICAgICBhdWRpby5wbGF5U2Z4KCdrbmlmZScsIHsgdm9sdW1lOiAwLjgyLCByYXRlOiAwLjY4IH0pO1xuICAgIH0gZWxzZSBpZiAoY2F1c2UgPT09ICdzdGVhbScpIHtcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ3N0ZWFtJywgeyB2b2x1bWU6IDAuNzYsIHJhdGU6IDAuNjIgfSk7XG4gICAgfSBlbHNlIGlmIChjYXVzZSA9PT0gJ2ZpcmUnKSB7XG4gICAgICBhdWRpby5wbGF5U2Z4KCdmaXJlQnVyc3QnLCB7IHZvbHVtZTogMC45MiwgcmF0ZTogMC43OCB9KTtcbiAgICB9IGVsc2UgaWYgKGNhdXNlID09PSAncGFuJykge1xuICAgICAgYXVkaW8ucGxheVNmeCgncGFuQ2xhdHRlcicsIHsgdm9sdW1lOiAwLjk1LCByYXRlOiAwLjg0IH0pO1xuICAgIH1cbiAgICBhdWRpby5zdG9wQmdtKDkwMCk7XG4gICAgbmF2aWdhdG9yLnZpYnJhdGU/LihbNjAsIDI4LCAxMTBdKTtcblxuICAgIGNvbnN0IGZpbmFsU2NvcmUgPSBNYXRoLmZsb29yKHNjb3JlKTtcbiAgICBjb25zdCBmaW5hbERpc3QgPSBNYXRoLmZsb29yKGRpc3RhbmNlTWV0ZXJzKTtcbiAgICBjb25zdCByZWNvcmQgPSByZWNvcmRSYW5raW5nU2NvcmUocmFua2luZywgcGxheWVyTmFtZSwgZmluYWxTY29yZSwgZmluYWxEaXN0KTtcbiAgICByYW5raW5nID0gcmVjb3JkLmVudHJpZXM7XG4gICAgbGFzdFJlY29yZGVkRW50cnlJZCA9IHJlY29yZC5yYW5rSW5kZXggPj0gMCA/IHJlY29yZC5yZWNvcmRlZEVudHJ5LmlkIDogbnVsbDtcbiAgICBsYXN0UmFua0luZGV4ID0gcmVjb3JkLnJhbmtJbmRleDtcblxuICAgIGlzTmV3UmVjb3JkID0gZmluYWxTY29yZSA+IGhpZ2hTY29yZTtcbiAgICBpZiAoaXNOZXdSZWNvcmQpIHtcbiAgICAgIGhpZ2hTY29yZSA9IGZpbmFsU2NvcmU7XG4gICAgICB2b2lkIHNhdmVTdGF0ZSgnaGlnaF9zY29yZScsIGhpZ2hTY29yZSk7XG4gICAgICB1aS51cGRhdGVUaXRsZUJlc3QoaGlnaFNjb3JlKTtcbiAgICB9XG4gIH1cblxuICAvLyBCdWlsZCBtdXRhYmxlIHN0YXRlIHNuYXBzaG90IGZvciB3aW5kb3cuZ2FtZVxuICBjb25zdCBnYW1lU3RhdGU6IEdhbWVTdGF0ZSA9IHtcbiAgICBzY3JlZW46ICd0aXRsZScsXG4gICAgc2NvcmU6IDAsXG4gICAgaGlnaFNjb3JlLFxuICAgIHBsYXllck5hbWUsXG4gICAgcmFua2luZyxcbiAgICBkaXN0YW5jZU1ldGVyczogMCxcbiAgICBkb2RnZUJvbnVzOiAwLFxuICAgIGNvbWJvOiAwLFxuICAgIG1heENvbWJvOiAwLFxuICAgIGRhbmdlckludGVuc2l0eTogMCxcbiAgICBkZWF0aENhdXNlOiBudWxsLFxuICAgIGxpdmVzOiAxLFxuICAgIGVsYXBzZWQ6IDAsXG4gICAgZGFzaENvb2xkb3duUmF0aW86IDEsXG4gICAgcGxheWVyOiB7XG4gICAgICB4OiAwLFxuICAgICAgeTogRUdHX1JBRElVUyxcbiAgICAgIHo6IDAsXG4gICAgICB2eDogMCxcbiAgICAgIHZ5OiAwLFxuICAgICAgdno6IDAsXG4gICAgICBncm91bmRlZDogdHJ1ZSxcbiAgICAgIGRhc2hpbmc6IGZhbHNlLFxuICAgICAgaW52aW5jaWJsZTogZmFsc2UsXG4gICAgICBpbkNvdmVyOiBmYWxzZSxcbiAgICB9LFxuICAgIGNoZWY6IHtcbiAgICAgIHN0YXRlOiAnc3RhbGtpbmcnLFxuICAgICAgc2xhbVN0eWxlOiAnbm9ybWFsJyxcbiAgICAgIHNpZGU6IDEsXG4gICAgICB0ZWxlZ3JhcGhEdXJhdGlvbjogMC41NCxcbiAgICAgIGx1bmdlRHVyYXRpb246IDAuMTE1LFxuICAgICAgc3BlZWRMZXZlbDogMSxcbiAgICAgIHg6IDAsXG4gICAgICB5OiAyLjYsXG4gICAgICB6OiA0LjUsXG4gICAgICBkaXN0YW5jZUJlaGluZDogNC41LFxuICAgICAgZHVhbEhhbmRzQWN0aXZlOiBmYWxzZSxcbiAgICAgIGFjdGl2ZUhhbmRzOiAxLFxuICAgIH0sXG4gIH07XG5cbiAgY29uc3Qgcm91bmQyID0gKHY6IG51bWJlcik6IG51bWJlciA9PiBNYXRoLnJvdW5kKHYgKiAxMDApIC8gMTAwO1xuICBjb25zdCByb3VuZDMgPSAodjogbnVtYmVyKTogbnVtYmVyID0+IE1hdGgucm91bmQodiAqIDEwMDApIC8gMTAwMDtcblxuICAvLyBIb2lzdGVkIGNhbGxiYWNrcyAmIHJldXNhYmxlIEhVRCBwYXlsb2FkIHRvIGF2b2lkIHBlci1mcmFtZSBjbG9zdXJlL29iamVjdCBhbGxvY2F0aW9uc1xuICBjb25zdCBjaGVmQ2FsbGJhY2tzID0ge1xuICAgIG9uV2FybmluZzogKHN0eWxlOiAncXVpY2snIHwgJ25vcm1hbCcgfCAnaGVhdnknIHwgJ2ZlaW50JywgaXNEb3VibGVTbGFtOiBib29sZWFuKSA9PiB7XG4gICAgICBjb25zdCBsZXZlbFBpdGNoID0gTWF0aC5taW4oMC4yNCwgTWF0aC5tYXgoMCwgY2hlZkhhbmQuc3BlZWRMZXZlbCAtIDEpICogMC4wMjgpO1xuICAgICAgY29uc3QgYmFzZVJhdGUgPSBzdHlsZSA9PT0gJ3F1aWNrJyA/IDEuMTggOiBzdHlsZSA9PT0gJ2hlYXZ5JyA/IDAuODQgOiBzdHlsZSA9PT0gJ2ZlaW50JyA/IDEuMDggOiAxLjA7XG4gICAgICBhdWRpby5wbGF5U2Z4KCd3YXJuaW5nJywgeyB2b2x1bWU6IGlzRG91YmxlU2xhbSA/IDAuODIgOiAwLjY1LCByYXRlOiBiYXNlUmF0ZSArIGxldmVsUGl0Y2gsIGppdHRlcjogMC4wNCB9KTtcbiAgICB9LFxuICAgIG9uRHVhbEhhbmRzQWN0aXZhdGU6ICgpID0+IHtcbiAgICAgIHVpLnNob3dUb2FzdCgnXHUyNkEwIFx1MzBCN1x1MzBBN1x1MzBENVx1MzA0Q1x1NEUyMVx1NjI0Qlx1MzA2N1x1ODk3Mlx1MzA2M1x1MzA2Nlx1MzA0Rlx1MzA4Qlx1RkYwMScsIDEsIHRydWUpO1xuICAgICAgYXVkaW8ucGxheVNmeCgnd2FybmluZycsIHsgdm9sdW1lOiAwLjg4LCByYXRlOiAwLjgyIH0pO1xuICAgICAgY2FtZXJhU2hha2UgPSBNYXRoLm1heChjYW1lcmFTaGFrZSwgMC4yNCk7XG4gICAgICBuYXZpZ2F0b3IudmlicmF0ZT8uKFsyMCwgMzUsIDI1XSk7XG4gICAgfSxcbiAgICBvblNsYW06IChpbnRlbnNpdHk6IG51bWJlciwgc3R5bGU6ICdxdWljaycgfCAnbm9ybWFsJyB8ICdoZWF2eScgfCAnZmVpbnQnKSA9PiB7XG4gICAgICBjYW1lcmFTaGFrZSA9IE1hdGgubWF4KGNhbWVyYVNoYWtlLCAwLjM0ICogaW50ZW5zaXR5KTtcbiAgICAgIGNvbnN0IHJhdGUgPSBzdHlsZSA9PT0gJ3F1aWNrJyA/IDEuMTYgOiBzdHlsZSA9PT0gJ2hlYXZ5JyA/IDAuODIgOiAxLjA7XG4gICAgICBhdWRpby5wbGF5U2Z4KCdzbGFtJywgeyB2b2x1bWU6IE1hdGgubWluKDEuMCwgMC44NSAqIGludGVuc2l0eSksIHJhdGUsIGppdHRlcjogMC4wNCB9KTtcbiAgICAgIG5hdmlnYXRvci52aWJyYXRlPy4oc3R5bGUgPT09ICdoZWF2eScgPyAzMiA6IDIyKTtcbiAgICB9LFxuICAgIG9uQ292ZXJCbG9jazogKCkgPT4ge1xuICAgICAgdHJpZ2dlckV2YWRlRmVlZGJhY2soJ1x1NzI2OVx1OTY3MFx1MzA2N1x1NTZERVx1OTA3Rlx1RkYwMScsIDgwLCB0cnVlKTtcbiAgICB9LFxuICAgIG9uSnVzdERvZGdlOiAoKSA9PiB7XG4gICAgICB0cmlnZ2VyRXZhZGVGZWVkYmFjaygnXHUzMEI4XHUzMEUzXHUzMEI5XHUzMEM4XHU1NkRFXHU5MDdGXHVGRjAxJywgMTAwLCB0cnVlKTtcbiAgICB9LFxuICAgIG9uTmVhck1pc3M6ICgpID0+IHtcbiAgICAgIHRyaWdnZXJFdmFkZUZlZWRiYWNrKCdcdTMwQUVcdTMwRUFcdTMwQUVcdTMwRUFcdTU2REVcdTkwN0ZcdUZGMDEnLCA1MCwgZmFsc2UpO1xuICAgIH0sXG4gICAgb25DYXRjaDogKCkgPT4ge1xuICAgICAgaGFuZGxlQ2F1Z2h0KCdoYW5kJyk7XG4gICAgfSxcbiAgfTtcblxuICBjb25zdCBoYXphcmRDYWxsYmFja3MgPSB7XG4gICAgb25LbmlmZUxhdW5jaDogKCkgPT4ge1xuICAgICAgYXVkaW8ucGxheVNmeCgna25pZmUnLCB7IHZvbHVtZTogMC43Miwgaml0dGVyOiAwLjA4IH0pO1xuICAgIH0sXG4gICAgb25LbmlmZUhpdDogKCkgPT4ge1xuICAgICAgaGFuZGxlQ2F1Z2h0KCdrbmlmZScpO1xuICAgIH0sXG4gICAgb25LbmlmZURvZGdlOiAoanVzdERvZGdlOiBib29sZWFuKSA9PiB7XG4gICAgICB0cmlnZ2VyRXZhZGVGZWVkYmFjayhqdXN0RG9kZ2UgPyAnXHU1MjAzXHUzMDkyXHUzMDU5XHUzMDhBXHU2MjlDXHUzMDUxXHVGRjAxJyA6ICdcdTUyMDNcdTMwOTJcdTdEMTlcdTRFMDBcdTkxQ0RcdUZGMDEnLCBqdXN0RG9kZ2UgPyA5MCA6IDcwLCBqdXN0RG9kZ2UpO1xuICAgIH0sXG4gICAgb25TdGVhbUVydXB0OiAoKSA9PiB7XG4gICAgICBhdWRpby5wbGF5U2Z4KCdzdGVhbScsIHsgdm9sdW1lOiAwLjU4LCBqaXR0ZXI6IDAuMDggfSk7XG4gICAgfSxcbiAgICBvblN0ZWFtSGl0OiAoKSA9PiB7XG4gICAgICBoYW5kbGVDYXVnaHQoJ3N0ZWFtJyk7XG4gICAgfSxcbiAgICBvblN0ZWFtRG9kZ2U6IChqdXN0RG9kZ2U6IGJvb2xlYW4pID0+IHtcbiAgICAgIHRyaWdnZXJFdmFkZUZlZWRiYWNrKGp1c3REb2RnZSA/ICdcdTg0QjhcdTZDMTdcdTdBODFcdTc4MzRcdUZGMDEnIDogJ1x1ODRCOFx1NkMxN1x1MzBCOVx1MzBFQ1x1MzBCOVx1MzBFQ1x1RkYwMScsIGp1c3REb2RnZSA/IDgwIDogNjAsIGp1c3REb2RnZSk7XG4gICAgfSxcbiAgICBvbkZpcmVFcnVwdDogKCkgPT4ge1xuICAgICAgYXVkaW8ucGxheVNmeCgnZmlyZUJ1cnN0JywgeyB2b2x1bWU6IDAuNzIsIGppdHRlcjogMC4wOCB9KTtcbiAgICB9LFxuICAgIG9uRmlyZUhpdDogKCkgPT4ge1xuICAgICAgaGFuZGxlQ2F1Z2h0KCdmaXJlJyk7XG4gICAgfSxcbiAgICBvbkZpcmVEb2RnZTogKGp1c3REb2RnZTogYm9vbGVhbikgPT4ge1xuICAgICAgdHJpZ2dlckV2YWRlRmVlZGJhY2soanVzdERvZGdlID8gJ1x1NzA4RVx1MzA5Mlx1N0E4MVx1NzgzNFx1RkYwMScgOiAnXHU3MDhFXHUzMEI5XHUzMEVDXHUzMEI5XHUzMEVDXHVGRjAxJywganVzdERvZGdlID8gOTAgOiA2NSwganVzdERvZGdlKTtcbiAgICB9LFxuICAgIG9uUGFuV2FybjogKCkgPT4ge1xuICAgICAgYXVkaW8ucGxheVNmeCgncGFuQ2xhdHRlcicsIHsgdm9sdW1lOiAwLjQyLCByYXRlOiAxLjI4LCBqaXR0ZXI6IDAuMDYgfSk7XG4gICAgfSxcbiAgICBvblBhbkJvdW5jZTogKCkgPT4ge1xuICAgICAgYXVkaW8ucGxheVNmeCgncGFuQ2xhdHRlcicsIHsgdm9sdW1lOiAwLjc4LCByYXRlOiAwLjk2LCBqaXR0ZXI6IDAuMDggfSk7XG4gICAgICBjYW1lcmFTaGFrZSA9IE1hdGgubWF4KGNhbWVyYVNoYWtlLCAwLjE2KTtcbiAgICB9LFxuICAgIG9uUGFuSGl0OiAoKSA9PiB7XG4gICAgICBoYW5kbGVDYXVnaHQoJ3BhbicpO1xuICAgIH0sXG4gICAgb25QYW5Eb2RnZTogKGp1c3REb2RnZTogYm9vbGVhbikgPT4ge1xuICAgICAgdHJpZ2dlckV2YWRlRmVlZGJhY2soanVzdERvZGdlID8gJ1x1MzBENVx1MzBFOVx1MzBBNFx1MzBEMVx1MzBGM1x1NTZERVx1OTA3Rlx1RkYwMScgOiAnXHUzMEQ1XHUzMEU5XHUzMEE0XHUzMEQxXHUzMEYzXHU3RDE5XHU0RTAwXHU5MUNEXHVGRjAxJywganVzdERvZGdlID8gOTUgOiA3NSwganVzdERvZGdlKTtcbiAgICB9LFxuICB9O1xuXG4gIGNvbnN0IGh1ZERhdGEgPSB7XG4gICAgc2NvcmU6IDAsXG4gICAgZGlzdGFuY2VNZXRlcnM6IDAsXG4gICAgaGlnaFNjb3JlOiAwLFxuICAgIHNwZWVkTGV2ZWw6IDEsXG4gICAgZGFzaFJhdGlvOiAxLFxuICAgIGRhc2hDb29sZG93blJlbWFpbmluZzogMCxcbiAgICBpbnZpbmNpYmxlOiBmYWxzZSxcbiAgICBkYXNoaW5nOiBmYWxzZSxcbiAgICB3YXJuaW5nVGV4dDogbnVsbCBhcyBzdHJpbmcgfCBudWxsLFxuICAgIGRhbmdlckludGVuc2l0eTogMCxcbiAgICB0aW1lOiAwLFxuICB9O1xuICBsZXQgbGF0ZXN0V2FybmluZ1RleHQ6IHN0cmluZyB8IG51bGwgPSBudWxsO1xuXG4gIGZ1bmN0aW9uIHN5bmNTbmFwc2hvdCgpOiB2b2lkIHtcbiAgICBjb25zdCBwID0gZWdnQm9keS50cmFuc2xhdGlvbigpO1xuICAgIGNvbnN0IHYgPSBlZ2dCb2R5LmxpbnZlbCgpO1xuICAgIGdhbWVTdGF0ZS5zY3JlZW4gPSBzY3JlZW47XG4gICAgZ2FtZVN0YXRlLnNjb3JlID0gTWF0aC5mbG9vcihzY29yZSk7XG4gICAgZ2FtZVN0YXRlLmhpZ2hTY29yZSA9IE1hdGguZmxvb3IoaGlnaFNjb3JlKTtcbiAgICBnYW1lU3RhdGUucGxheWVyTmFtZSA9IHBsYXllck5hbWU7XG4gICAgZ2FtZVN0YXRlLnJhbmtpbmcgPSByYW5raW5nO1xuICAgIGdhbWVTdGF0ZS5kaXN0YW5jZU1ldGVycyA9IE1hdGguZmxvb3IoZGlzdGFuY2VNZXRlcnMpO1xuICAgIGdhbWVTdGF0ZS5kb2RnZUJvbnVzID0gZG9kZ2VCb251cztcbiAgICBnYW1lU3RhdGUuY29tYm8gPSBjb21ibztcbiAgICBnYW1lU3RhdGUubWF4Q29tYm8gPSBtYXhDb21ibztcbiAgICBnYW1lU3RhdGUuZGFuZ2VySW50ZW5zaXR5ID0gcm91bmQyKGRhbmdlckludGVuc2l0eSk7XG4gICAgZ2FtZVN0YXRlLmRlYXRoQ2F1c2UgPSBkZWF0aENhdXNlO1xuICAgIGdhbWVTdGF0ZS5saXZlcyA9IHNjcmVlbiA9PT0gJ2dhbWVvdmVyJyB8fCBwZW5kaW5nR2FtZU92ZXIgPyAwIDogMTtcbiAgICBnYW1lU3RhdGUuZWxhcHNlZCA9IHJvdW5kMihlbGFwc2VkKTtcbiAgICBnYW1lU3RhdGUuZGFzaENvb2xkb3duUmF0aW8gPSAxIC0gTWF0aC5tYXgoMCwgZGFzaENvb2xkb3duVGltZXIgLyBEQVNIX0NPT0xET1dOKTtcbiAgICBnYW1lU3RhdGUucGxheWVyLnggPSByb3VuZDIocC54KTtcbiAgICBnYW1lU3RhdGUucGxheWVyLnkgPSByb3VuZDIocC55KTtcbiAgICBnYW1lU3RhdGUucGxheWVyLnogPSByb3VuZDIocC56KTtcbiAgICBnYW1lU3RhdGUucGxheWVyLnZ4ID0gcm91bmQyKHYueCk7XG4gICAgZ2FtZVN0YXRlLnBsYXllci52eSA9IHJvdW5kMih2LnkpO1xuICAgIGdhbWVTdGF0ZS5wbGF5ZXIudnogPSByb3VuZDIodi56KTtcbiAgICBnYW1lU3RhdGUucGxheWVyLmdyb3VuZGVkID0gZ3JvdW5kZWQ7XG4gICAgZ2FtZVN0YXRlLnBsYXllci5kYXNoaW5nID0gZGFzaFRpbWVyID4gMDtcbiAgICBnYW1lU3RhdGUucGxheWVyLmludmluY2libGUgPSBpbnZpbmNpYmxlVGltZXIgPiAwO1xuICAgIGdhbWVTdGF0ZS5wbGF5ZXIuaW5Db3ZlciA9IGluQ292ZXI7XG4gICAgZ2FtZVN0YXRlLmNoZWYuc3RhdGUgPSBjaGVmSGFuZC5zdGF0ZTtcbiAgICBnYW1lU3RhdGUuY2hlZi5zbGFtU3R5bGUgPSBjaGVmSGFuZC5zbGFtU3R5bGU7XG4gICAgZ2FtZVN0YXRlLmNoZWYuc2lkZSA9IGNoZWZIYW5kLnNpZGU7XG4gICAgZ2FtZVN0YXRlLmNoZWYudGVsZWdyYXBoRHVyYXRpb24gPSByb3VuZDMoY2hlZkhhbmQuY3VycmVudFRlbGVncmFwaER1cmF0aW9uKTtcbiAgICBnYW1lU3RhdGUuY2hlZi5sdW5nZUR1cmF0aW9uID0gcm91bmQzKGNoZWZIYW5kLmN1cnJlbnRMdW5nZUR1cmF0aW9uKTtcbiAgICBnYW1lU3RhdGUuY2hlZi5zcGVlZExldmVsID0gY2hlZkhhbmQuc3BlZWRMZXZlbDtcbiAgICBnYW1lU3RhdGUuY2hlZi54ID0gcm91bmQyKGNoZWZIYW5kLnJvb3QucG9zaXRpb24ueCk7XG4gICAgZ2FtZVN0YXRlLmNoZWYueSA9IHJvdW5kMihjaGVmSGFuZC5yb290LnBvc2l0aW9uLnkpO1xuICAgIGdhbWVTdGF0ZS5jaGVmLnogPSByb3VuZDIoY2hlZkhhbmQucm9vdC5wb3NpdGlvbi56KTtcbiAgICBnYW1lU3RhdGUuY2hlZi5kaXN0YW5jZUJlaGluZCA9IHJvdW5kMihjaGVmSGFuZC5kaXN0YW5jZUJlaGluZCk7XG4gICAgZ2FtZVN0YXRlLmNoZWYuZHVhbEhhbmRzQWN0aXZlID0gY2hlZkhhbmQuZHVhbEhhbmRzQWN0aXZlO1xuICAgIGdhbWVTdGF0ZS5jaGVmLmFjdGl2ZUhhbmRzID0gY2hlZkhhbmQuYWN0aXZlSGFuZHNDb3VudDtcbiAgfVxuXG4gIGZ1bmN0aW9uIHN0ZXBTaW11bGF0aW9uKGR0OiBudW1iZXIsIGFsbG93U2xvd01vID0gdHJ1ZSk6IHZvaWQge1xuICAgIGxldCBzaW1EdCA9IGR0O1xuICAgIGlmIChhbGxvd1Nsb3dNbyAmJiBzY3JlZW4gPT09ICdwbGF5aW5nJyAmJiAhcGVuZGluZ0dhbWVPdmVyICYmIHNsb3dNb1RpbWVyID4gMCkge1xuICAgICAgc2xvd01vVGltZXIgPSBNYXRoLm1heCgwLCBzbG93TW9UaW1lciAtIGR0KTtcbiAgICAgIHNpbUR0ID0gZHQgKiBzbG93TW9GYWN0b3I7XG4gICAgICBpZiAoc2xvd01vVGltZXIgPD0gMCkge1xuICAgICAgICBzbG93TW9GYWN0b3IgPSAxO1xuICAgICAgfVxuICAgIH1cblxuICAgIHRvdGFsVGltZSArPSBzaW1EdDtcblxuICAgIGlmIChzY3JlZW4gPT09ICd0aXRsZScpIHtcbiAgICAgIGVnZ1Bpdm90LnZpc2libGUgPSB0cnVlO1xuICAgICAgY29uc3QgYm91bmNlID0gTWF0aC5hYnMoTWF0aC5zaW4odG90YWxUaW1lICogMy40KSkgKiAwLjA3O1xuICAgICAgZWdnUGl2b3QucG9zaXRpb24uc2V0KDAsIEVHR19SQURJVVMgKyBib3VuY2UsIDAuMzUpO1xuICAgICAgdGl0bGVFdWxlci5zZXQoTWF0aC5zaW4odG90YWxUaW1lICogMi42KSAqIDAuMTYsIE1hdGguUEkgKyBNYXRoLnNpbih0b3RhbFRpbWUgKiAyLjEpICogMC4yOCwgTWF0aC5zaW4odG90YWxUaW1lICogNC42KSAqIDAuMjQpO1xuICAgICAgZWdnU3Bpbkdyb3VwLnF1YXRlcm5pb24uc2V0RnJvbUV1bGVyKHRpdGxlRXVsZXIpO1xuICAgICAgY29uc3QgdGl0bGVTdXBwb3J0SCA9IGNvbXB1dGVFZ2dTdXBwb3J0SGVpZ2h0KGVnZ1NwaW5Hcm91cC5xdWF0ZXJuaW9uKTtcbiAgICAgIGVnZ1NwaW5Hcm91cC5wb3NpdGlvbi55ID0gdGl0bGVTdXBwb3J0SCAtIEVHR19SQURJVVM7XG4gICAgICBjaGVmSGFuZC51cGRhdGVJZGxlKHRvdGFsVGltZSk7XG4gICAgICBraXRjaGVuLnVwZGF0ZSgwLCAwLCB0b3RhbFRpbWUsIDEpO1xuICAgICAgZWZmZWN0cy51cGRhdGVQbGF5ZXJBdXJhKFxuICAgICAgICBzaW1EdCxcbiAgICAgICAgdG90YWxUaW1lLFxuICAgICAgICAwLFxuICAgICAgICBFR0dfUkFESVVTICsgYm91bmNlLFxuICAgICAgICAwLjM1LFxuICAgICAgICAwLFxuICAgICAgICBmYWxzZSxcbiAgICAgICAgdHJ1ZSxcbiAgICAgICAgZWdnU3Bpbkdyb3VwLnF1YXRlcm5pb24sXG4gICAgICAgIEVHR19SQURJVVMgKyBib3VuY2UgKyBlZ2dTcGluR3JvdXAucG9zaXRpb24ueSxcbiAgICAgICk7XG4gICAgICBlZmZlY3RzLnVwZGF0ZShzaW1EdCwgdG90YWxUaW1lLCAwKTtcblxuICAgICAgY2FtZXJhLnBvc2l0aW9uLnNldChNYXRoLnNpbih0b3RhbFRpbWUgKiAwLjQ1KSAqIDAuNDUsIDIuNDUsIDQuNzUpO1xuICAgICAgY2FtZXJhLmxvb2tBdCgwLCAwLjgyLCAtOCk7XG4gICAgICBrZXlMaWdodC5wb3NpdGlvbi5zZXQoMy41LCA5LjUsIDQuNSk7XG4gICAgICBrZXlMaWdodC50YXJnZXQucG9zaXRpb24uc2V0KDAsIDAsIC00KTtcbiAgICAgIHN5bmNTbmFwc2hvdCgpO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIGlmIChzY3JlZW4gPT09ICdnYW1lb3ZlcicpIHtcbiAgICAgIGVmZmVjdHMudXBkYXRlKHNpbUR0LCB0b3RhbFRpbWUsIGNyYWNrUG9zLnopO1xuICAgICAga2l0Y2hlbi51cGRhdGUoY3JhY2tQb3MueCwgY3JhY2tQb3MueiwgdG90YWxUaW1lLCBjaGVmSGFuZC5zcGVlZExldmVsKTtcbiAgICAgIHVpLnVwZGF0ZUdhbWVPdmVyUmV2ZWFsKGR0KTtcblxuICAgICAgLy8gR2VudGxlIGNpbmVtYXRpYyBjYW1lcmEgc2V0dGxlIGZyYW1pbmcgdGhlIHNjYXR0ZXJlZCBzaGVsbHMgJiB5b2xrIHNwbGF0XG4gICAgICBjb25zdCBkcmlmdFggPSBNYXRoLnNpbih0b3RhbFRpbWUgKiAwLjY1KSAqIDAuMTg7XG4gICAgICBjYW1lcmEucG9zaXRpb24ueCA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKGNhbWVyYS5wb3NpdGlvbi54LCBjcmFja1Bvcy54ICogMC43OCArIGNyYWNrVGlsdERpciAqIDAuNTUgKyBkcmlmdFgsIE1hdGgubWluKDEsIGR0ICogMykpO1xuICAgICAgY2FtZXJhLnBvc2l0aW9uLnkgPSBUSFJFRS5NYXRoVXRpbHMubGVycChjYW1lcmEucG9zaXRpb24ueSwgMi4yNSwgTWF0aC5taW4oMSwgZHQgKiAzKSk7XG4gICAgICBjYW1lcmEucG9zaXRpb24ueiA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKGNhbWVyYS5wb3NpdGlvbi56LCBjcmFja1Bvcy56ICsgMy42NSwgTWF0aC5taW4oMSwgZHQgKiAzKSk7XG4gICAgICBjYW1lcmEubG9va0F0KGNyYWNrUG9zLngsIDAuMjIsIGNyYWNrUG9zLnogLSAwLjE1KTtcbiAgICAgIGNhbWVyYS5yb3RhdGVaKGNyYWNrVGlsdERpciAqIDAuMDM1KTtcblxuICAgICAgc3luY1NuYXBzaG90KCk7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgLy8gUGxheWluZyBzdGF0ZVxuICAgIGlmIChwZW5kaW5nR2FtZU92ZXIpIHtcbiAgICAgIGNyYWNrRWxhcHNlZCArPSBkdDtcbiAgICAgIGNyYWNrRGVsYXlUaW1lciAtPSBkdDtcblxuICAgICAgLy8gVHJ1ZSBkcmFtYXRpYyBzbG93LW1vdGlvbiBjdXJ2ZTpcbiAgICAgIC8vIDAuMDAuLjAuMTJzOiBJbXBhY3QgaGl0LXN0b3AgZnJlZXplICgwLjAyNXgpXG4gICAgICAvLyAwLjEyLi4xLjQ4czogRGVlcCBidWxsZXQtdGltZSBzbG93IG1vdGlvbiAoMC4xNXggLT4gMC4yNHgpIGFzIHNoZWxsIGhhbHZlcywgc2hhcmRzLCAmIHlvbGsgZHJpZnQgYXBhcnRcbiAgICAgIC8vIDEuNDguLjIuMjJzOiBTbW9vdGggY2luZW1hdGljIGVhc2Utb3V0ICgwLjI0eCAtPiAwLjc4eCkgdG8gc2V0dGxlIGJlZm9yZSBHYW1lIE92ZXJcbiAgICAgIGxldCB2ZnhTY2FsZSA9IDEuMDtcbiAgICAgIGlmIChhbGxvd1Nsb3dNbykge1xuICAgICAgICBpZiAoY3JhY2tFbGFwc2VkIDwgMC4xMikge1xuICAgICAgICAgIHZmeFNjYWxlID0gMC4wMjU7XG4gICAgICAgIH0gZWxzZSBpZiAoY3JhY2tFbGFwc2VkIDwgMS40OCkge1xuICAgICAgICAgIGNvbnN0IGsgPSAoY3JhY2tFbGFwc2VkIC0gMC4xMikgLyAxLjM2O1xuICAgICAgICAgIHZmeFNjYWxlID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAoMC4xNSwgMC4yNCwgayk7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgY29uc3QgayA9IE1hdGgubWluKDEsIChjcmFja0VsYXBzZWQgLSAxLjQ4KSAvIDAuNzQpO1xuICAgICAgICAgIHZmeFNjYWxlID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAoMC4yNCwgMC43OCwgayAqIGspO1xuICAgICAgICB9XG4gICAgICB9XG5cbiAgICAgIGNvbnN0IHNsb3dEdCA9IGR0ICogdmZ4U2NhbGU7XG4gICAgICBlZmZlY3RzLnVwZGF0ZShzbG93RHQsIHRvdGFsVGltZSwgY3JhY2tQb3Mueik7XG4gICAgICBraXRjaGVuLnVwZGF0ZShjcmFja1Bvcy54LCBjcmFja1Bvcy56LCB0b3RhbFRpbWUsIGNoZWZIYW5kLnNwZWVkTGV2ZWwpO1xuICAgICAgdWkudXBkYXRlQ3JhY2tGeChkdCk7XG5cbiAgICAgIC8vIFNoYXJwIGluaXRpYWwgaW1wYWN0IHNoYWtlIGRlY2F5aW5nIGZhc3QgZHVyaW5nIGhpdC1zdG9wLCB0aGVuIHNpbGt5IHNsb3ctbW90aW9uIG9yYml0YWwgY2xvc2UtdXBcbiAgICAgIGNhbWVyYVNoYWtlID0gTWF0aC5tYXgoMCwgY2FtZXJhU2hha2UgLSBkdCAqIDIuOCk7XG4gICAgICBmb3ZLaWNrID0gTWF0aC5tYXgoMCwgZm92S2ljayAtIGR0ICogMTYpO1xuICAgICAgY29uc3Qgc2hha2VYID0gKE1hdGgucmFuZG9tKCkgLSAwLjUpICogY2FtZXJhU2hha2U7XG4gICAgICBjb25zdCBzaGFrZVkgPSAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiBjYW1lcmFTaGFrZTtcblxuICAgICAgY29uc3Qgb3JiaXRQcm9ncmVzcyA9IE1hdGgubWluKDEsIGNyYWNrRWxhcHNlZCAvIDIuMSk7XG4gICAgICBjb25zdCBvcmJpdEVhc2UgPSAxIC0gTWF0aC5wb3coMSAtIG9yYml0UHJvZ3Jlc3MsIDIpO1xuICAgICAgY29uc3Qgb3JiaXRBbmdsZSA9IGNyYWNrVGlsdERpciAqICgwLjE2ICsgb3JiaXRFYXNlICogMC40Mik7XG4gICAgICBjb25zdCBjYW1EaXN0ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAoMy4yNSwgMi43Miwgb3JiaXRFYXNlKTtcbiAgICAgIGNvbnN0IHRhcmdldENhbVggPSBjcmFja1Bvcy54ICsgTWF0aC5zaW4ob3JiaXRBbmdsZSkgKiBjYW1EaXN0O1xuICAgICAgY29uc3QgdGFyZ2V0Q2FtWSA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKDIuMDUsIDEuNzIsIG9yYml0RWFzZSk7XG4gICAgICBjb25zdCB0YXJnZXRDYW1aID0gY3JhY2tQb3MueiArIE1hdGguY29zKG9yYml0QW5nbGUpICogY2FtRGlzdDtcbiAgICAgIGNvbnN0IGNhbUxlcnAgPSBNYXRoLm1pbigxLCBkdCAqIDQuNCk7XG5cbiAgICAgIGNhbWVyYS5wb3NpdGlvbi54ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAoY2FtZXJhLnBvc2l0aW9uLngsIHRhcmdldENhbVgsIGNhbUxlcnApICsgc2hha2VYO1xuICAgICAgY2FtZXJhLnBvc2l0aW9uLnkgPSBUSFJFRS5NYXRoVXRpbHMubGVycChjYW1lcmEucG9zaXRpb24ueSwgdGFyZ2V0Q2FtWSwgY2FtTGVycCkgKyBzaGFrZVk7XG4gICAgICBjYW1lcmEucG9zaXRpb24ueiA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKGNhbWVyYS5wb3NpdGlvbi56LCB0YXJnZXRDYW1aLCBjYW1MZXJwKTtcbiAgICAgIGNhbWVyYS5sb29rQXQoY3JhY2tQb3MueCwgMC4zNCwgY3JhY2tQb3MueiAtIDAuMDgpO1xuXG4gICAgICBjb25zdCB0aWx0UmFtcCA9IE1hdGgubWluKDEsIGNyYWNrRWxhcHNlZCAvIDAuMTQpO1xuICAgICAgY29uc3QgdGlsdEVhc2UgPSBNYXRoLm1heCgwLjMyLCAxIC0gTWF0aC5tYXgoMCwgY3JhY2tFbGFwc2VkIC0gMS4zNSkgKiAwLjY1KTtcbiAgICAgIGNhbWVyYS5yb3RhdGVaKGNyYWNrVGlsdERpciAqIDAuMDg1ICogdGlsdFJhbXAgKiB0aWx0RWFzZSk7XG5cbiAgICAgIGNvbnN0IHRhcmdldEZvdiA9IDQzICsgZm92S2ljaztcbiAgICAgIGlmIChNYXRoLmFicyhjYW1lcmEuZm92IC0gdGFyZ2V0Rm92KSA+IDAuMDUpIHtcbiAgICAgICAgY2FtZXJhLmZvdiA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKGNhbWVyYS5mb3YsIHRhcmdldEZvdiwgTWF0aC5taW4oMSwgZHQgKiA4LjApKTtcbiAgICAgICAgY2FtZXJhLnVwZGF0ZVByb2plY3Rpb25NYXRyaXgoKTtcbiAgICAgIH1cblxuICAgICAgaWYgKGNyYWNrRGVsYXlUaW1lciA8PSAwKSB7XG4gICAgICAgIHBlbmRpbmdHYW1lT3ZlciA9IGZhbHNlO1xuICAgICAgICBzY3JlZW4gPSAnZ2FtZW92ZXInO1xuICAgICAgICBjbGVhclRvdWNoSW5wdXQoKTtcbiAgICAgICAgdWkuc2hvd0dhbWVPdmVyKFxuICAgICAgICAgIHNjb3JlLFxuICAgICAgICAgIGRpc3RhbmNlTWV0ZXJzLFxuICAgICAgICAgIGRvZGdlQm9udXMsXG4gICAgICAgICAgaGlnaFNjb3JlLFxuICAgICAgICAgIGlzTmV3UmVjb3JkLFxuICAgICAgICAgIGRlYXRoQ2F1c2UsXG4gICAgICAgICAgcmFua2luZyxcbiAgICAgICAgICBsYXN0UmVjb3JkZWRFbnRyeUlkLFxuICAgICAgICAgIGxhc3RSYW5rSW5kZXgsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgICBzeW5jU25hcHNob3QoKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBlbGFwc2VkICs9IHNpbUR0O1xuICAgIGlmIChkYXNoQ29vbGRvd25UaW1lciA+IDApIGRhc2hDb29sZG93blRpbWVyID0gTWF0aC5tYXgoMCwgZGFzaENvb2xkb3duVGltZXIgLSBzaW1EdCk7XG4gICAgaWYgKGludmluY2libGVUaW1lciA+IDApIGludmluY2libGVUaW1lciA9IE1hdGgubWF4KDAsIGludmluY2libGVUaW1lciAtIHNpbUR0KTtcbiAgICBpZiAoanVtcEJ1ZmZlclRpbWVyID4gMCkganVtcEJ1ZmZlclRpbWVyID0gTWF0aC5tYXgoMCwganVtcEJ1ZmZlclRpbWVyIC0gc2ltRHQpO1xuICAgIGlmIChjb21ib1RpbWVyID4gMCkge1xuICAgICAgY29tYm9UaW1lciAtPSBzaW1EdDtcbiAgICAgIGlmIChjb21ib1RpbWVyIDw9IDApIGNvbWJvID0gMDtcbiAgICB9XG5cbiAgICBjb25zdCBwb3MgPSBlZ2dCb2R5LnRyYW5zbGF0aW9uKCk7XG4gICAgY29uc3QgdmVsID0gZWdnQm9keS5saW52ZWwoKTtcblxuICAgIC8vIEdyb3VuZCBjaGVjayAoY291bnRlciBzdXJmYWNlIGF0IHk9MCwgb3Igc3RhbmRpbmcgb24gY3V0dGluZyBib2FyZCBhdCB5PTAuMjYpXG4gICAgZ3JvdW5kZWQgPSBwb3MueSA8PSBFR0dfUkFESVVTICsgMC4wNiB8fCAoTWF0aC5hYnModmVsLnkpIDwgMC4yNSAmJiBwb3MueSA8IDAuNzIpO1xuICAgIGlmIChncm91bmRlZCkge1xuICAgICAgY295b3RlVGltZXIgPSAwLjE1O1xuICAgICAgaWYgKCF3YXNHcm91bmRlZCAmJiB2ZWwueSA8PSAwLjEpIHtcbiAgICAgICAgYXVkaW8ucGxheVNmeCgnbGFuZCcsIHsgdm9sdW1lOiAwLjQ4LCBqaXR0ZXI6IDAuMSB9KTtcbiAgICAgIH1cbiAgICB9IGVsc2Uge1xuICAgICAgY295b3RlVGltZXIgPSBNYXRoLm1heCgwLCBjb3lvdGVUaW1lciAtIHNpbUR0KTtcbiAgICB9XG4gICAgd2FzR3JvdW5kZWQgPSBncm91bmRlZDtcblxuICAgIC8vIFNwZWVkIHNjYWxlcyBnZW50bHkgdXAgdG8gfjIwMDBtLCB0aGVuIHJhbXBzIHVwIG5vcm1hbGx5IGFmdGVyIDIwMDBtXG4gICAgY29uc3QgYmFzZUZvcndhcmRTcGVlZCA9IGNvbXB1dGVCYXNlRm9yd2FyZFNwZWVkKCk7XG4gICAgY29uc3QgbGF0ZXJhbFNwZWVkID0gOC42O1xuICAgIGNvbnN0IG1vdmUgPSByZWFkTW92ZW1lbnRBeGVzKCk7XG5cbiAgICBsZXQgdGFyZ2V0VnggPSBtb3ZlLnggKiBsYXRlcmFsU3BlZWQ7XG4gICAgbGV0IHRhcmdldFZ6ID0gLShiYXNlRm9yd2FyZFNwZWVkIC0gbW92ZS56ICogMi44KTtcblxuICAgIGNvbnN0IGlzRGFzaGluZyA9IGRhc2hUaW1lciA+IDA7XG4gICAgY29uc3QgaXNJbnZpbmNpYmxlID0gaW52aW5jaWJsZVRpbWVyID4gMDtcblxuICAgIGlmIChkYXNoVGltZXIgPiAwKSB7XG4gICAgICBkYXNoVGltZXIgPSBNYXRoLm1heCgwLCBkYXNoVGltZXIgLSBzaW1EdCk7XG4gICAgICAvLyBTbW9vdGhseSB0YXBlcmVkIGhpZ2gtc3BlZWQgZGFzaCBidXJzdCBmb3IgZXhoaWxhcmF0aW5nIGRpc3RhbmNlXG4gICAgICBjb25zdCBkYXNoUmF0aW9MZWZ0ID0gZGFzaFRpbWVyIC8gREFTSF9EVVJBVElPTjtcbiAgICAgIGNvbnN0IGRhc2hTcGVlZCA9IGJhc2VGb3J3YXJkU3BlZWQgKyAxMC41ICsgZGFzaFJhdGlvTGVmdCAqIDUuMjtcbiAgICAgIHRhcmdldFZ4ID0gZGFzaERpclggKiBkYXNoU3BlZWQ7XG4gICAgICB0YXJnZXRWeiA9IGRhc2hEaXJaICogZGFzaFNwZWVkO1xuXG4gICAgICBkYXNoUHVmZkFjY3VtICs9IHNpbUR0O1xuICAgICAgaWYgKGRhc2hQdWZmQWNjdW0gPj0gMC4wMjgpIHtcbiAgICAgICAgZGFzaFB1ZmZBY2N1bSA9IDA7XG4gICAgICAgIGVmZmVjdHMuc3Bhd25EYXNoUHVmZihwb3MueCwgcG9zLnkgLSBFR0dfUkFESVVTLCBwb3Mueik7XG4gICAgICB9XG4gICAgICBhZnRlcmltYWdlQWNjdW0gKz0gc2ltRHQ7XG4gICAgICBpZiAoYWZ0ZXJpbWFnZUFjY3VtID49IDAuMDQ1KSB7XG4gICAgICAgIGFmdGVyaW1hZ2VBY2N1bSA9IDA7XG4gICAgICAgIGVmZmVjdHMuc3Bhd25EYXNoQWZ0ZXJpbWFnZShcbiAgICAgICAgICBwb3MueCxcbiAgICAgICAgICBwb3MueSArIGVnZ1NwaW5Hcm91cC5wb3NpdGlvbi55LFxuICAgICAgICAgIHBvcy56LFxuICAgICAgICAgIGVnZ1NwaW5Hcm91cC5xdWF0ZXJuaW9uLFxuICAgICAgICApO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIEFwcGx5IHJlc3BvbnNpdmUgdmVsb2NpdHkgd2l0aCBjcmlzcCBhY2NlbGVyYXRpb24gKGV4dHJhIHNuYXBweSBkdXJpbmcgZGFzaCAmIHR1cm5zKVxuICAgIGNvbnN0IGFjY2VsID0gaXNEYXNoaW5nID8gMjggOiBncm91bmRlZCA/IDIwIDogMTIuNTtcbiAgICBjb25zdCBuZXh0VnggPSBUSFJFRS5NYXRoVXRpbHMubGVycCh2ZWwueCwgdGFyZ2V0VngsIE1hdGgubWluKDEsIHNpbUR0ICogYWNjZWwpKTtcbiAgICBjb25zdCBuZXh0VnogPSBUSFJFRS5NYXRoVXRpbHMubGVycCh2ZWwueiwgdGFyZ2V0VnosIE1hdGgubWluKDEsIHNpbUR0ICogYWNjZWwpKTtcbiAgICBsZXQgbmV4dFZ5ID0gdmVsLnk7XG5cbiAgICAvLyBKdW1wIGV4ZWN1dGlvblxuICAgIGlmIChqdW1wQnVmZmVyVGltZXIgPiAwICYmIGNveW90ZVRpbWVyID4gMCkge1xuICAgICAgbmV4dFZ5ID0gMTAuNDtcbiAgICAgIGp1bXBCdWZmZXJUaW1lciA9IDA7XG4gICAgICBjb3lvdGVUaW1lciA9IDA7XG4gICAgICBncm91bmRlZCA9IGZhbHNlO1xuICAgICAgYXVkaW8ucGxheVNmeCgnanVtcCcsIHsgdm9sdW1lOiAwLjcyLCBqaXR0ZXI6IDAuMSB9KTtcbiAgICAgIG5hdmlnYXRvci52aWJyYXRlPy4oMTApO1xuICAgIH1cblxuICAgIHJhcGllclZlYy54ID0gbmV4dFZ4O1xuICAgIHJhcGllclZlYy55ID0gbmV4dFZ5O1xuICAgIHJhcGllclZlYy56ID0gbmV4dFZ6O1xuICAgIGVnZ0JvZHkuc2V0TGludmVsKHJhcGllclZlYywgdHJ1ZSk7XG5cbiAgICAvLyBTdGVwIFJhcGllciBmaXhlZCBwaHlzaWNzXG4gICAgcmFwaWVyV29ybGQuc3RlcCgpO1xuXG4gICAgLy8gQ2xhbXAgZWdnIHNhZmVseSBvbnRvIHRoZSB3b29kZW4gY291bnRlciB3aWR0aFxuICAgIGNvbnN0IG5ld1BvcyA9IGVnZ0JvZHkudHJhbnNsYXRpb24oKTtcbiAgICBjb25zdCBjbGFtcGVkWCA9IFRIUkVFLk1hdGhVdGlscy5jbGFtcChuZXdQb3MueCwgLShDT1VOVEVSX0hBTEZfV0lEVEggLSAwLjM2KSwgQ09VTlRFUl9IQUxGX1dJRFRIIC0gMC4zNik7XG4gICAgaWYgKGNsYW1wZWRYICE9PSBuZXdQb3MueCB8fCBuZXdQb3MueSA8IEVHR19SQURJVVMpIHtcbiAgICAgIHJhcGllclZlYy54ID0gY2xhbXBlZFg7XG4gICAgICByYXBpZXJWZWMueSA9IG5ld1Bvcy55IDwgRUdHX1JBRElVUyA/IEVHR19SQURJVVMgOiBuZXdQb3MueTtcbiAgICAgIHJhcGllclZlYy56ID0gbmV3UG9zLno7XG4gICAgICBlZ2dCb2R5LnNldFRyYW5zbGF0aW9uKHJhcGllclZlYywgdHJ1ZSk7XG4gICAgfVxuXG4gICAgY29uc3QgcCA9IGVnZ0JvZHkudHJhbnNsYXRpb24oKTtcbiAgICBjb25zdCB2ID0gZWdnQm9keS5saW52ZWwoKTtcblxuICAgIGlmICh2LnogPiAtMi4yICYmICFpc0Rhc2hpbmcpIHtcbiAgICAgIGNoZWZIYW5kLnB1bGxDbG9zZXIoc2ltRHQgKiAxLjM1KTtcbiAgICB9XG5cbiAgICAvLyBEaXN0YW5jZSAmIHNjb3JlIHByb2dyZXNzaW9uXG4gICAgY29uc3QgbmV3RGlzdCA9IE1hdGgubWF4KGRpc3RhbmNlTWV0ZXJzLCAtcC56KTtcbiAgICBkaXN0YW5jZU1ldGVycyA9IG5ld0Rpc3Q7XG4gICAgc2NvcmUgPSBkaXN0YW5jZU1ldGVycyAqIDEwICsgZG9kZ2VCb251cztcblxuICAgIC8vIENoZWNrIGlmIGVnZyBpcyBzaGVsdGVyZWQgaW5zaWRlIGEgUG90QXJjaCBjb3ZlciB0dW5uZWxcbiAgICBjb25zdCBjb3ZlclpvbmUgPSBraXRjaGVuLmdldENvdmVyWm9uZUF0KHAueCwgcC55LCBwLnopO1xuICAgIGluQ292ZXIgPSBjb3ZlclpvbmUgIT09IG51bGw7XG5cbiAgICAvLyBVcGRhdGUgQ2hlZiBIYW5kIEFJICh1c2VzIGhvaXN0ZWQgY2FsbGJhY2tzIFx1MjAxNCB6ZXJvIHBlci1mcmFtZSBjbG9zdXJlIGFsbG9jYXRpb25zKVxuICAgIGNoZWZIYW5kLnVwZGF0ZShcbiAgICAgIHNpbUR0LFxuICAgICAgZWxhcHNlZCxcbiAgICAgIGRpc3RhbmNlTWV0ZXJzLFxuICAgICAgc2NvcmUsXG4gICAgICBwLngsXG4gICAgICBwLnksXG4gICAgICBwLnosXG4gICAgICB2LnosXG4gICAgICBjb3ZlclpvbmUsXG4gICAgICBpc0ludmluY2libGUsXG4gICAgICBjaGVmQ2FsbGJhY2tzLFxuICAgICk7XG5cbiAgICAvLyBVcGRhdGUga2l0Y2hlbiBoYXphcmRzIChyb2xsaW5nIGNoZWYga25pdmVzLCBob3Qgc3RlYW0gdmVudHMsIHN0b3ZlIGZpcmUgYnVyc3RzLCBmYWxsaW5nIGZyeWluZyBwYW5zKVxuICAgIGNvbnN0IGhhemFyZFN0YXR1cyA9IGtpdGNoZW4udXBkYXRlSGF6YXJkcyhcbiAgICAgIHNpbUR0LFxuICAgICAgdG90YWxUaW1lLFxuICAgICAgcC54LFxuICAgICAgcC55LFxuICAgICAgcC56LFxuICAgICAgaXNJbnZpbmNpYmxlLFxuICAgICAgIXBlbmRpbmdHYW1lT3ZlcixcbiAgICAgIGhhemFyZENhbGxiYWNrcyxcbiAgICApO1xuXG4gICAgLy8gU21vb3RoIGNvbWJpbmVkIHByb3hpbWl0eSB0ZW5zaW9uICgwLi4xKVxuICAgIGNvbnN0IHJhd0RhbmdlciA9IE1hdGgubWF4KGNoZWZIYW5kLmRhbmdlckxldmVsLCBoYXphcmRTdGF0dXMuaGF6YXJkRGFuZ2VyKTtcbiAgICBkYW5nZXJJbnRlbnNpdHkgPSBUSFJFRS5NYXRoVXRpbHMubGVycChkYW5nZXJJbnRlbnNpdHksIHJhd0RhbmdlciwgTWF0aC5taW4oMSwgZHQgKiA4KSk7XG5cbiAgICAvLyBVcGRhdGUgZWdnIHZpc3VhbCB0cmFuc2Zvcm06IGdlbnVpbmUgY29udGludW91cyAzRCByb2xsaW5nICsgb3ZvaWQgZ3JvdW5kIGNvbnRhY3QgKyBkYXNoIHNxdWFzaC9zdHJldGNoIVxuICAgIGNvbnN0IHRyZW1ibGVBbXAgPSBkYW5nZXJJbnRlbnNpdHkgPiAwLjQ1ICYmICFpc0ludmluY2libGUgPyAoZGFuZ2VySW50ZW5zaXR5IC0gMC40NSkgKiAwLjA1NSA6IDA7XG4gICAgY29uc3Qgaml0dGVyWCA9IHRyZW1ibGVBbXAgPiAwID8gKE1hdGgucmFuZG9tKCkgLSAwLjUpICogdHJlbWJsZUFtcCA6IDA7XG4gICAgY29uc3Qgaml0dGVyWiA9IHRyZW1ibGVBbXAgPiAwID8gKE1hdGgucmFuZG9tKCkgLSAwLjUpICogdHJlbWJsZUFtcCA6IDA7XG4gICAgZWdnUGl2b3QucG9zaXRpb24uc2V0KHAueCArIGppdHRlclgsIHAueSwgcC56ICsgaml0dGVyWik7XG5cbiAgICBjb25zdCBob3JpelNwZWVkID0gTWF0aC5oeXBvdCh2LngsIHYueik7XG4gICAgd29iYmxlVGltZSArPSBzaW1EdCAqIChob3JpelNwZWVkICogMS40ICsgMik7XG4gICAgaWYgKGhvcml6U3BlZWQgPiAwLjA1KSB7XG4gICAgICAvLyBXb3JsZC1zcGFjZSByb2xsaW5nIGF4aXMgcGVycGVuZGljdWxhciB0byB0cmF2ZWw6IHVwICgwLDEsMCkgXHUwMEQ3IHZlbCAodngsMCx2eikgPSAodnosIDAsIC12eClcbiAgICAgIHJvbGxBeGlzLnNldCh2LnogLyBob3JpelNwZWVkLCAwLCAtdi54IC8gaG9yaXpTcGVlZCk7XG4gICAgICBjb25zdCBjdXJyZW50U3VwcG9ydEggPSBjb21wdXRlRWdnU3VwcG9ydEhlaWdodChlZ2dSb2xsUXVhdCk7XG4gICAgICBjb25zdCByb2xsRmFjdG9yID0gaXNEYXNoaW5nID8gMS40MiA6IGdyb3VuZGVkID8gMS4xMiA6IDAuNzU7XG4gICAgICBjb25zdCBkVGhldGEgPSAoaG9yaXpTcGVlZCAqIHNpbUR0IC8gY3VycmVudFN1cHBvcnRIKSAqIHJvbGxGYWN0b3I7XG4gICAgICByb2xsRGVsdGFRdWF0LnNldEZyb21BeGlzQW5nbGUocm9sbEF4aXMsIGRUaGV0YSk7XG4gICAgICBlZ2dSb2xsUXVhdC5wcmVtdWx0aXBseShyb2xsRGVsdGFRdWF0KTtcblxuICAgICAgLy8gU3VidGxlIG92b2lkIHByZWNlc3Npb24gd29iYmxlIHNvIHRoZSByb2xsaW5nIGZlZWxzIHVubWlzdGFrYWJseSBlZ2ctc2hhcGVkXG4gICAgICBjb25zdCB3b2JibGVZYXcgPSAoTWF0aC5zaW4od29iYmxlVGltZSAqIDEuMzUpICogMC40NSArIHYueCAqIDAuMDYpICogc2ltRHQ7XG4gICAgICByb2xsQXhpcy5zZXQoMCwgMSwgMCk7XG4gICAgICByb2xsRGVsdGFRdWF0LnNldEZyb21BeGlzQW5nbGUocm9sbEF4aXMsIHdvYmJsZVlhdyk7XG4gICAgICBlZ2dSb2xsUXVhdC5wcmVtdWx0aXBseShyb2xsRGVsdGFRdWF0KTtcbiAgICAgIGVnZ1JvbGxRdWF0Lm5vcm1hbGl6ZSgpO1xuICAgIH1cblxuICAgIGVnZ1NwaW5Hcm91cC5xdWF0ZXJuaW9uLmNvcHkoZWdnUm9sbFF1YXQpO1xuICAgIGNvbnN0IHN1cHBvcnRIID0gY29tcHV0ZUVnZ1N1cHBvcnRIZWlnaHQoZWdnUm9sbFF1YXQpO1xuICAgIGVnZ1NwaW5Hcm91cC5wb3NpdGlvbi55ID0gc3VwcG9ydEggLSBFR0dfUkFESVVTO1xuXG4gICAgY29uc3Qgc3RyZXRjaFkgPSBpc0Rhc2hpbmcgPyAwLjg0IDogIWdyb3VuZGVkID8gMS4xMiA6IDEuMDtcbiAgICBjb25zdCBzdHJldGNoWFogPSAxIC8gTWF0aC5zcXJ0KHN0cmV0Y2hZKTtcbiAgICBlZ2dUYXJnZXRTY2FsZS5zZXQoc3RyZXRjaFhaLCBzdHJldGNoWSwgc3RyZXRjaFhaKTtcbiAgICBlZ2dQaXZvdC5zY2FsZS5sZXJwKGVnZ1RhcmdldFNjYWxlLCBNYXRoLm1pbigxLCBkdCAqIDE4KSk7XG5cbiAgICAvLyBFbmRsZXNzIHdvcmxkICYgVkZYIHVwZGF0ZXNcbiAgICBraXRjaGVuLnVwZGF0ZShwLngsIHAueiwgdG90YWxUaW1lLCBjaGVmSGFuZC5zcGVlZExldmVsKTtcbiAgICBlZmZlY3RzLnVwZGF0ZVBsYXllckF1cmEoXG4gICAgICBzaW1EdCxcbiAgICAgIHRvdGFsVGltZSxcbiAgICAgIHAueCxcbiAgICAgIHAueSxcbiAgICAgIHAueixcbiAgICAgIGRhbmdlckludGVuc2l0eSxcbiAgICAgIGlzSW52aW5jaWJsZSxcbiAgICAgIGVnZ1Bpdm90LnZpc2libGUsXG4gICAgICBlZ2dTcGluR3JvdXAucXVhdGVybmlvbixcbiAgICAgIHAueSArIGVnZ1NwaW5Hcm91cC5wb3NpdGlvbi55LFxuICAgICk7XG4gICAgZWZmZWN0cy51cGRhdGUoc2ltRHQsIHRvdGFsVGltZSwgcC56KTtcblxuICAgIC8vIFJlc3BvbnNpdmUgY2xvc2VyL2xvd2VyIHRoaXJkLXBlcnNvbiBjaGFzZSBjYW1lcmEgKyBnZW50bGUgdHVybiBiYW5raW5nICsgZGFzaCBGT1Yga2lja1xuICAgIGNhbWVyYVNoYWtlID0gTWF0aC5tYXgoMCwgY2FtZXJhU2hha2UgLSBkdCAqIDEuNjUpO1xuICAgIGZvdktpY2sgPSBNYXRoLm1heCgwLCBmb3ZLaWNrIC0gZHQgKiAxOCk7XG4gICAgY29uc3Qgc2hha2VYID0gKE1hdGgucmFuZG9tKCkgLSAwLjUpICogY2FtZXJhU2hha2U7XG4gICAgY29uc3Qgc2hha2VZID0gKE1hdGgucmFuZG9tKCkgLSAwLjUpICogY2FtZXJhU2hha2U7XG5cbiAgICAvLyBPbiBuYXJyb3cgcG9ydHJhaXQgcGhvbmVzLCBwdWxsIGNhbWVyYSBiYWNrIHNsaWdodGx5IHNvIGFsbCAzIGNvdW50ZXIgbGFuZXMgcmVtYWluIGNsZWFybHkgdmlzaWJsZVxuICAgIGNvbnN0IHBvcnRyYWl0WkJvb3N0ID0gY2FtZXJhLmFzcGVjdCA8IDAuODUgPyAoMC44NSAtIGNhbWVyYS5hc3BlY3QpICogMi40IDogMDtcbiAgICBjb25zdCB0YXJnZXRDYW1YID0gcC54ICogMC43ODtcbiAgICBjb25zdCB0YXJnZXRDYW1ZID0gMi4zNSArIChwLnkgLSBFR0dfUkFESVVTKSAqIDAuNDIgKyBwb3J0cmFpdFpCb29zdCAqIDAuMzU7XG4gICAgY29uc3QgdGFyZ2V0Q2FtWiA9IHAueiArIDQuNDUgKyBwb3J0cmFpdFpCb29zdCArIChpc0Rhc2hpbmcgPyAwLjM1IDogMCk7XG5cbiAgICBjYW1lcmEucG9zaXRpb24ueCA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKGNhbWVyYS5wb3NpdGlvbi54LCB0YXJnZXRDYW1YLCBNYXRoLm1pbigxLCBkdCAqIDkuNSkpICsgc2hha2VYO1xuICAgIGNhbWVyYS5wb3NpdGlvbi55ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAoY2FtZXJhLnBvc2l0aW9uLnksIHRhcmdldENhbVksIE1hdGgubWluKDEsIGR0ICogNy41KSkgKyBzaGFrZVk7XG4gICAgY2FtZXJhLnBvc2l0aW9uLnogPSBUSFJFRS5NYXRoVXRpbHMubGVycChjYW1lcmEucG9zaXRpb24ueiwgdGFyZ2V0Q2FtWiwgTWF0aC5taW4oMSwgZHQgKiAxMi4wKSk7XG5cbiAgICBjYW1Mb29rWCA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKGNhbUxvb2tYLCBwLnggKiAwLjcyLCBNYXRoLm1pbigxLCBkdCAqIDEwLjUpKTtcbiAgICBjb25zdCBsb29rWSA9IDAuNjIgKyAocC55IC0gRUdHX1JBRElVUykgKiAwLjI4O1xuICAgIGNhbWVyYS5sb29rQXQoY2FtTG9va1gsIGxvb2tZLCBwLnogLSA4LjUpO1xuXG4gICAgY2FtUm9sbCA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKGNhbVJvbGwsIC12LnggKiAwLjAwNTUsIE1hdGgubWluKDEsIGR0ICogNy41KSk7XG4gICAgY2FtZXJhLnJvdGF0ZVooY2FtUm9sbCk7XG5cbiAgICBjb25zdCBhc3BlY3RCb29zdCA9IGNhbWVyYS5hc3BlY3QgPCAxLjI1ID8gKDEuMjUgLSBjYW1lcmEuYXNwZWN0KSAqIDE0IDogMDtcbiAgICBjb25zdCB0YXJnZXRGb3YgPSAoaXNEYXNoaW5nID8gNjYgOiA1OCArIE1hdGgubWluKDQuNSwgZWxhcHNlZCAqIDAuMDQ1KSkgKyBhc3BlY3RCb29zdCArIGZvdktpY2s7XG4gICAgaWYgKE1hdGguYWJzKGNhbWVyYS5mb3YgLSB0YXJnZXRGb3YpID4gMC4wNSkge1xuICAgICAgY2FtZXJhLmZvdiA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKGNhbWVyYS5mb3YsIHRhcmdldEZvdiwgTWF0aC5taW4oMSwgZHQgKiAxMSkpO1xuICAgICAgY2FtZXJhLnVwZGF0ZVByb2plY3Rpb25NYXRyaXgoKTtcbiAgICB9XG5cbiAgICAvLyBLZWVwIHNoYWRvdyBmcnVzdHVtIGNlbnRlcmVkIG9uIHRoZSBwbGF5ZXJcbiAgICBrZXlMaWdodC5wb3NpdGlvbi5zZXQocC54ICsgMy41LCA5LjUsIHAueiArIDQuNSk7XG4gICAga2V5TGlnaHQudGFyZ2V0LnBvc2l0aW9uLnNldChwLngsIDAsIHAueiAtIDQpO1xuICAgIGtleUxpZ2h0LnRhcmdldC51cGRhdGVNYXRyaXhXb3JsZCgpO1xuXG4gICAgLy8gUmVjb3JkIHdhcm5pbmcgdGV4dCBmb3Igb25jZS1wZXItZnJhbWUgSFVEIGZsdXNoXG4gICAgbGF0ZXN0V2FybmluZ1RleHQgPVxuICAgICAgY2hlZkhhbmQuaXNEb3VibGVTbGFtVGVsZWdyYXBoXG4gICAgICAgID8gJ1x1MjZBMCBcdTRFMjFcdTYyNEJcdTMwNkVcdTYzMUZcdTMwN0ZcdTY0ODNcdTMwNjFcdTMwNENcdTY3NjVcdTMwOEJcdUZGMDEnXG4gICAgICAgIDogY2hlZkhhbmQuc3RhdGUgPT09ICd0ZWxlZ3JhcGgnXG4gICAgICAgICAgPyAnXHUyNkEwIFx1MzBCN1x1MzBBN1x1MzBENVx1MzA2RVx1NjI0Qlx1MzA0Q1x1OEZFQlx1MzA4Qlx1RkYwMSdcbiAgICAgICAgICA6IGhhemFyZFN0YXR1cy5rbmlmZUFwcHJvYWNoaW5nXG4gICAgICAgICAgICA/ICdcdTI2QTAgXHU1MzA1XHU0RTAxXHUzMDRDXHU4RUUyXHUzMDRDXHUzMDYzXHUzMDY2XHUzMDRGXHUzMDhCXHVGRjAxJ1xuICAgICAgICAgICAgOiBoYXphcmRTdGF0dXMucGFuQXBwcm9hY2hpbmdcbiAgICAgICAgICAgICAgPyAnXHUyNkEwIFx1MzBENVx1MzBFOVx1MzBBNFx1MzBEMVx1MzBGM1x1MzA0Q1x1OEVFMlx1MzA0Q1x1MzA4QVx1ODQzRFx1MzA2MVx1MzA4Qlx1RkYwMSdcbiAgICAgICAgICAgICAgOiBoYXphcmRTdGF0dXMuZmlyZUFwcHJvYWNoaW5nXG4gICAgICAgICAgICAgICAgPyAnXHUyNkEwIFx1MzBCM1x1MzBGM1x1MzBFRFx1MzA2RVx1NzA4RVx1MzA0Q1x1NTY3NFx1MzA0RFx1NTFGQVx1MzA1OVx1RkYwMSdcbiAgICAgICAgICAgICAgICA6IG51bGw7XG5cbiAgICBzeW5jU25hcHNob3QoKTtcbiAgfVxuXG4gIGZ1bmN0aW9uIGZsdXNoSHVkKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBpZiAoc2NyZWVuICE9PSAncGxheWluZycgfHwgcGVuZGluZ0dhbWVPdmVyKSByZXR1cm47XG4gICAgaHVkRGF0YS5zY29yZSA9IHNjb3JlO1xuICAgIGh1ZERhdGEuZGlzdGFuY2VNZXRlcnMgPSBkaXN0YW5jZU1ldGVycztcbiAgICBodWREYXRhLmhpZ2hTY29yZSA9IE1hdGgubWF4KGhpZ2hTY29yZSwgc2NvcmUpO1xuICAgIGh1ZERhdGEuc3BlZWRMZXZlbCA9IGNoZWZIYW5kLnNwZWVkTGV2ZWw7XG4gICAgaHVkRGF0YS5kYXNoUmF0aW8gPSAxIC0gZGFzaENvb2xkb3duVGltZXIgLyBEQVNIX0NPT0xET1dOO1xuICAgIGh1ZERhdGEuZGFzaENvb2xkb3duUmVtYWluaW5nID0gZGFzaENvb2xkb3duVGltZXI7XG4gICAgaHVkRGF0YS5pbnZpbmNpYmxlID0gaW52aW5jaWJsZVRpbWVyID4gMDtcbiAgICBodWREYXRhLmRhc2hpbmcgPSBkYXNoVGltZXIgPiAwO1xuICAgIGh1ZERhdGEud2FybmluZ1RleHQgPSBsYXRlc3RXYXJuaW5nVGV4dDtcbiAgICBodWREYXRhLmRhbmdlckludGVuc2l0eSA9IGRhbmdlckludGVuc2l0eTtcbiAgICBodWREYXRhLnRpbWUgPSB0b3RhbFRpbWU7XG4gICAgdWkudXBkYXRlSHVkKGh1ZERhdGEsIGR0KTtcbiAgfVxuXG4gIC8vIEV4cG9zZSBkZXRlcm1pbmlzdGljIHdpbmRvdy5nYW1lIGhhbmRsZVxuICBjb25zdCBoYW5kbGU6IEdhbWVIYW5kbGUgPSB7XG4gICAgc3RhdGU6IGdhbWVTdGF0ZSxcbiAgICBzaW0oc2Vjb25kczogbnVtYmVyKSB7XG4gICAgICBjb25zdCBzdGVwcyA9IE1hdGgubWF4KDEsIE1hdGgucm91bmQoc2Vjb25kcyAvIEZJWEVEX0RUKSk7XG4gICAgICBmb3IgKGxldCBpID0gMDsgaSA8IHN0ZXBzOyBpKyspIHtcbiAgICAgICAgc3RlcFNpbXVsYXRpb24oRklYRURfRFQsIGZhbHNlKTtcbiAgICAgIH1cbiAgICAgIGZsdXNoSHVkKHNlY29uZHMpO1xuICAgIH0sXG4gICAgcGF1c2UoKSB7XG4gICAgICBwYXVzZWQgPSB0cnVlO1xuICAgIH0sXG4gICAgcmVzdW1lKCkge1xuICAgICAgcGF1c2VkID0gZmFsc2U7XG4gICAgfSxcbiAgICBzdGFydEdhbWUoKSB7XG4gICAgICBzdGFydEdhbWUoKTtcbiAgICB9LFxuICAgIHRyaWdnZXJDYXRjaChjYXVzZT86IERlYXRoQ2F1c2UpIHtcbiAgICAgIGhhbmRsZUNhdWdodChjYXVzZSA/PyAnaGFuZCcpO1xuICAgIH0sXG4gICAgZGVidWdTZXRQcm9ncmVzcyh0YXJnZXREaXN0OiBudW1iZXIsIHRhcmdldFNjb3JlPzogbnVtYmVyKSB7XG4gICAgICBkaXN0YW5jZU1ldGVycyA9IE1hdGgubWF4KDAsIHRhcmdldERpc3QpO1xuICAgICAgaWYgKHRhcmdldFNjb3JlICE9PSB1bmRlZmluZWQpIHtcbiAgICAgICAgZG9kZ2VCb251cyA9IE1hdGgubWF4KDAsIHRhcmdldFNjb3JlIC0gZGlzdGFuY2VNZXRlcnMgKiAxMCk7XG4gICAgICAgIHNjb3JlID0gZGlzdGFuY2VNZXRlcnMgKiAxMCArIGRvZGdlQm9udXM7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBzY29yZSA9IGRpc3RhbmNlTWV0ZXJzICogMTAgKyBkb2RnZUJvbnVzO1xuICAgICAgfVxuICAgICAgc3luY1NuYXBzaG90KCk7XG4gICAgICBmbHVzaEh1ZChGSVhFRF9EVCk7XG4gICAgfSxcbiAgICBnZXRQZXJmSW5mbygpIHtcbiAgICAgIHJldHVybiB7XG4gICAgICAgIGNhbGxzOiByZW5kZXJlci5pbmZvLnJlbmRlci5jYWxscyxcbiAgICAgICAgdHJpYW5nbGVzOiByZW5kZXJlci5pbmZvLnJlbmRlci50cmlhbmdsZXMsXG4gICAgICAgIGdlb21ldHJpZXM6IHJlbmRlcmVyLmluZm8ubWVtb3J5Lmdlb21ldHJpZXMsXG4gICAgICAgIHRleHR1cmVzOiByZW5kZXJlci5pbmZvLm1lbW9yeS50ZXh0dXJlcyxcbiAgICAgICAgcHJvZ3JhbXM6IHJlbmRlcmVyLmluZm8ucHJvZ3JhbXM/Lmxlbmd0aCA/PyAwLFxuICAgICAgICBwaXhlbFJhdGlvOiByZW5kZXJlci5nZXRQaXhlbFJhdGlvKCksXG4gICAgICB9O1xuICAgIH0sXG4gICAgZ2V0RGVuc2l0eVN0YXRzKCkge1xuICAgICAgcmV0dXJuIGtpdGNoZW4uZ2V0RGVuc2l0eVN0YXRzKCk7XG4gICAgfSxcbiAgfTtcbiAgd2luZG93LmdhbWUgPSBoYW5kbGU7XG5cbiAgLy8gUmVzcG9uc2l2ZSByZXNpemUgJiBjb250ZXh0IGxvc3MgaGFuZGxpbmdcbiAgY29uc3Qgb25SZXNpemUgPSAoKSA9PiB7XG4gICAgY29uc3QgdyA9IHdpbmRvdy5pbm5lcldpZHRoO1xuICAgIGNvbnN0IGggPSB3aW5kb3cuaW5uZXJIZWlnaHQ7XG4gICAgaWYgKHcgPD0gMCB8fCBoIDw9IDApIHJldHVybjtcbiAgICBjYW1lcmEuYXNwZWN0ID0gdyAvIGg7XG4gICAgY2FtZXJhLnVwZGF0ZVByb2plY3Rpb25NYXRyaXgoKTtcbiAgICByZW5kZXJlci5zZXRQaXhlbFJhdGlvKE1hdGgubWluKHdpbmRvdy5kZXZpY2VQaXhlbFJhdGlvIHx8IDEsIE1BWF9EUFIpKTtcbiAgICByZW5kZXJlci5zZXRTaXplKHcsIGgsIGZhbHNlKTtcbiAgfTtcbiAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ3Jlc2l6ZScsIG9uUmVzaXplKTtcblxuICBjYW52YXMuYWRkRXZlbnRMaXN0ZW5lcignd2ViZ2xjb250ZXh0bG9zdCcsIChlKSA9PiB7XG4gICAgZS5wcmV2ZW50RGVmYXVsdCgpO1xuICAgIHBhdXNlZCA9IHRydWU7XG4gIH0pO1xuICBjYW52YXMuYWRkRXZlbnRMaXN0ZW5lcignd2ViZ2xjb250ZXh0cmVzdG9yZWQnLCAoKSA9PiB7XG4gICAgcGF1c2VkID0gZmFsc2U7XG4gIH0pO1xuXG4gIC8vIFdhcm0gdXAgV2ViR0wyIHNoYWRlcnMgYmVoaW5kIHRoZSBsb2FkaW5nIGdhdGUgc28gZnJhbWUgMSBpcyBoaXRjaC1mcmVlXG4gIGF3YWl0IHdhcm11cFNoYWRlcnMoe1xuICAgIHJlbmRlcmVyLFxuICAgIHNjZW5lLFxuICAgIGNhbWVyYSxcbiAgICB0ZXh0dXJlczogYXNzZXRzLmFsbFRleHR1cmVzLFxuICB9KTtcblxuICB1aS5zZXRSZWFkeShoaWdoU2NvcmUpO1xuICB1aS5zZXRTY3JlZW4oJ3RpdGxlJyk7XG4gIHN5bmNTbmFwc2hvdCgpO1xuXG4gIC8vIE1haW4gcmVuZGVyIGxvb3Agd2l0aCBUSFJFRS5UaW1lclxuICBjb25zdCB0aW1lciA9IG5ldyBUSFJFRS5UaW1lcigpO1xuICBmdW5jdGlvbiBhbmltYXRlKG5vdzogbnVtYmVyKTogdm9pZCB7XG4gICAgcmVxdWVzdEFuaW1hdGlvbkZyYW1lKGFuaW1hdGUpO1xuICAgIHRpbWVyLnVwZGF0ZShub3cpO1xuICAgIGNvbnN0IGR0ID0gTWF0aC5taW4odGltZXIuZ2V0RGVsdGEoKSwgMC4wNSk7XG5cbiAgICBpZiAoIXBhdXNlZCkge1xuICAgICAgYWNjdW11bGF0b3IgKz0gZHQ7XG4gICAgICBsZXQgc3RlcHBlZCA9IGZhbHNlO1xuICAgICAgd2hpbGUgKGFjY3VtdWxhdG9yID49IEZJWEVEX0RUKSB7XG4gICAgICAgIHN0ZXBTaW11bGF0aW9uKEZJWEVEX0RULCB0cnVlKTtcbiAgICAgICAgYWNjdW11bGF0b3IgLT0gRklYRURfRFQ7XG4gICAgICAgIHN0ZXBwZWQgPSB0cnVlO1xuICAgICAgfVxuICAgICAgaWYgKHN0ZXBwZWQpIHtcbiAgICAgICAgZmx1c2hIdWQoZHQpO1xuICAgICAgfVxuICAgIH1cblxuICAgIHJlbmRlcmVyLnJlbmRlcihzY2VuZSwgY2FtZXJhKTtcbiAgfVxuICByZXF1ZXN0QW5pbWF0aW9uRnJhbWUoYW5pbWF0ZSk7XG59XG5cbm1haW4oKS5jYXRjaCgoZXJyKSA9PiB7XG4gIGNvbnNvbGUuZXJyb3IoJ0ZhaWxlZCB0byBpbml0aWFsaXplIGdhbWU6JywgZXJyKTtcbn0pO1xuIiwgIi8qKlxuICogQGZpbGVvdmVydmlldyBQbGF0Zm9ybSBzdG9yYWdlLCBhdXRvLXNhdmUsIGFuZCB0b3VjaC1nYW1lcGFkIGhlbHBlcnMgZm9yXG4gKiBQaWxsb3dmb3J0IFdlYiBnYW1lcy5cbiAqXG4gKiBXcmFwcyBgd2luZG93LnBpbGxvd2ZvcnQ/LnN0b3JhZ2VgICh3aXRoIGEgc2FmZSBgbG9jYWxTdG9yYWdlYCBmYWxsYmFjayBmb3JcbiAqIGxvY2FsIHBsYXl0ZXN0cyBhbmQgc3RhbmRhbG9uZSBwcmV2aWV3cykgYW5kIGB3aW5kb3cucGlsbG93Zm9ydD8uZ2FtZXBhZGBcbiAqIHNvIGdhbWVzIGRvIG5vdCBuZWVkIHRvIHJlLWltcGxlbWVudCBwZXJzaXN0ZW5jZSBwbHVtYmluZyBvciByZWFkIFNESyBgLmQudHNgXG4gKiBmaWxlcyBvbiBldmVyeSBidWlsZC5cbiAqL1xuXG4vKiogQSB0b3VjaC1nYW1lcGFkIGJ1dHRvbiBzcGVjIG1hdGNoaW5nIGBwaWxsb3dmb3J0L2dhbWVwYWQuZC50c2AuICovXG5leHBvcnQgdHlwZSBHYW1lcGFkQnV0dG9uID0gdHJ1ZSB8IHN0cmluZyB8IHtsYWJlbDogc3RyaW5nOyBrZXk6IHN0cmluZ307XG5cbi8qKiBUb3VjaC1nYW1lcGFkIGNvbnRyb2wgbGF5b3V0IG1hdGNoaW5nIGBwaWxsb3dmb3J0L2dhbWVwYWQuZC50c2AuICovXG5leHBvcnQgaW50ZXJmYWNlIEdhbWVwYWRDb250cm9scyB7XG4gIGRwYWQ/OiB0cnVlIHwgJ2Fycm93cycgfCAnd2FzZCc7XG4gIGE/OiBHYW1lcGFkQnV0dG9uO1xuICBiPzogR2FtZXBhZEJ1dHRvbjtcbiAgeD86IEdhbWVwYWRCdXR0b247XG4gIHk/OiBHYW1lcGFkQnV0dG9uO1xuICBsb29rPzogKGR4OiBudW1iZXIsIGR5OiBudW1iZXIpID0+IHZvaWQ7XG4gIHpvb20/OiB0cnVlO1xufVxuXG4vKiogT3B0aW9ucyBmb3IgcmVnaXN0ZXJBdXRvU2F2ZSgpLCBtYXRjaGluZyBgcGlsbG93Zm9ydC9zdG9yYWdlLmQudHNgLiAqL1xuZXhwb3J0IGludGVyZmFjZSBBdXRvU2F2ZU9wdGlvbnMge1xuICAvKiogUGVyaW9kaWMgc2F2ZSBpbnRlcnZhbCBpbiBtcyAoZGVmYXVsdCAxMDAwMCwgbWluIDEwMDA7IDAgZGlzYWJsZXMpLiAqL1xuICBpbnRlcnZhbE1zPzogbnVtYmVyO1xuICAvKiogV2hlbiBzZXQsIHBlcnNpc3RzIHRoZSBjYWxsYmFjaydzIHJldHVybiB2YWx1ZSB1bmRlciB0aGlzIHNpbmdsZSBrZXkuICovXG4gIGtleT86IHN0cmluZztcbn1cblxuLyoqIENhbGxiYWNrIHBhc3NlZCB0byByZWdpc3RlckF1dG9TYXZlKCkuICovXG5leHBvcnQgdHlwZSBBdXRvU2F2ZUNhbGxiYWNrID0gKFxuICByZWFzb246IHN0cmluZyxcbikgPT5cbiAgfCBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPlxuICB8IHVua25vd25cbiAgfCB2b2lkXG4gIHwgUHJvbWlzZTxSZWNvcmQ8c3RyaW5nLCB1bmtub3duPiB8IHVua25vd24gfCB2b2lkPjtcblxuaW50ZXJmYWNlIFBpbGxvd2ZvcnRTdG9yYWdlIHtcbiAgZ2V0PFQgPSB1bmtub3duPihrZXk6IHN0cmluZywgZGVmYXVsdFZhbHVlPzogVCk6IFByb21pc2U8VCB8IG51bGw+O1xuICBzZXQ8VD4oa2V5OiBzdHJpbmcsIHZhbHVlOiBUKTogUHJvbWlzZTxUPjtcbiAgZGVsZXRlKGtleTogc3RyaW5nKTogUHJvbWlzZTx2b2lkPjtcbiAgb25BdXRvU2F2ZShjYWxsYmFjazogQXV0b1NhdmVDYWxsYmFjaywgb3B0aW9ucz86IEF1dG9TYXZlT3B0aW9ucyk6ICgpID0+IHZvaWQ7XG59XG5cbmludGVyZmFjZSBQaWxsb3dmb3J0R2xvYmFsIHtcbiAgc3RvcmFnZT86IFBpbGxvd2ZvcnRTdG9yYWdlO1xuICBnYW1lcGFkPzoge1xuICAgIHNldENvbnRyb2xzKGNvbnRyb2xzOiBHYW1lcGFkQ29udHJvbHMgfCBudWxsKTogdm9pZDtcbiAgfTtcbn1cblxuLyoqXG4gKiBNYXggdGltZSAobXMpIHRvIHdhaXQgZm9yIHRoZSBwYXJlbnQtZnJhbWUgc3RvcmFnZSBicmlkZ2UgYmVmb3JlIGZhbGxpbmcgYmFja1xuICogdG8gYGxvY2FsU3RvcmFnZWAuIFByZXZlbnRzIDE1cyBmcmVlemVzIHdoZW4gYSBnYW1lIGlzIGVtYmVkZGVkIGluIGFuIGlmcmFtZVxuICogd2l0aG91dCBQaWxsb3dmb3J0J3Mgc3RvcmFnZSBob3N0IChlLmcuIFppcGxpbmUgU3hTIG9yIENyb3dkUGl4KS5cbiAqL1xuY29uc3QgSE9TVF9TVE9SQUdFX1RJTUVPVVRfTVMgPSAyMDAwO1xuXG4vKiogU3RvcmFnZSBpbnN0YW5jZXMgdGhhdCB0aW1lZCBvdXQgd2l0aCBubyBob3N0IHJlc3BvbmRlciAoY2lyY3VpdCBicmVha2VyKS4gKi9cbmNvbnN0IHRpbWVkT3V0U3RvcmFnZXMgPSBuZXcgV2Vha1NldDxQaWxsb3dmb3J0U3RvcmFnZT4oKTtcblxuZnVuY3Rpb24gZ2V0UGlsbG93Zm9ydCgpOiBQaWxsb3dmb3J0R2xvYmFsIHwgdW5kZWZpbmVkIHtcbiAgcmV0dXJuIChnbG9iYWxUaGlzIGFzIHtwaWxsb3dmb3J0PzogUGlsbG93Zm9ydEdsb2JhbH0pLnBpbGxvd2ZvcnQ7XG59XG5cbmZ1bmN0aW9uIGNhbGxIb3N0U3RvcmFnZTxUPihcbiAgc3RvcmFnZTogUGlsbG93Zm9ydFN0b3JhZ2UsXG4gIGZuOiAoKSA9PiBQcm9taXNlPFQ+LFxuKTogUHJvbWlzZTxUPiB7XG4gIGlmICh0aW1lZE91dFN0b3JhZ2VzLmhhcyhzdG9yYWdlKSkge1xuICAgIHJldHVybiBQcm9taXNlLnJlamVjdChuZXcgRXJyb3IoJ0hvc3Qgc3RvcmFnZSB0aW1lZCBvdXQnKSk7XG4gIH1cbiAgcmV0dXJuIG5ldyBQcm9taXNlPFQ+KChyZXNvbHZlLCByZWplY3QpID0+IHtcbiAgICBsZXQgc2V0dGxlZCA9IGZhbHNlO1xuICAgIGNvbnN0IHRpbWVyID0gc2V0VGltZW91dCgoKSA9PiB7XG4gICAgICBpZiAoc2V0dGxlZCkgcmV0dXJuO1xuICAgICAgc2V0dGxlZCA9IHRydWU7XG4gICAgICB0aW1lZE91dFN0b3JhZ2VzLmFkZChzdG9yYWdlKTtcbiAgICAgIGNvbnNvbGUud2FybihcbiAgICAgICAgJ1t3ZWIta2l0XSBob3N0IHN0b3JhZ2UgdGltZWQgb3V0OyBmYWxsaW5nIGJhY2sgdG8gbG9jYWxTdG9yYWdlIGZvciB0aGlzIHNlc3Npb24uJyxcbiAgICAgICk7XG4gICAgICByZWplY3QobmV3IEVycm9yKCdIb3N0IHN0b3JhZ2UgdGltZWQgb3V0JykpO1xuICAgIH0sIEhPU1RfU1RPUkFHRV9USU1FT1VUX01TKTtcblxuICAgIFByb21pc2UucmVzb2x2ZSgpXG4gICAgICAudGhlbihmbilcbiAgICAgIC50aGVuKFxuICAgICAgICAodmFsdWUpID0+IHtcbiAgICAgICAgICBjbGVhclRpbWVvdXQodGltZXIpO1xuICAgICAgICAgIGlmICghc2V0dGxlZCkge1xuICAgICAgICAgICAgc2V0dGxlZCA9IHRydWU7XG4gICAgICAgICAgICByZXNvbHZlKHZhbHVlKTtcbiAgICAgICAgICB9XG4gICAgICAgIH0sXG4gICAgICAgIChlcnIpID0+IHtcbiAgICAgICAgICBjbGVhclRpbWVvdXQodGltZXIpO1xuICAgICAgICAgIGlmICghc2V0dGxlZCkge1xuICAgICAgICAgICAgc2V0dGxlZCA9IHRydWU7XG4gICAgICAgICAgICByZWplY3QoZXJyKTtcbiAgICAgICAgICB9XG4gICAgICAgIH0sXG4gICAgICApO1xuICB9KTtcbn1cblxuZnVuY3Rpb24gcmVhZExvY2FsU3RvcmFnZTxUPihrZXk6IHN0cmluZywgZGVmYXVsdFZhbHVlOiBUKTogVCB7XG4gIHRyeSB7XG4gICAgY29uc3QgcmF3ID0gZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LmdldEl0ZW0oa2V5KTtcbiAgICBpZiAocmF3ID09PSBudWxsIHx8IHJhdyA9PT0gdW5kZWZpbmVkKSByZXR1cm4gZGVmYXVsdFZhbHVlO1xuICAgIHJldHVybiBKU09OLnBhcnNlKHJhdykgYXMgVDtcbiAgfSBjYXRjaCB7XG4gICAgcmV0dXJuIGRlZmF1bHRWYWx1ZTtcbiAgfVxufVxuXG5mdW5jdGlvbiB3cml0ZUxvY2FsU3RvcmFnZShrZXk6IHN0cmluZywgdmFsdWU6IHVua25vd24pOiB2b2lkIHtcbiAgdHJ5IHtcbiAgICBpZiAodmFsdWUgPT09IHVuZGVmaW5lZCkge1xuICAgICAgZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LnJlbW92ZUl0ZW0oa2V5KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgY29uc3Qgc2VyaWFsaXplZCA9IEpTT04uc3RyaW5naWZ5KHZhbHVlKTtcbiAgICBpZiAoc2VyaWFsaXplZCAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICBnbG9iYWxUaGlzLmxvY2FsU3RvcmFnZT8uc2V0SXRlbShrZXksIHNlcmlhbGl6ZWQpO1xuICAgIH1cbiAgfSBjYXRjaCB7XG4gICAgLy8gT3BhcXVlIGJsb2I6IGlmcmFtZXMgYW5kIHF1b3RhIGVycm9ycyB0aHJvdzsgaWdub3JlIHNhZmVseS5cbiAgfVxufVxuXG4vKipcbiAqIFJlYWRzIHBlcnNpc3RlZCBKU09OIGZvciBga2V5YCwgZmFsbGluZyBiYWNrIHRvIGBsb2NhbFN0b3JhZ2VgIGFuZCB0aGVuXG4gKiBgZGVmYXVsdFZhbHVlYCB3aGVuIG1pc3Npbmcgb3IgdW5yZWFkYWJsZS5cbiAqL1xuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIGxvYWRTdGF0ZTxUPihrZXk6IHN0cmluZywgZGVmYXVsdFZhbHVlOiBUKTogUHJvbWlzZTxUPiB7XG4gIGNvbnN0IHN0b3JhZ2UgPSBnZXRQaWxsb3dmb3J0KCk/LnN0b3JhZ2U7XG4gIGlmIChzdG9yYWdlPy5nZXQpIHtcbiAgICB0cnkge1xuICAgICAgY29uc3QgdmFsdWUgPSBhd2FpdCBjYWxsSG9zdFN0b3JhZ2Uoc3RvcmFnZSwgKCkgPT5cbiAgICAgICAgc3RvcmFnZS5nZXQ8VD4oa2V5LCBkZWZhdWx0VmFsdWUpLFxuICAgICAgKTtcbiAgICAgIHJldHVybiB2YWx1ZSA9PT0gbnVsbCB8fCB2YWx1ZSA9PT0gdW5kZWZpbmVkID8gZGVmYXVsdFZhbHVlIDogdmFsdWU7XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBGYWxsIHRocm91Z2ggdG8gbG9jYWxTdG9yYWdlIGZhbGxiYWNrLlxuICAgIH1cbiAgfVxuICByZXR1cm4gcmVhZExvY2FsU3RvcmFnZShrZXksIGRlZmF1bHRWYWx1ZSk7XG59XG5cbi8qKlxuICogUGVyc2lzdHMgSlNPTi1zZXJpYWxpemFibGUgYHZhbHVlYCB1bmRlciBga2V5YCB2aWEgcGxhdGZvcm0gc3RvcmFnZSwgZmFsbGluZ1xuICogYmFjayB0byBgbG9jYWxTdG9yYWdlYC4gTmV2ZXIgdGhyb3dzIG9uIHN0b3JhZ2UgdW5hdmFpbGFiaWxpdHkuXG4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBzYXZlU3RhdGU8VD4oa2V5OiBzdHJpbmcsIHZhbHVlOiBUKTogUHJvbWlzZTxUPiB7XG4gIGNvbnN0IHN0b3JhZ2UgPSBnZXRQaWxsb3dmb3J0KCk/LnN0b3JhZ2U7XG4gIGlmIChzdG9yYWdlPy5zZXQpIHtcbiAgICB0cnkge1xuICAgICAgcmV0dXJuIGF3YWl0IGNhbGxIb3N0U3RvcmFnZShzdG9yYWdlLCAoKSA9PiBzdG9yYWdlLnNldChrZXksIHZhbHVlKSk7XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBGYWxsIHRocm91Z2ggdG8gbG9jYWxTdG9yYWdlIGZhbGxiYWNrLlxuICAgIH1cbiAgfVxuICB3cml0ZUxvY2FsU3RvcmFnZShrZXksIHZhbHVlKTtcbiAgcmV0dXJuIHZhbHVlO1xufVxuXG4vKiogRGVsZXRlcyBga2V5YCBmcm9tIHBsYXRmb3JtIHN0b3JhZ2UgKG9yIGBsb2NhbFN0b3JhZ2VgIGZhbGxiYWNrKS4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBkZWxldGVTdGF0ZShrZXk6IHN0cmluZyk6IFByb21pc2U8dm9pZD4ge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8uZGVsZXRlKSB7XG4gICAgdHJ5IHtcbiAgICAgIGF3YWl0IGNhbGxIb3N0U3RvcmFnZShzdG9yYWdlLCAoKSA9PiBzdG9yYWdlLmRlbGV0ZShrZXkpKTtcbiAgICAgIHJldHVybjtcbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIEZhbGwgdGhyb3VnaCB0byBsb2NhbFN0b3JhZ2UgZmFsbGJhY2suXG4gICAgfVxuICB9XG4gIHRyeSB7XG4gICAgZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LnJlbW92ZUl0ZW0oa2V5KTtcbiAgfSBjYXRjaCB7XG4gICAgLy8gSWdub3JlIGluIG9wYXF1ZSBpZnJhbWVzLlxuICB9XG59XG5cbmZ1bmN0aW9uIG1pcnJvckF1dG9TYXZlVG9Mb2NhbFN0b3JhZ2UoXG4gIGRhdGE6IHVua25vd24sXG4gIG9wdGlvbnM6IEF1dG9TYXZlT3B0aW9ucyxcbik6IHZvaWQge1xuICBpZiAoZGF0YSA9PT0gdW5kZWZpbmVkIHx8IGRhdGEgPT09IG51bGwpIHJldHVybjtcbiAgaWYgKG9wdGlvbnMua2V5KSB7XG4gICAgd3JpdGVMb2NhbFN0b3JhZ2Uob3B0aW9ucy5rZXksIGRhdGEpO1xuICB9IGVsc2UgaWYgKHR5cGVvZiBkYXRhID09PSAnb2JqZWN0JyAmJiAhQXJyYXkuaXNBcnJheShkYXRhKSkge1xuICAgIGZvciAoY29uc3QgW2ssIHZdIG9mIE9iamVjdC5lbnRyaWVzKGRhdGEgYXMgUmVjb3JkPHN0cmluZywgdW5rbm93bj4pKSB7XG4gICAgICBpZiAodiAhPT0gdW5kZWZpbmVkKSB3cml0ZUxvY2FsU3RvcmFnZShrLCB2KTtcbiAgICB9XG4gIH1cbn1cblxuYXN5bmMgZnVuY3Rpb24gcGVyc2lzdEF1dG9TYXZlUmVzdWx0KFxuICBkYXRhOiB1bmtub3duLFxuICBvcHRpb25zOiBBdXRvU2F2ZU9wdGlvbnMsXG4pOiBQcm9taXNlPHZvaWQ+IHtcbiAgaWYgKGRhdGEgPT09IHVuZGVmaW5lZCB8fCBkYXRhID09PSBudWxsKSByZXR1cm47XG4gIGlmIChvcHRpb25zLmtleSkge1xuICAgIGF3YWl0IHNhdmVTdGF0ZShvcHRpb25zLmtleSwgZGF0YSk7XG4gIH0gZWxzZSBpZiAodHlwZW9mIGRhdGEgPT09ICdvYmplY3QnICYmICFBcnJheS5pc0FycmF5KGRhdGEpKSB7XG4gICAgYXdhaXQgUHJvbWlzZS5hbGwoXG4gICAgICBPYmplY3QuZW50cmllcyhkYXRhIGFzIFJlY29yZDxzdHJpbmcsIHVua25vd24+KVxuICAgICAgICAuZmlsdGVyKChbLCB2XSkgPT4gdiAhPT0gdW5kZWZpbmVkKVxuICAgICAgICAubWFwKChbaywgdl0pID0+IHNhdmVTdGF0ZShrLCB2KSksXG4gICAgKTtcbiAgfVxufVxuXG4vKipcbiAqIFJlZ2lzdGVycyBhbiBhdXRvLXNhdmUgY2FsbGJhY2sgdXNpbmcgYHBpbGxvd2ZvcnQuc3RvcmFnZS5vbkF1dG9TYXZlYCB3aGVuXG4gKiBhdmFpbGFibGUsIG9yIGZhbGxzIGJhY2sgdG8gYHZpc2liaWxpdHljaGFuZ2VgLCBgcGFnZWhpZGVgLCBhbmQgYSBwZXJpb2RpY1xuICogdGltZXIgd3JpdGluZyB0aHJvdWdoIGBzYXZlU3RhdGVgLiBSZXR1cm5zIGB1bnN1YnNjcmliZSgpYC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHJlZ2lzdGVyQXV0b1NhdmUoXG4gIGNhbGxiYWNrOiBBdXRvU2F2ZUNhbGxiYWNrLFxuICBvcHRpb25zOiBBdXRvU2F2ZU9wdGlvbnMgPSB7fSxcbik6ICgpID0+IHZvaWQge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8ub25BdXRvU2F2ZSAmJiAhdGltZWRPdXRTdG9yYWdlcy5oYXMoc3RvcmFnZSkpIHtcbiAgICByZXR1cm4gc3RvcmFnZS5vbkF1dG9TYXZlKGFzeW5jIChyZWFzb24pID0+IHtcbiAgICAgIGNvbnN0IGRhdGEgPSBhd2FpdCBjYWxsYmFjayhyZWFzb24pO1xuICAgICAgaWYgKHRpbWVkT3V0U3RvcmFnZXMuaGFzKHN0b3JhZ2UpKSB7XG4gICAgICAgIGF3YWl0IHBlcnNpc3RBdXRvU2F2ZVJlc3VsdChkYXRhLCBvcHRpb25zKTtcbiAgICAgICAgcmV0dXJuIHVuZGVmaW5lZDtcbiAgICAgIH1cbiAgICAgIC8vIE1pcnJvciB0byBsb2NhbFN0b3JhZ2UgKGNhdWdodCBuby1vcCBpbiByZWFsIFBpbGxvd2ZvcnQgZ2FtZSBpZnJhbWVzKVxuICAgICAgLy8gc28gaG9zdGxlc3MgaWZyYW1lcyBzdGlsbCBwZXJzaXN0IGlmIG5vIGVhcmxpZXIgcmVhZCB0aW1lZCBvdXQsIHdoaWxlXG4gICAgICAvLyByZXR1cm5pbmcgYGRhdGFgIHByZXNlcnZlcyBzdG9yYWdlLmpzJ3Mgc2V0QmF0Y2ggKyBmbHVzaEltbWVkaWF0ZS5cbiAgICAgIG1pcnJvckF1dG9TYXZlVG9Mb2NhbFN0b3JhZ2UoZGF0YSwgb3B0aW9ucyk7XG4gICAgICByZXR1cm4gZGF0YTtcbiAgICB9LCBvcHRpb25zKTtcbiAgfVxuXG4gIGxldCBkaXNwb3NlZCA9IGZhbHNlO1xuICBjb25zdCBydW4gPSBhc3luYyAocmVhc29uOiBzdHJpbmcpID0+IHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybjtcbiAgICB0cnkge1xuICAgICAgY29uc3QgZGF0YSA9IGF3YWl0IGNhbGxiYWNrKHJlYXNvbik7XG4gICAgICBhd2FpdCBwZXJzaXN0QXV0b1NhdmVSZXN1bHQoZGF0YSwgb3B0aW9ucyk7XG4gICAgfSBjYXRjaCAoZXJyb3IpIHtcbiAgICAgIGNvbnNvbGUuZXJyb3IoJ1t3ZWIta2l0XSBhdXRvLXNhdmU6JywgZXJyb3IpO1xuICAgIH1cbiAgfTtcblxuICBjb25zdCBhYm9ydCA9IG5ldyBBYm9ydENvbnRyb2xsZXIoKTtcbiAgY29uc3QgbGlzdGVuZXJPcHRzID0ge3NpZ25hbDogYWJvcnQuc2lnbmFsfTtcbiAgY29uc3QgZG9jID0gKGdsb2JhbFRoaXMgYXMge2RvY3VtZW50PzogRG9jdW1lbnR9KS5kb2N1bWVudDtcbiAgY29uc3Qgd2luID0gKGdsb2JhbFRoaXMgYXMge3dpbmRvdz86IFdpbmRvd30pLndpbmRvdztcbiAgZG9jPy5hZGRFdmVudExpc3RlbmVyKFxuICAgICd2aXNpYmlsaXR5Y2hhbmdlJyxcbiAgICAoKSA9PiB7XG4gICAgICBpZiAoZG9jPy52aXNpYmlsaXR5U3RhdGUgPT09ICdoaWRkZW4nKSB2b2lkIHJ1bigndmlzaWJpbGl0eWNoYW5nZScpO1xuICAgIH0sXG4gICAgbGlzdGVuZXJPcHRzLFxuICApO1xuICB3aW4/LmFkZEV2ZW50TGlzdGVuZXIoJ3BhZ2VoaWRlJywgKCkgPT4gdm9pZCBydW4oJ3BhZ2VoaWRlJyksIGxpc3RlbmVyT3B0cyk7XG5cbiAgY29uc3QgcmF3SW50ZXJ2YWwgPSBvcHRpb25zLmludGVydmFsTXMgPz8gMTAwMDA7XG4gIGxldCB0aW1lcjogUmV0dXJuVHlwZTx0eXBlb2Ygc2V0SW50ZXJ2YWw+IHwgbnVsbCA9IG51bGw7XG4gIGlmIChOdW1iZXIuaXNGaW5pdGUocmF3SW50ZXJ2YWwpICYmIHJhd0ludGVydmFsID4gMCkge1xuICAgIGNvbnN0IGNsYW1wZWRNcyA9IE1hdGgubWF4KDEwMDAsIHJhd0ludGVydmFsKTtcbiAgICB0aW1lciA9IHNldEludGVydmFsKCgpID0+IHZvaWQgcnVuKCdpbnRlcnZhbCcpLCBjbGFtcGVkTXMpO1xuICB9XG5cbiAgcmV0dXJuICgpID0+IHtcbiAgICBkaXNwb3NlZCA9IHRydWU7XG4gICAgYWJvcnQuYWJvcnQoKTtcbiAgICBpZiAodGltZXIgIT09IG51bGwpIGNsZWFySW50ZXJ2YWwodGltZXIpO1xuICB9O1xufVxuXG4vKipcbiAqIFNob3dzIG9yIHVwZGF0ZXMgdG91Y2ggY29udHJvbHMgb24gcGhvbmVzLCBvciBoaWRlcyB0aGVtIHdoZW4gYG51bGxgLlxuICogU2FmZSBuby1vcCB3aGVuIHRoZSB0b3VjaC1nYW1lcGFkIHNjcmlwdCBpcyBub3QgbG9hZGVkLlxuICovXG5leHBvcnQgZnVuY3Rpb24gc2V0VG91Y2hDb250cm9scyhjb250cm9sczogR2FtZXBhZENvbnRyb2xzIHwgbnVsbCk6IHZvaWQge1xuICB0cnkge1xuICAgIChcbiAgICAgIGdsb2JhbFRoaXMgYXMge3BpbGxvd2ZvcnQ/OiBQaWxsb3dmb3J0R2xvYmFsfVxuICAgICkucGlsbG93Zm9ydD8uZ2FtZXBhZD8uc2V0Q29udHJvbHMoY29udHJvbHMpO1xuICB9IGNhdGNoIHtcbiAgICAvLyBJZ25vcmUgaWYgdG91Y2gtZ2FtZXBhZCBob3N0IHNjcmlwdCBpcyB1bmF2YWlsYWJsZS5cbiAgfVxufVxuIiwgIi8qKlxuICogQGZpbGVvdmVydmlldyBFbmdpbmUtYWdub3N0aWMgV2ViIEF1ZGlvIHBsdW1iaW5nIGZvciBQaWxsb3dmb3J0IFdlYiBnYW1lcy5cbiAqXG4gKiBIYW5kbGVzIGZpcnN0LWdlc3R1cmUgQXVkaW9Db250ZXh0IHVubG9jaywgaWZyYW1lLXNhZmUgYGZldGNoKHN0cmluZylgIGF1ZGlvXG4gKiBsb2FkaW5nLCBsb29waW5nIEJHTSB3aXRoIGNyb3NzZmFkZS9zdG9wLCByYXRlLWxpbWl0ZWQgb25lLXNob3QgU0ZYLCB2b2x1bWVcbiAqIGJ1c2VzLCBhbmQgb3B0aW9uYWwgbXV0ZSBwZXJzaXN0ZW5jZS4gQ29udGFpbnMgbm8gcHJlc2V0IHNvdW5kczsgZXhwb3Nlc1xuICogYGNvbnRleHRgIGFuZCBgc2Z4R2FpbmAvYGJnbUdhaW5gIHNvIGdhbWVzIHdpdGggY3VzdG9tIFdlYiBBdWRpbyBzeW50aHMgY2FuXG4gKiBjb25uZWN0IGludG8gdGhlIHNhbWUgdW5sb2NrZWQsIG11dGUtYXdhcmUgYnVzLlxuICovXG5cbmltcG9ydCB7bG9hZFN0YXRlLCBzYXZlU3RhdGV9IGZyb20gJ0BwaWxsb3dmb3J0L3dlYi1raXQvcGxhdGZvcm0nO1xuXG4vKiogT3B0aW9ucyBmb3IgY3JlYXRlQXVkaW8oKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXVkaW9PcHRpb25zIHtcbiAgLyoqIEluaXRpYWwgQkdNIGJ1cyBnYWluIGluIFswLCAxXS4gRGVmYXVsdCAwLjUuICovXG4gIGJnbVZvbHVtZT86IG51bWJlcjtcbiAgLyoqIEluaXRpYWwgU0ZYIGJ1cyBnYWluIGluIFswLCAxXS4gRGVmYXVsdCAwLjguICovXG4gIHNmeFZvbHVtZT86IG51bWJlcjtcbiAgLyoqIEluaXRpYWwgbXV0ZSBzdGF0ZSAob3ZlcnJpZGRlbiBpZiBgbXV0ZVN0b3JhZ2VLZXlgIGhhcyBhIHNhdmVkIHZhbHVlKS4gKi9cbiAgbXV0ZWQ/OiBib29sZWFuO1xuICAvKiogV2hlbiBzZXQsIGxvYWRzIGFuZCBwZXJzaXN0cyB0aGUgbXV0ZSBib29sZWFuIHVuZGVyIHRoaXMgc3RvcmFnZSBrZXkuICovXG4gIG11dGVTdG9yYWdlS2V5Pzogc3RyaW5nO1xuICAvKiogRGVmYXVsdCBtaW5pbXVtIG1zIGJldHdlZW4gaWRlbnRpY2FsIFNGWCBwbGF5cy4gRGVmYXVsdCA0MC4gKi9cbiAgZGVmYXVsdFNmeE1pbkdhcE1zPzogbnVtYmVyO1xuICAvKiogVGVzdCBob29rIGZvciBzdXBwbHlpbmcgYSBmYWtlIEF1ZGlvQ29udGV4dC4gKi9cbiAgY3JlYXRlQ29udGV4dD86ICgpID0+IEF1ZGlvQ29udGV4dDtcbiAgLyoqIFRlc3QgaG9vayBmb3IgdGhlIG1vbm90b25pYyBjbG9jayAobXMpLiBEZWZhdWx0cyB0byBgcGVyZm9ybWFuY2Uubm93YC4gKi9cbiAgbm93PzogKCkgPT4gbnVtYmVyO1xufVxuXG4vKiogT3B0aW9ucyBmb3IgcGxheUJnbSgpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBCZ21QbGF5T3B0aW9ucyB7XG4gIGxvb3A/OiBib29sZWFuO1xuICAvKiogUGVyLXRyYWNrIGdhaW4gbXVsdGlwbGllciBpbiBbMCwgMV0uIERlZmF1bHQgMS4gKi9cbiAgdm9sdW1lPzogbnVtYmVyO1xuICAvKiogT3B0aW9uYWwgZmFkZS1pbi9vdXQgZHVyYXRpb24gaW4gbXMuIERlZmF1bHQgMC4gKi9cbiAgZmFkZU1zPzogbnVtYmVyO1xufVxuXG4vKiogT3B0aW9ucyBmb3IgcGxheVNmeCgpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBTZnhQbGF5T3B0aW9ucyB7XG4gIC8qKiBQZXItcGxheSBnYWluIG11bHRpcGxpZXIgaW4gWzAsIDFdLiBEZWZhdWx0IDEuICovXG4gIHZvbHVtZT86IG51bWJlcjtcbiAgLyoqIEJhc2UgcGxheWJhY2sgcmF0ZS4gRGVmYXVsdCAxLiAqL1xuICByYXRlPzogbnVtYmVyO1xuICAvKiogUmFuZG9tIFx1MDBCMSBwbGF5YmFjayByYXRlIHNwcmVhZCAoZS5nLiAwLjA4IFx1MjE5MiBbcmF0ZS0wLjA4LCByYXRlKzAuMDhdKS4gKi9cbiAgaml0dGVyPzogbnVtYmVyO1xuICAvKiogTWluaW11bSBtcyBiZXR3ZWVuIHBsYXlzIG9mIHRoZSBzYW1lIGtleS4gRGVmYXVsdHMgdG8gYGRlZmF1bHRTZnhNaW5HYXBNc2AuICovXG4gIG1pbkdhcE1zPzogbnVtYmVyO1xufVxuXG4vKiogSGFuZGxlIHJldHVybmVkIGJ5IGNyZWF0ZUF1ZGlvKCkuICovXG5leHBvcnQgaW50ZXJmYWNlIEF1ZGlvTWFuYWdlciB7XG4gIC8qKiBVbmxvY2tlZCBBdWRpb0NvbnRleHQgKG51bGwgYmVmb3JlIGZpcnN0IHVubG9jayBvciB3aGVuIHVuc3VwcG9ydGVkKS4gKi9cbiAgcmVhZG9ubHkgY29udGV4dDogQXVkaW9Db250ZXh0IHwgbnVsbDtcbiAgLyoqIEJHTSBnYWluIGJ1cyBmb3IgY3VzdG9tIHJvdXRpbmcuICovXG4gIHJlYWRvbmx5IGJnbUdhaW46IEdhaW5Ob2RlIHwgbnVsbDtcbiAgLyoqIFNGWCBnYWluIGJ1cyBmb3IgY3VzdG9tIFdlYiBBdWRpbyBzeW50aHMuICovXG4gIHJlYWRvbmx5IHNmeEdhaW46IEdhaW5Ob2RlIHwgbnVsbDtcbiAgLyoqIExhemlseSBjcmVhdGVzIGFuZCByZXN1bWVzIHRoZSBBdWRpb0NvbnRleHQ7IHNhZmUgdG8gY2FsbCByZXBlYXRlZGx5LiAqL1xuICB1bmxvY2soKTogUHJvbWlzZTx2b2lkPjtcbiAgLyoqIFByZWxvYWRzIG5hbWVkIGF1ZGlvIFVSTHMgaW4gcGFyYWxsZWw7IG5ldmVyIHJlamVjdHMgb24gbWlzc2luZyBmaWxlcy4gKi9cbiAgbG9hZChcbiAgICB0cmFja3M6IFJlY29yZDxzdHJpbmcsIHN0cmluZyB8IFVSTD4sXG4gICk6IFByb21pc2U8e2xvYWRlZDogc3RyaW5nW107IGZhaWxlZDogc3RyaW5nW119PjtcbiAgLyoqIFBsYXlzIGEgcHJlbG9hZGVkIGtleSBvciBVUkwgYXMgbG9vcGluZyBCR00uICovXG4gIHBsYXlCZ20oa2V5T3JVcmw6IHN0cmluZywgb3B0aW9ucz86IEJnbVBsYXlPcHRpb25zKTogdm9pZDtcbiAgLyoqIFN0b3BzIGFjdGl2ZSBCR00gKHdpdGggb3B0aW9uYWwgZmFkZS1vdXQgaW4gbXMpLiAqL1xuICBzdG9wQmdtKGZhZGVNcz86IG51bWJlcik6IHZvaWQ7XG4gIC8qKiBQbGF5cyBhIHByZWxvYWRlZCBrZXkgb3IgVVJMIGFzIGEgb25lLXNob3QgU0ZYLiAqL1xuICBwbGF5U2Z4KGtleU9yVXJsOiBzdHJpbmcsIG9wdGlvbnM/OiBTZnhQbGF5T3B0aW9ucyk6IHZvaWQ7XG4gIHNldE11dGVkKG11dGVkOiBib29sZWFuKTogdm9pZDtcbiAgdG9nZ2xlTXV0ZSgpOiBib29sZWFuO1xuICBpc011dGVkKCk6IGJvb2xlYW47XG4gIHNldEJnbVZvbHVtZSh2b2x1bWU6IG51bWJlcik6IHZvaWQ7XG4gIHNldFNmeFZvbHVtZSh2b2x1bWU6IG51bWJlcik6IHZvaWQ7XG4gIC8qKiBTdG9wcyBhdWRpbywgcmVtb3ZlcyBnZXN0dXJlIGxpc3RlbmVycywgYW5kIGNsb3NlcyB0aGUgQXVkaW9Db250ZXh0LiAqL1xuICBkaXNwb3NlKCk6IHZvaWQ7XG59XG5cbmZ1bmN0aW9uIGNsYW1wMDEodjogbnVtYmVyKTogbnVtYmVyIHtcbiAgcmV0dXJuIE51bWJlci5pc0Zpbml0ZSh2KSA/IE1hdGgubWluKDEsIE1hdGgubWF4KDAsIHYpKSA6IDA7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHJlYWRTYXZlZE11dGUoa2V5OiBzdHJpbmcpOiBQcm9taXNlPGJvb2xlYW4gfCBudWxsPiB7XG4gIGNvbnN0IHZhbCA9IGF3YWl0IGxvYWRTdGF0ZTxib29sZWFuIHwgbnVsbD4oa2V5LCBudWxsKTtcbiAgcmV0dXJuIHR5cGVvZiB2YWwgPT09ICdib29sZWFuJyA/IHZhbCA6IG51bGw7XG59XG5cbmZ1bmN0aW9uIHdyaXRlU2F2ZWRNdXRlKGtleTogc3RyaW5nLCBtdXRlZDogYm9vbGVhbik6IHZvaWQge1xuICB2b2lkIHNhdmVTdGF0ZShrZXksIG11dGVkKTtcbn1cblxuLyoqIENyZWF0ZXMgYW4gZW5naW5lLWFnbm9zdGljIFdlYiBBdWRpbyBtYW5hZ2VyIHdpdGggYXV0b21hdGljIGdlc3R1cmUgdW5sb2NrLiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGNyZWF0ZUF1ZGlvKG9wdGlvbnM6IEF1ZGlvT3B0aW9ucyA9IHt9KTogQXVkaW9NYW5hZ2VyIHtcbiAgbGV0IGJnbVZvbHVtZSA9IGNsYW1wMDEob3B0aW9ucy5iZ21Wb2x1bWUgPz8gMC41KTtcbiAgbGV0IHNmeFZvbHVtZSA9IGNsYW1wMDEob3B0aW9ucy5zZnhWb2x1bWUgPz8gMC44KTtcbiAgbGV0IG11dGVkID0gQm9vbGVhbihvcHRpb25zLm11dGVkID8/IGZhbHNlKTtcbiAgY29uc3QgbXV0ZVN0b3JhZ2VLZXkgPSBvcHRpb25zLm11dGVTdG9yYWdlS2V5O1xuICBjb25zdCBkZWZhdWx0U2Z4TWluR2FwTXMgPSBNYXRoLm1heCgwLCBvcHRpb25zLmRlZmF1bHRTZnhNaW5HYXBNcyA/PyA0MCk7XG4gIGNvbnN0IG5vdyA9IG9wdGlvbnMubm93ID8/ICgoKSA9PiBwZXJmb3JtYW5jZS5ub3coKSk7XG5cbiAgbGV0IGN0eDogQXVkaW9Db250ZXh0IHwgbnVsbCA9IG51bGw7XG4gIGxldCBtYXN0ZXJHYWluOiBHYWluTm9kZSB8IG51bGwgPSBudWxsO1xuICBsZXQgYmdtR2FpbjogR2Fpbk5vZGUgfCBudWxsID0gbnVsbDtcbiAgbGV0IHNmeEdhaW46IEdhaW5Ob2RlIHwgbnVsbCA9IG51bGw7XG4gIGxldCBkaXNwb3NlZCA9IGZhbHNlO1xuICBsZXQgbXV0ZUV4cGxpY2l0bHlTZXQgPSBmYWxzZTtcblxuICBjb25zdCByYXdCeXRlcyA9IG5ldyBNYXA8c3RyaW5nLCBBcnJheUJ1ZmZlcj4oKTtcbiAgY29uc3QgZGVjb2RlZCA9IG5ldyBNYXA8c3RyaW5nLCBBdWRpb0J1ZmZlcj4oKTtcbiAgY29uc3QgcGVuZGluZ0xvYWRzID0gbmV3IE1hcDxzdHJpbmcsIFByb21pc2U8dm9pZD4+KCk7XG4gIGNvbnN0IHJlZ2lzdGVyZWRLZXlzID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gIGNvbnN0IHBlbmRpbmdEZWNvZGVzID0gbmV3IE1hcDxzdHJpbmcsIFByb21pc2U8QXVkaW9CdWZmZXIgfCBudWxsPj4oKTtcbiAgY29uc3QgbGFzdFNmeEF0ID0gbmV3IE1hcDxzdHJpbmcsIG51bWJlcj4oKTtcblxuICBsZXQgY3VycmVudEJnbToge1xuICAgIGtleTogc3RyaW5nO1xuICAgIHNvdXJjZTogQXVkaW9CdWZmZXJTb3VyY2VOb2RlO1xuICAgIGdhaW46IEdhaW5Ob2RlO1xuICB9IHwgbnVsbCA9IG51bGw7XG4gIGxldCBwZW5kaW5nQmdtOiB7a2V5OiBzdHJpbmc7IG9wdHM6IEJnbVBsYXlPcHRpb25zfSB8IG51bGwgPSBudWxsO1xuICBsZXQgbG9hZGluZ0JnbUtleTogc3RyaW5nIHwgbnVsbCA9IG51bGw7XG4gIGxldCBiZ21HZW5lcmF0aW9uID0gMDtcblxuICBpZiAobXV0ZVN0b3JhZ2VLZXkpIHtcbiAgICB2b2lkIHJlYWRTYXZlZE11dGUobXV0ZVN0b3JhZ2VLZXkpLnRoZW4oKHNhdmVkKSA9PiB7XG4gICAgICBpZiAoIWRpc3Bvc2VkICYmICFtdXRlRXhwbGljaXRseVNldCAmJiBzYXZlZCAhPT0gbnVsbCkge1xuICAgICAgICBtdXRlZCA9IHNhdmVkO1xuICAgICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIH1cbiAgICB9KTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHN5bmNHYWlucygpOiB2b2lkIHtcbiAgICBpZiAobWFzdGVyR2FpbikgbWFzdGVyR2Fpbi5nYWluLnZhbHVlID0gbXV0ZWQgPyAwIDogMTtcbiAgICBpZiAoYmdtR2FpbikgYmdtR2Fpbi5nYWluLnZhbHVlID0gYmdtVm9sdW1lO1xuICAgIGlmIChzZnhHYWluKSBzZnhHYWluLmdhaW4udmFsdWUgPSBzZnhWb2x1bWU7XG4gIH1cblxuICBmdW5jdGlvbiBlbnN1cmVDb250ZXh0KCk6IEF1ZGlvQ29udGV4dCB8IG51bGwge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgaWYgKGN0eCkgcmV0dXJuIGN0eDtcbiAgICBjb25zdCBjdG9yID1cbiAgICAgIG9wdGlvbnMuY3JlYXRlQ29udGV4dCA/P1xuICAgICAgKCgpID0+IHtcbiAgICAgICAgY29uc3QgQXVkaW9DdHggPVxuICAgICAgICAgIGdsb2JhbFRoaXMuQXVkaW9Db250ZXh0ID8/XG4gICAgICAgICAgKGdsb2JhbFRoaXMgYXMge3dlYmtpdEF1ZGlvQ29udGV4dD86IHR5cGVvZiBBdWRpb0NvbnRleHR9KVxuICAgICAgICAgICAgLndlYmtpdEF1ZGlvQ29udGV4dDtcbiAgICAgICAgaWYgKCFBdWRpb0N0eCkgdGhyb3cgbmV3IEVycm9yKCdBdWRpb0NvbnRleHQgdW5hdmFpbGFibGUnKTtcbiAgICAgICAgcmV0dXJuIG5ldyBBdWRpb0N0eCgpO1xuICAgICAgfSk7XG4gICAgdHJ5IHtcbiAgICAgIGN0eCA9IGN0b3IoKTtcbiAgICAgIG1hc3RlckdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgYmdtR2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBzZnhHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIGJnbUdhaW4uY29ubmVjdChtYXN0ZXJHYWluKTtcbiAgICAgIHNmeEdhaW4uY29ubmVjdChtYXN0ZXJHYWluKTtcbiAgICAgIG1hc3RlckdhaW4uY29ubmVjdChjdHguZGVzdGluYXRpb24pO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgICByZXR1cm4gY3R4O1xuICAgIH0gY2F0Y2gge1xuICAgICAgY3R4ID0gbnVsbDtcbiAgICAgIHJldHVybiBudWxsO1xuICAgIH1cbiAgfVxuXG4gIGFzeW5jIGZ1bmN0aW9uIGZldGNoQnl0ZXModXJsOiBzdHJpbmcgfCBVUkwpOiBQcm9taXNlPEFycmF5QnVmZmVyIHwgbnVsbD4ge1xuICAgIHRyeSB7XG4gICAgICAvLyBQbGFpbiBzdHJpbmcgZmV0Y2goKSB3b3JrcyBpbnNpZGUgdGhlIGJsb2I6IHByZXZpZXcgaWZyYW1lIGJyaWRnZS5cbiAgICAgIGNvbnN0IHJlcyA9IGF3YWl0IGZldGNoKFN0cmluZyh1cmwpKTtcbiAgICAgIGlmICghcmVzLm9rKSByZXR1cm4gbnVsbDtcbiAgICAgIHJldHVybiBhd2FpdCByZXMuYXJyYXlCdWZmZXIoKTtcbiAgICB9IGNhdGNoIHtcbiAgICAgIHJldHVybiBudWxsO1xuICAgIH1cbiAgfVxuXG4gIGFzeW5jIGZ1bmN0aW9uIHJlc29sdmVCdWZmZXIoa2V5T3JVcmw6IHN0cmluZyk6IFByb21pc2U8QXVkaW9CdWZmZXIgfCBudWxsPiB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICBjb25zdCBjYWNoZWQgPSBkZWNvZGVkLmdldChrZXlPclVybCk7XG4gICAgaWYgKGNhY2hlZCkgcmV0dXJuIGNhY2hlZDtcbiAgICBjb25zdCBpbmZsaWdodCA9IHBlbmRpbmdEZWNvZGVzLmdldChrZXlPclVybCk7XG4gICAgaWYgKGluZmxpZ2h0KSByZXR1cm4gaW5mbGlnaHQ7XG5cbiAgICBjb25zdCB0YXNrID0gKGFzeW5jICgpID0+IHtcbiAgICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IHBlbmRpbmdMb2FkID0gcGVuZGluZ0xvYWRzLmdldChrZXlPclVybCk7XG4gICAgICAgIGlmIChwZW5kaW5nTG9hZCkge1xuICAgICAgICAgIGF3YWl0IHBlbmRpbmdMb2FkO1xuICAgICAgICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgICAgICAgY29uc3QgYWZ0ZXJMb2FkID0gZGVjb2RlZC5nZXQoa2V5T3JVcmwpO1xuICAgICAgICAgIGlmIChhZnRlckxvYWQpIHJldHVybiBhZnRlckxvYWQ7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgICAgIGlmICghYXVkaW9DdHgpIHJldHVybiBudWxsO1xuICAgICAgICBsZXQgYnl0ZXMgPSByYXdCeXRlcy5nZXQoa2V5T3JVcmwpO1xuICAgICAgICBpZiAoIWJ5dGVzKSB7XG4gICAgICAgICAgaWYgKHJlZ2lzdGVyZWRLZXlzLmhhcyhrZXlPclVybCkpIHJldHVybiBudWxsO1xuICAgICAgICAgIGNvbnN0IGZldGNoZWQgPSBhd2FpdCBmZXRjaEJ5dGVzKGtleU9yVXJsKTtcbiAgICAgICAgICBpZiAoIWZldGNoZWQgfHwgZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgICAgICAgIGJ5dGVzID0gZmV0Y2hlZDtcbiAgICAgICAgfVxuICAgICAgICAvLyBTbGljZSBzbyBkZWNvZGVBdWRpb0RhdGEgZGV0YWNoaW5nIHRoZSBidWZmZXIgZG9lcyBub3QgY29ycnVwdCBjYWNoZS5cbiAgICAgICAgY29uc3QgYnVmID0gYXdhaXQgYXVkaW9DdHguZGVjb2RlQXVkaW9EYXRhKGJ5dGVzLnNsaWNlKDApKTtcbiAgICAgICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICAgICAgcmF3Qnl0ZXMuZGVsZXRlKGtleU9yVXJsKTtcbiAgICAgICAgZGVjb2RlZC5zZXQoa2V5T3JVcmwsIGJ1Zik7XG4gICAgICAgIHJldHVybiBidWY7XG4gICAgICB9IGNhdGNoIHtcbiAgICAgICAgcmF3Qnl0ZXMuZGVsZXRlKGtleU9yVXJsKTtcbiAgICAgICAgcmV0dXJuIG51bGw7XG4gICAgICB9IGZpbmFsbHkge1xuICAgICAgICBwZW5kaW5nRGVjb2Rlcy5kZWxldGUoa2V5T3JVcmwpO1xuICAgICAgfVxuICAgIH0pKCk7XG4gICAgcGVuZGluZ0RlY29kZXMuc2V0KGtleU9yVXJsLCB0YXNrKTtcbiAgICByZXR1cm4gdGFzaztcbiAgfVxuXG4gIGZ1bmN0aW9uIHN0b3BCZ20oZmFkZU1zID0gMCk6IHZvaWQge1xuICAgIGJnbUdlbmVyYXRpb24rKztcbiAgICBwZW5kaW5nQmdtID0gbnVsbDtcbiAgICBsb2FkaW5nQmdtS2V5ID0gbnVsbDtcbiAgICBpZiAoIWN1cnJlbnRCZ20pIHJldHVybjtcbiAgICBjb25zdCBhY3RpdmUgPSBjdXJyZW50QmdtO1xuICAgIGN1cnJlbnRCZ20gPSBudWxsO1xuICAgIHRyeSB7XG4gICAgICBpZiAoZmFkZU1zID4gMCAmJiBjdHggJiYgYWN0aXZlLmdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSkge1xuICAgICAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuICAgICAgICBhY3RpdmUuZ2Fpbi5nYWluLmNhbmNlbFNjaGVkdWxlZFZhbHVlcz8uKHQpO1xuICAgICAgICBhY3RpdmUuZ2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lPy4oYWN0aXZlLmdhaW4uZ2Fpbi52YWx1ZSwgdCk7XG4gICAgICAgIGFjdGl2ZS5nYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUoMCwgdCArIGZhZGVNcyAvIDEwMDApO1xuICAgICAgICBhY3RpdmUuc291cmNlLnN0b3AodCArIGZhZGVNcyAvIDEwMDApO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgYWN0aXZlLnNvdXJjZS5zdG9wKCk7XG4gICAgICB9XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBTb3VyY2UgbWF5IGFscmVhZHkgaGF2ZSBlbmRlZC5cbiAgICB9XG4gIH1cblxuICBmdW5jdGlvbiBzdGFydEJnbU5vdyhrZXk6IHN0cmluZywgb3B0czogQmdtUGxheU9wdGlvbnMsIGdlbjogbnVtYmVyKTogdm9pZCB7XG4gICAgbG9hZGluZ0JnbUtleSA9IGtleTtcbiAgICB2b2lkIHJlc29sdmVCdWZmZXIoa2V5KS50aGVuKChidWZmZXIpID0+IHtcbiAgICAgIGlmIChnZW4gPT09IGJnbUdlbmVyYXRpb24gJiYgbG9hZGluZ0JnbUtleSA9PT0ga2V5KSB7XG4gICAgICAgIGxvYWRpbmdCZ21LZXkgPSBudWxsO1xuICAgICAgfVxuICAgICAgaWYgKGRpc3Bvc2VkIHx8IGdlbiAhPT0gYmdtR2VuZXJhdGlvbiB8fCAhYnVmZmVyIHx8ICFjdHggfHwgIWJnbUdhaW4pIHtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgaWYgKGN0eC5zdGF0ZSA9PT0gJ3N1c3BlbmRlZCcpIHtcbiAgICAgICAgcGVuZGluZ0JnbSA9IHtrZXksIG9wdHN9O1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBjb25zdCBzb3VyY2UgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIGNvbnN0IHRhcmdldFZvbCA9IGNsYW1wMDEob3B0cy52b2x1bWUgPz8gMSk7XG4gICAgICBzb3VyY2UuYnVmZmVyID0gYnVmZmVyO1xuICAgICAgc291cmNlLmxvb3AgPSBvcHRzLmxvb3AgPz8gdHJ1ZTtcbiAgICAgIHNvdXJjZS5jb25uZWN0KGdhaW4pO1xuICAgICAgZ2Fpbi5jb25uZWN0KGJnbUdhaW4pO1xuICAgICAgY29uc3QgZmFkZU1zID0gTWF0aC5tYXgoMCwgb3B0cy5mYWRlTXMgPz8gMCk7XG4gICAgICBpZiAoZmFkZU1zID4gMCAmJiBnYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUpIHtcbiAgICAgICAgY29uc3QgdCA9IGN0eC5jdXJyZW50VGltZTtcbiAgICAgICAgZ2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lPy4oMCwgdCk7XG4gICAgICAgIGdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSh0YXJnZXRWb2wsIHQgKyBmYWRlTXMgLyAxMDAwKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGdhaW4uZ2Fpbi52YWx1ZSA9IHRhcmdldFZvbDtcbiAgICAgIH1cbiAgICAgIHNvdXJjZS5vbmVuZGVkID0gKCkgPT4ge1xuICAgICAgICBpZiAoY3VycmVudEJnbT8uc291cmNlID09PSBzb3VyY2UpIHtcbiAgICAgICAgICBjdXJyZW50QmdtID0gbnVsbDtcbiAgICAgICAgfVxuICAgICAgfTtcbiAgICAgIHNvdXJjZS5zdGFydCgpO1xuICAgICAgY3VycmVudEJnbSA9IHtrZXksIHNvdXJjZSwgZ2Fpbn07XG4gICAgfSk7XG4gIH1cblxuICBmdW5jdGlvbiBwbGF5QmdtKGtleU9yVXJsOiBzdHJpbmcsIG9wdHM6IEJnbVBsYXlPcHRpb25zID0ge30pOiB2b2lkIHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybjtcbiAgICBpZiAoY3VycmVudEJnbT8ua2V5ID09PSBrZXlPclVybCB8fCBsb2FkaW5nQmdtS2V5ID09PSBrZXlPclVybCkgcmV0dXJuO1xuICAgIHN0b3BCZ20ob3B0cy5mYWRlTXMgPz8gMCk7XG4gICAgY29uc3QgZ2VuID0gKytiZ21HZW5lcmF0aW9uO1xuICAgIGNvbnN0IGF1ZGlvQ3R4ID0gZW5zdXJlQ29udGV4dCgpO1xuICAgIGlmICghYXVkaW9DdHggfHwgYXVkaW9DdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnKSB7XG4gICAgICBwZW5kaW5nQmdtID0ge2tleToga2V5T3JVcmwsIG9wdHN9O1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBzdGFydEJnbU5vdyhrZXlPclVybCwgb3B0cywgZ2VuKTtcbiAgfVxuXG4gIGFzeW5jIGZ1bmN0aW9uIHVubG9jaygpOiBQcm9taXNlPHZvaWQ+IHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybjtcbiAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICBpZiAoIWF1ZGlvQ3R4KSByZXR1cm47XG4gICAgaWYgKGF1ZGlvQ3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJykge1xuICAgICAgdHJ5IHtcbiAgICAgICAgYXdhaXQgYXVkaW9DdHgucmVzdW1lKCk7XG4gICAgICB9IGNhdGNoIHtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgIH1cbiAgICBpZiAoYXVkaW9DdHguc3RhdGUgPT09ICdydW5uaW5nJykge1xuICAgICAgYWJvcnQuYWJvcnQoKTtcbiAgICAgIGlmIChwZW5kaW5nQmdtICYmICFkaXNwb3NlZCkge1xuICAgICAgICBjb25zdCB7a2V5LCBvcHRzfSA9IHBlbmRpbmdCZ207XG4gICAgICAgIHBlbmRpbmdCZ20gPSBudWxsO1xuICAgICAgICBzdGFydEJnbU5vdyhrZXksIG9wdHMsIGJnbUdlbmVyYXRpb24pO1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIGNvbnN0IGFib3J0ID0gbmV3IEFib3J0Q29udHJvbGxlcigpO1xuICBjb25zdCB3aW4gPSAoZ2xvYmFsVGhpcyBhcyB7d2luZG93PzogV2luZG93fSkud2luZG93O1xuICBpZiAod2luPy5hZGRFdmVudExpc3RlbmVyKSB7XG4gICAgY29uc3Qgb25HZXN0dXJlID0gKCkgPT4ge1xuICAgICAgdm9pZCB1bmxvY2soKTtcbiAgICB9O1xuICAgIHdpbi5hZGRFdmVudExpc3RlbmVyKCdwb2ludGVyZG93bicsIG9uR2VzdHVyZSwge3NpZ25hbDogYWJvcnQuc2lnbmFsfSk7XG4gICAgd2luLmFkZEV2ZW50TGlzdGVuZXIoJ2tleWRvd24nLCBvbkdlc3R1cmUsIHtzaWduYWw6IGFib3J0LnNpZ25hbH0pO1xuICB9XG5cbiAgcmV0dXJuIHtcbiAgICBnZXQgY29udGV4dCgpIHtcbiAgICAgIHJldHVybiBjdHg7XG4gICAgfSxcbiAgICBnZXQgYmdtR2FpbigpIHtcbiAgICAgIHJldHVybiBiZ21HYWluO1xuICAgIH0sXG4gICAgZ2V0IHNmeEdhaW4oKSB7XG4gICAgICByZXR1cm4gc2Z4R2FpbjtcbiAgICB9LFxuICAgIHVubG9jayxcbiAgICBhc3luYyBsb2FkKHRyYWNrcykge1xuICAgICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4ge2xvYWRlZDogW10sIGZhaWxlZDogT2JqZWN0LmtleXModHJhY2tzKX07XG4gICAgICBjb25zdCBsb2FkZWQ6IHN0cmluZ1tdID0gW107XG4gICAgICBjb25zdCBmYWlsZWQ6IHN0cmluZ1tdID0gW107XG4gICAgICBhd2FpdCBQcm9taXNlLmFsbChcbiAgICAgICAgT2JqZWN0LmVudHJpZXModHJhY2tzKS5tYXAoKFtrZXksIHVybF0pID0+IHtcbiAgICAgICAgICByZWdpc3RlcmVkS2V5cy5hZGQoa2V5KTtcbiAgICAgICAgICBjb25zdCB0YXNrID0gKGFzeW5jICgpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGJ5dGVzID0gYXdhaXQgZmV0Y2hCeXRlcyh1cmwpO1xuICAgICAgICAgICAgaWYgKCFieXRlcyB8fCBkaXNwb3NlZCkge1xuICAgICAgICAgICAgICBmYWlsZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAoY3R4KSB7XG4gICAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgY29uc3QgYnVmID0gYXdhaXQgY3R4LmRlY29kZUF1ZGlvRGF0YShieXRlcy5zbGljZSgwKSk7XG4gICAgICAgICAgICAgICAgaWYgKGRpc3Bvc2VkKSB7XG4gICAgICAgICAgICAgICAgICBmYWlsZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICBkZWNvZGVkLnNldChrZXksIGJ1Zik7XG4gICAgICAgICAgICAgICAgbG9hZGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgICAgIH0gY2F0Y2gge1xuICAgICAgICAgICAgICAgIGZhaWxlZC5wdXNoKGtleSk7XG4gICAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICByYXdCeXRlcy5zZXQoa2V5LCBieXRlcyk7XG4gICAgICAgICAgICBsb2FkZWQucHVzaChrZXkpO1xuICAgICAgICAgIH0pKCk7XG4gICAgICAgICAgY29uc3QgdHJhY2tlZCA9IHRhc2suZmluYWxseSgoKSA9PiB7XG4gICAgICAgICAgICBpZiAocGVuZGluZ0xvYWRzLmdldChrZXkpID09PSB0cmFja2VkKSB7XG4gICAgICAgICAgICAgIHBlbmRpbmdMb2Fkcy5kZWxldGUoa2V5KTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9KTtcbiAgICAgICAgICBwZW5kaW5nTG9hZHMuc2V0KGtleSwgdHJhY2tlZCk7XG4gICAgICAgICAgcmV0dXJuIHRyYWNrZWQ7XG4gICAgICAgIH0pLFxuICAgICAgKTtcbiAgICAgIHJldHVybiB7bG9hZGVkLCBmYWlsZWR9O1xuICAgIH0sXG4gICAgcGxheUJnbSxcbiAgICBzdG9wQmdtLFxuICAgIHBsYXlTZngoa2V5T3JVcmwsIG9wdHMgPSB7fSkge1xuICAgICAgaWYgKGRpc3Bvc2VkIHx8IG11dGVkKSByZXR1cm47XG4gICAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICAgIGlmICghYXVkaW9DdHggfHwgYXVkaW9DdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnIHx8ICFzZnhHYWluKSByZXR1cm47XG4gICAgICBjb25zdCBtaW5HYXAgPSBvcHRzLm1pbkdhcE1zID8/IGRlZmF1bHRTZnhNaW5HYXBNcztcbiAgICAgIGNvbnN0IHQgPSBub3coKTtcbiAgICAgIGNvbnN0IHByZXYgPSBsYXN0U2Z4QXQuZ2V0KGtleU9yVXJsKTtcbiAgICAgIGlmIChtaW5HYXAgPiAwICYmIHByZXYgIT09IHVuZGVmaW5lZCAmJiB0IC0gcHJldiA8IG1pbkdhcCkgcmV0dXJuO1xuICAgICAgbGFzdFNmeEF0LnNldChrZXlPclVybCwgdCk7XG5cbiAgICAgIHZvaWQgcmVzb2x2ZUJ1ZmZlcihrZXlPclVybCkudGhlbigoYnVmZmVyKSA9PiB7XG4gICAgICAgIGlmIChkaXNwb3NlZCB8fCBtdXRlZCB8fCAhYnVmZmVyIHx8ICFjdHggfHwgIXNmeEdhaW4pIHJldHVybjtcbiAgICAgICAgY29uc3Qgc291cmNlID0gY3R4LmNyZWF0ZUJ1ZmZlclNvdXJjZSgpO1xuICAgICAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgICAgc291cmNlLmJ1ZmZlciA9IGJ1ZmZlcjtcbiAgICAgICAgY29uc3QgYmFzZVJhdGUgPSBvcHRzLnJhdGUgPz8gMTtcbiAgICAgICAgY29uc3Qgaml0dGVyID0gb3B0cy5qaXR0ZXIgPz8gMDtcbiAgICAgICAgaWYgKHNvdXJjZS5wbGF5YmFja1JhdGUpIHtcbiAgICAgICAgICBzb3VyY2UucGxheWJhY2tSYXRlLnZhbHVlID1cbiAgICAgICAgICAgIGppdHRlciA+IDBcbiAgICAgICAgICAgICAgPyBNYXRoLm1heCgwLjI1LCBiYXNlUmF0ZSArIChNYXRoLnJhbmRvbSgpICogMiAtIDEpICogaml0dGVyKVxuICAgICAgICAgICAgICA6IGJhc2VSYXRlO1xuICAgICAgICB9XG4gICAgICAgIGdhaW4uZ2Fpbi52YWx1ZSA9IGNsYW1wMDEob3B0cy52b2x1bWUgPz8gMSk7XG4gICAgICAgIHNvdXJjZS5jb25uZWN0KGdhaW4pO1xuICAgICAgICBnYWluLmNvbm5lY3Qoc2Z4R2Fpbik7XG4gICAgICAgIHNvdXJjZS5zdGFydCgpO1xuICAgICAgfSk7XG4gICAgfSxcbiAgICBzZXRNdXRlZChuZXh0KSB7XG4gICAgICBtdXRlRXhwbGljaXRseVNldCA9IHRydWU7XG4gICAgICBtdXRlZCA9IEJvb2xlYW4obmV4dCk7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIGlmIChtdXRlU3RvcmFnZUtleSkgd3JpdGVTYXZlZE11dGUobXV0ZVN0b3JhZ2VLZXksIG11dGVkKTtcbiAgICB9LFxuICAgIHRvZ2dsZU11dGUoKSB7XG4gICAgICBtdXRlRXhwbGljaXRseVNldCA9IHRydWU7XG4gICAgICBtdXRlZCA9ICFtdXRlZDtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgICAgaWYgKG11dGVTdG9yYWdlS2V5KSB3cml0ZVNhdmVkTXV0ZShtdXRlU3RvcmFnZUtleSwgbXV0ZWQpO1xuICAgICAgcmV0dXJuIG11dGVkO1xuICAgIH0sXG4gICAgaXNNdXRlZDogKCkgPT4gbXV0ZWQsXG4gICAgc2V0QmdtVm9sdW1lKHZvbHVtZSkge1xuICAgICAgYmdtVm9sdW1lID0gY2xhbXAwMSh2b2x1bWUpO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgfSxcbiAgICBzZXRTZnhWb2x1bWUodm9sdW1lKSB7XG4gICAgICBzZnhWb2x1bWUgPSBjbGFtcDAxKHZvbHVtZSk7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICB9LFxuICAgIGRpc3Bvc2UoKSB7XG4gICAgICBkaXNwb3NlZCA9IHRydWU7XG4gICAgICBzdG9wQmdtKCk7XG4gICAgICBhYm9ydC5hYm9ydCgpO1xuICAgICAgY29uc3QgdG9DbG9zZSA9IGN0eDtcbiAgICAgIGN0eCA9IG51bGw7XG4gICAgICBtYXN0ZXJHYWluID0gbnVsbDtcbiAgICAgIGJnbUdhaW4gPSBudWxsO1xuICAgICAgc2Z4R2FpbiA9IG51bGw7XG4gICAgICB2b2lkIHRvQ2xvc2U/LmNsb3NlPy4oKS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgfSxcbiAgfTtcbn1cbiIsICJpbXBvcnQgKiBhcyBUSFJFRSBmcm9tICd0aHJlZSc7XG5pbXBvcnQgeyBHTFRGTG9hZGVyIH0gZnJvbSAndGhyZWUvYWRkb25zL2xvYWRlcnMvR0xURkxvYWRlci5qcyc7XG5cbmV4cG9ydCB0eXBlIFByb3BLZXkgPVxuICB8ICdDb3BwZXJQb3QnXG4gIHwgJ0NvcHBlclBvdFRhbGwnXG4gIHwgJ0NlcmFtaWNCb3dsU3RhY2snXG4gIHwgJ0dsYXNzQm90dGxlJ1xuICB8ICdCbHVlQ3VwJ1xuICB8ICdDdXR0aW5nQm9hcmQnXG4gIHwgJ1BvdEFyY2gnXG4gIHwgJ0NoZWZLbmlmZSdcbiAgfCAnU3RlYW1WZW50J1xuICB8ICdDYXN0SXJvblNraWxsZXQnXG4gIHwgJ1ZlZ2dpZUN1dHRpbmdCb2FyZCdcbiAgfCAnQ29wcGVyS2V0dGxlJ1xuICB8ICdTcGljZUphclJhY2snXG4gIHwgJ1BsYXRlU3RhY2snXG4gIHwgJ1V0ZW5zaWxDcm9jayc7XG5cbmV4cG9ydCBpbnRlcmZhY2UgTG9hZGVkQXNzZXRzIHtcbiAgd29vZFRleDogVEhSRUUuVGV4dHVyZTtcbiAgc3RlZWxUZXg6IFRIUkVFLlRleHR1cmU7XG4gIHRpbGVUZXg6IFRIUkVFLlRleHR1cmU7XG4gIGVnZ01vZGVsOiBUSFJFRS5Hcm91cDtcbiAgY2hlZkhhbmRNb2RlbDogVEhSRUUuR3JvdXA7XG4gIGNoZWZCdXN0TW9kZWw6IFRIUkVFLkdyb3VwO1xuICBwcm9wczogUmVjb3JkPFByb3BLZXksIFRIUkVFLk9iamVjdDNEPjtcbiAgZW52VGV4dHVyZTogVEhSRUUuVGV4dHVyZTtcbiAgYWxsVGV4dHVyZXM6IFRIUkVFLlRleHR1cmVbXTtcbn1cblxuZnVuY3Rpb24gY29uZmlndXJlVGV4dHVyZShcbiAgdGV4OiBUSFJFRS5UZXh0dXJlLFxuICByZXBlYXRYOiBudW1iZXIsXG4gIHJlcGVhdFk6IG51bWJlcixcbiAgbWF4QW5pc290cm9weTogbnVtYmVyLFxuKTogVEhSRUUuVGV4dHVyZSB7XG4gIHRleC5jb2xvclNwYWNlID0gVEhSRUUuU1JHQkNvbG9yU3BhY2U7XG4gIHRleC53cmFwUyA9IFRIUkVFLlJlcGVhdFdyYXBwaW5nO1xuICB0ZXgud3JhcFQgPSBUSFJFRS5SZXBlYXRXcmFwcGluZztcbiAgdGV4LnJlcGVhdC5zZXQocmVwZWF0WCwgcmVwZWF0WSk7XG4gIHRleC5hbmlzb3Ryb3B5ID0gTWF0aC5taW4oMiwgbWF4QW5pc290cm9weSk7XG4gIHRleC5uZWVkc1VwZGF0ZSA9IHRydWU7XG4gIHJldHVybiB0ZXg7XG59XG5cbmZ1bmN0aW9uIGVuYWJsZVNoYWRvd3Mocm9vdDogVEhSRUUuT2JqZWN0M0QsIGNhc3QgPSB0cnVlLCByZWNlaXZlID0gdHJ1ZSk6IHZvaWQge1xuICByb290LnRyYXZlcnNlKChvYmopID0+IHtcbiAgICBpZiAob2JqIGluc3RhbmNlb2YgVEhSRUUuTWVzaCkge1xuICAgICAgb2JqLmNhc3RTaGFkb3cgPSBjYXN0O1xuICAgICAgb2JqLnJlY2VpdmVTaGFkb3cgPSByZWNlaXZlO1xuICAgIH1cbiAgfSk7XG59XG5cbi8qKlxuICogRG93bmdyYWRlcyBleHBlbnNpdmUgTWVzaFBoeXNpY2FsTWF0ZXJpYWwgKGNsZWFyY29hdCBkdWFsLUJSREYpIGZyb20gR0xURiBleHBvcnRzXG4gKiB0byBNZXNoU3RhbmRhcmRNYXRlcmlhbCB3aGlsZSBwcmVzZXJ2aW5nIHZpc3VhbCBzaGVlbiwgc2hhcmluZyBjb252ZXJ0ZWQgaW5zdGFuY2VzLlxuICovXG5mdW5jdGlvbiBvcHRpbWl6ZUdsdGZNYXRlcmlhbHMoXG4gIHJvb3Q6IFRIUkVFLk9iamVjdDNELFxuICBvcHRzOiB7IHN0cmlwTm9ybWFsTWFwPzogYm9vbGVhbjsgZW1pc3NpdmVIZXg/OiBudW1iZXI7IGVtaXNzaXZlSW50ZW5zaXR5PzogbnVtYmVyIH0gPSB7fSxcbik6IHZvaWQge1xuICBjb25zdCBjb252ZXJ0ZWQgPSBuZXcgTWFwPFRIUkVFLk1hdGVyaWFsLCBUSFJFRS5NYXRlcmlhbD4oKTtcbiAgY29uc3QgY29udmVydE9uZSA9IChtYXQ6IFRIUkVFLk1hdGVyaWFsKTogVEhSRUUuTWF0ZXJpYWwgPT4ge1xuICAgIGNvbnN0IGNhY2hlZCA9IGNvbnZlcnRlZC5nZXQobWF0KTtcbiAgICBpZiAoY2FjaGVkKSByZXR1cm4gY2FjaGVkO1xuXG4gICAgbGV0IG91dDogVEhSRUUuTWF0ZXJpYWwgPSBtYXQ7XG4gICAgaWYgKG1hdCBpbnN0YW5jZW9mIFRIUkVFLk1lc2hQaHlzaWNhbE1hdGVyaWFsKSB7XG4gICAgICBjb25zdCBzdGQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgICBuYW1lOiBtYXQubmFtZSxcbiAgICAgICAgY29sb3I6IG1hdC5jb2xvci5jbG9uZSgpLFxuICAgICAgICBtYXA6IG1hdC5tYXAsXG4gICAgICAgIG5vcm1hbE1hcDogb3B0cy5zdHJpcE5vcm1hbE1hcCA/IG51bGwgOiBtYXQubm9ybWFsTWFwLFxuICAgICAgICBub3JtYWxTY2FsZTogbWF0Lm5vcm1hbFNjYWxlLmNsb25lKCksXG4gICAgICAgIHJvdWdobmVzc01hcDogb3B0cy5zdHJpcE5vcm1hbE1hcCA/IG51bGwgOiBtYXQucm91Z2huZXNzTWFwLFxuICAgICAgICBtZXRhbG5lc3NNYXA6IG9wdHMuc3RyaXBOb3JtYWxNYXAgPyBudWxsIDogbWF0Lm1ldGFsbmVzc01hcCxcbiAgICAgICAgcm91Z2huZXNzOiBNYXRoLm1heCgwLjA4LCBtYXQucm91Z2huZXNzIC0gKG1hdC5jbGVhcmNvYXQgPiAwID8gMC4wNCA6IDApKSxcbiAgICAgICAgbWV0YWxuZXNzOiBtYXQubWV0YWxuZXNzLFxuICAgICAgICBlbWlzc2l2ZTogbWF0LmVtaXNzaXZlLmNsb25lKCksXG4gICAgICAgIGVtaXNzaXZlTWFwOiBtYXQuZW1pc3NpdmVNYXAsXG4gICAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiBtYXQuZW1pc3NpdmVJbnRlbnNpdHksXG4gICAgICAgIHRyYW5zcGFyZW50OiBtYXQudHJhbnNwYXJlbnQsXG4gICAgICAgIG9wYWNpdHk6IG1hdC5vcGFjaXR5LFxuICAgICAgICBhbHBoYVRlc3Q6IG1hdC5hbHBoYVRlc3QsXG4gICAgICAgIHNpZGU6IG1hdC5zaWRlLFxuICAgICAgICB2ZXJ0ZXhDb2xvcnM6IG1hdC52ZXJ0ZXhDb2xvcnMsXG4gICAgICAgIGVudk1hcEludGVuc2l0eTogbWF0LmVudk1hcEludGVuc2l0eSxcbiAgICAgIH0pO1xuICAgICAgbWF0LmRpc3Bvc2UoKTtcbiAgICAgIG91dCA9IHN0ZDtcbiAgICB9IGVsc2UgaWYgKG1hdCBpbnN0YW5jZW9mIFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsICYmIG9wdHMuc3RyaXBOb3JtYWxNYXApIHtcbiAgICAgIG1hdC5ub3JtYWxNYXAgPSBudWxsO1xuICAgICAgbWF0LnJvdWdobmVzc01hcCA9IG51bGw7XG4gICAgICBtYXQubWV0YWxuZXNzTWFwID0gbnVsbDtcbiAgICAgIG1hdC5uZWVkc1VwZGF0ZSA9IHRydWU7XG4gICAgfVxuXG4gICAgaWYgKG91dCBpbnN0YW5jZW9mIFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsICYmIG9wdHMuZW1pc3NpdmVIZXggIT09IHVuZGVmaW5lZCkge1xuICAgICAgb3V0LmVtaXNzaXZlLnNldEhleChvcHRzLmVtaXNzaXZlSGV4KTtcbiAgICAgIG91dC5lbWlzc2l2ZUludGVuc2l0eSA9IG9wdHMuZW1pc3NpdmVJbnRlbnNpdHkgPz8gMC4yNDtcbiAgICB9XG5cbiAgICBjb252ZXJ0ZWQuc2V0KG1hdCwgb3V0KTtcbiAgICByZXR1cm4gb3V0O1xuICB9O1xuXG4gIHJvb3QudHJhdmVyc2UoKG9iaikgPT4ge1xuICAgIGlmIChvYmogaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICBpZiAoQXJyYXkuaXNBcnJheShvYmoubWF0ZXJpYWwpKSB7XG4gICAgICAgIG9iai5tYXRlcmlhbCA9IG9iai5tYXRlcmlhbC5tYXAoY29udmVydE9uZSk7XG4gICAgICB9IGVsc2UgaWYgKG9iai5tYXRlcmlhbCkge1xuICAgICAgICBvYmoubWF0ZXJpYWwgPSBjb252ZXJ0T25lKG9iai5tYXRlcmlhbCk7XG4gICAgICB9XG4gICAgfVxuICB9KTtcbn1cblxuZnVuY3Rpb24gYnVpbGRLaXRjaGVuRW52TWFwKHJlbmRlcmVyOiBUSFJFRS5XZWJHTFJlbmRlcmVyKTogVEhSRUUuVGV4dHVyZSB7XG4gIGNvbnN0IHBtcmVtID0gbmV3IFRIUkVFLlBNUkVNR2VuZXJhdG9yKHJlbmRlcmVyKTtcbiAgY29uc3QgZW52U2NlbmUgPSBuZXcgVEhSRUUuU2NlbmUoKTtcbiAgZW52U2NlbmUuYmFja2dyb3VuZCA9IG5ldyBUSFJFRS5Db2xvcigweDFmMTkxNCk7XG5cbiAgY29uc3QgdGVtcEdlb3M6IFRIUkVFLkJ1ZmZlckdlb21ldHJ5W10gPSBbXTtcblxuICAvLyBXYXJtIG92ZXJoZWFkIGtpdGNoZW4gbGlnaHQgc3RyaXBzXG4gIGNvbnN0IHdhcm1NYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoeyBjb2xvcjogMHhmZmQyOTYgfSk7XG4gIGNvbnN0IHN0cmlwR2VvID0gbmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkoMy41LCAxNCk7XG4gIHRlbXBHZW9zLnB1c2goc3RyaXBHZW8pO1xuICBmb3IgKGxldCBpID0gLTI7IGkgPD0gMjsgaSsrKSB7XG4gICAgY29uc3Qgc3RyaXAgPSBuZXcgVEhSRUUuTWVzaChzdHJpcEdlbywgd2FybU1hdCk7XG4gICAgc3RyaXAucG9zaXRpb24uc2V0KDAsIDgsIGkgKiA2KTtcbiAgICBzdHJpcC5yb3RhdGlvbi54ID0gTWF0aC5QSSAvIDI7XG4gICAgZW52U2NlbmUuYWRkKHN0cmlwKTtcbiAgfVxuXG4gIC8vIENvb2wgc3RhaW5sZXNzIHNpZGUgYm91bmNlc1xuICBjb25zdCBjb29sTWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHsgY29sb3I6IDB4NWM3Mjg4IH0pO1xuICBjb25zdCB3YWxsR2VvID0gbmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkoMzAsIDEwKTtcbiAgdGVtcEdlb3MucHVzaCh3YWxsR2VvKTtcbiAgY29uc3QgbGVmdFdhbGwgPSBuZXcgVEhSRUUuTWVzaCh3YWxsR2VvLCBjb29sTWF0KTtcbiAgbGVmdFdhbGwucG9zaXRpb24uc2V0KC0xMCwgMiwgMCk7XG4gIGxlZnRXYWxsLnJvdGF0aW9uLnkgPSBNYXRoLlBJIC8gMjtcbiAgZW52U2NlbmUuYWRkKGxlZnRXYWxsKTtcblxuICBjb25zdCByaWdodFdhbGwgPSBuZXcgVEhSRUUuTWVzaCh3YWxsR2VvLCBjb29sTWF0KTtcbiAgcmlnaHRXYWxsLnBvc2l0aW9uLnNldCgxMCwgMiwgMCk7XG4gIHJpZ2h0V2FsbC5yb3RhdGlvbi55ID0gLU1hdGguUEkgLyAyO1xuICBlbnZTY2VuZS5hZGQocmlnaHRXYWxsKTtcblxuICAvLyBXYXJtIHdvb2QgZmxvb3IgYm91bmNlXG4gIGNvbnN0IGZsb29yTWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHsgY29sb3I6IDB4NmI0NzI4IH0pO1xuICBjb25zdCBmbG9vckdlbyA9IG5ldyBUSFJFRS5QbGFuZUdlb21ldHJ5KDI0LCAzMCk7XG4gIHRlbXBHZW9zLnB1c2goZmxvb3JHZW8pO1xuICBjb25zdCBmbG9vciA9IG5ldyBUSFJFRS5NZXNoKGZsb29yR2VvLCBmbG9vck1hdCk7XG4gIGZsb29yLnBvc2l0aW9uLnNldCgwLCAtNiwgMCk7XG4gIGZsb29yLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gIGVudlNjZW5lLmFkZChmbG9vcik7XG5cbiAgY29uc3QgcnQgPSBwbXJlbS5mcm9tU2NlbmUoZW52U2NlbmUsIDAuMDQpO1xuICBwbXJlbS5kaXNwb3NlKCk7XG4gIHdhcm1NYXQuZGlzcG9zZSgpO1xuICBjb29sTWF0LmRpc3Bvc2UoKTtcbiAgZmxvb3JNYXQuZGlzcG9zZSgpO1xuICBmb3IgKGNvbnN0IGcgb2YgdGVtcEdlb3MpIGcuZGlzcG9zZSgpO1xuICByZXR1cm4gcnQudGV4dHVyZTtcbn1cblxuLy8gU2tpcCBzaGFkb3ctY2FzdGluZyBvbiBsb3cvc21hbGwvZmxhdCBwcm9wcyB0byBrZWVwIHRoZSBzaGFkb3cgcGFzcyBsZWFuIHdoaWxlIHByZXNlcnZpbmcgdGFsbCBoZXJvIHNoYWRvd3NcbmNvbnN0IE5PX0NBU1RfU0hBRE9XX1BST1BTID0gbmV3IFNldDxQcm9wS2V5PihbXG4gICdTdGVhbVZlbnQnLFxuICAnQmx1ZUN1cCcsXG4gICdHbGFzc0JvdHRsZScsXG4gICdDdXR0aW5nQm9hcmQnLFxuICAnVmVnZ2llQ3V0dGluZ0JvYXJkJyxcbiAgJ1BsYXRlU3RhY2snLFxuICAnU3BpY2VKYXJSYWNrJyxcbiAgJ0Nhc3RJcm9uU2tpbGxldCcsXG5dKTtcbmNvbnN0IFJFQ0VJVkVfU0hBRE9XX1BST1BTID0gbmV3IFNldDxQcm9wS2V5PihbJ0N1dHRpbmdCb2FyZCcsICdWZWdnaWVDdXR0aW5nQm9hcmQnLCAnUG90QXJjaCddKTtcblxuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIGxvYWRBbGxBc3NldHMocmVuZGVyZXI6IFRIUkVFLldlYkdMUmVuZGVyZXIpOiBQcm9taXNlPExvYWRlZEFzc2V0cz4ge1xuICBjb25zdCB0ZXhMb2FkZXIgPSBuZXcgVEhSRUUuVGV4dHVyZUxvYWRlcigpO1xuICBjb25zdCBnbHRmTG9hZGVyID0gbmV3IEdMVEZMb2FkZXIoKTtcbiAgY29uc3QgbWF4QW5pc28gPSByZW5kZXJlci5jYXBhYmlsaXRpZXMuZ2V0TWF4QW5pc290cm9weSgpO1xuXG4gIGNvbnN0IFt3b29kVGV4LCBzdGVlbFRleCwgdGlsZVRleCwgZWdnR2x0ZiwgaGFuZEdsdGYsIGJ1c3RHbHRmLCBwcm9wc0dsdGZdID0gYXdhaXQgUHJvbWlzZS5hbGwoW1xuICAgIHRleExvYWRlci5sb2FkQXN5bmMoJ2Fzc2V0cy90ZXh0dXJlcy93b29kX2NvdW50ZXIuanBnJyksXG4gICAgdGV4TG9hZGVyLmxvYWRBc3luYygnYXNzZXRzL3RleHR1cmVzL3N0YWlubGVzc19zdGVlbC5qcGcnKSxcbiAgICB0ZXhMb2FkZXIubG9hZEFzeW5jKCdhc3NldHMvdGV4dHVyZXMva2l0Y2hlbl90aWxlLmpwZycpLFxuICAgIGdsdGZMb2FkZXIubG9hZEFzeW5jKCdhc3NldHMvbW9kZWxzL2VnZy5nbGInKSxcbiAgICBnbHRmTG9hZGVyLmxvYWRBc3luYygnYXNzZXRzL21vZGVscy9jaGVmX2hhbmQuZ2xiJyksXG4gICAgZ2x0ZkxvYWRlci5sb2FkQXN5bmMoJ2Fzc2V0cy9tb2RlbHMvY2hlZl9idXN0LmdsYicpLFxuICAgIGdsdGZMb2FkZXIubG9hZEFzeW5jKCdhc3NldHMvbW9kZWxzL2tpdGNoZW5fcHJvcHMuZ2xiJyksXG4gIF0pO1xuXG4gIGNvbmZpZ3VyZVRleHR1cmUod29vZFRleCwgMS41LCA0LjAsIG1heEFuaXNvKTtcbiAgY29uZmlndXJlVGV4dHVyZShzdGVlbFRleCwgMS41LCA0LjAsIG1heEFuaXNvKTtcbiAgY29uZmlndXJlVGV4dHVyZSh0aWxlVGV4LCA0LjAsIDIuMCwgbWF4QW5pc28pO1xuXG4gIC8vIEVsaW1pbmF0ZSBleHBlbnNpdmUgTWVzaFBoeXNpY2FsTWF0ZXJpYWwgY2xlYXJjb2F0IHNoYWRlcnMgYWNyb3NzIGFsbCBHTEIgYXNzZXRzXG4gIG9wdGltaXplR2x0Zk1hdGVyaWFscyhlZ2dHbHRmLnNjZW5lKTtcbiAgb3B0aW1pemVHbHRmTWF0ZXJpYWxzKGhhbmRHbHRmLnNjZW5lKTtcbiAgLy8gRGlzdGFudCBjaGVmIGJ1c3QgKDM1bSBhd2F5KSBkb2Vzbid0IG5lZWQgbm9ybWFsL3JvdWdobmVzcyBtYXBzIGFuZCBnZXRzIHdhcm0gZW1pc3NpdmUgZmlsbFxuICBvcHRpbWl6ZUdsdGZNYXRlcmlhbHMoYnVzdEdsdGYuc2NlbmUsIHtcbiAgICBzdHJpcE5vcm1hbE1hcDogdHJ1ZSxcbiAgICBlbWlzc2l2ZUhleDogMHgyODFlMTYsXG4gICAgZW1pc3NpdmVJbnRlbnNpdHk6IDAuMjQsXG4gIH0pO1xuICBvcHRpbWl6ZUdsdGZNYXRlcmlhbHMocHJvcHNHbHRmLnNjZW5lKTtcblxuICBlbmFibGVTaGFkb3dzKGVnZ0dsdGYuc2NlbmUsIHRydWUsIHRydWUpO1xuICBlbmFibGVTaGFkb3dzKGhhbmRHbHRmLnNjZW5lLCB0cnVlLCBmYWxzZSk7XG4gIGVuYWJsZVNoYWRvd3MoYnVzdEdsdGYuc2NlbmUsIGZhbHNlLCBmYWxzZSk7XG5cbiAgY29uc3QgcHJvcEtleXM6IFByb3BLZXlbXSA9IFtcbiAgICAnQ29wcGVyUG90JyxcbiAgICAnQ29wcGVyUG90VGFsbCcsXG4gICAgJ0NlcmFtaWNCb3dsU3RhY2snLFxuICAgICdHbGFzc0JvdHRsZScsXG4gICAgJ0JsdWVDdXAnLFxuICAgICdDdXR0aW5nQm9hcmQnLFxuICAgICdQb3RBcmNoJyxcbiAgICAnQ2hlZktuaWZlJyxcbiAgICAnU3RlYW1WZW50JyxcbiAgICAnQ2FzdElyb25Ta2lsbGV0JyxcbiAgICAnVmVnZ2llQ3V0dGluZ0JvYXJkJyxcbiAgICAnQ29wcGVyS2V0dGxlJyxcbiAgICAnU3BpY2VKYXJSYWNrJyxcbiAgICAnUGxhdGVTdGFjaycsXG4gICAgJ1V0ZW5zaWxDcm9jaycsXG4gIF07XG5cbiAgY29uc3QgcHJvcHMgPSB7fSBhcyBSZWNvcmQ8UHJvcEtleSwgVEhSRUUuT2JqZWN0M0Q+O1xuICBmb3IgKGNvbnN0IGtleSBvZiBwcm9wS2V5cykge1xuICAgIGNvbnN0IGZvdW5kID0gcHJvcHNHbHRmLnNjZW5lLmdldE9iamVjdEJ5TmFtZShrZXkpO1xuICAgIGlmICghZm91bmQpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihgTWlzc2luZyBwcm9wIFwiJHtrZXl9XCIgaW4gYXNzZXRzL21vZGVscy9raXRjaGVuX3Byb3BzLmdsYmApO1xuICAgIH1cbiAgICBmb3VuZC5wb3NpdGlvbi5zZXQoMCwgMCwgMCk7XG4gICAgZW5hYmxlU2hhZG93cyhmb3VuZCwgIU5PX0NBU1RfU0hBRE9XX1BST1BTLmhhcyhrZXkpLCBSRUNFSVZFX1NIQURPV19QUk9QUy5oYXMoa2V5KSk7XG4gICAgcHJvcHNba2V5XSA9IGZvdW5kO1xuICB9XG5cbiAgY29uc3QgZW52VGV4dHVyZSA9IGJ1aWxkS2l0Y2hlbkVudk1hcChyZW5kZXJlcik7XG5cbiAgcmV0dXJuIHtcbiAgICB3b29kVGV4LFxuICAgIHN0ZWVsVGV4LFxuICAgIHRpbGVUZXgsXG4gICAgZWdnTW9kZWw6IGVnZ0dsdGYuc2NlbmUsXG4gICAgY2hlZkhhbmRNb2RlbDogaGFuZEdsdGYuc2NlbmUsXG4gICAgY2hlZkJ1c3RNb2RlbDogYnVzdEdsdGYuc2NlbmUsXG4gICAgcHJvcHMsXG4gICAgZW52VGV4dHVyZSxcbiAgICBhbGxUZXh0dXJlczogW3dvb2RUZXgsIHN0ZWVsVGV4LCB0aWxlVGV4XSxcbiAgfTtcbn1cbiIsICJpbXBvcnQgKiBhcyBUSFJFRSBmcm9tICd0aHJlZSc7XG5pbXBvcnQgeyBtZXJnZUdlb21ldHJpZXMgfSBmcm9tICd0aHJlZS9hZGRvbnMvdXRpbHMvQnVmZmVyR2VvbWV0cnlVdGlscy5qcyc7XG5pbXBvcnQgdHlwZSBSQVBJRVIgZnJvbSAnQGRpbWZvcmdlL3JhcGllcjNkLWNvbXBhdCc7XG5pbXBvcnQgdHlwZSB7IExvYWRlZEFzc2V0cywgUHJvcEtleSB9IGZyb20gJy4vYXNzZXRzLmpzJztcbmltcG9ydCB0eXBlIHsgQ292ZXJab25lLCBEZW5zaXR5U3RhdHMgfSBmcm9tICcuL3R5cGVzLmpzJztcblxuZXhwb3J0IGNvbnN0IENPVU5URVJfSEFMRl9XSURUSCA9IDIuNzU7XG5leHBvcnQgY29uc3QgQ0hVTktfTEVOR1RIID0gMTY7XG4vLyBPcGFxdWUgYmFja1dhbGwgc2l0cyBhdCBwbGF5ZXJaIC0gMzU7IDQgY2h1bmtzICg2NG0pIGNvdmVycyBbLTU2Li4rOF0gd2l0aCBhbXBsZSBtYXJnaW5cbmNvbnN0IE5VTV9DSFVOS1MgPSA0O1xuY29uc3QgTUFYX1BST1BTX1BFUl9DSFVOSyA9IDE0O1xuXG5jb25zdCBMQU5FX1ggPSBbLTEuNjIsIDAuMCwgMS42Ml0gYXMgY29uc3Q7XG5cbmludGVyZmFjZSBEZWNvcmF0aXZlSW5zdGFuY2VSZWYge1xuICBpbnN0TWVzaDogVEhSRUUuSW5zdGFuY2VkTWVzaDtcbiAgaW5zdGFuY2VJbmRleDogbnVtYmVyO1xuICBsb2NhbE1hdHJpeDogVEhSRUUuTWF0cml4NDtcbn1cblxuaW50ZXJmYWNlIEFjdGl2ZUNodW5rIHtcbiAgaW5kZXg6IG51bWJlcjtcbiAgekNlbnRlcjogbnVtYmVyO1xuICBncm91cDogVEhSRUUuR3JvdXA7XG4gIG9ic3RhY2xlR3JvdXA6IFRIUkVFLkdyb3VwO1xuICBjb2xsaWRlcnM6IFJBUElFUi5Db2xsaWRlcltdO1xuICBjb3ZlclpvbmVzOiBDb3ZlclpvbmVbXTtcbiAgZGVjb3JSZWZzOiBEZWNvcmF0aXZlSW5zdGFuY2VSZWZbXTtcbn1cblxuaW50ZXJmYWNlIFJvbGxpbmdLbmlmZSB7XG4gIGFjdGl2ZTogYm9vbGVhbjtcbiAgbGF1bmNoZWQ6IGJvb2xlYW47XG4gIHNjb3JlZDogYm9vbGVhbjtcbiAgY2h1bmtJbmRleDogbnVtYmVyO1xuICB4OiBudW1iZXI7XG4gIHo6IG51bWJlcjtcbiAgc3BlZWQ6IG51bWJlcjtcbiAgc3BpbkFuZ2xlOiBudW1iZXI7XG4gIHBpdm90OiBUSFJFRS5Hcm91cDtcbiAgYmxhZGVHcm91cDogVEhSRUUuR3JvdXA7XG4gIHdhcm5pbmdTdHJpcDogVEhSRUUuTWVzaDtcbiAgd2FybmluZ01hdDogVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWw7XG59XG5cbmludGVyZmFjZSBTdGVhbVZlbnRIYXphcmQge1xuICBhY3RpdmU6IGJvb2xlYW47XG4gIHNjb3JlZDogYm9vbGVhbjtcbiAgZXJ1cHRTb3VuZFBsYXllZDogYm9vbGVhbjtcbiAgY2h1bmtJbmRleDogbnVtYmVyO1xuICB4OiBudW1iZXI7XG4gIHo6IG51bWJlcjtcbiAgcGhhc2VPZmZzZXQ6IG51bWJlcjtcbiAgY3ljbGVEdXJhdGlvbjogbnVtYmVyO1xuICBzdGF0ZTogJ2lkbGUnIHwgJ3dhcm5pbmcnIHwgJ2VydXB0aW5nJztcbiAgcm9vdDogVEhSRUUuR3JvdXA7XG4gIGdsb3dSaW5nOiBUSFJFRS5NZXNoO1xuICBnbG93TWF0OiBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbDtcbiAgcHVmZnM6IEFycmF5PHsgbWVzaDogVEhSRUUuTWVzaDsgbWF0OiBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbDsgc2VlZDogbnVtYmVyIH0+O1xufVxuXG5pbnRlcmZhY2UgU3RvdmVCdXJuZXJIYXphcmQge1xuICBhY3RpdmU6IGJvb2xlYW47XG4gIHNjb3JlZDogYm9vbGVhbjtcbiAgZXJ1cHRTb3VuZFBsYXllZDogYm9vbGVhbjtcbiAgY2h1bmtJbmRleDogbnVtYmVyO1xuICB4OiBudW1iZXI7XG4gIHo6IG51bWJlcjtcbiAgcGhhc2VPZmZzZXQ6IG51bWJlcjtcbiAgY3ljbGVEdXJhdGlvbjogbnVtYmVyO1xuICBzdGF0ZTogJ2lkbGUnIHwgJ3dhcm5pbmcnIHwgJ2VydXB0aW5nJztcbiAgcm9vdDogVEhSRUUuR3JvdXA7XG4gIGNvaWxNYXQ6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsO1xuICBnbG93UmluZzogVEhSRUUuTWVzaDtcbiAgZ2xvd01hdDogVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWw7XG4gIHNoaW1tZXJSaW5nOiBUSFJFRS5NZXNoO1xuICBzaGltbWVyTWF0OiBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbDtcbiAgY29yZUNvbmU6IFRIUkVFLk1lc2g7XG4gIGNvcmVNYXQ6IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsO1xuICBmbGFtZXM6IEFycmF5PHsgbWVzaDogVEhSRUUuTWVzaDsgbWF0OiBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbDsgYmFzZUFuZ2xlOiBudW1iZXI7IHNlZWQ6IG51bWJlciB9PjtcbiAgZW1iZXJzOiBBcnJheTx7IG1lc2g6IFRIUkVFLk1lc2g7IG1hdDogVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWw7IHNlZWQ6IG51bWJlcjsgcmFkaXVzOiBudW1iZXIgfT47XG59XG5cbmludGVyZmFjZSBGYWxsaW5nUGFuSGF6YXJkIHtcbiAgYWN0aXZlOiBib29sZWFuO1xuICBzY29yZWQ6IGJvb2xlYW47XG4gIGNodW5rSW5kZXg6IG51bWJlcjtcbiAgc2lkZTogMSB8IC0xO1xuICBzdGF0ZTogJ2lkbGUnIHwgJ3RlbGVncmFwaCcgfCAnZmFsbGluZycgfCAncm9sbGluZyc7XG4gIHN0YXRlVGltZXI6IG51bWJlcjtcbiAgc3RhcnRYOiBudW1iZXI7XG4gIHRhcmdldFg6IG51bWJlcjtcbiAgeDogbnVtYmVyO1xuICB5OiBudW1iZXI7XG4gIHo6IG51bWJlcjtcbiAgdng6IG51bWJlcjtcbiAgdnk6IG51bWJlcjtcbiAgc3BlZWQ6IG51bWJlcjtcbiAgYm91bmNlQ291bnQ6IG51bWJlcjtcbiAgc3BpbkFuZ2xlOiBudW1iZXI7XG4gIHR1bWJsZVJvbGw6IG51bWJlcjtcbiAgcm9vdDogVEhSRUUuR3JvdXA7XG4gIHBhblNwaW5Hcm91cDogVEhSRUUuR3JvdXA7XG4gIHNoYWRvd0dyb3VwOiBUSFJFRS5Hcm91cDtcbiAgc2hhZG93RGlzYzogVEhSRUUuTWVzaDtcbiAgc2hhZG93RGlzY01hdDogVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWw7XG4gIHRhcmdldFJpbmc6IFRIUkVFLk1lc2g7XG4gIHRhcmdldFJpbmdNYXQ6IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsO1xuICB3YXJuaW5nU3RyaXA6IFRIUkVFLk1lc2g7XG4gIHdhcm5pbmdNYXQ6IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIEhhemFyZENhbGxiYWNrcyB7XG4gIG9uS25pZmVMYXVuY2g6ICgpID0+IHZvaWQ7XG4gIG9uS25pZmVIaXQ6ICgpID0+IHZvaWQ7XG4gIG9uS25pZmVEb2RnZTogKGp1c3REb2RnZTogYm9vbGVhbikgPT4gdm9pZDtcbiAgb25TdGVhbUVydXB0OiAoKSA9PiB2b2lkO1xuICBvblN0ZWFtSGl0OiAoKSA9PiB2b2lkO1xuICBvblN0ZWFtRG9kZ2U6IChqdXN0RG9kZ2U6IGJvb2xlYW4pID0+IHZvaWQ7XG4gIG9uRmlyZUVydXB0OiAoKSA9PiB2b2lkO1xuICBvbkZpcmVIaXQ6ICgpID0+IHZvaWQ7XG4gIG9uRmlyZURvZGdlOiAoanVzdERvZGdlOiBib29sZWFuKSA9PiB2b2lkO1xuICBvblBhbldhcm46ICgpID0+IHZvaWQ7XG4gIG9uUGFuQm91bmNlOiAoKSA9PiB2b2lkO1xuICBvblBhbkhpdDogKCkgPT4gdm9pZDtcbiAgb25QYW5Eb2RnZTogKGp1c3REb2RnZTogYm9vbGVhbikgPT4gdm9pZDtcbn1cblxuZXhwb3J0IGludGVyZmFjZSBIYXphcmRTdGF0dXMge1xuICBoYXphcmREYW5nZXI6IG51bWJlcjtcbiAga25pZmVBcHByb2FjaGluZzogYm9vbGVhbjtcbiAgcGFuQXBwcm9hY2hpbmc6IGJvb2xlYW47XG4gIGZpcmVBcHByb2FjaGluZzogYm9vbGVhbjtcbn1cblxuZXhwb3J0IGNsYXNzIEtpdGNoZW5Xb3JsZCB7XG4gIHByaXZhdGUgcmVhZG9ubHkgc2NlbmU6IFRIUkVFLlNjZW5lO1xuICBwcml2YXRlIHJlYWRvbmx5IHdvcmxkOiBSQVBJRVIuV29ybGQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgcmFwaWVyOiB0eXBlb2YgUkFQSUVSO1xuICBwcml2YXRlIHJlYWRvbmx5IGFzc2V0czogTG9hZGVkQXNzZXRzO1xuXG4gIHByaXZhdGUgcmVhZG9ubHkgY2h1bmtzOiBBY3RpdmVDaHVua1tdID0gW107XG4gIHByaXZhdGUgcmVhZG9ubHkgb2JzdGFjbGVQb29sID0gbmV3IE1hcDxQcm9wS2V5LCBUSFJFRS5PYmplY3QzRFtdPigpO1xuICBwcml2YXRlIHJlYWRvbmx5IGRlY29ySW5zdGFuY2VkTWVzaGVzOiBUSFJFRS5JbnN0YW5jZWRNZXNoW10gPSBbXTtcbiAgcHJpdmF0ZSByZWFkb25seSB0bXBNYXQ0ID0gbmV3IFRIUkVFLk1hdHJpeDQoKTtcbiAgcHJpdmF0ZSByZWFkb25seSBoYXphcmRTdGF0dXM6IEhhemFyZFN0YXR1cyA9IHtcbiAgICBoYXphcmREYW5nZXI6IDAsXG4gICAga25pZmVBcHByb2FjaGluZzogZmFsc2UsXG4gICAgcGFuQXBwcm9hY2hpbmc6IGZhbHNlLFxuICAgIGZpcmVBcHByb2FjaGluZzogZmFsc2UsXG4gIH07XG5cbiAgcHJpdmF0ZSByZWFkb25seSBiYWNrZHJvcEdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHByaXZhdGUgcmVhZG9ubHkgY2hlZkJ1c3RQaXZvdCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICBwcml2YXRlIGNoZWZIZWFkUGl2b3Q6IFRIUkVFLk9iamVjdDNEIHwgbnVsbCA9IG51bGw7XG4gIHByaXZhdGUgY2hlZkxlZnRBcm1QaXZvdDogVEhSRUUuT2JqZWN0M0QgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSBjaGVmUmlnaHRBcm1QaXZvdDogVEhSRUUuT2JqZWN0M0QgfCBudWxsID0gbnVsbDtcbiAgcHJpdmF0ZSByZWFkb25seSBidXJuZXJGbGFtZXM6IFRIUkVFLk1lc2hbXSA9IFtdO1xuICBwcml2YXRlIHJlYWRvbmx5IGtuaXZlczogUm9sbGluZ0tuaWZlW10gPSBbXTtcbiAgcHJpdmF0ZSByZWFkb25seSBzdGVhbVZlbnRzOiBTdGVhbVZlbnRIYXphcmRbXSA9IFtdO1xuICBwcml2YXRlIHJlYWRvbmx5IHN0b3ZlQnVybmVyczogU3RvdmVCdXJuZXJIYXphcmRbXSA9IFtdO1xuICBwcml2YXRlIHJlYWRvbmx5IGZhbGxpbmdQYW5zOiBGYWxsaW5nUGFuSGF6YXJkW10gPSBbXTtcblxuICBwcml2YXRlIG5leHRDaHVua0luZGV4ID0gMDtcbiAgcHJpdmF0ZSBzYWZlTGFuZSA9IDE7IC8vIDAgPSBsZWZ0LCAxID0gY2VudGVyLCAyID0gcmlnaHRcbiAgcHJpdmF0ZSBsYXN0U3RhZ2UgPSAwO1xuXG4gIC8vIFNoYXJlZCBtYXRlcmlhbHMgJiBtZXJnZWQgZ2VvbWV0cmllcyBmb3IgbG93IGRyYXctY2FsbCBjaHVua3NcbiAgcHJpdmF0ZSByZWFkb25seSB3b29kTWF0OiBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbDtcbiAgcHJpdmF0ZSByZWFkb25seSBzdGVlbE1hdDogVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWw7XG4gIHByaXZhdGUgcmVhZG9ubHkgZGFya01ldGFsTWF0OiBUSFJFRS5NZXNoTGFtYmVydE1hdGVyaWFsO1xuICBwcml2YXRlIHJlYWRvbmx5IHRpbGVNYXQ6IFRIUkVFLk1lc2hMYW1iZXJ0TWF0ZXJpYWw7XG4gIHByaXZhdGUgcmVhZG9ubHkgbGFtcFNoYWRlTWF0OiBUSFJFRS5NZXNoTGFtYmVydE1hdGVyaWFsO1xuICBwcml2YXRlIHJlYWRvbmx5IGxhbXBHbG93TWF0OiBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbDtcbiAgcHJpdmF0ZSByZWFkb25seSBzdGVhbVB1ZmZUZXg6IFRIUkVFLkNhbnZhc1RleHR1cmU7XG4gIHByaXZhdGUgcmVhZG9ubHkgZmxhbWVKZXRUZXg6IFRIUkVFLkNhbnZhc1RleHR1cmU7XG4gIHByaXZhdGUgcmVhZG9ubHkgcGFuU2hhZG93VGV4OiBUSFJFRS5DYW52YXNUZXh0dXJlO1xuXG4gIHByaXZhdGUgcmVhZG9ubHkgc2hhcmVkQ291bnRlckdlbzogVEhSRUUuQnVmZmVyR2VvbWV0cnk7XG4gIHByaXZhdGUgcmVhZG9ubHkgc2hhcmVkV2luZ3NHZW86IFRIUkVFLkJ1ZmZlckdlb21ldHJ5O1xuICBwcml2YXRlIHJlYWRvbmx5IHNoYXJlZFdhbGxzR2VvOiBUSFJFRS5CdWZmZXJHZW9tZXRyeTtcbiAgcHJpdmF0ZSByZWFkb25seSBzaGFyZWREYXJrTWV0YWxHZW86IFRIUkVFLkJ1ZmZlckdlb21ldHJ5O1xuICBwcml2YXRlIHJlYWRvbmx5IHNoYXJlZFNoYWRlR2VvOiBUSFJFRS5CdWZmZXJHZW9tZXRyeTtcbiAgcHJpdmF0ZSByZWFkb25seSBzaGFyZWRCdWxiR2VvOiBUSFJFRS5CdWZmZXJHZW9tZXRyeTtcblxuICBjb25zdHJ1Y3RvcihcbiAgICBzY2VuZTogVEhSRUUuU2NlbmUsXG4gICAgd29ybGQ6IFJBUElFUi5Xb3JsZCxcbiAgICByYXBpZXI6IHR5cGVvZiBSQVBJRVIsXG4gICAgYXNzZXRzOiBMb2FkZWRBc3NldHMsXG4gICkge1xuICAgIHRoaXMuc2NlbmUgPSBzY2VuZTtcbiAgICB0aGlzLndvcmxkID0gd29ybGQ7XG4gICAgdGhpcy5yYXBpZXIgPSByYXBpZXI7XG4gICAgdGhpcy5hc3NldHMgPSBhc3NldHM7XG5cbiAgICB0aGlzLndvb2RNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgbWFwOiBhc3NldHMud29vZFRleCxcbiAgICAgIHJvdWdobmVzczogMC4yNixcbiAgICAgIG1ldGFsbmVzczogMC4wNCxcbiAgICB9KTtcblxuICAgIHRoaXMuc3RlZWxNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgbWFwOiBhc3NldHMuc3RlZWxUZXgsXG4gICAgICByb3VnaG5lc3M6IDAuMzQsXG4gICAgICBtZXRhbG5lc3M6IDAuODIsXG4gICAgfSk7XG5cbiAgICB0aGlzLmRhcmtNZXRhbE1hdCA9IG5ldyBUSFJFRS5NZXNoTGFtYmVydE1hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAweDI2MjQyNixcbiAgICB9KTtcblxuICAgIHRoaXMudGlsZU1hdCA9IG5ldyBUSFJFRS5NZXNoTGFtYmVydE1hdGVyaWFsKHtcbiAgICAgIG1hcDogYXNzZXRzLnRpbGVUZXgsXG4gICAgICBjb2xvcjogMHhlNmRmZDcsXG4gICAgfSk7XG5cbiAgICB0aGlzLmxhbXBTaGFkZU1hdCA9IG5ldyBUSFJFRS5NZXNoTGFtYmVydE1hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAweDJhMjQyMCxcbiAgICB9KTtcblxuICAgIHRoaXMubGFtcEdsb3dNYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4ZmZlNGFkLFxuICAgIH0pO1xuXG4gICAgdGhpcy5zdGVhbVB1ZmZUZXggPSB0aGlzLmNyZWF0ZVN0ZWFtVGV4dHVyZSgpO1xuICAgIHRoaXMuZmxhbWVKZXRUZXggPSB0aGlzLmNyZWF0ZUZsYW1lVGV4dHVyZSgpO1xuICAgIHRoaXMucGFuU2hhZG93VGV4ID0gdGhpcy5jcmVhdGVQYW5TaGFkb3dUZXh0dXJlKCk7XG5cbiAgICAvLyBCdWlsZCBzaGFyZWQgbWVyZ2VkIGFyY2hpdGVjdHVyYWwgZ2VvbWV0cmllcyBvbmNlIGZvciBhbGwgY2h1bmtzICgxNzUgLT4gMzAgZHJhdyBjYWxscylcbiAgICBjb25zdCBtZXJnZWQgPSB0aGlzLmJ1aWxkU2hhcmVkQ2h1bmtHZW9tZXRyaWVzKCk7XG4gICAgdGhpcy5zaGFyZWRDb3VudGVyR2VvID0gbWVyZ2VkLmNvdW50ZXI7XG4gICAgdGhpcy5zaGFyZWRXaW5nc0dlbyA9IG1lcmdlZC53aW5ncztcbiAgICB0aGlzLnNoYXJlZFdhbGxzR2VvID0gbWVyZ2VkLndhbGxzO1xuICAgIHRoaXMuc2hhcmVkRGFya01ldGFsR2VvID0gbWVyZ2VkLmRhcmtNZXRhbDtcbiAgICB0aGlzLnNoYXJlZFNoYWRlR2VvID0gbWVyZ2VkLnNoYWRlO1xuICAgIHRoaXMuc2hhcmVkQnVsYkdlbyA9IG1lcmdlZC5idWxiO1xuXG4gICAgdGhpcy5idWlsZFN0YXRpY0NvdW50ZXJGbG9vckNvbGxpZGVyKCk7XG4gICAgdGhpcy5idWlsZEJhY2tkcm9wKGFzc2V0cyk7XG4gICAgdGhpcy5idWlsZEhhemFyZFBvb2xzKCk7XG5cbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IE5VTV9DSFVOS1M7IGkrKykge1xuICAgICAgdGhpcy5jaHVua3MucHVzaCh0aGlzLmNyZWF0ZUNodW5rU2hlbGwoKSk7XG4gICAgfVxuICAgIHRoaXMuYnVpbGREZWNvcmF0aXZlUHJvcEluc3RhbmNlcygpO1xuICAgIHRoaXMucmVzZXQoKTtcbiAgfVxuXG4gIHByaXZhdGUgYnVpbGRTaGFyZWRDaHVua0dlb21ldHJpZXMoKToge1xuICAgIGNvdW50ZXI6IFRIUkVFLkJ1ZmZlckdlb21ldHJ5O1xuICAgIHdpbmdzOiBUSFJFRS5CdWZmZXJHZW9tZXRyeTtcbiAgICB3YWxsczogVEhSRUUuQnVmZmVyR2VvbWV0cnk7XG4gICAgZGFya01ldGFsOiBUSFJFRS5CdWZmZXJHZW9tZXRyeTtcbiAgICBzaGFkZTogVEhSRUUuQnVmZmVyR2VvbWV0cnk7XG4gICAgYnVsYjogVEhSRUUuQnVmZmVyR2VvbWV0cnk7XG4gIH0ge1xuICAgIGNvbnN0IGNvdW50ZXIgPSBuZXcgVEhSRUUuQm94R2VvbWV0cnkoQ09VTlRFUl9IQUxGX1dJRFRIICogMiwgMC40NCwgQ0hVTktfTEVOR1RIKTtcbiAgICBjb3VudGVyLnRyYW5zbGF0ZSgwLCAtMC4yMiwgMCk7XG5cbiAgICBjb25zdCB3aW5nUGFydHM6IFRIUkVFLkJ1ZmZlckdlb21ldHJ5W10gPSBbXTtcbiAgICBjb25zdCB3YWxsUGFydHM6IFRIUkVFLkJ1ZmZlckdlb21ldHJ5W10gPSBbXTtcbiAgICBjb25zdCBkYXJrUGFydHM6IFRIUkVFLkJ1ZmZlckdlb21ldHJ5W10gPSBbXTtcblxuICAgIGZvciAoY29uc3Qgc3ggb2YgWy0xLCAxXSkge1xuICAgICAgY29uc3QgdHJpbSA9IG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjEyLCAwLjQ2LCBDSFVOS19MRU5HVEgpO1xuICAgICAgdHJpbS50cmFuc2xhdGUoc3ggKiAoQ09VTlRFUl9IQUxGX1dJRFRIICsgMC4wNiksIC0wLjIzLCAwKTtcbiAgICAgIGRhcmtQYXJ0cy5wdXNoKHRyaW0pO1xuXG4gICAgICBjb25zdCB3aW5nID0gbmV3IFRIUkVFLkJveEdlb21ldHJ5KDMuNiwgMC4zLCBDSFVOS19MRU5HVEgpO1xuICAgICAgd2luZy50cmFuc2xhdGUoc3ggKiAoQ09VTlRFUl9IQUxGX1dJRFRIICsgMS45KSwgLTAuMzUsIDApO1xuICAgICAgd2luZ1BhcnRzLnB1c2god2luZyk7XG5cbiAgICAgIGNvbnN0IHdhbGwgPSBuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4zLCAxMCwgQ0hVTktfTEVOR1RIKTtcbiAgICAgIHdhbGwudHJhbnNsYXRlKHN4ICogNi40LCAzLjgsIDApO1xuICAgICAgd2FsbFBhcnRzLnB1c2god2FsbCk7XG5cbiAgICAgIGZvciAoY29uc3Qgc2hlbGZZIG9mIFsxLjUsIDMuMiwgNC45XSkge1xuICAgICAgICBjb25zdCBzaGVsZiA9IG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgxLjE1LCAwLjA4LCBDSFVOS19MRU5HVEgpO1xuICAgICAgICBzaGVsZi50cmFuc2xhdGUoc3ggKiA1LjY1LCBzaGVsZlksIDApO1xuICAgICAgICBkYXJrUGFydHMucHVzaChzaGVsZik7XG4gICAgICB9XG5cbiAgICAgIGNvbnN0IGhhbmdSYWlsID0gbmV3IFRIUkVFLkN5bGluZGVyR2VvbWV0cnkoMC4wMjUsIDAuMDI1LCBDSFVOS19MRU5HVEgsIDYpO1xuICAgICAgaGFuZ1JhaWwucm90YXRlWChNYXRoLlBJIC8gMik7XG4gICAgICBoYW5nUmFpbC50cmFuc2xhdGUoc3ggKiA1LjE1LCA0LjQyLCAwKTtcbiAgICAgIGRhcmtQYXJ0cy5wdXNoKGhhbmdSYWlsKTtcblxuICAgICAgZm9yIChjb25zdCBweiBvZiBbLTUuNSwgMCwgNS41XSkge1xuICAgICAgICBjb25zdCBwb3N0ID0gbmV3IFRIUkVFLkJveEdlb21ldHJ5KDAuMDgsIDYuMiwgMC4wOCk7XG4gICAgICAgIHBvc3QudHJhbnNsYXRlKHN4ICogNS4xNSwgMi44LCBweik7XG4gICAgICAgIGRhcmtQYXJ0cy5wdXNoKHBvc3QpO1xuICAgICAgfVxuICAgIH1cblxuICAgIGNvbnN0IGNlaWxpbmcgPSBuZXcgVEhSRUUuQm94R2VvbWV0cnkoMTMuMiwgMC4zLCBDSFVOS19MRU5HVEgpO1xuICAgIGNlaWxpbmcudHJhbnNsYXRlKDAsIDguNiwgMCk7XG4gICAgZGFya1BhcnRzLnB1c2goY2VpbGluZyk7XG5cbiAgICBjb25zdCByb2QgPSBuZXcgVEhSRUUuQ3lsaW5kZXJHZW9tZXRyeSgwLjAzLCAwLjAzLCAyLjIsIDYpO1xuICAgIHJvZC50cmFuc2xhdGUoMCwgNy40LCAwKTtcbiAgICBkYXJrUGFydHMucHVzaChyb2QpO1xuXG4gICAgY29uc3Qgd2luZ3MgPSBtZXJnZUdlb21ldHJpZXMod2luZ1BhcnRzLCBmYWxzZSk7XG4gICAgY29uc3Qgd2FsbHMgPSBtZXJnZUdlb21ldHJpZXMod2FsbFBhcnRzLCBmYWxzZSk7XG4gICAgY29uc3QgZGFya01ldGFsID0gbWVyZ2VHZW9tZXRyaWVzKGRhcmtQYXJ0cywgZmFsc2UpO1xuICAgIGZvciAoY29uc3QgZyBvZiB3aW5nUGFydHMpIGcuZGlzcG9zZSgpO1xuICAgIGZvciAoY29uc3QgZyBvZiB3YWxsUGFydHMpIGcuZGlzcG9zZSgpO1xuICAgIGZvciAoY29uc3QgZyBvZiBkYXJrUGFydHMpIGcuZGlzcG9zZSgpO1xuXG4gICAgY29uc3Qgc2hhZGUgPSBuZXcgVEhSRUUuQ29uZUdlb21ldHJ5KDAuNjUsIDAuNDIsIDEyKTtcbiAgICBzaGFkZS50cmFuc2xhdGUoMCwgNi4yNSwgMCk7XG5cbiAgICBjb25zdCBidWxiID0gbmV3IFRIUkVFLlNwaGVyZUdlb21ldHJ5KDAuMTgsIDEwLCA4KTtcbiAgICBidWxiLnRyYW5zbGF0ZSgwLCA2LjAyLCAwKTtcblxuICAgIHJldHVybiB7IGNvdW50ZXIsIHdpbmdzLCB3YWxscywgZGFya01ldGFsLCBzaGFkZSwgYnVsYiB9O1xuICB9XG5cbiAgcHJpdmF0ZSBjcmVhdGVTdGVhbVRleHR1cmUoKTogVEhSRUUuQ2FudmFzVGV4dHVyZSB7XG4gICAgY29uc3QgYyA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2NhbnZhcycpO1xuICAgIGMud2lkdGggPSAxMjg7XG4gICAgYy5oZWlnaHQgPSAxMjg7XG4gICAgY29uc3QgY3R4ID0gYy5nZXRDb250ZXh0KCcyZCcpITtcbiAgICBjb25zdCBnID0gY3R4LmNyZWF0ZVJhZGlhbEdyYWRpZW50KDY0LCA2NCwgNiwgNjQsIDY0LCA2MCk7XG4gICAgZy5hZGRDb2xvclN0b3AoMCwgJ3JnYmEoMjU1LCAyNTIsIDI0NSwgMC45NSknKTtcbiAgICBnLmFkZENvbG9yU3RvcCgwLjQ1LCAncmdiYSgyNDUsIDIzMiwgMjE4LCAwLjU1KScpO1xuICAgIGcuYWRkQ29sb3JTdG9wKDEsICdyZ2JhKDI0MCwgMjIwLCAyMDAsIDAuMCknKTtcbiAgICBjdHguZmlsbFN0eWxlID0gZztcbiAgICBjdHguZmlsbFJlY3QoMCwgMCwgMTI4LCAxMjgpO1xuICAgIGNvbnN0IHRleCA9IG5ldyBUSFJFRS5DYW52YXNUZXh0dXJlKGMpO1xuICAgIHRleC5jb2xvclNwYWNlID0gVEhSRUUuU1JHQkNvbG9yU3BhY2U7XG4gICAgcmV0dXJuIHRleDtcbiAgfVxuXG4gIHByaXZhdGUgY3JlYXRlRmxhbWVUZXh0dXJlKCk6IFRIUkVFLkNhbnZhc1RleHR1cmUge1xuICAgIGNvbnN0IGMgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdjYW52YXMnKTtcbiAgICBjLndpZHRoID0gMTI4O1xuICAgIGMuaGVpZ2h0ID0gMjU2O1xuICAgIGNvbnN0IGN0eCA9IGMuZ2V0Q29udGV4dCgnMmQnKSE7XG4gICAgY3R4LmNsZWFyUmVjdCgwLCAwLCAxMjgsIDI1Nik7XG5cbiAgICAvLyBPdXRlciBmaWVyeSBvcmFuZ2UtcmVkIHRlYXJkcm9wIHBsdW1lXG4gICAgY29uc3Qgb3V0ZXIgPSBjdHguY3JlYXRlUmFkaWFsR3JhZGllbnQoNjQsIDE4OCwgMTAsIDY0LCAxNDgsIDk2KTtcbiAgICBvdXRlci5hZGRDb2xvclN0b3AoMC4wLCAncmdiYSgyNTUsIDI0OCwgMjEwLCAxLjApJyk7XG4gICAgb3V0ZXIuYWRkQ29sb3JTdG9wKDAuMjgsICdyZ2JhKDI1NSwgMTY4LCAzNiwgMC45NCknKTtcbiAgICBvdXRlci5hZGRDb2xvclN0b3AoMC42MiwgJ3JnYmEoMjU1LCA3MiwgMTIsIDAuNjUpJyk7XG4gICAgb3V0ZXIuYWRkQ29sb3JTdG9wKDEuMCwgJ3JnYmEoMTgwLCAyMCwgMCwgMC4wKScpO1xuICAgIGN0eC5zYXZlKCk7XG4gICAgY3R4LnNjYWxlKDAuNjYsIDEuMCk7XG4gICAgY3R4LmZpbGxTdHlsZSA9IG91dGVyO1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHguYXJjKDY0IC8gMC42NiwgMTUyLCA5MiwgMCwgTWF0aC5QSSAqIDIpO1xuICAgIGN0eC5maWxsKCk7XG4gICAgY3R4LnJlc3RvcmUoKTtcblxuICAgIC8vIFRhbGwgYnJpZ2h0IGlubmVyIGZsYW1lIHRvbmd1ZVxuICAgIGNvbnN0IHRvbmd1ZSA9IGN0eC5jcmVhdGVMaW5lYXJHcmFkaWVudCg2NCwgMjQ0LCA2NCwgMTYpO1xuICAgIHRvbmd1ZS5hZGRDb2xvclN0b3AoMC4wLCAncmdiYSgxNDAsIDIyMCwgMjU1LCAwLjkyKScpO1xuICAgIHRvbmd1ZS5hZGRDb2xvclN0b3AoMC4xOCwgJ3JnYmEoMjU1LCAyNTAsIDIxNCwgMC45OCknKTtcbiAgICB0b25ndWUuYWRkQ29sb3JTdG9wKDAuNTUsICdyZ2JhKDI1NSwgMTM4LCAyMiwgMC44NSknKTtcbiAgICB0b25ndWUuYWRkQ29sb3JTdG9wKDAuODUsICdyZ2JhKDI1NSwgNTIsIDgsIDAuNDIpJyk7XG4gICAgdG9uZ3VlLmFkZENvbG9yU3RvcCgxLjAsICdyZ2JhKDI1NSwgMzAsIDAsIDAuMCknKTtcbiAgICBjdHguZmlsbFN0eWxlID0gdG9uZ3VlO1xuICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICBjdHgubW92ZVRvKDY0LCAxNCk7XG4gICAgY3R4LmJlemllckN1cnZlVG8oOTYsIDg2LCAxMDgsIDE4MCwgOTIsIDIzNik7XG4gICAgY3R4LnF1YWRyYXRpY0N1cnZlVG8oNjQsIDI1NCwgMzYsIDIzNik7XG4gICAgY3R4LmJlemllckN1cnZlVG8oMjAsIDE4MCwgMzIsIDg2LCA2NCwgMTQpO1xuICAgIGN0eC5maWxsKCk7XG5cbiAgICBjb25zdCB0ZXggPSBuZXcgVEhSRUUuQ2FudmFzVGV4dHVyZShjKTtcbiAgICB0ZXguY29sb3JTcGFjZSA9IFRIUkVFLlNSR0JDb2xvclNwYWNlO1xuICAgIHJldHVybiB0ZXg7XG4gIH1cblxuICBwcml2YXRlIGNyZWF0ZVBhblNoYWRvd1RleHR1cmUoKTogVEhSRUUuQ2FudmFzVGV4dHVyZSB7XG4gICAgY29uc3QgYyA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2NhbnZhcycpO1xuICAgIGMud2lkdGggPSAxMjg7XG4gICAgYy5oZWlnaHQgPSAxMjg7XG4gICAgY29uc3QgY3R4ID0gYy5nZXRDb250ZXh0KCcyZCcpITtcbiAgICBjb25zdCBnID0gY3R4LmNyZWF0ZVJhZGlhbEdyYWRpZW50KDY0LCA2NCwgOCwgNjQsIDY0LCA1OCk7XG4gICAgZy5hZGRDb2xvclN0b3AoMCwgJ3JnYmEoOCwgNSwgNCwgMC45MiknKTtcbiAgICBnLmFkZENvbG9yU3RvcCgwLjU1LCAncmdiYSgxMiwgOCwgNiwgMC41MiknKTtcbiAgICBnLmFkZENvbG9yU3RvcCgxLCAncmdiYSgxMiwgOCwgNiwgMC4wKScpO1xuICAgIGN0eC5maWxsU3R5bGUgPSBnO1xuICAgIGN0eC5maWxsUmVjdCgwLCAwLCAxMjgsIDEyOCk7XG4gICAgY29uc3QgdGV4ID0gbmV3IFRIUkVFLkNhbnZhc1RleHR1cmUoYyk7XG4gICAgdGV4LmNvbG9yU3BhY2UgPSBUSFJFRS5TUkdCQ29sb3JTcGFjZTtcbiAgICByZXR1cm4gdGV4O1xuICB9XG5cbiAgcHJpdmF0ZSBidWlsZEhhemFyZFBvb2xzKCk6IHZvaWQge1xuICAgIC8vIFBvb2wgNCByb2xsaW5nIGNoZWYga25pdmVzXG4gICAgY29uc3Qgc3RyaXBHZW8gPSBuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSgwLjkyLCAxMS4wKTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDQ7IGkrKykge1xuICAgICAgY29uc3QgcGl2b3QgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICAgIHBpdm90LnZpc2libGUgPSBmYWxzZTtcblxuICAgICAgY29uc3QgYmxhZGVHcm91cCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgY29uc3Qga25pZmVNZXNoID0gdGhpcy5hc3NldHMucHJvcHMuQ2hlZktuaWZlLmNsb25lKCk7XG4gICAgICBrbmlmZU1lc2gucG9zaXRpb24uc2V0KDAsIC0wLjEyLCAwKTtcbiAgICAgIGtuaWZlTWVzaC5zY2FsZS5zZXRTY2FsYXIoMC45NSk7XG4gICAgICBibGFkZUdyb3VwLmFkZChrbmlmZU1lc2gpO1xuICAgICAgYmxhZGVHcm91cC5wb3NpdGlvbi55ID0gMC4zNDtcbiAgICAgIHBpdm90LmFkZChibGFkZUdyb3VwKTtcblxuICAgICAgY29uc3Qgd2FybmluZ01hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiAweGZmM2IyNCxcbiAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgIG9wYWNpdHk6IDAuMCxcbiAgICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICAgIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUsXG4gICAgICB9KTtcbiAgICAgIGNvbnN0IHdhcm5pbmdTdHJpcCA9IG5ldyBUSFJFRS5NZXNoKHN0cmlwR2VvLCB3YXJuaW5nTWF0KTtcbiAgICAgIHdhcm5pbmdTdHJpcC5yb3RhdGlvbi54ID0gLU1hdGguUEkgLyAyO1xuICAgICAgd2FybmluZ1N0cmlwLnBvc2l0aW9uLnNldCgwLCAwLjAxNiwgNS4yKTtcbiAgICAgIHBpdm90LmFkZCh3YXJuaW5nU3RyaXApO1xuXG4gICAgICB0aGlzLnNjZW5lLmFkZChwaXZvdCk7XG4gICAgICB0aGlzLmtuaXZlcy5wdXNoKHtcbiAgICAgICAgYWN0aXZlOiBmYWxzZSxcbiAgICAgICAgbGF1bmNoZWQ6IGZhbHNlLFxuICAgICAgICBzY29yZWQ6IGZhbHNlLFxuICAgICAgICBjaHVua0luZGV4OiAtMSxcbiAgICAgICAgeDogMCxcbiAgICAgICAgejogMCxcbiAgICAgICAgc3BlZWQ6IDguNSxcbiAgICAgICAgc3BpbkFuZ2xlOiAwLFxuICAgICAgICBwaXZvdCxcbiAgICAgICAgYmxhZGVHcm91cCxcbiAgICAgICAgd2FybmluZ1N0cmlwLFxuICAgICAgICB3YXJuaW5nTWF0LFxuICAgICAgfSk7XG4gICAgfVxuXG4gICAgLy8gUG9vbCA2IGhvdCBzdGVhbSB2ZW50cyAoNCBwdWZmcyBlYWNoIGluc3RlYWQgb2YgNilcbiAgICBjb25zdCBwdWZmR2VvID0gbmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkoMC45NSwgMC45NSk7XG4gICAgY29uc3QgcmluZ0dlbyA9IG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkoMC40NiwgMC42NCwgMjApO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgNjsgaSsrKSB7XG4gICAgICBjb25zdCByb290ID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gICAgICByb290LnZpc2libGUgPSBmYWxzZTtcblxuICAgICAgY29uc3QgZ3JhdGUgPSB0aGlzLmFzc2V0cy5wcm9wcy5TdGVhbVZlbnQuY2xvbmUoKTtcbiAgICAgIGdyYXRlLnBvc2l0aW9uLnNldCgwLCAwLjAsIDApO1xuICAgICAgcm9vdC5hZGQoZ3JhdGUpO1xuXG4gICAgICBjb25zdCBnbG93TWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgICAgY29sb3I6IDB4ZmY1YTFmLFxuICAgICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgICAgb3BhY2l0eTogMC4wLFxuICAgICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICAgIH0pO1xuICAgICAgY29uc3QgZ2xvd1JpbmcgPSBuZXcgVEhSRUUuTWVzaChyaW5nR2VvLCBnbG93TWF0KTtcbiAgICAgIGdsb3dSaW5nLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgICBnbG93UmluZy5wb3NpdGlvbi55ID0gMC4wMjI7XG4gICAgICByb290LmFkZChnbG93UmluZyk7XG5cbiAgICAgIGNvbnN0IHB1ZmZzOiBBcnJheTx7IG1lc2g6IFRIUkVFLk1lc2g7IG1hdDogVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWw7IHNlZWQ6IG51bWJlciB9PiA9IFtdO1xuICAgICAgZm9yIChsZXQgaiA9IDA7IGogPCA0OyBqKyspIHtcbiAgICAgICAgY29uc3QgbWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgICAgICBtYXA6IHRoaXMuc3RlYW1QdWZmVGV4LFxuICAgICAgICAgIGNvbG9yOiBqICUgMiA9PT0gMCA/IDB4ZmZmOGYwIDogMHhmZmRmYmYsXG4gICAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgICAgb3BhY2l0eTogMC4wLFxuICAgICAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgICAgICAgIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUsXG4gICAgICAgIH0pO1xuICAgICAgICBjb25zdCBtZXNoID0gbmV3IFRIUkVFLk1lc2gocHVmZkdlbywgbWF0KTtcbiAgICAgICAgbWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgIHJvb3QuYWRkKG1lc2gpO1xuICAgICAgICBwdWZmcy5wdXNoKHsgbWVzaCwgbWF0LCBzZWVkOiBqICogMS4zNyArIGkgKiAwLjczIH0pO1xuICAgICAgfVxuXG4gICAgICB0aGlzLnNjZW5lLmFkZChyb290KTtcbiAgICAgIHRoaXMuc3RlYW1WZW50cy5wdXNoKHtcbiAgICAgICAgYWN0aXZlOiBmYWxzZSxcbiAgICAgICAgc2NvcmVkOiBmYWxzZSxcbiAgICAgICAgZXJ1cHRTb3VuZFBsYXllZDogZmFsc2UsXG4gICAgICAgIGNodW5rSW5kZXg6IC0xLFxuICAgICAgICB4OiAwLFxuICAgICAgICB6OiAwLFxuICAgICAgICBwaGFzZU9mZnNldDogMCxcbiAgICAgICAgY3ljbGVEdXJhdGlvbjogNC4xLFxuICAgICAgICBzdGF0ZTogJ2lkbGUnLFxuICAgICAgICByb290LFxuICAgICAgICBnbG93UmluZyxcbiAgICAgICAgZ2xvd01hdCxcbiAgICAgICAgcHVmZnMsXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICAvLyBQb29sIDYgZW1iZWRkZWQgZ2FzIHN0b3ZlIGZpcmUtYnVyc3QgYnVybmVycyAoXHUzMEIzXHUzMEYzXHUzMEVEXHUzMDRCXHUzMDg5XHU5OERCXHUzMDczXHU1MUZBXHUzMDhCXHU3MDhFKVxuICAgIGNvbnN0IHBsYXRlR2VvID0gbmV3IFRIUkVFLkJveEdlb21ldHJ5KDEuMTgsIDAuMDMyLCAxLjE4KTtcbiAgICAvLyBNZXJnZSB3ZWxsICsgdHJpdmV0UmluZyArIDQgcHJvbmdzIGludG8gT05FIHNoYXJlZCBjYXN0LWlyb24gZ2VvbWV0cnkgcGVyIGJ1cm5lciAoNiBtZXNoZXMgLT4gMSlcbiAgICBjb25zdCBpcm9uUGFydHM6IFRIUkVFLkJ1ZmZlckdlb21ldHJ5W10gPSBbXTtcbiAgICBjb25zdCB3ZWxsUGFydCA9IG5ldyBUSFJFRS5DeWxpbmRlckdlb21ldHJ5KDAuNDYsIDAuNDgsIDAuMDM4LCAxNik7XG4gICAgd2VsbFBhcnQudHJhbnNsYXRlKDAsIDAuMDI0LCAwKTtcbiAgICBpcm9uUGFydHMucHVzaCh3ZWxsUGFydCk7XG4gICAgY29uc3QgdHJpdmV0UmluZ1BhcnQgPSBuZXcgVEhSRUUuVG9ydXNHZW9tZXRyeSgwLjQ1LCAwLjAzLCA2LCAxOCk7XG4gICAgdHJpdmV0UmluZ1BhcnQucm90YXRlWChNYXRoLlBJIC8gMik7XG4gICAgdHJpdmV0UmluZ1BhcnQudHJhbnNsYXRlKDAsIDAuMDYyLCAwKTtcbiAgICBpcm9uUGFydHMucHVzaCh0cml2ZXRSaW5nUGFydCk7XG4gICAgZm9yIChsZXQgcCA9IDA7IHAgPCA0OyBwKyspIHtcbiAgICAgIGNvbnN0IGFuZyA9IChwICogTWF0aC5QSSkgLyAyICsgTWF0aC5QSSAvIDQ7XG4gICAgICBjb25zdCBwcm9uZ1BhcnQgPSBuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4wOTUsIDAuMDUyLCAwLjQyKTtcbiAgICAgIHByb25nUGFydC5yb3RhdGVZKC1hbmcgKyBNYXRoLlBJIC8gMik7XG4gICAgICBwcm9uZ1BhcnQudHJhbnNsYXRlKE1hdGguY29zKGFuZykgKiAwLjMxLCAwLjA2NCwgTWF0aC5zaW4oYW5nKSAqIDAuMzEpO1xuICAgICAgaXJvblBhcnRzLnB1c2gocHJvbmdQYXJ0KTtcbiAgICB9XG4gICAgY29uc3QgYnVybmVySXJvbkdlbyA9IG1lcmdlR2VvbWV0cmllcyhpcm9uUGFydHMsIGZhbHNlKTtcbiAgICBmb3IgKGNvbnN0IGcgb2YgaXJvblBhcnRzKSBnLmRpc3Bvc2UoKTtcblxuICAgIGNvbnN0IGNvaWxHZW8gPSBuZXcgVEhSRUUuVG9ydXNHZW9tZXRyeSgwLjI4LCAwLjAzNiwgOCwgMTgpO1xuICAgIGNvbnN0IGNhcEdlbyA9IG5ldyBUSFJFRS5DeWxpbmRlckdlb21ldHJ5KDAuMTUsIDAuMTgsIDAuMDQyLCAxNCk7XG4gICAgY29uc3QgYnVybmVyR2xvd1JpbmdHZW8gPSBuZXcgVEhSRUUuUmluZ0dlb21ldHJ5KDAuNTUsIDAuNzIsIDIyKTtcbiAgICBjb25zdCBzaGltbWVyUmluZ0dlbyA9IG5ldyBUSFJFRS5Ub3J1c0dlb21ldHJ5KDAuNDIsIDAuMDIyLCA2LCAxOCk7XG4gICAgY29uc3QgY29yZUNvbmVHZW8gPSBuZXcgVEhSRUUuQ29uZUdlb21ldHJ5KDAuMjYsIDEuNDUsIDEyLCAxLCB0cnVlKTtcbiAgICBjb25zdCBmbGFtZVBsYW5lR2VvID0gbmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkoMS4xOCwgMi4zNSk7XG4gICAgY29uc3QgZW1iZXJHZW8gPSBuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4wNTUsIDAuMDk1LCAwLjA1NSk7XG4gICAgY29uc3QgYnJhc3NDYXBNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4M2IyYzIwLFxuICAgICAgcm91Z2huZXNzOiAwLjM4LFxuICAgICAgbWV0YWxuZXNzOiAwLjg0LFxuICAgIH0pO1xuXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCA2OyBpKyspIHtcbiAgICAgIGNvbnN0IHJvb3QgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICAgIHJvb3QudmlzaWJsZSA9IGZhbHNlO1xuXG4gICAgICAvLyBCcnVzaGVkIHN0YWlubGVzcyBkcmlwIHBsYXRlIGZsdXNoIG9uIGNvdW50ZXJcbiAgICAgIGNvbnN0IHBsYXRlID0gbmV3IFRIUkVFLk1lc2gocGxhdGVHZW8sIHRoaXMuc3RlZWxNYXQpO1xuICAgICAgcGxhdGUucG9zaXRpb24ueSA9IDAuMDE2O1xuICAgICAgcGxhdGUucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICByb290LmFkZChwbGF0ZSk7XG5cbiAgICAgIC8vIE1lcmdlZCBkYXJrIGNhc3QtaXJvbiBidXJuZXIgd2VsbCArIHRyaXZldCByaW5nICsgNCBwcm9uZ3MgKFx1NEU5NFx1NUZCMylcbiAgICAgIGNvbnN0IGlyb25NZXNoID0gbmV3IFRIUkVFLk1lc2goYnVybmVySXJvbkdlbywgdGhpcy5kYXJrTWV0YWxNYXQpO1xuICAgICAgcm9vdC5hZGQoaXJvbk1lc2gpO1xuXG4gICAgICAvLyBFbWlzc2l2ZSBnYXMgYnVybmVyIGNvaWwgcmluZyAoZ2xvd3Mgb3JhbmdlLXJlZCBkdXJpbmcgdGVsZWdyYXBoLCBibGF6aW5nIGR1cmluZyBlcnVwdGlvbilcbiAgICAgIGNvbnN0IGNvaWxNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgICBjb2xvcjogMHgyYjIyMWUsXG4gICAgICAgIGVtaXNzaXZlOiAweGZmNDQwOCxcbiAgICAgICAgZW1pc3NpdmVJbnRlbnNpdHk6IDAuMTUsXG4gICAgICAgIHJvdWdobmVzczogMC40LFxuICAgICAgICBtZXRhbG5lc3M6IDAuNjgsXG4gICAgICB9KTtcbiAgICAgIGNvbnN0IGNvaWwgPSBuZXcgVEhSRUUuTWVzaChjb2lsR2VvLCBjb2lsTWF0KTtcbiAgICAgIGNvaWwucm90YXRpb24ueCA9IE1hdGguUEkgLyAyO1xuICAgICAgY29pbC5wb3NpdGlvbi55ID0gMC4wNTg7XG4gICAgICByb290LmFkZChjb2lsKTtcblxuICAgICAgY29uc3QgY2FwID0gbmV3IFRIUkVFLk1lc2goY2FwR2VvLCBicmFzc0NhcE1hdCk7XG4gICAgICBjYXAucG9zaXRpb24ueSA9IDAuMDY4O1xuICAgICAgcm9vdC5hZGQoY2FwKTtcblxuICAgICAgLy8gQ291bnRlciB0ZWxlZ3JhcGggd2FybmluZyByaW5nXG4gICAgICBjb25zdCBnbG93TWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgICAgY29sb3I6IDB4ZmY1YTEyLFxuICAgICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgICAgb3BhY2l0eTogMC4wLFxuICAgICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICAgICAgYmxlbmRpbmc6IFRIUkVFLkFkZGl0aXZlQmxlbmRpbmcsXG4gICAgICB9KTtcbiAgICAgIGNvbnN0IGdsb3dSaW5nID0gbmV3IFRIUkVFLk1lc2goYnVybmVyR2xvd1JpbmdHZW8sIGdsb3dNYXQpO1xuICAgICAgZ2xvd1Jpbmcucm90YXRpb24ueCA9IC1NYXRoLlBJIC8gMjtcbiAgICAgIGdsb3dSaW5nLnBvc2l0aW9uLnkgPSAwLjAyODtcbiAgICAgIHJvb3QuYWRkKGdsb3dSaW5nKTtcblxuICAgICAgLy8gUmlzaW5nIGhlYXQgc2hpbW1lciB0ZWxlZ3JhcGggcmluZ1xuICAgICAgY29uc3Qgc2hpbW1lck1hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiAweGZmOWEzNixcbiAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgIG9wYWNpdHk6IDAuMCxcbiAgICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICAgIGJsZW5kaW5nOiBUSFJFRS5BZGRpdGl2ZUJsZW5kaW5nLFxuICAgICAgfSk7XG4gICAgICBjb25zdCBzaGltbWVyUmluZyA9IG5ldyBUSFJFRS5NZXNoKHNoaW1tZXJSaW5nR2VvLCBzaGltbWVyTWF0KTtcbiAgICAgIHNoaW1tZXJSaW5nLnJvdGF0aW9uLnggPSBNYXRoLlBJIC8gMjtcbiAgICAgIHNoaW1tZXJSaW5nLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIHJvb3QuYWRkKHNoaW1tZXJSaW5nKTtcblxuICAgICAgLy8gSG90IGlubmVyIGZsYW1lIGpldCBjb3JlIGNvbmVcbiAgICAgIGNvbnN0IGNvcmVNYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgICBjb2xvcjogMHhmZmYwYjgsXG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBvcGFjaXR5OiAwLjAsXG4gICAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgICAgICBzaWRlOiBUSFJFRS5Eb3VibGVTaWRlLFxuICAgICAgICBibGVuZGluZzogVEhSRUUuQWRkaXRpdmVCbGVuZGluZyxcbiAgICAgIH0pO1xuICAgICAgY29uc3QgY29yZUNvbmUgPSBuZXcgVEhSRUUuTWVzaChjb3JlQ29uZUdlbywgY29yZU1hdCk7XG4gICAgICBjb3JlQ29uZS5wb3NpdGlvbi55ID0gMC43ODtcbiAgICAgIGNvcmVDb25lLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIHJvb3QuYWRkKGNvcmVDb25lKTtcblxuICAgICAgLy8gNCBjcm9zc2VkIHZlcnRpY2FsIGZsYW1lIHRvbmd1ZXMgZm9yIGZ1bGwgM0Qgdm9sdW1ldHJpYyBmaXJlIGpldCB3aXRoIGxvd2VyIG92ZXJkcmF3XG4gICAgICBjb25zdCBmbGFtZXM6IEFycmF5PHsgbWVzaDogVEhSRUUuTWVzaDsgbWF0OiBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbDsgYmFzZUFuZ2xlOiBudW1iZXI7IHNlZWQ6IG51bWJlciB9PiA9IFtdO1xuICAgICAgZm9yIChsZXQgZiA9IDA7IGYgPCA0OyBmKyspIHtcbiAgICAgICAgY29uc3QgbWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgICAgICBtYXA6IHRoaXMuZmxhbWVKZXRUZXgsXG4gICAgICAgICAgY29sb3I6IGYgJSAyID09PSAwID8gMHhmZmJiNTIgOiAweGZmNzcyOCxcbiAgICAgICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgICAgICBvcGFjaXR5OiAwLjAsXG4gICAgICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICAgICAgICBibGVuZGluZzogVEhSRUUuQWRkaXRpdmVCbGVuZGluZyxcbiAgICAgICAgfSk7XG4gICAgICAgIGNvbnN0IG1lc2ggPSBuZXcgVEhSRUUuTWVzaChmbGFtZVBsYW5lR2VvLCBtYXQpO1xuICAgICAgICBjb25zdCBiYXNlQW5nbGUgPSAoZiAvIDQpICogTWF0aC5QSTtcbiAgICAgICAgbWVzaC5yb3RhdGlvbi55ID0gYmFzZUFuZ2xlO1xuICAgICAgICBtZXNoLnBvc2l0aW9uLnkgPSAxLjE1O1xuICAgICAgICBtZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgcm9vdC5hZGQobWVzaCk7XG4gICAgICAgIGZsYW1lcy5wdXNoKHsgbWVzaCwgbWF0LCBiYXNlQW5nbGUsIHNlZWQ6IGYgKiAxLjM3ICsgaSAqIDAuODkgfSk7XG4gICAgICB9XG5cbiAgICAgIC8vIDUgZ2xvd2luZyBzcGFya3MgLyByaXNpbmcgZW1iZXJzIChwaWxvdCBzcGFya3MgZHVyaW5nIHRlbGVncmFwaCwgZmllcnkgZW1iZXJzIGR1cmluZyBidXJzdClcbiAgICAgIGNvbnN0IGVtYmVyczogQXJyYXk8eyBtZXNoOiBUSFJFRS5NZXNoOyBtYXQ6IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsOyBzZWVkOiBudW1iZXI7IHJhZGl1czogbnVtYmVyIH0+ID0gW107XG4gICAgICBmb3IgKGxldCBlID0gMDsgZSA8IDU7IGUrKykge1xuICAgICAgICBjb25zdCBtYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgICAgIGNvbG9yOiBlICUgMyA9PT0gMCA/IDB4ZmZlNDc4IDogZSAlIDMgPT09IDEgPyAweGZmN2IxYyA6IDB4ZmYzYjBhLFxuICAgICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICAgIG9wYWNpdHk6IDAuMCxcbiAgICAgICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgICAgICBibGVuZGluZzogVEhSRUUuQWRkaXRpdmVCbGVuZGluZyxcbiAgICAgICAgfSk7XG4gICAgICAgIGNvbnN0IG1lc2ggPSBuZXcgVEhSRUUuTWVzaChlbWJlckdlbywgbWF0KTtcbiAgICAgICAgbWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgIHJvb3QuYWRkKG1lc2gpO1xuICAgICAgICBlbWJlcnMucHVzaCh7IG1lc2gsIG1hdCwgc2VlZDogZSAqIDAuOTEgKyBpICogMS40MywgcmFkaXVzOiAwLjI0ICsgKGUgJSAzKSAqIDAuMTQgfSk7XG4gICAgICB9XG5cbiAgICAgIHRoaXMuc2NlbmUuYWRkKHJvb3QpO1xuICAgICAgdGhpcy5zdG92ZUJ1cm5lcnMucHVzaCh7XG4gICAgICAgIGFjdGl2ZTogZmFsc2UsXG4gICAgICAgIHNjb3JlZDogZmFsc2UsXG4gICAgICAgIGVydXB0U291bmRQbGF5ZWQ6IGZhbHNlLFxuICAgICAgICBjaHVua0luZGV4OiAtMSxcbiAgICAgICAgeDogMCxcbiAgICAgICAgejogMCxcbiAgICAgICAgcGhhc2VPZmZzZXQ6IDAsXG4gICAgICAgIGN5Y2xlRHVyYXRpb246IDQuMCxcbiAgICAgICAgc3RhdGU6ICdpZGxlJyxcbiAgICAgICAgcm9vdCxcbiAgICAgICAgY29pbE1hdCxcbiAgICAgICAgZ2xvd1JpbmcsXG4gICAgICAgIGdsb3dNYXQsXG4gICAgICAgIHNoaW1tZXJSaW5nLFxuICAgICAgICBzaGltbWVyTWF0LFxuICAgICAgICBjb3JlQ29uZSxcbiAgICAgICAgY29yZU1hdCxcbiAgICAgICAgZmxhbWVzLFxuICAgICAgICBlbWJlcnMsXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICAvLyBQb29sIDQgcm9sbGluZyAvIGZhbGxpbmcgY2FzdC1pcm9uIGZyeWluZyBwYW5zIChcdThFRTJcdTMwNENcdTMwOEFcdTg0M0RcdTMwNjFcdTMwOEJcdTMwRDVcdTMwRTlcdTMwQTRcdTMwRDFcdTMwRjMpXG4gICAgY29uc3QgcGFuU2hhZG93R2VvID0gbmV3IFRIUkVFLkNpcmNsZUdlb21ldHJ5KDAuNjgsIDIwKTtcbiAgICBjb25zdCBwYW5UYXJnZXRSaW5nR2VvID0gbmV3IFRIUkVFLlJpbmdHZW9tZXRyeSgwLjU2LCAwLjc0LCAyNCk7XG4gICAgY29uc3QgcGFuU3RyaXBHZW8gPSBuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSgxLjA2LCAxMS41KTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDQ7IGkrKykge1xuICAgICAgY29uc3Qgcm9vdCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgcm9vdC52aXNpYmxlID0gZmFsc2U7XG5cbiAgICAgIGNvbnN0IHBhblNwaW5Hcm91cCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgY29uc3QgcGFuTWVzaCA9IHRoaXMuYXNzZXRzLnByb3BzLkNhc3RJcm9uU2tpbGxldC5jbG9uZSgpO1xuICAgICAgcGFuTWVzaC5wb3NpdGlvbi5zZXQoMCwgLTAuMSwgMCk7XG4gICAgICBwYW5NZXNoLnNjYWxlLnNldFNjYWxhcigxLjEyKTtcbiAgICAgIHBhblNwaW5Hcm91cC5hZGQocGFuTWVzaCk7XG4gICAgICByb290LmFkZChwYW5TcGluR3JvdXApO1xuXG4gICAgICAvLyBHcm91bmQgbGFuZGluZyBzaGFkb3cgKyBkYW5nZXIgdGVsZWdyYXBoIHJpbmcgKyByb2xsaW5nIGxhbmUgc3RyaXBcbiAgICAgIGNvbnN0IHNoYWRvd0dyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gICAgICBzaGFkb3dHcm91cC52aXNpYmxlID0gZmFsc2U7XG5cbiAgICAgIGNvbnN0IHNoYWRvd0Rpc2NNYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgICBtYXA6IHRoaXMucGFuU2hhZG93VGV4LFxuICAgICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgICAgb3BhY2l0eTogMC4wLFxuICAgICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgIH0pO1xuICAgICAgY29uc3Qgc2hhZG93RGlzYyA9IG5ldyBUSFJFRS5NZXNoKHBhblNoYWRvd0dlbywgc2hhZG93RGlzY01hdCk7XG4gICAgICBzaGFkb3dEaXNjLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgICBzaGFkb3dEaXNjLnBvc2l0aW9uLnkgPSAwLjAxODtcbiAgICAgIHNoYWRvd0dyb3VwLmFkZChzaGFkb3dEaXNjKTtcblxuICAgICAgY29uc3QgdGFyZ2V0UmluZ01hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiAweGZmNWExZixcbiAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgIG9wYWNpdHk6IDAuMCxcbiAgICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICAgIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUsXG4gICAgICAgIGJsZW5kaW5nOiBUSFJFRS5BZGRpdGl2ZUJsZW5kaW5nLFxuICAgICAgfSk7XG4gICAgICBjb25zdCB0YXJnZXRSaW5nID0gbmV3IFRIUkVFLk1lc2gocGFuVGFyZ2V0UmluZ0dlbywgdGFyZ2V0UmluZ01hdCk7XG4gICAgICB0YXJnZXRSaW5nLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgICB0YXJnZXRSaW5nLnBvc2l0aW9uLnkgPSAwLjAyNDtcbiAgICAgIHNoYWRvd0dyb3VwLmFkZCh0YXJnZXRSaW5nKTtcblxuICAgICAgY29uc3Qgd2FybmluZ01hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiAweGZmNmIyNCxcbiAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgIG9wYWNpdHk6IDAuMCxcbiAgICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICAgIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUsXG4gICAgICB9KTtcbiAgICAgIGNvbnN0IHdhcm5pbmdTdHJpcCA9IG5ldyBUSFJFRS5NZXNoKHBhblN0cmlwR2VvLCB3YXJuaW5nTWF0KTtcbiAgICAgIHdhcm5pbmdTdHJpcC5yb3RhdGlvbi54ID0gLU1hdGguUEkgLyAyO1xuICAgICAgd2FybmluZ1N0cmlwLnBvc2l0aW9uLnNldCgwLCAwLjAxNywgNS40KTtcbiAgICAgIHNoYWRvd0dyb3VwLmFkZCh3YXJuaW5nU3RyaXApO1xuXG4gICAgICB0aGlzLnNjZW5lLmFkZChyb290KTtcbiAgICAgIHRoaXMuc2NlbmUuYWRkKHNoYWRvd0dyb3VwKTtcbiAgICAgIHRoaXMuZmFsbGluZ1BhbnMucHVzaCh7XG4gICAgICAgIGFjdGl2ZTogZmFsc2UsXG4gICAgICAgIHNjb3JlZDogZmFsc2UsXG4gICAgICAgIGNodW5rSW5kZXg6IC0xLFxuICAgICAgICBzaWRlOiAxLFxuICAgICAgICBzdGF0ZTogJ2lkbGUnLFxuICAgICAgICBzdGF0ZVRpbWVyOiAwLFxuICAgICAgICBzdGFydFg6IDQuNSxcbiAgICAgICAgdGFyZ2V0WDogMCxcbiAgICAgICAgeDogMCxcbiAgICAgICAgeTogMi43NSxcbiAgICAgICAgejogMCxcbiAgICAgICAgdng6IDAsXG4gICAgICAgIHZ5OiAwLFxuICAgICAgICBzcGVlZDogNi4yLFxuICAgICAgICBib3VuY2VDb3VudDogMCxcbiAgICAgICAgc3BpbkFuZ2xlOiAwLFxuICAgICAgICB0dW1ibGVSb2xsOiAwLFxuICAgICAgICByb290LFxuICAgICAgICBwYW5TcGluR3JvdXAsXG4gICAgICAgIHNoYWRvd0dyb3VwLFxuICAgICAgICBzaGFkb3dEaXNjLFxuICAgICAgICBzaGFkb3dEaXNjTWF0LFxuICAgICAgICB0YXJnZXRSaW5nLFxuICAgICAgICB0YXJnZXRSaW5nTWF0LFxuICAgICAgICB3YXJuaW5nU3RyaXAsXG4gICAgICAgIHdhcm5pbmdNYXQsXG4gICAgICB9KTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGJ1aWxkU3RhdGljQ291bnRlckZsb29yQ29sbGlkZXIoKTogdm9pZCB7XG4gICAgY29uc3QgZmxvb3JCb2R5ID0gdGhpcy53b3JsZC5jcmVhdGVSaWdpZEJvZHkodGhpcy5yYXBpZXIuUmlnaWRCb2R5RGVzYy5maXhlZCgpKTtcbiAgICB0aGlzLndvcmxkLmNyZWF0ZUNvbGxpZGVyKFxuICAgICAgdGhpcy5yYXBpZXIuQ29sbGlkZXJEZXNjLmN1Ym9pZChDT1VOVEVSX0hBTEZfV0lEVEggKyAwLjQsIDAuNSwgNTAwMClcbiAgICAgICAgLnNldFRyYW5zbGF0aW9uKDAsIC0wLjUsIC0yNTAwKVxuICAgICAgICAuc2V0RnJpY3Rpb24oMC42KVxuICAgICAgICAuc2V0UmVzdGl0dXRpb24oMC4xNSksXG4gICAgICBmbG9vckJvZHksXG4gICAgKTtcbiAgfVxuXG4gIHByaXZhdGUgZGlzYWJsZVN1YnRyZWVTaGFkb3dzKHJvb3Q6IFRIUkVFLk9iamVjdDNEKTogdm9pZCB7XG4gICAgcm9vdC50cmF2ZXJzZSgobykgPT4ge1xuICAgICAgaWYgKG8gaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICAgIG8uY2FzdFNoYWRvdyA9IGZhbHNlO1xuICAgICAgICBvLnJlY2VpdmVTaGFkb3cgPSBmYWxzZTtcbiAgICAgIH1cbiAgICB9KTtcbiAgfVxuXG4gIHByaXZhdGUgYnVpbGRCYWNrZHJvcChhc3NldHM6IExvYWRlZEFzc2V0cyk6IHZvaWQge1xuICAgIGNvbnN0IGJhY2tXYWxsID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkoMjQsIDE0KSwgdGhpcy50aWxlTWF0KTtcbiAgICBiYWNrV2FsbC5wb3NpdGlvbi5zZXQoMCwgNC41LCAtNi4wKTtcbiAgICB0aGlzLmJhY2tkcm9wR3JvdXAuYWRkKGJhY2tXYWxsKTtcblxuICAgIGNvbnN0IGhvb2QgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMTQsIDIuMiwgMy4yKSwgdGhpcy5zdGVlbE1hdCk7XG4gICAgaG9vZC5wb3NpdGlvbi5zZXQoMCwgNy42LCAtNC40KTtcbiAgICB0aGlzLmJhY2tkcm9wR3JvdXAuYWRkKGhvb2QpO1xuXG4gICAgY29uc3QgaG9vZExpZ2h0ID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkoMTEuNSwgMC40NSksIHRoaXMubGFtcEdsb3dNYXQpO1xuICAgIGhvb2RMaWdodC5wb3NpdGlvbi5zZXQoMCwgNi40OCwgLTMuOSk7XG4gICAgaG9vZExpZ2h0LnJvdGF0aW9uLnggPSBNYXRoLlBJIC8gMjtcbiAgICB0aGlzLmJhY2tkcm9wR3JvdXAuYWRkKGhvb2RMaWdodCk7XG5cbiAgICBjb25zdCBzdG92ZSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgxMiwgMi4yLCAyLjQpLCB0aGlzLnN0ZWVsTWF0KTtcbiAgICBzdG92ZS5wb3NpdGlvbi5zZXQoMCwgLTAuMiwgLTMuOCk7XG4gICAgdGhpcy5iYWNrZHJvcEdyb3VwLmFkZChzdG92ZSk7XG5cbiAgICBjb25zdCBmbGFtZU1hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHgzOGI2ZmYsXG4gICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgIG9wYWNpdHk6IDAuODUsXG4gICAgfSk7XG4gICAgY29uc3QgYmFja0ZsYW1lR2VvID0gbmV3IFRIUkVFLlRvcnVzR2VvbWV0cnkoMC42OCwgMC4wOCwgNiwgMTYpO1xuICAgIGZvciAoY29uc3Qgc3ggb2YgWy0zLjYsIDMuNV0pIHtcbiAgICAgIGNvbnN0IHBvdCA9IGFzc2V0cy5wcm9wcy5Db3BwZXJQb3RUYWxsLmNsb25lKCk7XG4gICAgICBwb3Quc2NhbGUuc2V0U2NhbGFyKDEuMzUpO1xuICAgICAgcG90LnBvc2l0aW9uLnNldChzeCwgMC45LCAtMy41KTtcbiAgICAgIHRoaXMuZGlzYWJsZVN1YnRyZWVTaGFkb3dzKHBvdCk7XG4gICAgICB0aGlzLmJhY2tkcm9wR3JvdXAuYWRkKHBvdCk7XG5cbiAgICAgIGNvbnN0IGZsYW1lID0gbmV3IFRIUkVFLk1lc2goYmFja0ZsYW1lR2VvLCBmbGFtZU1hdCk7XG4gICAgICBmbGFtZS5yb3RhdGlvbi54ID0gTWF0aC5QSSAvIDI7XG4gICAgICBmbGFtZS5wb3NpdGlvbi5zZXQoc3gsIDAuOTQsIC0zLjUpO1xuICAgICAgdGhpcy5iYWNrZHJvcEdyb3VwLmFkZChmbGFtZSk7XG4gICAgICB0aGlzLmJ1cm5lckZsYW1lcy5wdXNoKGZsYW1lKTtcbiAgICB9XG5cbiAgICBjb25zdCBiYWNrS2V0dGxlID0gYXNzZXRzLnByb3BzLkNvcHBlcktldHRsZS5jbG9uZSgpO1xuICAgIGJhY2tLZXR0bGUuc2NhbGUuc2V0U2NhbGFyKDEuMik7XG4gICAgYmFja0tldHRsZS5wb3NpdGlvbi5zZXQoLTEuOTUsIDAuOSwgLTMuMzUpO1xuICAgIGJhY2tLZXR0bGUucm90YXRpb24ueSA9IDAuNTU7XG4gICAgdGhpcy5kaXNhYmxlU3VidHJlZVNoYWRvd3MoYmFja0tldHRsZSk7XG4gICAgdGhpcy5iYWNrZHJvcEdyb3VwLmFkZChiYWNrS2V0dGxlKTtcblxuICAgIGNvbnN0IGJhY2tTa2lsbGV0ID0gYXNzZXRzLnByb3BzLkNhc3RJcm9uU2tpbGxldC5jbG9uZSgpO1xuICAgIGJhY2tTa2lsbGV0LnNjYWxlLnNldFNjYWxhcigxLjE1KTtcbiAgICBiYWNrU2tpbGxldC5wb3NpdGlvbi5zZXQoMS45NSwgMC45LCAtMy4yNSk7XG4gICAgYmFja1NraWxsZXQucm90YXRpb24ueSA9IC0yLjI7XG4gICAgdGhpcy5kaXNhYmxlU3VidHJlZVNoYWRvd3MoYmFja1NraWxsZXQpO1xuICAgIHRoaXMuYmFja2Ryb3BHcm91cC5hZGQoYmFja1NraWxsZXQpO1xuXG4gICAgY29uc3QgYmFja0Nyb2NrID0gYXNzZXRzLnByb3BzLlV0ZW5zaWxDcm9jay5jbG9uZSgpO1xuICAgIGJhY2tDcm9jay5zY2FsZS5zZXRTY2FsYXIoMS4xNSk7XG4gICAgYmFja0Nyb2NrLnBvc2l0aW9uLnNldCgtNS4xLCAwLjksIC0zLjQpO1xuICAgIHRoaXMuZGlzYWJsZVN1YnRyZWVTaGFkb3dzKGJhY2tDcm9jayk7XG4gICAgdGhpcy5iYWNrZHJvcEdyb3VwLmFkZChiYWNrQ3JvY2spO1xuXG4gICAgY29uc3QgYmFja1NwaWNlcyA9IGFzc2V0cy5wcm9wcy5TcGljZUphclJhY2suY2xvbmUoKTtcbiAgICBiYWNrU3BpY2VzLnNjYWxlLnNldFNjYWxhcigxLjI1KTtcbiAgICBiYWNrU3BpY2VzLnBvc2l0aW9uLnNldCg1LjA1LCAwLjksIC0zLjMpO1xuICAgIGJhY2tTcGljZXMucm90YXRpb24ueSA9IC0wLjM1O1xuICAgIHRoaXMuZGlzYWJsZVN1YnRyZWVTaGFkb3dzKGJhY2tTcGljZXMpO1xuICAgIHRoaXMuYmFja2Ryb3BHcm91cC5hZGQoYmFja1NwaWNlcyk7XG5cbiAgICBjb25zdCBidXN0ID0gYXNzZXRzLmNoZWZCdXN0TW9kZWwuY2xvbmUoKTtcbiAgICBidXN0LnNjYWxlLnNldFNjYWxhcigxLjc1KTtcbiAgICB0aGlzLmNoZWZIZWFkUGl2b3QgPSBidXN0LmdldE9iamVjdEJ5TmFtZSgnQ2hlZkhlYWRQaXZvdCcpID8/IG51bGw7XG4gICAgdGhpcy5jaGVmTGVmdEFybVBpdm90ID0gYnVzdC5nZXRPYmplY3RCeU5hbWUoJ0NoZWZBcm1MZWZ0UGl2b3QnKSA/PyBudWxsO1xuICAgIHRoaXMuY2hlZlJpZ2h0QXJtUGl2b3QgPSBidXN0LmdldE9iamVjdEJ5TmFtZSgnQ2hlZkFybVJpZ2h0UGl2b3QnKSA/PyBudWxsO1xuICAgIHRoaXMuY2hlZkJ1c3RQaXZvdC5hZGQoYnVzdCk7XG4gICAgdGhpcy5jaGVmQnVzdFBpdm90LnBvc2l0aW9uLnNldCgwLCAwLjI1LCAtMS4yKTtcbiAgICB0aGlzLmJhY2tkcm9wR3JvdXAuYWRkKHRoaXMuY2hlZkJ1c3RQaXZvdCk7XG5cbiAgICB0aGlzLnNjZW5lLmFkZCh0aGlzLmJhY2tkcm9wR3JvdXApO1xuICB9XG5cbiAgcHJpdmF0ZSBjcmVhdGVDaHVua1NoZWxsKCk6IEFjdGl2ZUNodW5rIHtcbiAgICBjb25zdCBncm91cCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuXG4gICAgY29uc3QgY291bnRlciA9IG5ldyBUSFJFRS5NZXNoKHRoaXMuc2hhcmVkQ291bnRlckdlbywgdGhpcy53b29kTWF0KTtcbiAgICBjb3VudGVyLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgIGdyb3VwLmFkZChjb3VudGVyKTtcblxuICAgIGNvbnN0IHdpbmdzID0gbmV3IFRIUkVFLk1lc2godGhpcy5zaGFyZWRXaW5nc0dlbywgdGhpcy5zdGVlbE1hdCk7XG4gICAgZ3JvdXAuYWRkKHdpbmdzKTtcblxuICAgIGNvbnN0IHdhbGxzID0gbmV3IFRIUkVFLk1lc2godGhpcy5zaGFyZWRXYWxsc0dlbywgdGhpcy50aWxlTWF0KTtcbiAgICBncm91cC5hZGQod2FsbHMpO1xuXG4gICAgY29uc3QgZGFya01ldGFsID0gbmV3IFRIUkVFLk1lc2godGhpcy5zaGFyZWREYXJrTWV0YWxHZW8sIHRoaXMuZGFya01ldGFsTWF0KTtcbiAgICBncm91cC5hZGQoZGFya01ldGFsKTtcblxuICAgIGNvbnN0IHNoYWRlID0gbmV3IFRIUkVFLk1lc2godGhpcy5zaGFyZWRTaGFkZUdlbywgdGhpcy5sYW1wU2hhZGVNYXQpO1xuICAgIGdyb3VwLmFkZChzaGFkZSk7XG5cbiAgICBjb25zdCBidWxiID0gbmV3IFRIUkVFLk1lc2godGhpcy5zaGFyZWRCdWxiR2VvLCB0aGlzLmxhbXBHbG93TWF0KTtcbiAgICBncm91cC5hZGQoYnVsYik7XG5cbiAgICBjb25zdCBvYnN0YWNsZUdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gICAgZ3JvdXAuYWRkKG9ic3RhY2xlR3JvdXApO1xuICAgIHRoaXMuc2NlbmUuYWRkKGdyb3VwKTtcblxuICAgIHJldHVybiB7XG4gICAgICBpbmRleDogLTEsXG4gICAgICB6Q2VudGVyOiAwLFxuICAgICAgZ3JvdXAsXG4gICAgICBvYnN0YWNsZUdyb3VwLFxuICAgICAgY29sbGlkZXJzOiBbXSxcbiAgICAgIGNvdmVyWm9uZXM6IFtdLFxuICAgICAgZGVjb3JSZWZzOiBbXSxcbiAgICB9O1xuICB9XG5cbiAgcHJpdmF0ZSBidWlsZERlY29yYXRpdmVQcm9wSW5zdGFuY2VzKCk6IHZvaWQge1xuICAgIHR5cGUgUGxhY2VtZW50ID0geyBjaHVua0lkeDogbnVtYmVyOyBrZXk6IFByb3BLZXk7IG1hdHJpeDogVEhSRUUuTWF0cml4NCB9O1xuICAgIGNvbnN0IGJ5S2V5ID0gbmV3IE1hcDxQcm9wS2V5LCBQbGFjZW1lbnRbXT4oKTtcblxuICAgIGNvbnN0IGR1bW15ID0gbmV3IFRIUkVFLk9iamVjdDNEKCk7XG4gICAgY29uc3QgcmVjb3JkID0gKFxuICAgICAgY2h1bmtJZHg6IG51bWJlcixcbiAgICAgIGtleTogUHJvcEtleSxcbiAgICAgIHg6IG51bWJlcixcbiAgICAgIHk6IG51bWJlcixcbiAgICAgIHo6IG51bWJlcixcbiAgICAgIHM6IG51bWJlcixcbiAgICAgIHJ4ID0gMCxcbiAgICAgIHJ5ID0gMCxcbiAgICAgIHJ6ID0gMCxcbiAgICApID0+IHtcbiAgICAgIGR1bW15LnBvc2l0aW9uLnNldCh4LCB5LCB6KTtcbiAgICAgIGR1bW15LnJvdGF0aW9uLnNldChyeCwgcnksIHJ6KTtcbiAgICAgIGR1bW15LnNjYWxlLnNldFNjYWxhcihzKTtcbiAgICAgIGR1bW15LnVwZGF0ZU1hdHJpeCgpO1xuICAgICAgbGV0IGxpc3QgPSBieUtleS5nZXQoa2V5KTtcbiAgICAgIGlmICghbGlzdCkge1xuICAgICAgICBsaXN0ID0gW107XG4gICAgICAgIGJ5S2V5LnNldChrZXksIGxpc3QpO1xuICAgICAgfVxuICAgICAgbGlzdC5wdXNoKHsgY2h1bmtJZHgsIGtleSwgbWF0cml4OiBkdW1teS5tYXRyaXguY2xvbmUoKSB9KTtcbiAgICB9O1xuXG4gICAgZm9yIChsZXQgYyA9IDA7IGMgPCB0aGlzLmNodW5rcy5sZW5ndGg7IGMrKykge1xuICAgICAgY29uc3QgdmFyaWFudCA9IGMgJSAzO1xuICAgICAgZm9yIChjb25zdCBzeCBvZiBbLTEsIDFdKSB7XG4gICAgICAgIGNvbnN0IHNpZGVMYXlvdXRzOiBBcnJheTxBcnJheTx7IGtleTogUHJvcEtleTsgeE9mZjogbnVtYmVyOyB5OiBudW1iZXI7IHo6IG51bWJlcjsgczogbnVtYmVyOyByb3RZPzogbnVtYmVyIH0+PiA9IFtcbiAgICAgICAgICBbXG4gICAgICAgICAgICAvLyBTdGFpbmxlc3Mgc2lkZSB3aW5nIHByb3BzXG4gICAgICAgICAgICB7IGtleTogJ0dsYXNzQm90dGxlJywgeE9mZjogMy40NSwgeTogLTAuMiwgejogLTUuMiwgczogMS4wNSB9LFxuICAgICAgICAgICAgeyBrZXk6ICdTcGljZUphclJhY2snLCB4T2ZmOiAzLjY1LCB5OiAtMC4yLCB6OiAtMi42LCBzOiAxLjA1LCByb3RZOiBzeCAqIDAuNDUgfSxcbiAgICAgICAgICAgIHsga2V5OiAnQ29wcGVyUG90JywgeE9mZjogNC4xNSwgeTogLTAuMiwgejogLTAuMiwgczogMC45NSB9LFxuICAgICAgICAgICAgeyBrZXk6ICdQbGF0ZVN0YWNrJywgeE9mZjogMy43NSwgeTogLTAuMiwgejogMi41LCBzOiAwLjk2LCByb3RZOiBzeCAqIDAuMiB9LFxuICAgICAgICAgICAgeyBrZXk6ICdVdGVuc2lsQ3JvY2snLCB4T2ZmOiAzLjQyLCB5OiAtMC4yLCB6OiA1LjIsIHM6IDAuOTgsIHJvdFk6IHN4ICogMC44IH0sXG4gICAgICAgICAgICAvLyBTaGVsZiB0aWVyIDEgKHkgPSAxLjU0KVxuICAgICAgICAgICAgeyBrZXk6ICdDZXJhbWljQm93bFN0YWNrJywgeE9mZjogNS41NSwgeTogMS41NCwgejogLTUuNCwgczogMC45MCB9LFxuICAgICAgICAgICAgeyBrZXk6ICdDb3BwZXJLZXR0bGUnLCB4T2ZmOiA1LjUwLCB5OiAxLjU0LCB6OiAtMS42LCBzOiAwLjk1LCByb3RZOiBzeCA+IDAgPyBNYXRoLlBJIDogMCB9LFxuICAgICAgICAgICAgeyBrZXk6ICdHbGFzc0JvdHRsZScsIHhPZmY6IDUuNTUsIHk6IDEuNTQsIHo6IDIuNCwgczogMC45NSB9LFxuICAgICAgICAgICAgeyBrZXk6ICdCbHVlQ3VwJywgeE9mZjogNS41NSwgeTogMS41NCwgejogNS40LCBzOiAxLjA1IH0sXG4gICAgICAgICAgICAvLyBTaGVsZiB0aWVyIDIgKHkgPSAzLjI0KVxuICAgICAgICAgICAgeyBrZXk6ICdQbGF0ZVN0YWNrJywgeE9mZjogNS41NSwgeTogMy4yNCwgejogLTQuMiwgczogMC44OCB9LFxuICAgICAgICAgICAgeyBrZXk6ICdDb3BwZXJQb3QnLCB4T2ZmOiA1LjU1LCB5OiAzLjI0LCB6OiAtMC40LCBzOiAwLjg4IH0sXG4gICAgICAgICAgICB7IGtleTogJ1NwaWNlSmFyUmFjaycsIHhPZmY6IDUuNTUsIHk6IDMuMjQsIHo6IDMuNiwgczogMC45Niwgcm90WTogTWF0aC5QSSAqIDAuNSB9LFxuICAgICAgICAgICAgLy8gU2hlbGYgdGllciAzICh5ID0gNC45NClcbiAgICAgICAgICAgIHsga2V5OiAnQ29wcGVyUG90VGFsbCcsIHhPZmY6IDUuNTUsIHk6IDQuOTQsIHo6IC0yLjAsIHM6IDAuODIgfSxcbiAgICAgICAgICBdLFxuICAgICAgICAgIFtcbiAgICAgICAgICAgIC8vIFN0YWlubGVzcyBzaWRlIHdpbmcgcHJvcHNcbiAgICAgICAgICAgIHsga2V5OiAnQ2FzdElyb25Ta2lsbGV0JywgeE9mZjogMy44NSwgeTogLTAuMiwgejogLTUuMCwgczogMC45NSwgcm90WTogc3ggKiAxLjE1IH0sXG4gICAgICAgICAgICB7IGtleTogJ1V0ZW5zaWxDcm9jaycsIHhPZmY6IDMuNDgsIHk6IC0wLjIsIHo6IC0yLjAsIHM6IDEuMDIsIHJvdFk6IHN4ICogLTAuNCB9LFxuICAgICAgICAgICAgeyBrZXk6ICdDb3BwZXJLZXR0bGUnLCB4T2ZmOiAzLjkyLCB5OiAtMC4yLCB6OiAxLjEsIHM6IDAuOTYsIHJvdFk6IHN4ICogMi4yIH0sXG4gICAgICAgICAgICB7IGtleTogJ1ZlZ2dpZUN1dHRpbmdCb2FyZCcsIHhPZmY6IDMuODUsIHk6IC0wLjIsIHo6IDQuNCwgczogMC44Niwgcm90WTogTWF0aC5QSSAqIDAuNSB9LFxuICAgICAgICAgICAgLy8gU2hlbGYgdGllciAxICh5ID0gMS41NClcbiAgICAgICAgICAgIHsga2V5OiAnU3BpY2VKYXJSYWNrJywgeE9mZjogNS41NSwgeTogMS41NCwgejogLTQuNiwgczogMS4wLCByb3RZOiBNYXRoLlBJICogMC41IH0sXG4gICAgICAgICAgICB7IGtleTogJ1BsYXRlU3RhY2snLCB4T2ZmOiA1LjU1LCB5OiAxLjU0LCB6OiAtMC44LCBzOiAwLjkwIH0sXG4gICAgICAgICAgICB7IGtleTogJ1V0ZW5zaWxDcm9jaycsIHhPZmY6IDUuNTUsIHk6IDEuNTQsIHo6IDMuMiwgczogMC45MiB9LFxuICAgICAgICAgICAgLy8gU2hlbGYgdGllciAyICh5ID0gMy4yNClcbiAgICAgICAgICAgIHsga2V5OiAnQ29wcGVyS2V0dGxlJywgeE9mZjogNS41MiwgeTogMy4yNCwgejogLTMuNSwgczogMC45Miwgcm90WTogc3ggPiAwID8gMi42IDogMC40IH0sXG4gICAgICAgICAgICB7IGtleTogJ0dsYXNzQm90dGxlJywgeE9mZjogNS41NSwgeTogMy4yNCwgejogMC42LCBzOiAwLjk1IH0sXG4gICAgICAgICAgICB7IGtleTogJ0NlcmFtaWNCb3dsU3RhY2snLCB4T2ZmOiA1LjU1LCB5OiAzLjI0LCB6OiA0LjQsIHM6IDAuODggfSxcbiAgICAgICAgICAgIC8vIFNoZWxmIHRpZXIgMyAoeSA9IDQuOTQpXG4gICAgICAgICAgICB7IGtleTogJ0NvcHBlclBvdCcsIHhPZmY6IDUuNTUsIHk6IDQuOTQsIHo6IDEuMCwgczogMC44NSB9LFxuICAgICAgICAgIF0sXG4gICAgICAgICAgW1xuICAgICAgICAgICAgLy8gU3RhaW5sZXNzIHNpZGUgd2luZyBwcm9wc1xuICAgICAgICAgICAgeyBrZXk6ICdQbGF0ZVN0YWNrJywgeE9mZjogMy44MiwgeTogLTAuMiwgejogLTQuOCwgczogMC45NSB9LFxuICAgICAgICAgICAgeyBrZXk6ICdCbHVlQ3VwJywgeE9mZjogMy4zMiwgeTogLTAuMiwgejogLTEuOCwgczogMS4wNSB9LFxuICAgICAgICAgICAgeyBrZXk6ICdDYXN0SXJvblNraWxsZXQnLCB4T2ZmOiAzLjk1LCB5OiAtMC4yLCB6OiAxLjAsIHM6IDAuOTUsIHJvdFk6IHN4ICogLTAuOSB9LFxuICAgICAgICAgICAgeyBrZXk6ICdTcGljZUphclJhY2snLCB4T2ZmOiAzLjU1LCB5OiAtMC4yLCB6OiA0LjYsIHM6IDEuMDIsIHJvdFk6IHN4ICogLTAuMzUgfSxcbiAgICAgICAgICAgIC8vIFNoZWxmIHRpZXIgMSAoeSA9IDEuNTQpXG4gICAgICAgICAgICB7IGtleTogJ0dsYXNzQm90dGxlJywgeE9mZjogNS41NSwgeTogMS41NCwgejogLTUuMCwgczogMC45OCB9LFxuICAgICAgICAgICAgeyBrZXk6ICdDb3BwZXJQb3QnLCB4T2ZmOiA1LjU1LCB5OiAxLjU0LCB6OiAtMS4yLCBzOiAwLjkwIH0sXG4gICAgICAgICAgICB7IGtleTogJ1NwaWNlSmFyUmFjaycsIHhPZmY6IDUuNTUsIHk6IDEuNTQsIHo6IDIuOCwgczogMC45Niwgcm90WTogTWF0aC5QSSAqIDAuNSB9LFxuICAgICAgICAgICAgLy8gU2hlbGYgdGllciAyICh5ID0gMy4yNClcbiAgICAgICAgICAgIHsga2V5OiAnVXRlbnNpbENyb2NrJywgeE9mZjogNS41NSwgeTogMy4yNCwgejogLTQuMCwgczogMC45MCB9LFxuICAgICAgICAgICAgeyBrZXk6ICdDZXJhbWljQm93bFN0YWNrJywgeE9mZjogNS41NSwgeTogMy4yNCwgejogMC40LCBzOiAwLjg4IH0sXG4gICAgICAgICAgICB7IGtleTogJ0NvcHBlcktldHRsZScsIHhPZmY6IDUuNTIsIHk6IDMuMjQsIHo6IDQuNCwgczogMC45MCwgcm90WTogc3ggPiAwID8gTWF0aC5QSSA6IDAgfSxcbiAgICAgICAgICAgIC8vIFNoZWxmIHRpZXIgMyAoeSA9IDQuOTQpXG4gICAgICAgICAgICB7IGtleTogJ0NvcHBlclBvdFRhbGwnLCB4T2ZmOiA1LjU1LCB5OiA0Ljk0LCB6OiAtMi4wLCBzOiAwLjgyIH0sXG4gICAgICAgICAgXSxcbiAgICAgICAgXTtcblxuICAgICAgICBjb25zdCBjaG9zZW5MYXlvdXQgPSBzaWRlTGF5b3V0c1sodmFyaWFudCArIChzeCA+IDAgPyAxIDogMCkpICUgc2lkZUxheW91dHMubGVuZ3RoXTtcbiAgICAgICAgZm9yIChjb25zdCBkcCBvZiBjaG9zZW5MYXlvdXQpIHtcbiAgICAgICAgICByZWNvcmQoYywgZHAua2V5LCBzeCAqIGRwLnhPZmYsIGRwLnksIGRwLnosIGRwLnMsIDAsIGRwLnJvdFkgPz8gMCwgMCk7XG4gICAgICAgIH1cblxuICAgICAgICAvLyBIYW5naW5nIGNhc3QtaXJvbiBza2lsbGV0IHN1c3BlbmRlZCBhbG9uZyB0aGUgdXBwZXIgcmFpbFxuICAgICAgICByZWNvcmQoXG4gICAgICAgICAgYyxcbiAgICAgICAgICAnQ2FzdElyb25Ta2lsbGV0JyxcbiAgICAgICAgICBzeCAqIDUuMDIsXG4gICAgICAgICAgMy42NSxcbiAgICAgICAgICAwLFxuICAgICAgICAgIDAuNzYsXG4gICAgICAgICAgMCxcbiAgICAgICAgICBzeCA+IDAgPyAtTWF0aC5QSSAqIDAuNSA6IE1hdGguUEkgKiAwLjUsXG4gICAgICAgICAgTWF0aC5QSSAqIDAuNSxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBCdWlsZCBPTkUgSW5zdGFuY2VkTWVzaCBwZXIgKHByb3BLZXksIGxlYWZNZXNoKSBhY3Jvc3MgYWxsIGNodW5rcyAofjM1MCAtPiB+MjAgZHJhdyBjYWxscylcbiAgICBmb3IgKGNvbnN0IFtrZXksIHBsYWNlbWVudHNdIG9mIGJ5S2V5LmVudHJpZXMoKSkge1xuICAgICAgY29uc3QgdGVtcGxhdGUgPSB0aGlzLmFzc2V0cy5wcm9wc1trZXldO1xuICAgICAgdGVtcGxhdGUudXBkYXRlTWF0cml4V29ybGQodHJ1ZSk7XG4gICAgICBjb25zdCBpbnZSb290ID0gdGVtcGxhdGUubWF0cml4V29ybGQuY2xvbmUoKS5pbnZlcnQoKTtcblxuICAgICAgY29uc3QgbGVhdmVzOiBBcnJheTx7IG1lc2g6IFRIUkVFLk1lc2g7IGxvY2FsTWF0cml4OiBUSFJFRS5NYXRyaXg0IH0+ID0gW107XG4gICAgICB0ZW1wbGF0ZS50cmF2ZXJzZSgob2JqKSA9PiB7XG4gICAgICAgIGlmIChvYmogaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICAgICAgY29uc3QgbG9jYWxNYXRyaXggPSBpbnZSb290LmNsb25lKCkubXVsdGlwbHkob2JqLm1hdHJpeFdvcmxkKTtcbiAgICAgICAgICBsZWF2ZXMucHVzaCh7IG1lc2g6IG9iaiwgbG9jYWxNYXRyaXggfSk7XG4gICAgICAgIH1cbiAgICAgIH0pO1xuXG4gICAgICBmb3IgKGNvbnN0IGxlYWYgb2YgbGVhdmVzKSB7XG4gICAgICAgIGNvbnN0IGluc3RNZXNoID0gbmV3IFRIUkVFLkluc3RhbmNlZE1lc2gobGVhZi5tZXNoLmdlb21ldHJ5LCBsZWFmLm1lc2gubWF0ZXJpYWwsIHBsYWNlbWVudHMubGVuZ3RoKTtcbiAgICAgICAgaW5zdE1lc2guY2FzdFNoYWRvdyA9IGZhbHNlO1xuICAgICAgICBpbnN0TWVzaC5yZWNlaXZlU2hhZG93ID0gZmFsc2U7XG4gICAgICAgIGluc3RNZXNoLmZydXN0dW1DdWxsZWQgPSBmYWxzZTtcblxuICAgICAgICBmb3IgKGxldCBpZHggPSAwOyBpZHggPCBwbGFjZW1lbnRzLmxlbmd0aDsgaWR4KyspIHtcbiAgICAgICAgICBjb25zdCBwID0gcGxhY2VtZW50c1tpZHhdO1xuICAgICAgICAgIGNvbnN0IGxvY2FsTWF0cml4ID0gcC5tYXRyaXguY2xvbmUoKS5tdWx0aXBseShsZWFmLmxvY2FsTWF0cml4KTtcbiAgICAgICAgICBpbnN0TWVzaC5zZXRNYXRyaXhBdChpZHgsIGxvY2FsTWF0cml4KTtcbiAgICAgICAgICB0aGlzLmNodW5rc1twLmNodW5rSWR4XS5kZWNvclJlZnMucHVzaCh7XG4gICAgICAgICAgICBpbnN0TWVzaCxcbiAgICAgICAgICAgIGluc3RhbmNlSW5kZXg6IGlkeCxcbiAgICAgICAgICAgIGxvY2FsTWF0cml4LFxuICAgICAgICAgIH0pO1xuICAgICAgICB9XG4gICAgICAgIGluc3RNZXNoLmluc3RhbmNlTWF0cml4Lm5lZWRzVXBkYXRlID0gdHJ1ZTtcbiAgICAgICAgdGhpcy5zY2VuZS5hZGQoaW5zdE1lc2gpO1xuICAgICAgICB0aGlzLmRlY29ySW5zdGFuY2VkTWVzaGVzLnB1c2goaW5zdE1lc2gpO1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgc3luY0NodW5rRGVjb3JJbnN0YW5jZXMoY2h1bms6IEFjdGl2ZUNodW5rKTogdm9pZCB7XG4gICAgY29uc3Qgek9mZiA9IGNodW5rLnpDZW50ZXI7XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjaHVuay5kZWNvclJlZnMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHJlZiA9IGNodW5rLmRlY29yUmVmc1tpXTtcbiAgICAgIHRoaXMudG1wTWF0NC5jb3B5KHJlZi5sb2NhbE1hdHJpeCk7XG4gICAgICB0aGlzLnRtcE1hdDQuZWxlbWVudHNbMTRdICs9IHpPZmY7XG4gICAgICByZWYuaW5zdE1lc2guc2V0TWF0cml4QXQocmVmLmluc3RhbmNlSW5kZXgsIHRoaXMudG1wTWF0NCk7XG4gICAgICByZWYuaW5zdE1lc2guaW5zdGFuY2VNYXRyaXgubmVlZHNVcGRhdGUgPSB0cnVlO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgYWNxdWlyZVByb3BNZXNoKHByb3A6IFByb3BLZXkpOiBUSFJFRS5PYmplY3QzRCB7XG4gICAgY29uc3QgcG9vbCA9IHRoaXMub2JzdGFjbGVQb29sLmdldChwcm9wKTtcbiAgICBpZiAocG9vbCAmJiBwb29sLmxlbmd0aCA+IDApIHtcbiAgICAgIGNvbnN0IHJldXNlZCA9IHBvb2wucG9wKCkhO1xuICAgICAgcmV1c2VkLnJvdGF0aW9uLnNldCgwLCAwLCAwKTtcbiAgICAgIHJldXNlZC5zY2FsZS5zZXQoMSwgMSwgMSk7XG4gICAgICByZXR1cm4gcmV1c2VkO1xuICAgIH1cbiAgICBjb25zdCBjcmVhdGVkID0gdGhpcy5hc3NldHMucHJvcHNbcHJvcF0uY2xvbmUoKTtcbiAgICBjcmVhdGVkLnVzZXJEYXRhLnByb3BLZXkgPSBwcm9wO1xuICAgIHJldHVybiBjcmVhdGVkO1xuICB9XG5cbiAgcHJpdmF0ZSByZWxlYXNlUHJvcE1lc2gobWVzaDogVEhSRUUuT2JqZWN0M0QpOiB2b2lkIHtcbiAgICBjb25zdCBrZXkgPSBtZXNoLnVzZXJEYXRhLnByb3BLZXkgYXMgUHJvcEtleSB8IHVuZGVmaW5lZDtcbiAgICBpZiAoIWtleSkgcmV0dXJuO1xuICAgIGxldCBwb29sID0gdGhpcy5vYnN0YWNsZVBvb2wuZ2V0KGtleSk7XG4gICAgaWYgKCFwb29sKSB7XG4gICAgICBwb29sID0gW107XG4gICAgICB0aGlzLm9ic3RhY2xlUG9vbC5zZXQoa2V5LCBwb29sKTtcbiAgICB9XG4gICAgcG9vbC5wdXNoKG1lc2gpO1xuICB9XG5cbiAgcHJpdmF0ZSBjbGVhckNodW5rT2JzdGFjbGVzKGNodW5rOiBBY3RpdmVDaHVuayk6IHZvaWQge1xuICAgIHdoaWxlIChjaHVuay5vYnN0YWNsZUdyb3VwLmNoaWxkcmVuLmxlbmd0aCA+IDApIHtcbiAgICAgIGNvbnN0IGNoaWxkID0gY2h1bmsub2JzdGFjbGVHcm91cC5jaGlsZHJlbltjaHVuay5vYnN0YWNsZUdyb3VwLmNoaWxkcmVuLmxlbmd0aCAtIDFdO1xuICAgICAgY2h1bmsub2JzdGFjbGVHcm91cC5yZW1vdmUoY2hpbGQpO1xuICAgICAgdGhpcy5yZWxlYXNlUHJvcE1lc2goY2hpbGQpO1xuICAgIH1cbiAgICBmb3IgKGNvbnN0IGNvbCBvZiBjaHVuay5jb2xsaWRlcnMpIHtcbiAgICAgIHRoaXMud29ybGQucmVtb3ZlQ29sbGlkZXIoY29sLCBmYWxzZSk7XG4gICAgfVxuICAgIGNodW5rLmNvbGxpZGVycy5sZW5ndGggPSAwO1xuICAgIGNodW5rLmNvdmVyWm9uZXMubGVuZ3RoID0gMDtcblxuICAgIC8vIFJlbGVhc2UgYW55IGhhemFyZHMgYm91bmQgdG8gdGhpcyByZWN5Y2xlZCBjaHVuayBpbmRleFxuICAgIGlmIChjaHVuay5pbmRleCA+PSAwKSB7XG4gICAgICBmb3IgKGNvbnN0IGsgb2YgdGhpcy5rbml2ZXMpIHtcbiAgICAgICAgaWYgKGsuY2h1bmtJbmRleCA9PT0gY2h1bmsuaW5kZXgpIHtcbiAgICAgICAgICBrLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICAgIGsucGl2b3QudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICAgIGsuY2h1bmtJbmRleCA9IC0xO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgICBmb3IgKGNvbnN0IHYgb2YgdGhpcy5zdGVhbVZlbnRzKSB7XG4gICAgICAgIGlmICh2LmNodW5rSW5kZXggPT09IGNodW5rLmluZGV4KSB7XG4gICAgICAgICAgdi5hY3RpdmUgPSBmYWxzZTtcbiAgICAgICAgICB2LnJvb3QudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICAgIHYuY2h1bmtJbmRleCA9IC0xO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgICBmb3IgKGNvbnN0IGYgb2YgdGhpcy5zdG92ZUJ1cm5lcnMpIHtcbiAgICAgICAgaWYgKGYuY2h1bmtJbmRleCA9PT0gY2h1bmsuaW5kZXgpIHtcbiAgICAgICAgICBmLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICAgIGYucm9vdC52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgICAgZi5jaHVua0luZGV4ID0gLTE7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICAgIGZvciAoY29uc3QgcCBvZiB0aGlzLmZhbGxpbmdQYW5zKSB7XG4gICAgICAgIGlmIChwLmNodW5rSW5kZXggPT09IGNodW5rLmluZGV4KSB7XG4gICAgICAgICAgcC5hY3RpdmUgPSBmYWxzZTtcbiAgICAgICAgICBwLnJvb3QudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICAgIHAuc2hhZG93R3JvdXAudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICAgIHAuY2h1bmtJbmRleCA9IC0xO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBwbGFjZVN0YXRpY1Byb3AoXG4gICAgY2h1bms6IEFjdGl2ZUNodW5rLFxuICAgIHByb3A6IFByb3BLZXksXG4gICAgd29ybGRYOiBudW1iZXIsXG4gICAgbG9jYWxaOiBudW1iZXIsXG4gICAgcm90WSA9IDAsXG4gICAgc2NhbGUgPSAxLjAsXG4gICk6IHZvaWQge1xuICAgIGNvbnN0IHdvcmxkWiA9IGNodW5rLnpDZW50ZXIgKyBsb2NhbFo7XG4gICAgY29uc3QgbWVzaCA9IHRoaXMuYWNxdWlyZVByb3BNZXNoKHByb3ApO1xuICAgIG1lc2gucG9zaXRpb24uc2V0KHdvcmxkWCwgMCwgbG9jYWxaKTtcbiAgICBpZiAocm90WSAhPT0gMCkgbWVzaC5yb3RhdGlvbi55ID0gcm90WTtcbiAgICBpZiAoc2NhbGUgIT09IDEuMCkgbWVzaC5zY2FsZS5zZXRTY2FsYXIoc2NhbGUpO1xuICAgIGNodW5rLm9ic3RhY2xlR3JvdXAuYWRkKG1lc2gpO1xuICAgIHRoaXMuYWRkT2JzdGFjbGVDb2xsaWRlcnMoY2h1bmssIHByb3AsIHdvcmxkWCwgd29ybGRaLCBzY2FsZSk7XG4gIH1cblxuICBwcml2YXRlIHNwYXduU3RlYW1WZW50KGNodW5rSW5kZXg6IG51bWJlciwgd29ybGRYOiBudW1iZXIsIHdvcmxkWjogbnVtYmVyKTogYm9vbGVhbiB7XG4gICAgY29uc3Qgc2xvdCA9IHRoaXMuc3RlYW1WZW50cy5maW5kKCh2KSA9PiAhdi5hY3RpdmUpO1xuICAgIGlmICghc2xvdCkgcmV0dXJuIGZhbHNlO1xuICAgIHNsb3QuYWN0aXZlID0gdHJ1ZTtcbiAgICBzbG90LnNjb3JlZCA9IGZhbHNlO1xuICAgIHNsb3QuZXJ1cHRTb3VuZFBsYXllZCA9IGZhbHNlO1xuICAgIHNsb3QuY2h1bmtJbmRleCA9IGNodW5rSW5kZXg7XG4gICAgc2xvdC54ID0gd29ybGRYO1xuICAgIHNsb3QueiA9IHdvcmxkWjtcbiAgICBzbG90LnBoYXNlT2Zmc2V0ID0gTWF0aC5yYW5kb20oKSAqIDQuMDtcbiAgICBzbG90LmN5Y2xlRHVyYXRpb24gPSAzLjggKyBNYXRoLnJhbmRvbSgpICogMC43O1xuICAgIHNsb3Quc3RhdGUgPSAnaWRsZSc7XG4gICAgc2xvdC5yb290LnBvc2l0aW9uLnNldCh3b3JsZFgsIDAsIHdvcmxkWik7XG4gICAgc2xvdC5yb290LnZpc2libGUgPSB0cnVlO1xuICAgIHJldHVybiB0cnVlO1xuICB9XG5cbiAgcHJpdmF0ZSBzcGF3blN0b3ZlQnVybmVyKFxuICAgIGNodW5rSW5kZXg6IG51bWJlcixcbiAgICB3b3JsZFg6IG51bWJlcixcbiAgICB3b3JsZFo6IG51bWJlcixcbiAgICBkaWZmaWN1bHR5OiBudW1iZXIsXG4gICk6IGJvb2xlYW4ge1xuICAgIGNvbnN0IHNsb3QgPSB0aGlzLnN0b3ZlQnVybmVycy5maW5kKChmKSA9PiAhZi5hY3RpdmUpO1xuICAgIGlmICghc2xvdCkgcmV0dXJuIGZhbHNlO1xuICAgIHNsb3QuYWN0aXZlID0gdHJ1ZTtcbiAgICBzbG90LnNjb3JlZCA9IGZhbHNlO1xuICAgIHNsb3QuZXJ1cHRTb3VuZFBsYXllZCA9IGZhbHNlO1xuICAgIHNsb3QuY2h1bmtJbmRleCA9IGNodW5rSW5kZXg7XG4gICAgc2xvdC54ID0gd29ybGRYO1xuICAgIHNsb3QueiA9IHdvcmxkWjtcbiAgICBzbG90LnBoYXNlT2Zmc2V0ID0gTWF0aC5yYW5kb20oKSAqIDQuMDtcbiAgICBzbG90LmN5Y2xlRHVyYXRpb24gPSBNYXRoLm1heCgyLjksIDQuMCAtIGRpZmZpY3VsdHkgKiAwLjY1KSArIE1hdGgucmFuZG9tKCkgKiAwLjQ1O1xuICAgIHNsb3Quc3RhdGUgPSAnaWRsZSc7XG4gICAgc2xvdC5yb290LnBvc2l0aW9uLnNldCh3b3JsZFgsIDAsIHdvcmxkWik7XG4gICAgc2xvdC5yb290LnZpc2libGUgPSB0cnVlO1xuICAgIHNsb3QuY29pbE1hdC5lbWlzc2l2ZUludGVuc2l0eSA9IDAuMjtcbiAgICBzbG90Lmdsb3dNYXQub3BhY2l0eSA9IDAuMDg7XG4gICAgc2xvdC5zaGltbWVyUmluZy52aXNpYmxlID0gZmFsc2U7XG4gICAgc2xvdC5jb3JlQ29uZS52aXNpYmxlID0gZmFsc2U7XG4gICAgZm9yIChjb25zdCBmbCBvZiBzbG90LmZsYW1lcykgZmwubWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgZm9yIChjb25zdCBlbSBvZiBzbG90LmVtYmVycykgZW0ubWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgcmV0dXJuIHRydWU7XG4gIH1cblxuICBwcml2YXRlIHNwYXduRmFsbGluZ1BhbihcbiAgICBjaHVua0luZGV4OiBudW1iZXIsXG4gICAgdGFyZ2V0TGFuZVg6IG51bWJlcixcbiAgICB3b3JsZFo6IG51bWJlcixcbiAgICBkaWZmaWN1bHR5OiBudW1iZXIsXG4gICk6IGJvb2xlYW4ge1xuICAgIGNvbnN0IHNsb3QgPSB0aGlzLmZhbGxpbmdQYW5zLmZpbmQoKHApID0+ICFwLmFjdGl2ZSk7XG4gICAgaWYgKCFzbG90KSByZXR1cm4gZmFsc2U7XG4gICAgY29uc3Qgc2lkZTogMSB8IC0xID0gdGFyZ2V0TGFuZVggPCAwID8gLTEgOiB0YXJnZXRMYW5lWCA+IDAgPyAxIDogTWF0aC5yYW5kb20oKSA8IDAuNSA/IC0xIDogMTtcbiAgICBzbG90LmFjdGl2ZSA9IHRydWU7XG4gICAgc2xvdC5zY29yZWQgPSBmYWxzZTtcbiAgICBzbG90LmNodW5rSW5kZXggPSBjaHVua0luZGV4O1xuICAgIHNsb3Quc2lkZSA9IHNpZGU7XG4gICAgc2xvdC5zdGF0ZSA9ICdpZGxlJztcbiAgICBzbG90LnN0YXRlVGltZXIgPSAwO1xuICAgIHNsb3Quc3RhcnRYID0gc2lkZSAqIDQuNTU7XG4gICAgc2xvdC50YXJnZXRYID0gdGFyZ2V0TGFuZVg7XG4gICAgc2xvdC54ID0gc2xvdC5zdGFydFg7XG4gICAgc2xvdC55ID0gMi44NTtcbiAgICBzbG90LnogPSB3b3JsZFo7XG4gICAgc2xvdC52eCA9IDA7XG4gICAgc2xvdC52eSA9IDA7XG4gICAgc2xvdC5zcGVlZCA9IDUuNCArIGRpZmZpY3VsdHkgKiAzLjQgKyBNYXRoLnJhbmRvbSgpICogMS4xO1xuICAgIHNsb3QuYm91bmNlQ291bnQgPSAwO1xuICAgIHNsb3Quc3BpbkFuZ2xlID0gTWF0aC5yYW5kb20oKSAqIE1hdGguUEkgKiAyO1xuICAgIHNsb3QudHVtYmxlUm9sbCA9IDA7XG5cbiAgICBzbG90LnJvb3QucG9zaXRpb24uc2V0KHNsb3QueCwgc2xvdC55LCBzbG90LnopO1xuICAgIHNsb3QucGFuU3Bpbkdyb3VwLnJvdGF0aW9uLnNldCgwLjI1LCBzaWRlID4gMCA/IE1hdGguUEkgOiAwLCBzaWRlICogMC4zNSk7XG4gICAgc2xvdC5yb290LnZpc2libGUgPSB0cnVlO1xuXG4gICAgc2xvdC5zaGFkb3dHcm91cC5wb3NpdGlvbi5zZXQoc2xvdC50YXJnZXRYLCAwLCBzbG90LnopO1xuICAgIHNsb3Quc2hhZG93R3JvdXAudmlzaWJsZSA9IGZhbHNlO1xuICAgIHNsb3Quc2hhZG93RGlzY01hdC5vcGFjaXR5ID0gMDtcbiAgICBzbG90LnRhcmdldFJpbmdNYXQub3BhY2l0eSA9IDA7XG4gICAgc2xvdC53YXJuaW5nTWF0Lm9wYWNpdHkgPSAwO1xuICAgIHJldHVybiB0cnVlO1xuICB9XG5cbiAgcHJpdmF0ZSBzcGF3blJvbGxpbmdLbmlmZShjaHVua0luZGV4OiBudW1iZXIsIHdvcmxkWDogbnVtYmVyLCB3b3JsZFo6IG51bWJlciwgZGlmZmljdWx0eTogbnVtYmVyKTogYm9vbGVhbiB7XG4gICAgY29uc3Qgc2xvdCA9IHRoaXMua25pdmVzLmZpbmQoKGspID0+ICFrLmFjdGl2ZSk7XG4gICAgaWYgKCFzbG90KSByZXR1cm4gZmFsc2U7XG4gICAgc2xvdC5hY3RpdmUgPSB0cnVlO1xuICAgIHNsb3QubGF1bmNoZWQgPSBmYWxzZTtcbiAgICBzbG90LnNjb3JlZCA9IGZhbHNlO1xuICAgIHNsb3QuY2h1bmtJbmRleCA9IGNodW5rSW5kZXg7XG4gICAgc2xvdC54ID0gd29ybGRYO1xuICAgIHNsb3QueiA9IHdvcmxkWjtcbiAgICBzbG90LnNwZWVkID0gNi4yICsgZGlmZmljdWx0eSAqIDMuOCArIE1hdGgucmFuZG9tKCkgKiAxLjQ7XG4gICAgc2xvdC5zcGluQW5nbGUgPSBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDI7XG4gICAgc2xvdC5waXZvdC5wb3NpdGlvbi5zZXQod29ybGRYLCAwLCB3b3JsZFopO1xuICAgIHNsb3QucGl2b3QudmlzaWJsZSA9IHRydWU7XG4gICAgc2xvdC53YXJuaW5nTWF0Lm9wYWNpdHkgPSAwO1xuICAgIHJldHVybiB0cnVlO1xuICB9XG5cbiAgcHJpdmF0ZSBwaWNrUmFuZG9tT2JzdGFjbGUoZWZmZWN0aXZlSW5kZXg6IG51bWJlciwgYWxsb3dUYWxsOiBib29sZWFuKTogUHJvcEtleSB7XG4gICAgLy8gR3JhZHVhbGx5IHVubG9jayBraXRjaGVuIHByb3AgdmFyaWV0eSBhcyBkaXN0YW5jZS9sZXZlbCBpbmNyZWFzZXNcbiAgICAvLyBUaWVyIDEgKGNodW5rIDErKTogYXBwcm9hY2hhYmxlIGxvdy9tZWRpdW0gZXZlcnlkYXkga2l0Y2hlbndhcmVcbiAgICBjb25zdCBwb29sOiBQcm9wS2V5W10gPSBbJ0N1dHRpbmdCb2FyZCcsICdQbGF0ZVN0YWNrJywgJ0dsYXNzQm90dGxlJywgJ0JsdWVDdXAnLCAnQ2VyYW1pY0Jvd2xTdGFjayddO1xuICAgIC8vIFRpZXIgMiAoY2h1bmsgMyspOiBjbGFzc2ljIGNvb2t3YXJlXG4gICAgaWYgKGVmZmVjdGl2ZUluZGV4ID49IDMpIHtcbiAgICAgIHBvb2wucHVzaCgnQ29wcGVyUG90JywgJ0Nhc3RJcm9uU2tpbGxldCcsICdWZWdnaWVDdXR0aW5nQm9hcmQnKTtcbiAgICB9XG4gICAgLy8gVGllciAzIChjaHVuayA1Kyk6IGJ1bGtpZXIvdGFsbGVyIHN0YXRpb24gcHJvcHNcbiAgICBpZiAoZWZmZWN0aXZlSW5kZXggPj0gNSkge1xuICAgICAgcG9vbC5wdXNoKCdDb3BwZXJLZXR0bGUnLCAnU3BpY2VKYXJSYWNrJywgJ1V0ZW5zaWxDcm9jaycpO1xuICAgIH1cbiAgICAvLyBUaWVyIDQgKGNodW5rIDcrKTogdGFsbCBoZXJvIHN0b2NrcG90XG4gICAgaWYgKGFsbG93VGFsbCAmJiBlZmZlY3RpdmVJbmRleCA+PSA3KSB7XG4gICAgICBwb29sLnB1c2goJ0NvcHBlclBvdFRhbGwnLCAnQ29wcGVyUG90Jyk7XG4gICAgfVxuICAgIHJldHVybiBwb29sW01hdGguZmxvb3IoTWF0aC5yYW5kb20oKSAqIHBvb2wubGVuZ3RoKV07XG4gIH1cblxuICBwcml2YXRlIHBpY2tFZGdlQ2x1dHRlclByb3AoZWZmZWN0aXZlSW5kZXg6IG51bWJlcik6IFByb3BLZXkge1xuICAgIGNvbnN0IHBvb2w6IFByb3BLZXlbXSA9XG4gICAgICBlZmZlY3RpdmVJbmRleCA+PSA1XG4gICAgICAgID8gWydHbGFzc0JvdHRsZScsICdCbHVlQ3VwJywgJ1NwaWNlSmFyUmFjaycsICdVdGVuc2lsQ3JvY2snXVxuICAgICAgICA6IFsnR2xhc3NCb3R0bGUnLCAnQmx1ZUN1cCddO1xuICAgIHJldHVybiBwb29sW01hdGguZmxvb3IoTWF0aC5yYW5kb20oKSAqIHBvb2wubGVuZ3RoKV07XG4gIH1cblxuICBwcml2YXRlIHBvcHVsYXRlQ2h1bmsoY2h1bms6IEFjdGl2ZUNodW5rLCBjaHVua0luZGV4OiBudW1iZXIsIHNwZWVkTGV2ZWwgPSAxKTogdm9pZCB7XG4gICAgdGhpcy5jbGVhckNodW5rT2JzdGFjbGVzKGNodW5rKTtcbiAgICBjaHVuay5pbmRleCA9IGNodW5rSW5kZXg7XG4gICAgY2h1bmsuekNlbnRlciA9IC1jaHVua0luZGV4ICogQ0hVTktfTEVOR1RIO1xuICAgIGNodW5rLmdyb3VwLnBvc2l0aW9uLnNldCgwLCAwLCBjaHVuay56Q2VudGVyKTtcbiAgICB0aGlzLnN5bmNDaHVua0RlY29ySW5zdGFuY2VzKGNodW5rKTtcblxuICAgIC8vIENodW5rIDAgaXMgYWx3YXlzIGNsZWFyIGRvd24gdGhlIGNlbnRlciBzbyB0aGUgc3Bhd24gJiB0aXRsZSBzaWdodGxpbmUgaXMgd2lkZSBvcGVuIVxuICAgIGlmIChjaHVua0luZGV4ID09PSAwKSB7XG4gICAgICB0aGlzLmxhc3RTdGFnZSA9IDA7XG4gICAgICBjb25zdCBsZWZ0Q3JvY2sgPSB0aGlzLmFjcXVpcmVQcm9wTWVzaCgnVXRlbnNpbENyb2NrJyk7XG4gICAgICBsZWZ0Q3JvY2sucG9zaXRpb24uc2V0KC0yLjMyLCAwLCAtNC40KTtcbiAgICAgIGxlZnRDcm9jay5yb3RhdGlvbi55ID0gMC40O1xuICAgICAgY2h1bmsub2JzdGFjbGVHcm91cC5hZGQobGVmdENyb2NrKTtcblxuICAgICAgY29uc3QgcmlnaHRCb3R0bGUgPSB0aGlzLmFjcXVpcmVQcm9wTWVzaCgnR2xhc3NCb3R0bGUnKTtcbiAgICAgIHJpZ2h0Qm90dGxlLnBvc2l0aW9uLnNldCgyLjM1LCAwLCAtNC41KTtcbiAgICAgIGNodW5rLm9ic3RhY2xlR3JvdXAuYWRkKHJpZ2h0Qm90dGxlKTtcblxuICAgICAgY29uc3QgbGVmdFNwaWNlcyA9IHRoaXMuYWNxdWlyZVByb3BNZXNoKCdTcGljZUphclJhY2snKTtcbiAgICAgIGxlZnRTcGljZXMucG9zaXRpb24uc2V0KC0yLjI4LCAwLCAtMS41KTtcbiAgICAgIGxlZnRTcGljZXMucm90YXRpb24ueSA9IDEuMzU7XG4gICAgICBjaHVuay5vYnN0YWNsZUdyb3VwLmFkZChsZWZ0U3BpY2VzKTtcblxuICAgICAgY29uc3QgcmlnaHRLZXR0bGUgPSB0aGlzLmFjcXVpcmVQcm9wTWVzaCgnQ29wcGVyS2V0dGxlJyk7XG4gICAgICByaWdodEtldHRsZS5wb3NpdGlvbi5zZXQoMi4yNiwgMCwgLTEuOSk7XG4gICAgICByaWdodEtldHRsZS5zY2FsZS5zZXRTY2FsYXIoMC44NSk7XG4gICAgICByaWdodEtldHRsZS5yb3RhdGlvbi55ID0gMi40O1xuICAgICAgY2h1bmsub2JzdGFjbGVHcm91cC5hZGQocmlnaHRLZXR0bGUpO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIC8vIFByb2dyZXNzaW9uIHNjYWxlcyBnZW50bHkgdXAgdG8gfjIwMDBtLCB0aGVuIHJhbXBzIHVwIHRvIGZ1bGwgYnVzdGxpbmcgaW50ZW5zaXR5IGFmdGVyIDIwMDBtXG4gICAgY29uc3QgY2h1bmtEaXN0TWV0ZXJzID0gY2h1bmtJbmRleCAqIENIVU5LX0xFTkdUSDtcbiAgICBjb25zdCBwcmUyMDAwUHJvZ3Jlc3MgPSBUSFJFRS5NYXRoVXRpbHMuY2xhbXAoY2h1bmtEaXN0TWV0ZXJzIC8gMjAwMCwgMCwgMSk7XG4gICAgY29uc3QgcG9zdDIwMDBQcm9ncmVzcyA9IFRIUkVFLk1hdGhVdGlscy5jbGFtcCgoY2h1bmtEaXN0TWV0ZXJzIC0gMjAwMCkgLyAxMjAwLCAwLCAxKTtcbiAgICBjb25zdCBlYXJseUVhc2UgPSAxIC0gcHJlMjAwMFByb2dyZXNzOyAvLyAxLjAgYXQgMG0gLT4gMC4wIGF0IDIwMDBtK1xuXG4gICAgY29uc3QgZWZmZWN0aXZlSW5kZXggPSBNYXRoLm1heChjaHVua0luZGV4LCBNYXRoLmZsb29yKChzcGVlZExldmVsIC0gMSkgKiAyLjgpICsgMSk7XG4gICAgY29uc3QgZGlmZmljdWx0eSA9IE1hdGgubWluKDEsIHByZTIwMDBQcm9ncmVzcyAqIDAuNjggKyBwb3N0MjAwMFByb2dyZXNzICogMC4zMik7XG5cbiAgICAvLyBTdGFnZSBwYWNpbmc6IHNsaWdodGx5IGVhc2llciBhbmQgbW9yZSBzcGFjaW91cyBiZWZvcmUgMjAwMG0sIHJlYWNoaW5nIHBlYWsgKHN0YWdlIDQpIGF0IDIwMDBtK1xuICAgIGNvbnN0IHN0YWdlID1cbiAgICAgIGNodW5rRGlzdE1ldGVycyA8IDE2MFxuICAgICAgICA/IDBcbiAgICAgICAgOiBjaHVua0Rpc3RNZXRlcnMgPCA2NDBcbiAgICAgICAgICA/IDFcbiAgICAgICAgICA6IGNodW5rRGlzdE1ldGVycyA8IDEzNjBcbiAgICAgICAgICAgID8gMlxuICAgICAgICAgICAgOiBjaHVua0Rpc3RNZXRlcnMgPCAyMDAwXG4gICAgICAgICAgICAgID8gM1xuICAgICAgICAgICAgICA6IDQ7XG4gICAgdGhpcy5sYXN0U3RhZ2UgPSBzdGFnZTtcblxuICAgIC8vIFByb2dyZXNzaXZlbHkgc2hvcnRlbiBaLXNwYWNpbmcgYW5kIGluY3JlYXNlIHJvd3MgcGVyIDE2bSBjaHVuayBhcyB0aGUgcnVuIGFkdmFuY2VzXG4gICAgbGV0IHNsaWNlWnM6IG51bWJlcltdO1xuICAgIGlmIChzdGFnZSA9PT0gMCkge1xuICAgICAgLy8gRWFybHkgc3RhcnQgKDAuLjE2MG0pOiAyIHNwYWNpb3VzIHJvd3MgKH43LjJtIGFwYXJ0KVxuICAgICAgc2xpY2VacyA9IFszLjQsIC0zLjhdO1xuICAgIH0gZWxzZSBpZiAoc3RhZ2UgPT09IDEpIHtcbiAgICAgIC8vIEVhcmx5LW1pZCAoMTYwLi42NDBtKTogMyBiYWxhbmNlZCByb3dzICh+NS4wbSBhcGFydClcbiAgICAgIHNsaWNlWnMgPSBbNS4wLCAwLjAsIC01LjBdO1xuICAgIH0gZWxzZSBpZiAoc3RhZ2UgPT09IDIpIHtcbiAgICAgIC8vIE1pZCAoNjQwLi4xMzYwbSk6IG1vc3RseSAzIHJvd3MsIG9jY2FzaW9uYWxseSA0IHJvd3NcbiAgICAgIHNsaWNlWnMgPSBjaHVua0luZGV4ICUgMyA9PT0gMCA/IFs1LjgsIDIuMCwgLTEuOSwgLTUuOF0gOiBbNS4xLCAwLjEsIC00LjldO1xuICAgIH0gZWxzZSBpZiAoc3RhZ2UgPT09IDMpIHtcbiAgICAgIC8vIEhpZ2ggKDEzNjAuLjIwMDBtKTogYWx0ZXJuYXRlIDMgYW5kIDQgcm93cyBiZWZvcmUgaGl0dGluZyBwZWFrIGF0IDIwMDBtXG4gICAgICBzbGljZVpzID0gY2h1bmtJbmRleCAlIDIgPT09IDAgPyBbNS44LCAyLjAsIC0xLjksIC01LjhdIDogWzUuMSwgMC4xLCAtNC45XTtcbiAgICB9IGVsc2Uge1xuICAgICAgLy8gUGVhayAoMjAwMG0rKTogYnVzdGxpbmcgNCBhbmQgNSByb3dzICh+My4wNW0gYXBhcnQpXG4gICAgICBzbGljZVpzID0gY2h1bmtJbmRleCAlIDIgPT09IDAgPyBbNi4xLCAzLjA1LCAwLjAsIC0zLjA1LCAtNi4xXSA6IFs1LjgsIDIuMCwgLTEuOSwgLTUuOF07XG4gICAgfVxuXG4gICAgY29uc3QgaXNEZW5zZVNsaWNlTGF5b3V0ID0gc2xpY2Vacy5sZW5ndGggPj0gNDtcbiAgICBjb25zdCB6Sml0dGVyID0gc2xpY2Vacy5sZW5ndGggPj0gNSA/IDAuMzIgOiBzbGljZVpzLmxlbmd0aCA9PT0gNCA/IDAuNTIgOiAwLjg1O1xuICAgIGxldCBwcm9wc1BsYWNlZCA9IDA7XG4gICAgY29uc3QgY2FuUGxhY2VNb3JlUHJvcHMgPSAoKTogYm9vbGVhbiA9PiBwcm9wc1BsYWNlZCA8IE1BWF9QUk9QU19QRVJfQ0hVTks7XG4gICAgY29uc3QgcGxhY2VDYXBwZWRQcm9wID0gKFxuICAgICAgcHJvcDogUHJvcEtleSxcbiAgICAgIHdvcmxkWDogbnVtYmVyLFxuICAgICAgbG9jYWxaOiBudW1iZXIsXG4gICAgICByb3RZID0gMCxcbiAgICAgIHNjYWxlID0gMS4wLFxuICAgICk6IGJvb2xlYW4gPT4ge1xuICAgICAgaWYgKCFjYW5QbGFjZU1vcmVQcm9wcygpKSByZXR1cm4gZmFsc2U7XG4gICAgICB0aGlzLnBsYWNlU3RhdGljUHJvcChjaHVuaywgcHJvcCwgd29ybGRYLCBsb2NhbFosIHJvdFksIHNjYWxlKTtcbiAgICAgIHByb3BzUGxhY2VkICs9IDE7XG4gICAgICByZXR1cm4gdHJ1ZTtcbiAgICB9O1xuXG4gICAgbGV0IGFyY2hQbGFjZWRJbkNodW5rID0gZmFsc2U7XG4gICAgbGV0IHZlbnRzUGxhY2VkSW5DaHVuayA9IDA7XG4gICAgbGV0IHN0b3Zlc1BsYWNlZEluQ2h1bmsgPSAwO1xuICAgIGNvbnN0IG1heFZlbnRzSW5DaHVuayA9IGNodW5rRGlzdE1ldGVycyA+PSAxNjAwID8gMiA6IDE7XG4gICAgY29uc3QgbWF4U3RvdmVzSW5DaHVuayA9IGNodW5rRGlzdE1ldGVycyA+PSAxODAwID8gMiA6IDE7XG4gICAgbGV0IGtuaWZlTGFuZVVzZWQgPSAtMTtcbiAgICBsZXQgcGFuTGFuZVVzZWQgPSAtMTtcblxuICAgIC8vIEdyYWR1YWwgaGF6YXJkIHVubG9ja2luZyAoc2xpZ2h0bHkgbW9yZSBmb3JnaXZpbmcgZnJlcXVlbmN5IGJlZm9yZSAyMDAwbSk6XG4gICAgLy8gLSBGYWxsaW5nIGZyeWluZyBwYW4gdW5sb2NrcyBmcm9tIGNodW5rSW5kZXggPj0gNSAofjgwbSlcbiAgICAvLyAtIFJvbGxpbmcgY2hlZiBrbmlmZSB1bmxvY2tzIGZyb20gY2h1bmtJbmRleCA+PSA5ICh+MTQ0bSlcbiAgICAvLyAtIFNpbXVsdGFuZW91cyBrbmlmZSArIHBhbiBjb21ibyB1bmxvY2tzIGZyb20gY2h1bmtEaXN0TWV0ZXJzID49IDQ4MG0gKGFsd2F5cyBvbiBkaXN0aW5jdCBsYW5lcylcbiAgICBjb25zdCBoYXphcmRSYXRlTXVsdCA9IDEgLSBlYXJseUVhc2UgKiAwLjI0O1xuICAgIGNvbnN0IHBhbkNoYW5jZSA9IGNodW5rSW5kZXggPj0gNSA/IE1hdGgubWluKDAuNjQsICgwLjI0ICsgZGlmZmljdWx0eSAqIDAuNDIpICogaGF6YXJkUmF0ZU11bHQpIDogMDtcbiAgICBpZiAoTWF0aC5yYW5kb20oKSA8IHBhbkNoYW5jZSkge1xuICAgICAgY29uc3QgcExhbmUgPSBNYXRoLmZsb29yKE1hdGgucmFuZG9tKCkgKiAzKTtcbiAgICAgIGNvbnN0IHBhblogPSBjaHVuay56Q2VudGVyIC0gMi42ICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMi4wO1xuICAgICAgaWYgKHRoaXMuc3Bhd25GYWxsaW5nUGFuKGNodW5rSW5kZXgsIExBTkVfWFtwTGFuZV0sIHBhblosIGRpZmZpY3VsdHkpKSB7XG4gICAgICAgIHBhbkxhbmVVc2VkID0gcExhbmU7XG4gICAgICB9XG4gICAgfVxuXG4gICAgY29uc3QgYWxsb3dLbmlmZVdpdGhQYW4gPSBjaHVua0Rpc3RNZXRlcnMgPj0gNDgwO1xuICAgIGNvbnN0IGtuaWZlQ2hhbmNlID1cbiAgICAgIGNodW5rSW5kZXggPj0gOSAmJiAocGFuTGFuZVVzZWQgPT09IC0xIHx8IGFsbG93S25pZmVXaXRoUGFuKVxuICAgICAgICA/IE1hdGgubWluKDAuNjIsICgwLjIyICsgZGlmZmljdWx0eSAqIDAuNDQpICogaGF6YXJkUmF0ZU11bHQpXG4gICAgICAgIDogMDtcbiAgICBpZiAoTWF0aC5yYW5kb20oKSA8IGtuaWZlQ2hhbmNlKSB7XG4gICAgICBjb25zdCBjYW5kaWRhdGVMYW5lcyA9IFswLCAxLCAyXS5maWx0ZXIoKGwpID0+IGwgIT09IHBhbkxhbmVVc2VkKTtcbiAgICAgIGNvbnN0IGtMYW5lID0gY2FuZGlkYXRlTGFuZXNbTWF0aC5mbG9vcihNYXRoLnJhbmRvbSgpICogY2FuZGlkYXRlTGFuZXMubGVuZ3RoKV07XG4gICAgICAvLyBTdGFnZ2VyIFogZGVlcGVyIHRoYW4gdGhlIGZhbGxpbmcgcGFuIHNvIGJvdGggcm9sbGVycyBuZXZlciBmb3JtIGEgc3luY2hyb25pemVkIHdhbGxcbiAgICAgIGNvbnN0IGtuaWZlWiA9IGNodW5rLnpDZW50ZXIgLSAocGFuTGFuZVVzZWQgIT09IC0xID8gNi4yIDogNS40KTtcbiAgICAgIGlmICh0aGlzLnNwYXduUm9sbGluZ0tuaWZlKGNodW5rSW5kZXgsIExBTkVfWFtrTGFuZV0sIGtuaWZlWiwgZGlmZmljdWx0eSkpIHtcbiAgICAgICAga25pZmVMYW5lVXNlZCA9IGtMYW5lO1xuICAgICAgfVxuICAgIH1cblxuICAgIGxldCBqdXN0U2hpZnRlZFNhZmVMYW5lID0gZmFsc2U7XG4gICAgbGV0IHByZXZTYWZlSGFkTG93UHJvcCA9IGZhbHNlO1xuXG4gICAgZm9yIChsZXQgcyA9IDA7IHMgPCBzbGljZVpzLmxlbmd0aDsgcysrKSB7XG4gICAgICBjb25zdCBsb2NhbFogPSBzbGljZVpzW3NdICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogekppdHRlcjtcblxuICAgICAgLy8gU2hpZnQgZ3VhcmFudGVlZCBzYWZlIGxhbmUgYnkgYXQgbW9zdCAxIHN0ZXAuXG4gICAgICAvLyBPbiBkZW5zZSA0LTUgcm93IGxheW91dHMsIHByZXZlbnQgYmFjay10by1iYWNrIGxhbmUgc2hpZnRzIHNvIGV2ZXJ5IHBhdGggcmVtYWlucyBjb21mb3J0YWJseSBuYXZpZ2FibGUgYXQgdG9wIHNwZWVkLlxuICAgICAgaWYgKGlzRGVuc2VTbGljZUxheW91dCAmJiBqdXN0U2hpZnRlZFNhZmVMYW5lKSB7XG4gICAgICAgIGp1c3RTaGlmdGVkU2FmZUxhbmUgPSBmYWxzZTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGNvbnN0IHN0ZXBPcHRpb25zID0gWzBdO1xuICAgICAgICBpZiAodGhpcy5zYWZlTGFuZSA+IDApIHN0ZXBPcHRpb25zLnB1c2goLTEpO1xuICAgICAgICBpZiAodGhpcy5zYWZlTGFuZSA8IDIpIHN0ZXBPcHRpb25zLnB1c2goMSk7XG4gICAgICAgIGNvbnN0IGRlbHRhID0gc3RlcE9wdGlvbnNbTWF0aC5mbG9vcihNYXRoLnJhbmRvbSgpICogc3RlcE9wdGlvbnMubGVuZ3RoKV07XG4gICAgICAgIHRoaXMuc2FmZUxhbmUgPSBNYXRoLm1heCgwLCBNYXRoLm1pbigyLCB0aGlzLnNhZmVMYW5lICsgZGVsdGEpKTtcbiAgICAgICAganVzdFNoaWZ0ZWRTYWZlTGFuZSA9IGRlbHRhICE9PSAwO1xuICAgICAgfVxuXG4gICAgICAvLyBDaGFuY2UgdG8gcGxhY2UgYSBQb3RBcmNoIGNvdmVyIHR1bm5lbCBmcm9tIGNodW5rIDIgb253YXJkIChvbmx5IG9uIDw9IDQtcm93IGxheW91dHMgc28gZW50cnkvZXhpdCBzdGF5IGNsZWFuKVxuICAgICAgY29uc3QgYXJjaENoYW5jZSA9IGVmZmVjdGl2ZUluZGV4ID49IDIgPyAwLjM0ICsgZGlmZmljdWx0eSAqIDAuMTggOiAwO1xuICAgICAgaWYgKCFhcmNoUGxhY2VkSW5DaHVuayAmJiBzbGljZVpzLmxlbmd0aCA8PSA0ICYmIHMgPT09IDEgJiYgTWF0aC5yYW5kb20oKSA8IGFyY2hDaGFuY2UpIHtcbiAgICAgICAgYXJjaFBsYWNlZEluQ2h1bmsgPSB0cnVlO1xuICAgICAgICBwcmV2U2FmZUhhZExvd1Byb3AgPSBmYWxzZTtcbiAgICAgICAgY29uc3QgYXJjaFggPSB0aGlzLnNhZmVMYW5lID09PSAwID8gLTAuOTUgOiB0aGlzLnNhZmVMYW5lID09PSAyID8gMC45NSA6IDAuMDtcbiAgICAgICAgcGxhY2VDYXBwZWRQcm9wKCdQb3RBcmNoJywgYXJjaFgsIGxvY2FsWik7XG4gICAgICAgIGNvbnN0IGZsYW5rUG9vbDogUHJvcEtleVtdID1cbiAgICAgICAgICBlZmZlY3RpdmVJbmRleCA+PSA1XG4gICAgICAgICAgICA/IFsnR2xhc3NCb3R0bGUnLCAnQ2VyYW1pY0Jvd2xTdGFjaycsICdVdGVuc2lsQ3JvY2snLCAnU3BpY2VKYXJSYWNrJywgJ0NvcHBlcktldHRsZSddXG4gICAgICAgICAgICA6IFsnR2xhc3NCb3R0bGUnLCAnQmx1ZUN1cCcsICdDZXJhbWljQm93bFN0YWNrJ107XG4gICAgICAgIGlmIChhcmNoWCAhPT0gMCkge1xuICAgICAgICAgIGNvbnN0IGZsYW5rWCA9IGFyY2hYID4gMCA/IC0yLjA1IDogMi4wNTtcbiAgICAgICAgICBjb25zdCBwaWNrID0gZmxhbmtQb29sW01hdGguZmxvb3IoTWF0aC5yYW5kb20oKSAqIGZsYW5rUG9vbC5sZW5ndGgpXTtcbiAgICAgICAgICBwbGFjZUNhcHBlZFByb3AocGljaywgZmxhbmtYLCBsb2NhbFopO1xuICAgICAgICB9IGVsc2UgaWYgKGVmZmVjdGl2ZUluZGV4ID49IDMpIHtcbiAgICAgICAgICBwbGFjZUNhcHBlZFByb3AoTWF0aC5yYW5kb20oKSA8IDAuNSA/ICdHbGFzc0JvdHRsZScgOiAnVXRlbnNpbENyb2NrJywgLTIuMTgsIGxvY2FsWik7XG4gICAgICAgICAgcGxhY2VDYXBwZWRQcm9wKE1hdGgucmFuZG9tKCkgPCAwLjUgPyAnR2xhc3NCb3R0bGUnIDogJ0JsdWVDdXAnLCAyLjE4LCBsb2NhbFopO1xuICAgICAgICB9XG4gICAgICAgIGNvbnRpbnVlO1xuICAgICAgfVxuXG4gICAgICAvLyBOb24tc2FmZSBsYW5lIGZpbGwgcmF0ZSAmIHBlci1yb3cgY2FwIHJhbXAgdXAgZ2VudGx5IGJlZm9yZSAyMDAwbSwgdGhlbiBmdWxsIGRlbnNpdHkgYXQgMjAwMG0rXG4gICAgICBjb25zdCBiYXNlRmlsbENoYW5jZSA9XG4gICAgICAgIHN0YWdlID09PSAwXG4gICAgICAgICAgPyAwLjM4ICsgcHJlMjAwMFByb2dyZXNzICogMC4xMlxuICAgICAgICAgIDogc3RhZ2UgPT09IDFcbiAgICAgICAgICAgID8gMC40OCArIGRpZmZpY3VsdHkgKiAwLjE4XG4gICAgICAgICAgICA6IHN0YWdlID09PSAyXG4gICAgICAgICAgICAgID8gMC41OCArIGRpZmZpY3VsdHkgKiAwLjIwXG4gICAgICAgICAgICAgIDogc3RhZ2UgPT09IDNcbiAgICAgICAgICAgICAgICA/IDAuNjggKyBkaWZmaWN1bHR5ICogMC4yMFxuICAgICAgICAgICAgICAgIDogTWF0aC5taW4oMC45NCwgMC43NCArIGRpZmZpY3VsdHkgKiAwLjIyKTtcbiAgICAgIGNvbnN0IGZpbGxDaGFuY2UgPSBiYXNlRmlsbENoYW5jZSAqICgxIC0gZWFybHlFYXNlICogMC4xMCk7XG4gICAgICBjb25zdCBtYXhOb25TYWZlUGVyU2xpY2UgPSBjaHVua0luZGV4IDw9IDIgPyAxIDogMjtcbiAgICAgIGxldCBub25TYWZlUGxhY2VkSW5TbGljZSA9IDA7XG4gICAgICBsZXQgc2xpY2VIYWRTYWZlTG93UHJvcCA9IGZhbHNlO1xuXG4gICAgICAvLyBQb3B1bGF0ZSB0aGUgMyBsYW5lcyBmb3IgdGhpcyBzbGljZVxuICAgICAgY29uc3QgbGFuZU9yZGVyID0gTWF0aC5yYW5kb20oKSA8IDAuNSA/IFswLCAxLCAyXSA6IFsyLCAxLCAwXTtcbiAgICAgIGNvbnN0IGxhc3ROb25TYWZlTGFuZSA9IGxhbmVPcmRlclsyXSA9PT0gdGhpcy5zYWZlTGFuZSA/IGxhbmVPcmRlclsxXSA6IGxhbmVPcmRlclsyXTtcbiAgICAgIGZvciAobGV0IGxpID0gMDsgbGkgPCAzOyBsaSsrKSB7XG4gICAgICAgIGNvbnN0IGxhbmUgPSBsYW5lT3JkZXJbbGldO1xuICAgICAgICAvLyBMZWF2ZSByb2xsaW5nIGtuaWZlICYgcm9sbGluZyBwYW4gbGFuZXMgY2xlYXIgb2YgdGFsbCBzb2xpZCBwcm9wcyBzbyB0aGV5IHJvbGwgY2xlYW5seVxuICAgICAgICBpZiAoKGxhbmUgPT09IGtuaWZlTGFuZVVzZWQgfHwgbGFuZSA9PT0gcGFuTGFuZVVzZWQpICYmIHMgPj0gMSkgY29udGludWU7XG5cbiAgICAgICAgY29uc3QgYmFzZVggPSBMQU5FX1hbbGFuZV0gKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAwLjMwO1xuICAgICAgICBjb25zdCBjbGFtcGVkWCA9IFRIUkVFLk1hdGhVdGlscy5jbGFtcChiYXNlWCwgLTIuMDIsIDIuMDIpO1xuXG4gICAgICAgIGlmIChsYW5lID09PSB0aGlzLnNhZmVMYW5lKSB7XG4gICAgICAgICAgLy8gT24gdGhlIHNhZmUgbGFuZTogY29tcGxldGVseSBvcGVuIGF0IHRoZSBzdGFydCwgdGhlbiBvY2Nhc2lvbmFsbHkgYSBqdW1wYWJsZSBsb3cgcHJvcCAobmV2ZXIgYmFjay10by1iYWNrIG9yIG9uIGEgcm9sbGVyIGxhbmUpXG4gICAgICAgICAgY29uc3QgbG93UHJvcENoYW5jZSA9IHN0YWdlID09PSAwID8gMCA6ICgwLjEwICsgZGlmZmljdWx0eSAqIDAuMTgpICogKDEgLSBlYXJseUVhc2UgKiAwLjIyKTtcbiAgICAgICAgICBpZiAoXG4gICAgICAgICAgICAhcHJldlNhZmVIYWRMb3dQcm9wICYmXG4gICAgICAgICAgICBsYW5lICE9PSBrbmlmZUxhbmVVc2VkICYmXG4gICAgICAgICAgICBsYW5lICE9PSBwYW5MYW5lVXNlZCAmJlxuICAgICAgICAgICAgTWF0aC5yYW5kb20oKSA8IGxvd1Byb3BDaGFuY2VcbiAgICAgICAgICApIHtcbiAgICAgICAgICAgIGNvbnN0IGxvd1JvbGwgPSBNYXRoLnJhbmRvbSgpO1xuICAgICAgICAgICAgY29uc3QgbG93UHJvcDogUHJvcEtleSA9XG4gICAgICAgICAgICAgIGVmZmVjdGl2ZUluZGV4ID49IDNcbiAgICAgICAgICAgICAgICA/IGxvd1JvbGwgPCAwLjQwXG4gICAgICAgICAgICAgICAgICA/ICdWZWdnaWVDdXR0aW5nQm9hcmQnXG4gICAgICAgICAgICAgICAgICA6IGxvd1JvbGwgPCAwLjcyXG4gICAgICAgICAgICAgICAgICAgID8gJ0N1dHRpbmdCb2FyZCdcbiAgICAgICAgICAgICAgICAgICAgOiAnQ2FzdElyb25Ta2lsbGV0J1xuICAgICAgICAgICAgICAgIDogJ0N1dHRpbmdCb2FyZCc7XG4gICAgICAgICAgICBjb25zdCBsb3dSb3QgPSBsb3dQcm9wID09PSAnQ2FzdElyb25Ta2lsbGV0JyA/IChjbGFtcGVkWCA8IDAgPyAwLjM1IDogTWF0aC5QSSAtIDAuMzUpIDogMDtcbiAgICAgICAgICAgIGlmIChwbGFjZUNhcHBlZFByb3AobG93UHJvcCwgY2xhbXBlZFgsIGxvY2FsWiwgbG93Um90KSkge1xuICAgICAgICAgICAgICBzbGljZUhhZFNhZmVMb3dQcm9wID0gdHJ1ZTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9XG4gICAgICAgICAgY29udGludWU7XG4gICAgICAgIH1cblxuICAgICAgICBpZiAobm9uU2FmZVBsYWNlZEluU2xpY2UgPj0gbWF4Tm9uU2FmZVBlclNsaWNlKSBjb250aW51ZTtcblxuICAgICAgICBjb25zdCBsYW5lRnJlZU9mUm9sbGVycyA9IGxhbmUgIT09IGtuaWZlTGFuZVVzZWQgJiYgbGFuZSAhPT0gcGFuTGFuZVVzZWQ7XG5cbiAgICAgICAgLy8gU3RvdmUgZmlyZSBidXJuZXIgdW5sb2NrcyBhdCBjaHVua0luZGV4ID49IDYgKH45Nm0pXG4gICAgICAgIGlmIChsYW5lRnJlZU9mUm9sbGVycyAmJiBjaHVua0luZGV4ID49IDYgJiYgc3RvdmVzUGxhY2VkSW5DaHVuayA8IG1heFN0b3Zlc0luQ2h1bmspIHtcbiAgICAgICAgICBjb25zdCBzdG92ZUNoYW5jZSA9XG4gICAgICAgICAgICAoc3RvdmVzUGxhY2VkSW5DaHVuayA9PT0gMCA/IDAuMjAgKyBkaWZmaWN1bHR5ICogMC4yNiA6IDAuMDggKyBkaWZmaWN1bHR5ICogMC4xNCkgKiBoYXphcmRSYXRlTXVsdDtcbiAgICAgICAgICBpZiAoTWF0aC5yYW5kb20oKSA8IHN0b3ZlQ2hhbmNlKSB7XG4gICAgICAgICAgICBpZiAodGhpcy5zcGF3blN0b3ZlQnVybmVyKGNodW5rSW5kZXgsIGNsYW1wZWRYLCBjaHVuay56Q2VudGVyICsgbG9jYWxaLCBkaWZmaWN1bHR5KSkge1xuICAgICAgICAgICAgICBzdG92ZXNQbGFjZWRJbkNodW5rICs9IDE7XG4gICAgICAgICAgICAgIG5vblNhZmVQbGFjZWRJblNsaWNlICs9IDE7XG4gICAgICAgICAgICAgIGNvbnRpbnVlO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cbiAgICAgICAgfVxuXG4gICAgICAgIC8vIEhvdCBzdGVhbSB2ZW50IHVubG9ja3MgYXQgY2h1bmtJbmRleCA+PSA0ICh+NjRtKVxuICAgICAgICBpZiAobGFuZUZyZWVPZlJvbGxlcnMgJiYgY2h1bmtJbmRleCA+PSA0ICYmIHZlbnRzUGxhY2VkSW5DaHVuayA8IG1heFZlbnRzSW5DaHVuaykge1xuICAgICAgICAgIGNvbnN0IHZlbnRDaGFuY2UgPVxuICAgICAgICAgICAgKHZlbnRzUGxhY2VkSW5DaHVuayA9PT0gMCA/IDAuMTkgKyBkaWZmaWN1bHR5ICogMC4yMiA6IDAuMDggKyBkaWZmaWN1bHR5ICogMC4xMikgKiBoYXphcmRSYXRlTXVsdDtcbiAgICAgICAgICBpZiAoTWF0aC5yYW5kb20oKSA8IHZlbnRDaGFuY2UpIHtcbiAgICAgICAgICAgIGlmICh0aGlzLnNwYXduU3RlYW1WZW50KGNodW5rSW5kZXgsIGNsYW1wZWRYLCBjaHVuay56Q2VudGVyICsgbG9jYWxaKSkge1xuICAgICAgICAgICAgICB2ZW50c1BsYWNlZEluQ2h1bmsgKz0gMTtcbiAgICAgICAgICAgICAgbm9uU2FmZVBsYWNlZEluU2xpY2UgKz0gMTtcbiAgICAgICAgICAgICAgY29udGludWU7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfVxuICAgICAgICB9XG5cbiAgICAgICAgY29uc3Qgc2hvdWxkRm9yY2VGaWxsID1cbiAgICAgICAgICBzdGFnZSA+PSAyICYmIG5vblNhZmVQbGFjZWRJblNsaWNlID09PSAwICYmIGxhbmUgPT09IGxhc3ROb25TYWZlTGFuZSAmJiBsYW5lRnJlZU9mUm9sbGVycztcbiAgICAgICAgaWYgKHNob3VsZEZvcmNlRmlsbCB8fCBNYXRoLnJhbmRvbSgpIDwgZmlsbENoYW5jZSkge1xuICAgICAgICAgIGNvbnN0IHByb3AgPSB0aGlzLnBpY2tSYW5kb21PYnN0YWNsZShlZmZlY3RpdmVJbmRleCwgdHJ1ZSk7XG4gICAgICAgICAgbGV0IHJvdFkgPSAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAxLjQ7XG4gICAgICAgICAgaWYgKHByb3AgPT09ICdDdXR0aW5nQm9hcmQnIHx8IHByb3AgPT09ICdWZWdnaWVDdXR0aW5nQm9hcmQnIHx8IHByb3AgPT09ICdTcGljZUphclJhY2snKSB7XG4gICAgICAgICAgICByb3RZID0gMDtcbiAgICAgICAgICB9IGVsc2UgaWYgKHByb3AgPT09ICdDYXN0SXJvblNraWxsZXQnKSB7XG4gICAgICAgICAgICAvLyBQb2ludCB0aGUgc2tpbGxldCBoYW5kbGUgdG93YXJkIHRoZSBuZWFyZXN0IGNvdW50ZXIgZWRnZSBzbyBpdCBkb2Vzbid0IHZpc3VhbGx5IHBva2UgYWNyb3NzIGFub3RoZXIgbGFuZVxuICAgICAgICAgICAgcm90WSA9IGNsYW1wZWRYIDwgMCA/IE1hdGguUEkgKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAwLjUgOiAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAwLjU7XG4gICAgICAgICAgfVxuICAgICAgICAgIGlmIChwbGFjZUNhcHBlZFByb3AocHJvcCwgY2xhbXBlZFgsIGxvY2FsWiwgcm90WSkpIHtcbiAgICAgICAgICAgIG5vblNhZmVQbGFjZWRJblNsaWNlICs9IDE7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9XG5cbiAgICAgIHByZXZTYWZlSGFkTG93UHJvcCA9IHNsaWNlSGFkU2FmZUxvd1Byb3A7XG5cbiAgICAgIC8vIEZyb20gbWlkLWdhbWUgb253YXJkIChzdGFnZSA+PSAyKSwgYWRkIHNtYWxsIHBlcmlwaGVyYWwgY291bnRlci1lZGdlIGNsdXR0ZXIgb24gbm9uLXNhZmUgb3V0ZXIgbWFyZ2luc1xuICAgICAgLy8gdG8gaGVpZ2h0ZW4gdGhlIHZpc3VhbCBmZWVsaW5nIG9mIGEgcHJvZ3Jlc3NpdmVseSBtb3JlIGNyb3dkZWQga2l0Y2hlbiB3aXRob3V0IG5hcnJvd2luZyBwbGF5YWJsZSBsYW5lcy5cbiAgICAgIGlmIChzdGFnZSA+PSAyICYmIGNhblBsYWNlTW9yZVByb3BzKCkpIHtcbiAgICAgICAgY29uc3QgZWRnZUNoYW5jZSA9IDAuMTggKyBkaWZmaWN1bHR5ICogMC4zNjtcbiAgICAgICAgZm9yIChjb25zdCBzaWRlIG9mIFstMSwgMV0gYXMgY29uc3QpIHtcbiAgICAgICAgICBpZiAoIWNhblBsYWNlTW9yZVByb3BzKCkpIGJyZWFrO1xuICAgICAgICAgIGNvbnN0IG91dGVyTGFuZSA9IHNpZGUgPCAwID8gMCA6IDI7XG4gICAgICAgICAgaWYgKHRoaXMuc2FmZUxhbmUgPT09IG91dGVyTGFuZSB8fCBrbmlmZUxhbmVVc2VkID09PSBvdXRlckxhbmUgfHwgcGFuTGFuZVVzZWQgPT09IG91dGVyTGFuZSkge1xuICAgICAgICAgICAgY29udGludWU7XG4gICAgICAgICAgfVxuICAgICAgICAgIGlmIChNYXRoLnJhbmRvbSgpIDwgZWRnZUNoYW5jZSkge1xuICAgICAgICAgICAgY29uc3QgZWRnZVByb3AgPSB0aGlzLnBpY2tFZGdlQ2x1dHRlclByb3AoZWZmZWN0aXZlSW5kZXgpO1xuICAgICAgICAgICAgY29uc3QgZWRnZVggPSBzaWRlICogKDIuMzQgKyBNYXRoLnJhbmRvbSgpICogMC4wOCk7XG4gICAgICAgICAgICBjb25zdCBlZGdlWiA9IGxvY2FsWiArIChzaWRlIDwgMCA/IDAuNjUgOiAtMC42NSk7XG4gICAgICAgICAgICBjb25zdCBlZGdlUm90ID0gZWRnZVByb3AgPT09ICdTcGljZUphclJhY2snID8gc2lkZSAqIE1hdGguUEkgKiAwLjUgOiAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAxLjI7XG4gICAgICAgICAgICBjb25zdCBlZGdlU2NhbGUgPSAwLjc0ICsgTWF0aC5yYW5kb20oKSAqIDAuMDg7XG4gICAgICAgICAgICBwbGFjZUNhcHBlZFByb3AoZWRnZVByb3AsIGVkZ2VYLCBlZGdlWiwgZWRnZVJvdCwgZWRnZVNjYWxlKTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGFkZE9ic3RhY2xlQ29sbGlkZXJzKFxuICAgIGNodW5rOiBBY3RpdmVDaHVuayxcbiAgICBwcm9wOiBQcm9wS2V5LFxuICAgIHdvcmxkWDogbnVtYmVyLFxuICAgIHdvcmxkWjogbnVtYmVyLFxuICAgIHNjYWxlOiBudW1iZXIsXG4gICk6IHZvaWQge1xuICAgIGNvbnN0IGFkZEJveCA9IChoeDogbnVtYmVyLCBoeTogbnVtYmVyLCBoejogbnVtYmVyLCBjeDogbnVtYmVyLCBjeTogbnVtYmVyLCBjejogbnVtYmVyKSA9PiB7XG4gICAgICBjb25zdCBjb2wgPSB0aGlzLndvcmxkLmNyZWF0ZUNvbGxpZGVyKFxuICAgICAgICB0aGlzLnJhcGllci5Db2xsaWRlckRlc2MuY3Vib2lkKGh4LCBoeSwgaHopXG4gICAgICAgICAgLnNldFRyYW5zbGF0aW9uKGN4LCBjeSwgY3opXG4gICAgICAgICAgLnNldEZyaWN0aW9uKDAuMzUpXG4gICAgICAgICAgLnNldFJlc3RpdHV0aW9uKDAuMiksXG4gICAgICApO1xuICAgICAgY2h1bmsuY29sbGlkZXJzLnB1c2goY29sKTtcbiAgICB9O1xuXG4gICAgY29uc3QgYWRkQ3lsID0gKGh5OiBudW1iZXIsIHI6IG51bWJlciwgY3g6IG51bWJlciwgY3k6IG51bWJlciwgY3o6IG51bWJlcikgPT4ge1xuICAgICAgY29uc3QgY29sID0gdGhpcy53b3JsZC5jcmVhdGVDb2xsaWRlcihcbiAgICAgICAgdGhpcy5yYXBpZXIuQ29sbGlkZXJEZXNjLmN5bGluZGVyKGh5LCByKVxuICAgICAgICAgIC5zZXRUcmFuc2xhdGlvbihjeCwgY3ksIGN6KVxuICAgICAgICAgIC5zZXRGcmljdGlvbigwLjM1KVxuICAgICAgICAgIC5zZXRSZXN0aXR1dGlvbigwLjI1KSxcbiAgICAgICk7XG4gICAgICBjaHVuay5jb2xsaWRlcnMucHVzaChjb2wpO1xuICAgIH07XG5cbiAgICBzd2l0Y2ggKHByb3ApIHtcbiAgICAgIGNhc2UgJ0NvcHBlclBvdCc6XG4gICAgICAgIGFkZEN5bCgwLjM4ICogc2NhbGUsIDAuNTAgKiBzY2FsZSwgd29ybGRYLCAwLjM4ICogc2NhbGUsIHdvcmxkWik7XG4gICAgICAgIGJyZWFrO1xuICAgICAgY2FzZSAnQ29wcGVyUG90VGFsbCc6XG4gICAgICAgIGFkZEN5bCgwLjY4ICogc2NhbGUsIDAuNTMgKiBzY2FsZSwgd29ybGRYLCAwLjY4ICogc2NhbGUsIHdvcmxkWik7XG4gICAgICAgIGJyZWFrO1xuICAgICAgY2FzZSAnQ2VyYW1pY0Jvd2xTdGFjayc6XG4gICAgICAgIGFkZEN5bCgwLjM5ICogc2NhbGUsIDAuNDQgKiBzY2FsZSwgd29ybGRYLCAwLjM5ICogc2NhbGUsIHdvcmxkWik7XG4gICAgICAgIGJyZWFrO1xuICAgICAgY2FzZSAnR2xhc3NCb3R0bGUnOlxuICAgICAgICBhZGRDeWwoMC43MCAqIHNjYWxlLCAwLjIxICogc2NhbGUsIHdvcmxkWCwgMC43MCAqIHNjYWxlLCB3b3JsZFopO1xuICAgICAgICBicmVhaztcbiAgICAgIGNhc2UgJ0JsdWVDdXAnOlxuICAgICAgICBhZGRDeWwoMC4yMSAqIHNjYWxlLCAwLjIwICogc2NhbGUsIHdvcmxkWCwgMC4yMSAqIHNjYWxlLCB3b3JsZFopO1xuICAgICAgICBicmVhaztcbiAgICAgIGNhc2UgJ0N1dHRpbmdCb2FyZCc6XG4gICAgICAgIGFkZEJveCgwLjgyICogc2NhbGUsIDAuMTMgKiBzY2FsZSwgMC40NiAqIHNjYWxlLCB3b3JsZFgsIDAuMTMgKiBzY2FsZSwgd29ybGRaKTtcbiAgICAgICAgYnJlYWs7XG4gICAgICBjYXNlICdWZWdnaWVDdXR0aW5nQm9hcmQnOlxuICAgICAgICBhZGRCb3goMC44MCAqIHNjYWxlLCAwLjEzICogc2NhbGUsIDAuNDUgKiBzY2FsZSwgd29ybGRYLCAwLjEzICogc2NhbGUsIHdvcmxkWik7XG4gICAgICAgIGJyZWFrO1xuICAgICAgY2FzZSAnQ2FzdElyb25Ta2lsbGV0JzpcbiAgICAgICAgYWRkQ3lsKDAuMTEgKiBzY2FsZSwgMC41MCAqIHNjYWxlLCB3b3JsZFgsIDAuMTEgKiBzY2FsZSwgd29ybGRaKTtcbiAgICAgICAgYnJlYWs7XG4gICAgICBjYXNlICdDb3BwZXJLZXR0bGUnOlxuICAgICAgICBhZGRDeWwoMC40NiAqIHNjYWxlLCAwLjQ0ICogc2NhbGUsIHdvcmxkWCwgMC40NiAqIHNjYWxlLCB3b3JsZFopO1xuICAgICAgICBicmVhaztcbiAgICAgIGNhc2UgJ1NwaWNlSmFyUmFjayc6XG4gICAgICAgIGFkZEJveCgwLjQ2ICogc2NhbGUsIDAuMzAgKiBzY2FsZSwgMC4xOSAqIHNjYWxlLCB3b3JsZFgsIDAuMzAgKiBzY2FsZSwgd29ybGRaKTtcbiAgICAgICAgYnJlYWs7XG4gICAgICBjYXNlICdQbGF0ZVN0YWNrJzpcbiAgICAgICAgYWRkQ3lsKDAuMjMgKiBzY2FsZSwgMC40OCAqIHNjYWxlLCB3b3JsZFgsIDAuMjMgKiBzY2FsZSwgd29ybGRaKTtcbiAgICAgICAgYnJlYWs7XG4gICAgICBjYXNlICdVdGVuc2lsQ3JvY2snOlxuICAgICAgICBhZGRDeWwoMC40OCAqIHNjYWxlLCAwLjI3ICogc2NhbGUsIHdvcmxkWCwgMC40OCAqIHNjYWxlLCB3b3JsZFopO1xuICAgICAgICBicmVhaztcbiAgICAgIGNhc2UgJ1BvdEFyY2gnOiB7XG4gICAgICAgIGFkZEN5bCgwLjUxICogc2NhbGUsIDAuMzYgKiBzY2FsZSwgd29ybGRYIC0gMS4wNSAqIHNjYWxlLCAwLjUxICogc2NhbGUsIHdvcmxkWik7XG4gICAgICAgIGFkZEN5bCgwLjUxICogc2NhbGUsIDAuMzYgKiBzY2FsZSwgd29ybGRYICsgMS4wNSAqIHNjYWxlLCAwLjUxICogc2NhbGUsIHdvcmxkWik7XG4gICAgICAgIGFkZEJveCgxLjQ2ICogc2NhbGUsIDAuMDkgKiBzY2FsZSwgMC42NCAqIHNjYWxlLCB3b3JsZFgsIDEuMTIgKiBzY2FsZSwgd29ybGRaKTtcbiAgICAgICAgY2h1bmsuY292ZXJab25lcy5wdXNoKHtcbiAgICAgICAgICBtaW5YOiB3b3JsZFggLSAwLjgyICogc2NhbGUsXG4gICAgICAgICAgbWF4WDogd29ybGRYICsgMC44MiAqIHNjYWxlLFxuICAgICAgICAgIG1pblo6IHdvcmxkWiAtIDAuODggKiBzY2FsZSxcbiAgICAgICAgICBtYXhaOiB3b3JsZFogKyAwLjg4ICogc2NhbGUsXG4gICAgICAgICAgcm9vZlk6IDEuMjUgKiBzY2FsZSxcbiAgICAgICAgfSk7XG4gICAgICAgIGJyZWFrO1xuICAgICAgfVxuICAgICAgZGVmYXVsdDpcbiAgICAgICAgYnJlYWs7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHJlc2V0KCk6IHZvaWQge1xuICAgIHRoaXMubmV4dENodW5rSW5kZXggPSAwO1xuICAgIHRoaXMuc2FmZUxhbmUgPSAxO1xuICAgIHRoaXMubGFzdFN0YWdlID0gMDtcbiAgICBmb3IgKGNvbnN0IGsgb2YgdGhpcy5rbml2ZXMpIHtcbiAgICAgIGsuYWN0aXZlID0gZmFsc2U7XG4gICAgICBrLmxhdW5jaGVkID0gZmFsc2U7XG4gICAgICBrLnNjb3JlZCA9IGZhbHNlO1xuICAgICAgay5jaHVua0luZGV4ID0gLTE7XG4gICAgICBrLnBpdm90LnZpc2libGUgPSBmYWxzZTtcbiAgICB9XG4gICAgZm9yIChjb25zdCB2IG9mIHRoaXMuc3RlYW1WZW50cykge1xuICAgICAgdi5hY3RpdmUgPSBmYWxzZTtcbiAgICAgIHYuc2NvcmVkID0gZmFsc2U7XG4gICAgICB2LmVydXB0U291bmRQbGF5ZWQgPSBmYWxzZTtcbiAgICAgIHYuY2h1bmtJbmRleCA9IC0xO1xuICAgICAgdi5yb290LnZpc2libGUgPSBmYWxzZTtcbiAgICB9XG4gICAgZm9yIChjb25zdCBmIG9mIHRoaXMuc3RvdmVCdXJuZXJzKSB7XG4gICAgICBmLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgZi5zY29yZWQgPSBmYWxzZTtcbiAgICAgIGYuZXJ1cHRTb3VuZFBsYXllZCA9IGZhbHNlO1xuICAgICAgZi5jaHVua0luZGV4ID0gLTE7XG4gICAgICBmLnJvb3QudmlzaWJsZSA9IGZhbHNlO1xuICAgIH1cbiAgICBmb3IgKGNvbnN0IHAgb2YgdGhpcy5mYWxsaW5nUGFucykge1xuICAgICAgcC5hY3RpdmUgPSBmYWxzZTtcbiAgICAgIHAuc2NvcmVkID0gZmFsc2U7XG4gICAgICBwLmNodW5rSW5kZXggPSAtMTtcbiAgICAgIHAuc3RhdGUgPSAnaWRsZSc7XG4gICAgICBwLnJvb3QudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgcC5zaGFkb3dHcm91cC52aXNpYmxlID0gZmFsc2U7XG4gICAgfVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgdGhpcy5jaHVua3MubGVuZ3RoOyBpKyspIHtcbiAgICAgIHRoaXMucG9wdWxhdGVDaHVuayh0aGlzLmNodW5rc1tpXSwgdGhpcy5uZXh0Q2h1bmtJbmRleCsrLCAxKTtcbiAgICB9XG4gICAgdGhpcy5iYWNrZHJvcEdyb3VwLnBvc2l0aW9uLnNldCgwLCAwLCAtMjkpO1xuICB9XG5cbiAgcHVibGljIHVwZGF0ZShwbGF5ZXJYOiBudW1iZXIsIHBsYXllclo6IG51bWJlciwgdGltZTogbnVtYmVyLCBzcGVlZExldmVsOiBudW1iZXIpOiB2b2lkIHtcbiAgICBmb3IgKGNvbnN0IGNodW5rIG9mIHRoaXMuY2h1bmtzKSB7XG4gICAgICBpZiAoY2h1bmsuekNlbnRlciAtIHBsYXllclogPiBDSFVOS19MRU5HVEggKiAwLjkpIHtcbiAgICAgICAgdGhpcy5wb3B1bGF0ZUNodW5rKGNodW5rLCB0aGlzLm5leHRDaHVua0luZGV4KyssIHNwZWVkTGV2ZWwpO1xuICAgICAgfVxuICAgIH1cblxuICAgIHRoaXMuYmFja2Ryb3BHcm91cC5wb3NpdGlvbi56ID0gcGxheWVyWiAtIDI5O1xuICAgIHRoaXMuY2hlZkJ1c3RQaXZvdC5wb3NpdGlvbi54ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAoXG4gICAgICB0aGlzLmNoZWZCdXN0UGl2b3QucG9zaXRpb24ueCxcbiAgICAgIHBsYXllclggKiAwLjUyLFxuICAgICAgMC4wNTUsXG4gICAgKTtcbiAgICBjb25zdCBicmVhdGhQaGFzZSA9IHRpbWUgKiAoMi4wICsgc3BlZWRMZXZlbCAqIDAuMjIpO1xuICAgIHRoaXMuY2hlZkJ1c3RQaXZvdC5wb3NpdGlvbi55ID0gMC4yNSArIE1hdGguc2luKGJyZWF0aFBoYXNlKSAqIDAuMDU1O1xuICAgIHRoaXMuY2hlZkJ1c3RQaXZvdC5yb3RhdGlvbi55ID0gTWF0aC5zaW4odGltZSAqIDAuODUpICogMC4wNDUgKyBwbGF5ZXJYICogMC4wMzU7XG5cbiAgICAvLyBBcnRpY3VsYXRlZCBoZWFkIHRyYWNrcyB0aGUgZWdnIGRvd24gdGhlIGNvdW50ZXIgd2l0aCBmb2N1c2VkIGludGVuc2l0eVxuICAgIGlmICh0aGlzLmNoZWZIZWFkUGl2b3QpIHtcbiAgICAgIGNvbnN0IHRhcmdldEhlYWRZYXcgPSBUSFJFRS5NYXRoVXRpbHMuY2xhbXAocGxheWVyWCAqIDAuMTQsIC0wLjM1LCAwLjM1KTtcbiAgICAgIGNvbnN0IHRhcmdldEhlYWRQaXRjaCA9IDAuMDggKyBNYXRoLnNpbihicmVhdGhQaGFzZSAqIDAuNSkgKiAwLjAzNTtcbiAgICAgIGNvbnN0IHRhcmdldEhlYWRSb2xsID0gTWF0aC5zaW4odGltZSAqIDAuNykgKiAwLjAzIC0gcGxheWVyWCAqIDAuMDI1O1xuICAgICAgdGhpcy5jaGVmSGVhZFBpdm90LnJvdGF0aW9uLnkgPSBUSFJFRS5NYXRoVXRpbHMubGVycCh0aGlzLmNoZWZIZWFkUGl2b3Qucm90YXRpb24ueSwgdGFyZ2V0SGVhZFlhdywgMC4wOSk7XG4gICAgICB0aGlzLmNoZWZIZWFkUGl2b3Qucm90YXRpb24ueCA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKHRoaXMuY2hlZkhlYWRQaXZvdC5yb3RhdGlvbi54LCB0YXJnZXRIZWFkUGl0Y2gsIDAuMDgpO1xuICAgICAgdGhpcy5jaGVmSGVhZFBpdm90LnJvdGF0aW9uLnogPSBUSFJFRS5NYXRoVXRpbHMubGVycCh0aGlzLmNoZWZIZWFkUGl2b3Qucm90YXRpb24ueiwgdGFyZ2V0SGVhZFJvbGwsIDAuMDgpO1xuICAgIH1cbiAgICBpZiAodGhpcy5jaGVmTGVmdEFybVBpdm90KSB7XG4gICAgICB0aGlzLmNoZWZMZWZ0QXJtUGl2b3Qucm90YXRpb24ueCA9IE1hdGguc2luKGJyZWF0aFBoYXNlICogMC44KSAqIDAuMDQ7XG4gICAgICB0aGlzLmNoZWZMZWZ0QXJtUGl2b3Qucm90YXRpb24ueiA9IE1hdGguc2luKHRpbWUgKiAxLjEpICogMC4wMjU7XG4gICAgfVxuICAgIGlmICh0aGlzLmNoZWZSaWdodEFybVBpdm90KSB7XG4gICAgICB0aGlzLmNoZWZSaWdodEFybVBpdm90LnJvdGF0aW9uLnggPSAtMC4wNiArIE1hdGguc2luKGJyZWF0aFBoYXNlICogMC45ICsgMC44KSAqIDAuMDY7XG4gICAgICB0aGlzLmNoZWZSaWdodEFybVBpdm90LnJvdGF0aW9uLnogPSAtTWF0aC5zaW4odGltZSAqIDEuMikgKiAwLjAzO1xuICAgIH1cblxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgdGhpcy5idXJuZXJGbGFtZXMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHMgPSAwLjk1ICsgTWF0aC5zaW4odGltZSAqIDE0ICsgaSAqIDIuMSkgKiAwLjA2O1xuICAgICAgdGhpcy5idXJuZXJGbGFtZXNbaV0uc2NhbGUuc2V0KHMsIHMsIDEpO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyB1cGRhdGVIYXphcmRzKFxuICAgIGR0OiBudW1iZXIsXG4gICAgdGltZTogbnVtYmVyLFxuICAgIHBsYXllclg6IG51bWJlcixcbiAgICBwbGF5ZXJZOiBudW1iZXIsXG4gICAgcGxheWVyWjogbnVtYmVyLFxuICAgIGlzSW52aW5jaWJsZTogYm9vbGVhbixcbiAgICBjaGVja0NvbGxpc2lvbnM6IGJvb2xlYW4sXG4gICAgY2FsbGJhY2tzOiBIYXphcmRDYWxsYmFja3MsXG4gICk6IEhhemFyZFN0YXR1cyB7XG4gICAgY29uc3Qgb3V0ID0gdGhpcy5oYXphcmRTdGF0dXM7XG4gICAgb3V0LmhhemFyZERhbmdlciA9IDA7XG4gICAgb3V0LmtuaWZlQXBwcm9hY2hpbmcgPSBmYWxzZTtcbiAgICBvdXQucGFuQXBwcm9hY2hpbmcgPSBmYWxzZTtcbiAgICBvdXQuZmlyZUFwcHJvYWNoaW5nID0gZmFsc2U7XG5cbiAgICAvLyAxLiBVcGRhdGUgUm9sbGluZyBDaGVmIEtuaXZlc1xuICAgIGZvciAoY29uc3QgayBvZiB0aGlzLmtuaXZlcykge1xuICAgICAgaWYgKCFrLmFjdGl2ZSkgY29udGludWU7XG5cbiAgICAgIGNvbnN0IGR6ID0gcGxheWVyWiAtIGsuejsgLy8gcG9zaXRpdmUgd2hlbiBrbmlmZSBpcyBhaGVhZCBvZiBwbGF5ZXJcbiAgICAgIGlmICghay5sYXVuY2hlZCAmJiBkeiA+IDAgJiYgZHogPCAyMi4wKSB7XG4gICAgICAgIGsubGF1bmNoZWQgPSB0cnVlO1xuICAgICAgICBpZiAoY2hlY2tDb2xsaXNpb25zKSBjYWxsYmFja3Mub25LbmlmZUxhdW5jaCgpO1xuICAgICAgfVxuXG4gICAgICBpZiAoay5sYXVuY2hlZCkge1xuICAgICAgICBrLnogKz0gay5zcGVlZCAqIGR0O1xuICAgICAgICBrLnNwaW5BbmdsZSArPSBkdCAqIDE1LjA7XG4gICAgICAgIGsucGl2b3QucG9zaXRpb24uc2V0KGsueCwgMCwgay56KTtcbiAgICAgICAgLy8gVHVtYmxpbmcvc3Bpbm5pbmcgYmxhZGUgcm90YXRpb24gYWNyb3NzIHRoZSBjb3VudGVyXG4gICAgICAgIGsuYmxhZGVHcm91cC5yb3RhdGlvbi5zZXQoay5zcGluQW5nbGUsIDAuMjIsIE1hdGguc2luKGsuc3BpbkFuZ2xlICogMC41KSAqIDAuMTgpO1xuICAgICAgICBrLmJsYWRlR3JvdXAucG9zaXRpb24ueSA9IDAuMzQgKyBNYXRoLmFicyhNYXRoLnNpbihrLnNwaW5BbmdsZSkpICogMC4xMjtcblxuICAgICAgICAvLyBQdWxzaW5nIGRhbmdlciBsYW5lIHN0cmlwIGFoZWFkIG9mIHRoZSBibGFkZVxuICAgICAgICBjb25zdCBwdWxzZSA9IDAuMjQgKyBNYXRoLnNpbih0aW1lICogMjQpICogMC4xMjtcbiAgICAgICAgay53YXJuaW5nTWF0Lm9wYWNpdHkgPSBkeiA+IC0xLjAgPyBwdWxzZSA6IE1hdGgubWF4KDAsIGsud2FybmluZ01hdC5vcGFjaXR5IC0gZHQgKiAyKTtcblxuICAgICAgICBpZiAoZHogPiAtMC41ICYmIGR6IDwgMTMuMCkge1xuICAgICAgICAgIGNvbnN0IGxhbmVQcm94ID0gVEhSRUUuTWF0aFV0aWxzLmNsYW1wKDEuMiAtIE1hdGguYWJzKHBsYXllclggLSBrLngpICogMC41NSwgMCwgMSk7XG4gICAgICAgICAgY29uc3QgZGlzdFByb3ggPSBUSFJFRS5NYXRoVXRpbHMuY2xhbXAoMSAtIGR6IC8gMTMuMCwgMCwgMSk7XG4gICAgICAgICAgb3V0LmhhemFyZERhbmdlciA9IE1hdGgubWF4KG91dC5oYXphcmREYW5nZXIsIGxhbmVQcm94ICogZGlzdFByb3ggKiAwLjkyKTtcbiAgICAgICAgICBpZiAobGFuZVByb3ggPiAwLjM1ICYmIGR6IDwgMTEuMCkgb3V0LmtuaWZlQXBwcm9hY2hpbmcgPSB0cnVlO1xuICAgICAgICB9XG5cbiAgICAgICAgaWYgKGNoZWNrQ29sbGlzaW9ucykge1xuICAgICAgICAgIGNvbnN0IGFic0R6ID0gTWF0aC5hYnMocGxheWVyWiAtIGsueik7XG4gICAgICAgICAgY29uc3QgYWJzRHggPSBNYXRoLmFicyhwbGF5ZXJYIC0gay54KTtcbiAgICAgICAgICBpZiAoYWJzRHogPCAwLjQ2ICYmIGFic0R4IDwgMC42MiAmJiBwbGF5ZXJZIDwgMC42OCkge1xuICAgICAgICAgICAgaWYgKGlzSW52aW5jaWJsZSkge1xuICAgICAgICAgICAgICBpZiAoIWsuc2NvcmVkKSB7XG4gICAgICAgICAgICAgICAgay5zY29yZWQgPSB0cnVlO1xuICAgICAgICAgICAgICAgIGNhbGxiYWNrcy5vbktuaWZlRG9kZ2UodHJ1ZSk7XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgIGNhbGxiYWNrcy5vbktuaWZlSGl0KCk7XG4gICAgICAgICAgICAgIG91dC5oYXphcmREYW5nZXIgPSAxO1xuICAgICAgICAgICAgICBvdXQua25pZmVBcHByb2FjaGluZyA9IHRydWU7XG4gICAgICAgICAgICAgIHJldHVybiBvdXQ7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfSBlbHNlIGlmICghay5zY29yZWQgJiYgay56ID4gcGxheWVyWiArIDAuNTUgJiYgYWJzRHggPCAxLjM4KSB7XG4gICAgICAgICAgICBrLnNjb3JlZCA9IHRydWU7XG4gICAgICAgICAgICBjYWxsYmFja3Mub25LbmlmZURvZGdlKGZhbHNlKTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cblxuICAgICAgICBpZiAoay56ID4gcGxheWVyWiArIDEyLjApIHtcbiAgICAgICAgICBrLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICAgIGsucGl2b3QudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICB9XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBrLmJsYWRlR3JvdXAucm90YXRpb24uc2V0KDAsIE1hdGguc2luKHRpbWUgKiA0KSAqIDAuMTIsIDApO1xuICAgICAgICBrLndhcm5pbmdNYXQub3BhY2l0eSA9IDA7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gMi4gVXBkYXRlIEhvdCBTdGVhbSBWZW50c1xuICAgIGZvciAoY29uc3QgdiBvZiB0aGlzLnN0ZWFtVmVudHMpIHtcbiAgICAgIGlmICghdi5hY3RpdmUpIGNvbnRpbnVlO1xuXG4gICAgICAvLyBTa2lwIGFuaW1hdGluZyB2ZW50cyBiZWhpbmQgdGhlIG9wYXF1ZSBiYWNrIHdhbGwgb3IgZmFyIGJlaGluZCBjYW1lcmFcbiAgICAgIGlmIChNYXRoLmFicyhwbGF5ZXJaIC0gdi56KSA+IDM2KSB7XG4gICAgICAgIGlmICh2LnN0YXRlICE9PSAnaWRsZScpIHtcbiAgICAgICAgICB2LnN0YXRlID0gJ2lkbGUnO1xuICAgICAgICAgIGZvciAoY29uc3QgcCBvZiB2LnB1ZmZzKSBwLm1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICB9XG4gICAgICAgIGNvbnRpbnVlO1xuICAgICAgfVxuXG4gICAgICBjb25zdCBwaGFzZSA9ICgodGltZSArIHYucGhhc2VPZmZzZXQpICUgdi5jeWNsZUR1cmF0aW9uKSAvIHYuY3ljbGVEdXJhdGlvbjtcbiAgICAgIC8vIDAuMDAuLjAuNDQgaWRsZSB8IDAuNDQuLjAuNzAgd2FybmluZyB8IDAuNzAuLjEuMDAgZXJ1cHRpbmdcbiAgICAgIGNvbnN0IHByZXZTdGF0ZSA9IHYuc3RhdGU7XG4gICAgICBpZiAocGhhc2UgPCAwLjQ0KSB7XG4gICAgICAgIHYuc3RhdGUgPSAnaWRsZSc7XG4gICAgICAgIHYuZXJ1cHRTb3VuZFBsYXllZCA9IGZhbHNlO1xuICAgICAgfSBlbHNlIGlmIChwaGFzZSA8IDAuNzApIHtcbiAgICAgICAgdi5zdGF0ZSA9ICd3YXJuaW5nJztcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHYuc3RhdGUgPSAnZXJ1cHRpbmcnO1xuICAgICAgfVxuXG4gICAgICBjb25zdCBkaXN0ID0gTWF0aC5oeXBvdChwbGF5ZXJYIC0gdi54LCBwbGF5ZXJaIC0gdi56KTtcblxuICAgICAgaWYgKHYuc3RhdGUgPT09ICdlcnVwdGluZycgJiYgcHJldlN0YXRlICE9PSAnZXJ1cHRpbmcnICYmICF2LmVydXB0U291bmRQbGF5ZWQpIHtcbiAgICAgICAgdi5lcnVwdFNvdW5kUGxheWVkID0gdHJ1ZTtcbiAgICAgICAgaWYgKGNoZWNrQ29sbGlzaW9ucyAmJiBkaXN0IDwgMTMuNSkge1xuICAgICAgICAgIGNhbGxiYWNrcy5vblN0ZWFtRXJ1cHQoKTtcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICAvLyBWaXN1YWwgYW5pbWF0aW9uIHBlciBwaGFzZVxuICAgICAgaWYgKHYuc3RhdGUgPT09ICdpZGxlJykge1xuICAgICAgICB2Lmdsb3dNYXQub3BhY2l0eSA9IDAuMDY7XG4gICAgICAgIGlmIChwcmV2U3RhdGUgIT09ICdpZGxlJykge1xuICAgICAgICAgIGZvciAoY29uc3QgcCBvZiB2LnB1ZmZzKSBwLm1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICB9XG4gICAgICB9IGVsc2UgaWYgKHYuc3RhdGUgPT09ICd3YXJuaW5nJykge1xuICAgICAgICBjb25zdCB3dCA9IChwaGFzZSAtIDAuNDQpIC8gMC4yNjtcbiAgICAgICAgdi5nbG93TWF0LmNvbG9yLnNldEhleCgweGZmNzQyNik7XG4gICAgICAgIHYuZ2xvd01hdC5vcGFjaXR5ID0gMC4zNSArIE1hdGguc2luKHRpbWUgKiAyNikgKiAwLjIyICsgd3QgKiAwLjI1O1xuICAgICAgICB2Lmdsb3dSaW5nLnNjYWxlLnNldFNjYWxhcigwLjkyICsgTWF0aC5zaW4odGltZSAqIDI2KSAqIDAuMDgpO1xuICAgICAgICBmb3IgKGxldCBpID0gMDsgaSA8IHYucHVmZnMubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgICBjb25zdCBwID0gdi5wdWZmc1tpXTtcbiAgICAgICAgICBpZiAoaSA8IDIpIHtcbiAgICAgICAgICAgIHAubWVzaC52aXNpYmxlID0gdHJ1ZTtcbiAgICAgICAgICAgIGNvbnN0IGN5YyA9ICh0aW1lICogMi4yICsgcC5zZWVkKSAlIDE7XG4gICAgICAgICAgICBwLm1lc2gucG9zaXRpb24uc2V0KFxuICAgICAgICAgICAgICBNYXRoLnNpbih0aW1lICogNiArIHAuc2VlZCkgKiAwLjE2LFxuICAgICAgICAgICAgICAwLjE1ICsgY3ljICogMC41NSxcbiAgICAgICAgICAgICAgTWF0aC5jb3ModGltZSAqIDUgKyBwLnNlZWQpICogMC4xNixcbiAgICAgICAgICAgICk7XG4gICAgICAgICAgICBwLm1lc2guc2NhbGUuc2V0U2NhbGFyKDAuMjggKyBjeWMgKiAwLjM1KTtcbiAgICAgICAgICAgIHAubWF0Lm9wYWNpdHkgPSAoMSAtIGN5YykgKiAwLjQ1O1xuICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICBwLm1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgICBpZiAoZGlzdCA8IDQuNSkge1xuICAgICAgICAgIG91dC5oYXphcmREYW5nZXIgPSBNYXRoLm1heChvdXQuaGF6YXJkRGFuZ2VyLCAoMSAtIGRpc3QgLyA0LjUpICogMC41NSk7XG4gICAgICAgIH1cbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIC8vIEVydXB0aW5nIGhvdCBwcmVzc3VyaXplZCBzdGVhbSBjb2x1bW4hXG4gICAgICAgIHYuZ2xvd01hdC5jb2xvci5zZXRIZXgoMHhmZjM4MTQpO1xuICAgICAgICB2Lmdsb3dNYXQub3BhY2l0eSA9IDAuODU7XG4gICAgICAgIHYuZ2xvd1Jpbmcuc2NhbGUuc2V0U2NhbGFyKDEuMDggKyBNYXRoLnNpbih0aW1lICogMzIpICogMC4xKTtcbiAgICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCB2LnB1ZmZzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgICAgY29uc3QgcCA9IHYucHVmZnNbaV07XG4gICAgICAgICAgcC5tZXNoLnZpc2libGUgPSB0cnVlO1xuICAgICAgICAgIGNvbnN0IGN5YyA9ICh0aW1lICogMy40ICsgcC5zZWVkICogMC40KSAlIDE7XG4gICAgICAgICAgcC5tZXNoLnBvc2l0aW9uLnNldChcbiAgICAgICAgICAgIE1hdGguc2luKHRpbWUgKiA5ICsgcC5zZWVkKSAqICgwLjE0ICsgY3ljICogMC4yOCksXG4gICAgICAgICAgICAwLjIyICsgY3ljICogMi4zNSxcbiAgICAgICAgICAgIE1hdGguY29zKHRpbWUgKiA4ICsgcC5zZWVkKSAqICgwLjE0ICsgY3ljICogMC4yOCksXG4gICAgICAgICAgKTtcbiAgICAgICAgICBjb25zdCBzYyA9IDAuNTIgKyBjeWMgKiAwLjk1O1xuICAgICAgICAgIHAubWVzaC5zY2FsZS5zZXRTY2FsYXIoc2MpO1xuICAgICAgICAgIHAubWF0Lm9wYWNpdHkgPSBNYXRoLnNpbihjeWMgKiBNYXRoLlBJKSAqIDAuODI7XG4gICAgICAgIH1cblxuICAgICAgICBpZiAoZGlzdCA8IDUuMCkge1xuICAgICAgICAgIG91dC5oYXphcmREYW5nZXIgPSBNYXRoLm1heChvdXQuaGF6YXJkRGFuZ2VyLCAoMSAtIGRpc3QgLyA1LjApICogMC44OCk7XG4gICAgICAgIH1cblxuICAgICAgICBpZiAoY2hlY2tDb2xsaXNpb25zKSB7XG4gICAgICAgICAgaWYgKGRpc3QgPCAwLjU2ICYmIHBsYXllclkgPCAyLjEpIHtcbiAgICAgICAgICAgIGlmIChpc0ludmluY2libGUpIHtcbiAgICAgICAgICAgICAgaWYgKCF2LnNjb3JlZCkge1xuICAgICAgICAgICAgICAgIHYuc2NvcmVkID0gdHJ1ZTtcbiAgICAgICAgICAgICAgICBjYWxsYmFja3Mub25TdGVhbURvZGdlKHRydWUpO1xuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICBjYWxsYmFja3Mub25TdGVhbUhpdCgpO1xuICAgICAgICAgICAgICBvdXQuaGF6YXJkRGFuZ2VyID0gMTtcbiAgICAgICAgICAgICAgcmV0dXJuIG91dDtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9IGVsc2UgaWYgKCF2LnNjb3JlZCAmJiBkaXN0IDwgMS40OCAmJiBwbGF5ZXJaIDwgdi56IC0gMC4xNSkge1xuICAgICAgICAgICAgdi5zY29yZWQgPSB0cnVlO1xuICAgICAgICAgICAgY2FsbGJhY2tzLm9uU3RlYW1Eb2RnZShmYWxzZSk7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gMy4gVXBkYXRlIFN0b3ZlIEZpcmUgQnVyc3QgQnVybmVycyAoXHUzMEIzXHUzMEYzXHUzMEVEXHUzMDRCXHUzMDg5XHU5OERCXHUzMDczXHU1MUZBXHUzMDhCXHU3MDhFKVxuICAgIGZvciAoY29uc3QgZiBvZiB0aGlzLnN0b3ZlQnVybmVycykge1xuICAgICAgaWYgKCFmLmFjdGl2ZSkgY29udGludWU7XG5cbiAgICAgIC8vIFNraXAgYW5pbWF0aW5nIGJ1cm5lcnMgYmVoaW5kIHRoZSBvcGFxdWUgYmFjayB3YWxsIG9yIGZhciBiZWhpbmQgY2FtZXJhXG4gICAgICBjb25zdCBkeiA9IHBsYXllclogLSBmLno7XG4gICAgICBpZiAoTWF0aC5hYnMoZHopID4gMzYpIHtcbiAgICAgICAgaWYgKGYuc3RhdGUgIT09ICdpZGxlJykge1xuICAgICAgICAgIGYuc3RhdGUgPSAnaWRsZSc7XG4gICAgICAgICAgZi5zaGltbWVyUmluZy52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgICAgZi5jb3JlQ29uZS52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgICAgZm9yIChjb25zdCBmbCBvZiBmLmZsYW1lcykgZmwubWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgICAgZm9yIChjb25zdCBlbSBvZiBmLmVtYmVycykgZW0ubWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgIH1cbiAgICAgICAgY29udGludWU7XG4gICAgICB9XG5cbiAgICAgIGNvbnN0IHBoYXNlID0gKCh0aW1lICsgZi5waGFzZU9mZnNldCkgJSBmLmN5Y2xlRHVyYXRpb24pIC8gZi5jeWNsZUR1cmF0aW9uO1xuICAgICAgLy8gMC4wMC4uMC40MiBpZGxlIChwaWxvdCBnbG93KSB8IDAuNDIuLjAuNzIgd2FybmluZyAoZ2xvd2luZyBjb2lscyArIHBpbG90IHNwYXJrcyArIGhlYXQgc2hpbW1lcikgfCAwLjcyLi4xLjAwIGVydXB0aW5nXG4gICAgICBjb25zdCBwcmV2U3RhdGUgPSBmLnN0YXRlO1xuICAgICAgaWYgKHBoYXNlIDwgMC40Mikge1xuICAgICAgICBmLnN0YXRlID0gJ2lkbGUnO1xuICAgICAgICBmLmVydXB0U291bmRQbGF5ZWQgPSBmYWxzZTtcbiAgICAgIH0gZWxzZSBpZiAocGhhc2UgPCAwLjcyKSB7XG4gICAgICAgIGYuc3RhdGUgPSAnd2FybmluZyc7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBmLnN0YXRlID0gJ2VydXB0aW5nJztcbiAgICAgIH1cblxuICAgICAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QocGxheWVyWCAtIGYueCwgZHopO1xuXG4gICAgICBpZiAoZi5zdGF0ZSA9PT0gJ2VydXB0aW5nJyAmJiBwcmV2U3RhdGUgIT09ICdlcnVwdGluZycgJiYgIWYuZXJ1cHRTb3VuZFBsYXllZCkge1xuICAgICAgICBmLmVydXB0U291bmRQbGF5ZWQgPSB0cnVlO1xuICAgICAgICBpZiAoY2hlY2tDb2xsaXNpb25zICYmIGRpc3QgPCAxNi4wKSB7XG4gICAgICAgICAgY2FsbGJhY2tzLm9uRmlyZUVydXB0KCk7XG4gICAgICAgIH1cbiAgICAgIH1cblxuICAgICAgaWYgKGYuc3RhdGUgPT09ICdpZGxlJykge1xuICAgICAgICAvLyBTdWJ0bGUgYmx1ZS1vcmFuZ2UgcGlsb3QgaW5kaWNhdG9yIHNvIHRoZSBwbGF5ZXIgc3BvdHMgdGhlIGdhcyByaW5nIGVhcmx5XG4gICAgICAgIGYuY29pbE1hdC5lbWlzc2l2ZS5zZXRIZXgoMHgyODg4ZmYpO1xuICAgICAgICBmLmNvaWxNYXQuZW1pc3NpdmVJbnRlbnNpdHkgPSAwLjI4ICsgTWF0aC5zaW4odGltZSAqIDkgKyBmLnBoYXNlT2Zmc2V0KSAqIDAuMDg7XG4gICAgICAgIGYuZ2xvd01hdC5jb2xvci5zZXRIZXgoMHgyYjljZmYpO1xuICAgICAgICBmLmdsb3dNYXQub3BhY2l0eSA9IDAuMTI7XG4gICAgICAgIGYuZ2xvd1Jpbmcuc2NhbGUuc2V0U2NhbGFyKDAuODgpO1xuICAgICAgICBpZiAocHJldlN0YXRlICE9PSAnaWRsZScpIHtcbiAgICAgICAgICBmLnNoaW1tZXJSaW5nLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgICBmLmNvcmVDb25lLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgICBmb3IgKGNvbnN0IGZsIG9mIGYuZmxhbWVzKSBmbC5tZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgICBmb3IgKGNvbnN0IGVtIG9mIGYuZW1iZXJzKSBlbS5tZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgfVxuICAgICAgfSBlbHNlIGlmIChmLnN0YXRlID09PSAnd2FybmluZycpIHtcbiAgICAgICAgLy8gVW5taXN0YWthYmxlIHRlbGVncmFwaDogZ2xvd2luZyByZWQtb3JhbmdlIGNvaWxzLCByaXNpbmcgaGVhdCBzaGltbWVyIHJpbmcsICYgZGFuY2luZyBwaWxvdCBzcGFya3MhXG4gICAgICAgIGNvbnN0IHd0ID0gKHBoYXNlIC0gMC40MikgLyAwLjMwO1xuICAgICAgICBjb25zdCBwdWxzZSA9IDAuNSArIDAuNSAqIE1hdGguc2luKHRpbWUgKiAoMTggKyB3dCAqIDIyKSk7XG4gICAgICAgIGYuY29pbE1hdC5lbWlzc2l2ZS5zZXRIZXgoMHhmZjNlMDYpO1xuICAgICAgICBmLmNvaWxNYXQuZW1pc3NpdmVJbnRlbnNpdHkgPSAwLjkgKyB3dCAqIDIuMiArIHB1bHNlICogMC44NTtcblxuICAgICAgICBmLmdsb3dNYXQuY29sb3Iuc2V0SGV4KDB4ZmY2MjE0KTtcbiAgICAgICAgZi5nbG93TWF0Lm9wYWNpdHkgPSAwLjM0ICsgd3QgKiAwLjQyICsgcHVsc2UgKiAwLjIyO1xuICAgICAgICBmLmdsb3dSaW5nLnNjYWxlLnNldFNjYWxhcigwLjkyICsgcHVsc2UgKiAwLjE0KTtcblxuICAgICAgICAvLyBSaXNpbmcgaGVhdCBzaGltbWVyIHJpbmdcbiAgICAgICAgY29uc3Qgc2hpbUN5YyA9ICh0aW1lICogMi42ICsgZi5waGFzZU9mZnNldCkgJSAxO1xuICAgICAgICBmLnNoaW1tZXJSaW5nLnZpc2libGUgPSB0cnVlO1xuICAgICAgICBmLnNoaW1tZXJSaW5nLnBvc2l0aW9uLnkgPSAwLjEwICsgc2hpbUN5YyAqIDEuMTU7XG4gICAgICAgIGYuc2hpbW1lclJpbmcuc2NhbGUuc2V0U2NhbGFyKDAuNzggKyBzaGltQ3ljICogMC40OCk7XG4gICAgICAgIGYuc2hpbW1lck1hdC5vcGFjaXR5ID0gTWF0aC5zaW4oc2hpbUN5YyAqIE1hdGguUEkpICogKDAuMzUgKyB3dCAqIDAuNDIpO1xuXG4gICAgICAgIGYuY29yZUNvbmUudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICBmb3IgKGNvbnN0IGZsIG9mIGYuZmxhbWVzKSBmbC5tZXNoLnZpc2libGUgPSBmYWxzZTtcblxuICAgICAgICAvLyBGbGlja2VyaW5nIHBpbG90IHNwYXJrcyBob3BwaW5nIGFyb3VuZCB0aGUgYnVybmVyIGNvaWxzXG4gICAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgZi5lbWJlcnMubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgICBjb25zdCBlbSA9IGYuZW1iZXJzW2ldO1xuICAgICAgICAgIGlmIChpIDwgMykge1xuICAgICAgICAgICAgZW0ubWVzaC52aXNpYmxlID0gdHJ1ZTtcbiAgICAgICAgICAgIGNvbnN0IGN5YyA9ICh0aW1lICogMy44ICsgZW0uc2VlZCkgJSAxO1xuICAgICAgICAgICAgY29uc3QgYW5nID0gdGltZSAqIDQuNSArIGVtLnNlZWQgKiAzLjE7XG4gICAgICAgICAgICBlbS5tZXNoLnBvc2l0aW9uLnNldChcbiAgICAgICAgICAgICAgTWF0aC5jb3MoYW5nKSAqIChlbS5yYWRpdXMgKiAoMC44ICsgY3ljICogMC41KSksXG4gICAgICAgICAgICAgIDAuMDkgKyBjeWMgKiAoMC40MiArIHd0ICogMC40NSksXG4gICAgICAgICAgICAgIE1hdGguc2luKGFuZykgKiAoZW0ucmFkaXVzICogKDAuOCArIGN5YyAqIDAuNSkpLFxuICAgICAgICAgICAgKTtcbiAgICAgICAgICAgIGVtLm1lc2guc2NhbGUuc2V0U2NhbGFyKDAuNTUgKyAoMSAtIGN5YykgKiAwLjU1KTtcbiAgICAgICAgICAgIGVtLm1hdC5vcGFjaXR5ID0gKDEgLSBjeWMpICogKDAuNTUgKyB3dCAqIDAuNCk7XG4gICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIGVtLm1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuXG4gICAgICAgIGlmIChkaXN0IDwgNS41KSB7XG4gICAgICAgICAgb3V0LmhhemFyZERhbmdlciA9IE1hdGgubWF4KG91dC5oYXphcmREYW5nZXIsICgxIC0gZGlzdCAvIDUuNSkgKiAwLjYyKTtcbiAgICAgICAgfVxuICAgICAgICBpZiAoZHogPiAtMC40ICYmIGR6IDwgOS41ICYmIE1hdGguYWJzKHBsYXllclggLSBmLngpIDwgMS4xICYmIHd0ID4gMC40NSkge1xuICAgICAgICAgIG91dC5maXJlQXBwcm9hY2hpbmcgPSB0cnVlO1xuICAgICAgICB9XG4gICAgICB9IGVsc2Uge1xuICAgICAgICAvLyBFcnVwdGluZyB0YWxsIDNEIGZsYW1lIGpldCArIGJsYXppbmcgY29pbHMgKyBzd2lybGluZyBlbWJlcnMhXG4gICAgICAgIGNvbnN0IGV0ID0gKHBoYXNlIC0gMC43MikgLyAwLjI4O1xuICAgICAgICBjb25zdCBidXJzdEVudiA9IGV0IDwgMC4xNCA/IGV0IC8gMC4xNCA6IGV0ID4gMC44NCA/ICgxIC0gZXQpIC8gMC4xNiA6IDEuMDtcbiAgICAgICAgY29uc3QgZmxpY2tlciA9IDAuODggKyBNYXRoLnNpbih0aW1lICogMzggKyBmLnBoYXNlT2Zmc2V0KSAqIDAuMTQ7XG5cbiAgICAgICAgZi5jb2lsTWF0LmVtaXNzaXZlLnNldEhleCgweGZmYWEyNCk7XG4gICAgICAgIGYuY29pbE1hdC5lbWlzc2l2ZUludGVuc2l0eSA9IDMuMiAqIGJ1cnN0RW52O1xuXG4gICAgICAgIGYuZ2xvd01hdC5jb2xvci5zZXRIZXgoMHhmZjM4MDgpO1xuICAgICAgICBmLmdsb3dNYXQub3BhY2l0eSA9IDAuODggKiBidXJzdEVudjtcbiAgICAgICAgZi5nbG93UmluZy5zY2FsZS5zZXRTY2FsYXIoMS4wNiArIE1hdGguc2luKHRpbWUgKiAzNikgKiAwLjEyKTtcblxuICAgICAgICBmLnNoaW1tZXJSaW5nLnZpc2libGUgPSBmYWxzZTtcblxuICAgICAgICAvLyBCbGF6aW5nIGlubmVyIGpldCBjb3JlIGNvbmVcbiAgICAgICAgZi5jb3JlQ29uZS52aXNpYmxlID0gdHJ1ZTtcbiAgICAgICAgZi5jb3JlQ29uZS5zY2FsZS5zZXQoXG4gICAgICAgICAgMC45MiArIE1hdGguc2luKHRpbWUgKiA0MikgKiAwLjE0LFxuICAgICAgICAgIE1hdGgubWF4KDAuMTUsIGJ1cnN0RW52ICogZmxpY2tlciAqIDEuMTgpLFxuICAgICAgICAgIDAuOTIgKyBNYXRoLmNvcyh0aW1lICogMzkpICogMC4xNCxcbiAgICAgICAgKTtcbiAgICAgICAgZi5jb3JlQ29uZS5wb3NpdGlvbi55ID0gMC43MiAqIGJ1cnN0RW52ICogZmxpY2tlcjtcbiAgICAgICAgZi5jb3JlTWF0Lm9wYWNpdHkgPSAwLjc4ICogYnVyc3RFbnY7XG5cbiAgICAgICAgLy8gNCB2b2x1bWV0cmljIGNyb3NzZWQgZmxhbWUgdG9uZ3VlcyByb2FyaW5nIHVwd2FyZFxuICAgICAgICBmb3IgKGxldCBpID0gMDsgaSA8IGYuZmxhbWVzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgICAgY29uc3QgZmwgPSBmLmZsYW1lc1tpXTtcbiAgICAgICAgICBmbC5tZXNoLnZpc2libGUgPSB0cnVlO1xuICAgICAgICAgIGNvbnN0IGhTY2FsZSA9IE1hdGgubWF4KDAuMTgsIGJ1cnN0RW52ICogKDAuOTIgKyBNYXRoLnNpbih0aW1lICogMjggKyBmbC5zZWVkKSAqIDAuMTgpKTtcbiAgICAgICAgICBjb25zdCB3U2NhbGUgPSAwLjg0ICsgTWF0aC5jb3ModGltZSAqIDI0ICsgZmwuc2VlZCkgKiAwLjE2O1xuICAgICAgICAgIGZsLm1lc2guc2NhbGUuc2V0KHdTY2FsZSwgaFNjYWxlLCAxKTtcbiAgICAgICAgICBmbC5tZXNoLnBvc2l0aW9uLnNldChcbiAgICAgICAgICAgIE1hdGguc2luKHRpbWUgKiAxNiArIGZsLnNlZWQpICogMC4wOCxcbiAgICAgICAgICAgIDEuMTIgKiBoU2NhbGUsXG4gICAgICAgICAgICBNYXRoLmNvcyh0aW1lICogMTQgKyBmbC5zZWVkKSAqIDAuMDgsXG4gICAgICAgICAgKTtcbiAgICAgICAgICBmbC5tZXNoLnJvdGF0aW9uLnkgPSBmbC5iYXNlQW5nbGUgKyBNYXRoLnNpbih0aW1lICogNiArIGZsLnNlZWQpICogMC4xODtcbiAgICAgICAgICBmbC5tYXQub3BhY2l0eSA9IDAuODIgKiBidXJzdEVudjtcbiAgICAgICAgfVxuXG4gICAgICAgIC8vIDUgZ2xvd2luZyBlbWJlcnMgc2hvb3RpbmcgdXB3YXJkICYgc3dpcmxpbmcgb3V0IG9mIHRoZSBmaXJlIGpldFxuICAgICAgICBmb3IgKGxldCBpID0gMDsgaSA8IGYuZW1iZXJzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgICAgY29uc3QgZW0gPSBmLmVtYmVyc1tpXTtcbiAgICAgICAgICBlbS5tZXNoLnZpc2libGUgPSB0cnVlO1xuICAgICAgICAgIGNvbnN0IGN5YyA9ICh0aW1lICogMi44ICsgZW0uc2VlZCAqIDAuMzcpICUgMTtcbiAgICAgICAgICBjb25zdCBhbmcgPSB0aW1lICogNi41ICsgZW0uc2VlZCAqIDQuMiArIGN5YyAqIDMuMDtcbiAgICAgICAgICBjb25zdCByYWQgPSBlbS5yYWRpdXMgKiAoMC41NSArIGN5YyAqIDEuNDUpO1xuICAgICAgICAgIGVtLm1lc2gucG9zaXRpb24uc2V0KFxuICAgICAgICAgICAgTWF0aC5jb3MoYW5nKSAqIHJhZCxcbiAgICAgICAgICAgIDAuMTggKyBjeWMgKiAyLjU1ICogYnVyc3RFbnYsXG4gICAgICAgICAgICBNYXRoLnNpbihhbmcpICogcmFkLFxuICAgICAgICAgICk7XG4gICAgICAgICAgZW0ubWVzaC5yb3RhdGlvbi5zZXQodGltZSAqIDggKyBlbS5zZWVkLCB0aW1lICogNiwgZW0uc2VlZCk7XG4gICAgICAgICAgZW0ubWVzaC5zY2FsZS5zZXRTY2FsYXIoKDEuMTUgLSBjeWMgKiAwLjc1KSAqIGJ1cnN0RW52KTtcbiAgICAgICAgICBlbS5tYXQub3BhY2l0eSA9IE1hdGguc2luKGN5YyAqIE1hdGguUEkpICogMC45NSAqIGJ1cnN0RW52O1xuICAgICAgICB9XG5cbiAgICAgICAgaWYgKGRpc3QgPCA2LjApIHtcbiAgICAgICAgICBvdXQuaGF6YXJkRGFuZ2VyID0gTWF0aC5tYXgob3V0LmhhemFyZERhbmdlciwgKDEgLSBkaXN0IC8gNi4wKSAqIDAuOTIpO1xuICAgICAgICB9XG4gICAgICAgIGlmIChkeiA+IC0wLjQgJiYgZHogPCAxMS4wICYmIE1hdGguYWJzKHBsYXllclggLSBmLngpIDwgMS4xNSkge1xuICAgICAgICAgIG91dC5maXJlQXBwcm9hY2hpbmcgPSB0cnVlO1xuICAgICAgICB9XG5cbiAgICAgICAgaWYgKGNoZWNrQ29sbGlzaW9ucyAmJiBidXJzdEVudiA+IDAuMzUpIHtcbiAgICAgICAgICBpZiAoZGlzdCA8IDAuNjAgJiYgcGxheWVyWSA8IDIuMjUpIHtcbiAgICAgICAgICAgIGlmIChpc0ludmluY2libGUpIHtcbiAgICAgICAgICAgICAgaWYgKCFmLnNjb3JlZCkge1xuICAgICAgICAgICAgICAgIGYuc2NvcmVkID0gdHJ1ZTtcbiAgICAgICAgICAgICAgICBjYWxsYmFja3Mub25GaXJlRG9kZ2UodHJ1ZSk7XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgIGNhbGxiYWNrcy5vbkZpcmVIaXQoKTtcbiAgICAgICAgICAgICAgb3V0LmhhemFyZERhbmdlciA9IDE7XG4gICAgICAgICAgICAgIG91dC5maXJlQXBwcm9hY2hpbmcgPSB0cnVlO1xuICAgICAgICAgICAgICByZXR1cm4gb3V0O1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH0gZWxzZSBpZiAoIWYuc2NvcmVkICYmIGRpc3QgPCAxLjU1ICYmIHBsYXllclogPCBmLnogLSAwLjE1KSB7XG4gICAgICAgICAgICBmLnNjb3JlZCA9IHRydWU7XG4gICAgICAgICAgICBjYWxsYmFja3Mub25GaXJlRG9kZ2UoZmFsc2UpO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIC8vIDQuIFVwZGF0ZSBSb2xsaW5nIC8gRmFsbGluZyBDYXN0LUlyb24gRnJ5aW5nIFBhbnMgKFx1OEVFMlx1MzA0Q1x1MzA4QVx1ODQzRFx1MzA2MVx1MzA4Qlx1MzBENVx1MzBFOVx1MzBBNFx1MzBEMVx1MzBGMylcbiAgICBmb3IgKGNvbnN0IHAgb2YgdGhpcy5mYWxsaW5nUGFucykge1xuICAgICAgaWYgKCFwLmFjdGl2ZSkgY29udGludWU7XG5cbiAgICAgIGNvbnN0IGR6ID0gcGxheWVyWiAtIHAuejsgLy8gcG9zaXRpdmUgd2hlbiBwYW4gaXMgYWhlYWQgb2YgcGxheWVyXG4gICAgICBpZiAocC5zdGF0ZSA9PT0gJ2lkbGUnICYmIGR6ID4gMCAmJiBkeiA8IDI1LjApIHtcbiAgICAgICAgcC5zdGF0ZSA9ICd0ZWxlZ3JhcGgnO1xuICAgICAgICBwLnN0YXRlVGltZXIgPSAwO1xuICAgICAgICBwLnNoYWRvd0dyb3VwLnZpc2libGUgPSB0cnVlO1xuICAgICAgICBwLnNoYWRvd0dyb3VwLnBvc2l0aW9uLnNldChwLnRhcmdldFgsIDAsIHAueik7XG4gICAgICAgIGlmIChjaGVja0NvbGxpc2lvbnMpIGNhbGxiYWNrcy5vblBhbldhcm4oKTtcbiAgICAgIH1cblxuICAgICAgaWYgKHAuc3RhdGUgPT09ICdpZGxlJykge1xuICAgICAgICBwLnBhblNwaW5Hcm91cC5yb3RhdGlvbi5zZXQoMC4yNSwgcC5zaWRlID4gMCA/IE1hdGguUEkgOiAwLCBwLnNpZGUgKiAoMC4zNSArIE1hdGguc2luKHRpbWUgKiA0KSAqIDAuMDQpKTtcbiAgICAgICAgY29udGludWU7XG4gICAgICB9XG5cbiAgICAgIHAuc3RhdGVUaW1lciArPSBkdDtcblxuICAgICAgaWYgKHAuc3RhdGUgPT09ICd0ZWxlZ3JhcGgnKSB7XG4gICAgICAgIGNvbnN0IGR1ciA9IDAuNDI7XG4gICAgICAgIGNvbnN0IGt0ID0gTWF0aC5taW4oMSwgcC5zdGF0ZVRpbWVyIC8gZHVyKTtcbiAgICAgICAgLy8gUmF0dGxlIHByZWNhcmlvdXNseSBvbiB0aGUgc2lkZSBzaGVsZiBlZGdlIGJlZm9yZSB0dW1ibGluZyBkb3duXG4gICAgICAgIGNvbnN0IHJhdHRsZSA9IE1hdGguc2luKHRpbWUgKiA1NCkgKiAoMC4xNCArIGt0ICogMC4xNCk7XG4gICAgICAgIHAucm9vdC5wb3NpdGlvbi5zZXQocC5zdGFydFggLSBwLnNpZGUgKiBrdCAqIDAuMzUsIHAueSAtIGt0ICogMC4xMiwgcC56KTtcbiAgICAgICAgcC5wYW5TcGluR3JvdXAucm90YXRpb24uc2V0KDAuMzIgKyByYXR0bGUsIHAuc2lkZSA+IDAgPyBNYXRoLlBJIDogMCwgcC5zaWRlICogKDAuNDUgKyBrdCAqIDAuMzUpICsgcmF0dGxlKTtcblxuICAgICAgICAvLyBUZWxlZ3JhcGggc2hhZG93ICYgcHVsc2luZyBsYW5kaW5nIHJpbmcgb24gdGFyZ2V0IGxhbmVcbiAgICAgICAgY29uc3QgcHVsc2UgPSAwLjUgKyAwLjUgKiBNYXRoLnNpbih0aW1lICogMjgpO1xuICAgICAgICBwLnNoYWRvd0dyb3VwLnBvc2l0aW9uLnNldChwLnRhcmdldFgsIDAsIHAueik7XG4gICAgICAgIHAuc2hhZG93RGlzYy5zY2FsZS5zZXRTY2FsYXIoMS4zNSAtIGt0ICogMC4yNSk7XG4gICAgICAgIHAuc2hhZG93RGlzY01hdC5vcGFjaXR5ID0gMC4yMiArIGt0ICogMC4yNjtcbiAgICAgICAgcC50YXJnZXRSaW5nLnNjYWxlLnNldFNjYWxhcigwLjk1ICsgcHVsc2UgKiAwLjE2KTtcbiAgICAgICAgcC50YXJnZXRSaW5nTWF0Lm9wYWNpdHkgPSAwLjQyICsgcHVsc2UgKiAwLjQyO1xuICAgICAgICBwLndhcm5pbmdNYXQub3BhY2l0eSA9IDAuMTYgKyBwdWxzZSAqIDAuMTQ7XG5cbiAgICAgICAgaWYgKGR6ID4gLTAuNSAmJiBkeiA8IDE2LjApIHtcbiAgICAgICAgICBjb25zdCBsYW5lUHJveCA9IFRIUkVFLk1hdGhVdGlscy5jbGFtcCgxLjI1IC0gTWF0aC5hYnMocGxheWVyWCAtIHAudGFyZ2V0WCkgKiAwLjU1LCAwLCAxKTtcbiAgICAgICAgICBpZiAobGFuZVByb3ggPiAwLjM1KSBvdXQucGFuQXBwcm9hY2hpbmcgPSB0cnVlO1xuICAgICAgICAgIG91dC5oYXphcmREYW5nZXIgPSBNYXRoLm1heChvdXQuaGF6YXJkRGFuZ2VyLCBsYW5lUHJveCAqIDAuNTUpO1xuICAgICAgICB9XG5cbiAgICAgICAgaWYgKHAuc3RhdGVUaW1lciA+PSBkdXIpIHtcbiAgICAgICAgICBwLnN0YXRlID0gJ2ZhbGxpbmcnO1xuICAgICAgICAgIHAuc3RhdGVUaW1lciA9IDA7XG4gICAgICAgICAgY29uc3QgZmFsbER1ciA9IDAuNDg7XG4gICAgICAgICAgcC54ID0gcC5yb290LnBvc2l0aW9uLng7XG4gICAgICAgICAgcC55ID0gcC5yb290LnBvc2l0aW9uLnk7XG4gICAgICAgICAgcC52eCA9IChwLnRhcmdldFggLSBwLngpIC8gZmFsbER1cjtcbiAgICAgICAgICBwLnZ5ID0gMi40OyAvLyBzbGlnaHQgdXB3YXJkIGhvcCBvZmYgdGhlIHNoZWxmIGJlZm9yZSBncmF2aXR5IHB1bGxzIGl0IGRvd25cbiAgICAgICAgfVxuICAgICAgfSBlbHNlIGlmIChwLnN0YXRlID09PSAnZmFsbGluZycpIHtcbiAgICAgICAgcC52eSAtPSAyNi4wICogZHQ7XG4gICAgICAgIHAueCArPSBwLnZ4ICogZHQ7XG4gICAgICAgIHAueSArPSBwLnZ5ICogZHQ7XG4gICAgICAgIHAueiArPSBwLnNwZWVkICogMC4yNCAqIGR0O1xuICAgICAgICBwLnNwaW5BbmdsZSArPSBkdCAqIDExLjU7XG4gICAgICAgIHAudHVtYmxlUm9sbCArPSBkdCAqIDcuNSAqIHAuc2lkZTtcblxuICAgICAgICBwLnJvb3QucG9zaXRpb24uc2V0KHAueCwgTWF0aC5tYXgoMC40MiwgcC55KSwgcC56KTtcbiAgICAgICAgcC5wYW5TcGluR3JvdXAucm90YXRpb24uc2V0KHAuc3BpbkFuZ2xlLCBwLnNpZGUgPiAwID8gTWF0aC5QSSAqIDAuNSA6IC1NYXRoLlBJICogMC41LCBwLnR1bWJsZVJvbGwpO1xuXG4gICAgICAgIC8vIFNoYWRvdyB0cmFja3MgcGFuIFgvWiBhbmQgc2hhcnBlbnMgYXMgaXQgZHJvcHNcbiAgICAgICAgY29uc3QgaGVpZ2h0Tm9ybSA9IFRIUkVFLk1hdGhVdGlscy5jbGFtcCgocC55IC0gMC40MikgLyAyLjQsIDAsIDEpO1xuICAgICAgICBjb25zdCBwdWxzZSA9IDAuNSArIDAuNSAqIE1hdGguc2luKHRpbWUgKiAzMik7XG4gICAgICAgIHAuc2hhZG93R3JvdXAucG9zaXRpb24uc2V0KHAueCwgMCwgcC56KTtcbiAgICAgICAgcC5zaGFkb3dEaXNjLnNjYWxlLnNldFNjYWxhcigwLjk1ICsgaGVpZ2h0Tm9ybSAqIDAuNDIpO1xuICAgICAgICBwLnNoYWRvd0Rpc2NNYXQub3BhY2l0eSA9IDAuNjggLSBoZWlnaHROb3JtICogMC4zNjtcbiAgICAgICAgcC50YXJnZXRSaW5nLnNjYWxlLnNldFNjYWxhcigwLjg4ICsgaGVpZ2h0Tm9ybSAqIDAuMzIpO1xuICAgICAgICBwLnRhcmdldFJpbmdNYXQub3BhY2l0eSA9IDAuNTUgKyBwdWxzZSAqIDAuMzU7XG4gICAgICAgIHAud2FybmluZ01hdC5vcGFjaXR5ID0gMC4yNCArIHB1bHNlICogMC4xNDtcblxuICAgICAgICBpZiAoZHogPiAtMC41ICYmIGR6IDwgMTYuMCkge1xuICAgICAgICAgIGNvbnN0IGxhbmVQcm94ID0gVEhSRUUuTWF0aFV0aWxzLmNsYW1wKDEuMjUgLSBNYXRoLmFicyhwbGF5ZXJYIC0gcC54KSAqIDAuNTUsIDAsIDEpO1xuICAgICAgICAgIGlmIChsYW5lUHJveCA+IDAuMykgb3V0LnBhbkFwcHJvYWNoaW5nID0gdHJ1ZTtcbiAgICAgICAgICBvdXQuaGF6YXJkRGFuZ2VyID0gTWF0aC5tYXgob3V0LmhhemFyZERhbmdlciwgbGFuZVByb3ggKiAwLjc4KTtcbiAgICAgICAgfVxuXG4gICAgICAgIC8vIENoZWNrIG1pZC1haXIgY29sbGlzaW9uIGlmIHBhbiBpcyBhbHJlYWR5IGxvd1xuICAgICAgICBpZiAoY2hlY2tDb2xsaXNpb25zICYmIHAueSA8IDEuMTUpIHtcbiAgICAgICAgICBjb25zdCBhYnNEeiA9IE1hdGguYWJzKHBsYXllclogLSBwLnopO1xuICAgICAgICAgIGNvbnN0IGFic0R4ID0gTWF0aC5hYnMocGxheWVyWCAtIHAueCk7XG4gICAgICAgICAgaWYgKGFic0R6IDwgMC41NCAmJiBhYnNEeCA8IDAuNjQgJiYgTWF0aC5hYnMocGxheWVyWSAtIHAueSkgPCAwLjYyKSB7XG4gICAgICAgICAgICBpZiAoaXNJbnZpbmNpYmxlKSB7XG4gICAgICAgICAgICAgIGlmICghcC5zY29yZWQpIHtcbiAgICAgICAgICAgICAgICBwLnNjb3JlZCA9IHRydWU7XG4gICAgICAgICAgICAgICAgY2FsbGJhY2tzLm9uUGFuRG9kZ2UodHJ1ZSk7XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgIGNhbGxiYWNrcy5vblBhbkhpdCgpO1xuICAgICAgICAgICAgICBvdXQuaGF6YXJkRGFuZ2VyID0gMTtcbiAgICAgICAgICAgICAgb3V0LnBhbkFwcHJvYWNoaW5nID0gdHJ1ZTtcbiAgICAgICAgICAgICAgcmV0dXJuIG91dDtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9XG4gICAgICAgIH1cblxuICAgICAgICBpZiAocC55IDw9IDAuNDIpIHtcbiAgICAgICAgICBwLnkgPSAwLjQyO1xuICAgICAgICAgIHAuc3RhdGUgPSAncm9sbGluZyc7XG4gICAgICAgICAgcC5zdGF0ZVRpbWVyID0gMDtcbiAgICAgICAgICBwLmJvdW5jZUNvdW50ID0gMTtcbiAgICAgICAgICBwLnZ5ID0gNC42OyAvLyBsaXZlbHkgbWV0YWxsaWMgYm91bmNlIG9mZiB3b29kZW4gY291bnRlciFcbiAgICAgICAgICBwLnZ4ICo9IDAuMjI7IC8vIGdlbnRseSBkYW1wIHNpZGV3YXlzIGRyaWZ0IHdoaWxlIHJvbGxpbmcgZG93biBjb3VudGVyXG4gICAgICAgICAgaWYgKGNoZWNrQ29sbGlzaW9ucyAmJiBkeiA+IC00LjAgJiYgZHogPCAyNC4wKSB7XG4gICAgICAgICAgICBjYWxsYmFja3Mub25QYW5Cb3VuY2UoKTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIC8vIFJvbGxpbmcgLyB0dW1ibGluZyBkb3duIHRoZSBjb3VudGVyIGxhbmUgdG93YXJkIHRoZSBwbGF5ZXIhXG4gICAgICAgIHAueiArPSBwLnNwZWVkICogZHQ7XG4gICAgICAgIHAueCA9IFRIUkVFLk1hdGhVdGlscy5jbGFtcChwLnggKyBwLnZ4ICogZHQsIC0oQ09VTlRFUl9IQUxGX1dJRFRIIC0gMC42MiksIENPVU5URVJfSEFMRl9XSURUSCAtIDAuNjIpO1xuICAgICAgICBwLnZ4ICo9IE1hdGgubWF4KDAsIDEgLSBkdCAqIDIuNCk7XG5cbiAgICAgICAgaWYgKHAueSA+IDAuNDIgfHwgcC52eSA+IDApIHtcbiAgICAgICAgICBwLnZ5IC09IDIyLjAgKiBkdDtcbiAgICAgICAgICBwLnkgKz0gcC52eSAqIGR0O1xuICAgICAgICAgIGlmIChwLnkgPD0gMC40Mikge1xuICAgICAgICAgICAgcC55ID0gMC40MjtcbiAgICAgICAgICAgIGlmIChwLmJvdW5jZUNvdW50IDwgMikge1xuICAgICAgICAgICAgICBwLmJvdW5jZUNvdW50ICs9IDE7XG4gICAgICAgICAgICAgIHAudnkgPSAyLjA7XG4gICAgICAgICAgICAgIGlmIChjaGVja0NvbGxpc2lvbnMgJiYgZHogPiAtMy4wICYmIGR6IDwgMTguMCkge1xuICAgICAgICAgICAgICAgIGNhbGxiYWNrcy5vblBhbkJvdW5jZSgpO1xuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICBwLnZ5ID0gMDtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9XG4gICAgICAgIH1cblxuICAgICAgICBwLnNwaW5BbmdsZSArPSBkdCAqIDExLjg7XG4gICAgICAgIHAudHVtYmxlUm9sbCA9IE1hdGguc2luKHAuc3BpbkFuZ2xlICogMC43KSAqIDAuMzY7XG4gICAgICAgIGNvbnN0IHJpbUhvcCA9IHAueSA8PSAwLjQzID8gTWF0aC5hYnMoTWF0aC5zaW4ocC5zcGluQW5nbGUpKSAqIDAuMTEgOiAwO1xuICAgICAgICBwLnJvb3QucG9zaXRpb24uc2V0KHAueCwgcC55ICsgcmltSG9wLCBwLnopO1xuICAgICAgICAvLyBSb2xsIGZvcndhcmQgb24gaXRzIGNhc3QtaXJvbiByaW0gd2l0aCByZWFsaXN0aWMgaGFuZGxlIHR1bWJsZVxuICAgICAgICBwLnBhblNwaW5Hcm91cC5yb3RhdGlvbi5zZXQocC5zcGluQW5nbGUsIHAudHVtYmxlUm9sbCwgTWF0aC5QSSAqIDAuNDYgKyBNYXRoLmNvcyhwLnNwaW5BbmdsZSkgKiAwLjE2KTtcblxuICAgICAgICBjb25zdCBwdWxzZSA9IDAuMjIgKyBNYXRoLnNpbih0aW1lICogMjQpICogMC4xMjtcbiAgICAgICAgcC5zaGFkb3dHcm91cC5wb3NpdGlvbi5zZXQocC54LCAwLCBwLnopO1xuICAgICAgICBwLnNoYWRvd0Rpc2Muc2NhbGUuc2V0U2NhbGFyKDEuMCk7XG4gICAgICAgIHAuc2hhZG93RGlzY01hdC5vcGFjaXR5ID0gMC42MjtcbiAgICAgICAgcC50YXJnZXRSaW5nTWF0Lm9wYWNpdHkgPSBNYXRoLm1heCgwLCBwLnRhcmdldFJpbmdNYXQub3BhY2l0eSAtIGR0ICogMy41KTtcbiAgICAgICAgcC53YXJuaW5nTWF0Lm9wYWNpdHkgPSBkeiA+IC0xLjAgPyBwdWxzZSA6IE1hdGgubWF4KDAsIHAud2FybmluZ01hdC5vcGFjaXR5IC0gZHQgKiAyLjUpO1xuXG4gICAgICAgIGlmIChkeiA+IC0wLjYgJiYgZHogPCAxNC4wKSB7XG4gICAgICAgICAgY29uc3QgbGFuZVByb3ggPSBUSFJFRS5NYXRoVXRpbHMuY2xhbXAoMS4yNSAtIE1hdGguYWJzKHBsYXllclggLSBwLngpICogMC41NSwgMCwgMSk7XG4gICAgICAgICAgY29uc3QgZGlzdFByb3ggPSBUSFJFRS5NYXRoVXRpbHMuY2xhbXAoMSAtIGR6IC8gMTQuMCwgMCwgMSk7XG4gICAgICAgICAgb3V0LmhhemFyZERhbmdlciA9IE1hdGgubWF4KG91dC5oYXphcmREYW5nZXIsIGxhbmVQcm94ICogZGlzdFByb3ggKiAwLjk0KTtcbiAgICAgICAgICBpZiAobGFuZVByb3ggPiAwLjM1ICYmIGR6IDwgMTIuMCkgb3V0LnBhbkFwcHJvYWNoaW5nID0gdHJ1ZTtcbiAgICAgICAgfVxuXG4gICAgICAgIGlmIChjaGVja0NvbGxpc2lvbnMpIHtcbiAgICAgICAgICBjb25zdCBhYnNEeiA9IE1hdGguYWJzKHBsYXllclogLSBwLnopO1xuICAgICAgICAgIGNvbnN0IGFic0R4ID0gTWF0aC5hYnMocGxheWVyWCAtIHAueCk7XG4gICAgICAgICAgY29uc3QgcGFuQ2VudGVyWSA9IHAueSArIHJpbUhvcDtcbiAgICAgICAgICBpZiAoYWJzRHogPCAwLjU0ICYmIGFic0R4IDwgMC42NCAmJiBNYXRoLmFicyhwbGF5ZXJZIC0gcGFuQ2VudGVyWSkgPCAwLjU4KSB7XG4gICAgICAgICAgICBpZiAoaXNJbnZpbmNpYmxlKSB7XG4gICAgICAgICAgICAgIGlmICghcC5zY29yZWQpIHtcbiAgICAgICAgICAgICAgICBwLnNjb3JlZCA9IHRydWU7XG4gICAgICAgICAgICAgICAgY2FsbGJhY2tzLm9uUGFuRG9kZ2UodHJ1ZSk7XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgIGNhbGxiYWNrcy5vblBhbkhpdCgpO1xuICAgICAgICAgICAgICBvdXQuaGF6YXJkRGFuZ2VyID0gMTtcbiAgICAgICAgICAgICAgb3V0LnBhbkFwcHJvYWNoaW5nID0gdHJ1ZTtcbiAgICAgICAgICAgICAgcmV0dXJuIG91dDtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9IGVsc2UgaWYgKCFwLnNjb3JlZCAmJiBwLnogPiBwbGF5ZXJaICsgMC41NSAmJiBhYnNEeCA8IDEuNDgpIHtcbiAgICAgICAgICAgIHAuc2NvcmVkID0gdHJ1ZTtcbiAgICAgICAgICAgIGNhbGxiYWNrcy5vblBhbkRvZGdlKGZhbHNlKTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cblxuICAgICAgICBpZiAocC56ID4gcGxheWVyWiArIDEyLjApIHtcbiAgICAgICAgICBwLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICAgIHAucm9vdC52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgICAgcC5zaGFkb3dHcm91cC52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG5cbiAgICByZXR1cm4gb3V0O1xuICB9XG5cbiAgcHVibGljIGdldENvdmVyWm9uZUF0KHg6IG51bWJlciwgeTogbnVtYmVyLCB6OiBudW1iZXIpOiBDb3ZlclpvbmUgfCBudWxsIHtcbiAgICBmb3IgKGNvbnN0IGNodW5rIG9mIHRoaXMuY2h1bmtzKSB7XG4gICAgICBmb3IgKGNvbnN0IHpvbmUgb2YgY2h1bmsuY292ZXJab25lcykge1xuICAgICAgICBpZiAoXG4gICAgICAgICAgeCA+PSB6b25lLm1pblggJiZcbiAgICAgICAgICB4IDw9IHpvbmUubWF4WCAmJlxuICAgICAgICAgIHogPj0gem9uZS5taW5aICYmXG4gICAgICAgICAgeiA8PSB6b25lLm1heFogJiZcbiAgICAgICAgICB5IDw9IHpvbmUucm9vZllcbiAgICAgICAgKSB7XG4gICAgICAgICAgcmV0dXJuIHpvbmU7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gICAgcmV0dXJuIG51bGw7XG4gIH1cblxuICBwdWJsaWMgZ2V0RGVuc2l0eVN0YXRzKCk6IERlbnNpdHlTdGF0cyB7XG4gICAgbGV0IGFjdGl2ZVN0YXRpY1Byb3BzID0gMDtcbiAgICBjb25zdCBjaHVua1Byb3BDb3VudHM6IEFycmF5PHsgY2h1bmtJbmRleDogbnVtYmVyOyBwcm9wczogbnVtYmVyIH0+ID0gW107XG4gICAgZm9yIChjb25zdCBjaHVuayBvZiB0aGlzLmNodW5rcykge1xuICAgICAgY29uc3QgY291bnQgPSBjaHVuay5vYnN0YWNsZUdyb3VwLmNoaWxkcmVuLmxlbmd0aDtcbiAgICAgIGFjdGl2ZVN0YXRpY1Byb3BzICs9IGNvdW50O1xuICAgICAgY2h1bmtQcm9wQ291bnRzLnB1c2goeyBjaHVua0luZGV4OiBjaHVuay5pbmRleCwgcHJvcHM6IGNvdW50IH0pO1xuICAgIH1cbiAgICBsZXQgYWN0aXZlSGF6YXJkcyA9IDA7XG4gICAgZm9yIChjb25zdCBrIG9mIHRoaXMua25pdmVzKSBpZiAoay5hY3RpdmUpIGFjdGl2ZUhhemFyZHMrKztcbiAgICBmb3IgKGNvbnN0IHYgb2YgdGhpcy5zdGVhbVZlbnRzKSBpZiAodi5hY3RpdmUpIGFjdGl2ZUhhemFyZHMrKztcbiAgICBmb3IgKGNvbnN0IGYgb2YgdGhpcy5zdG92ZUJ1cm5lcnMpIGlmIChmLmFjdGl2ZSkgYWN0aXZlSGF6YXJkcysrO1xuICAgIGZvciAoY29uc3QgcCBvZiB0aGlzLmZhbGxpbmdQYW5zKSBpZiAocC5hY3RpdmUpIGFjdGl2ZUhhemFyZHMrKztcbiAgICByZXR1cm4ge1xuICAgICAgc3RhZ2U6IHRoaXMubGFzdFN0YWdlLFxuICAgICAgbmV4dENodW5rSW5kZXg6IHRoaXMubmV4dENodW5rSW5kZXgsXG4gICAgICBhY3RpdmVTdGF0aWNQcm9wcyxcbiAgICAgIGFjdGl2ZUhhemFyZHMsXG4gICAgICBjaHVua1Byb3BDb3VudHMsXG4gICAgfTtcbiAgfVxufVxuIiwgImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcbmltcG9ydCAqIGFzIFNrZWxldG9uVXRpbHMgZnJvbSAndGhyZWUvYWRkb25zL3V0aWxzL1NrZWxldG9uVXRpbHMuanMnO1xuaW1wb3J0IHR5cGUgeyBDb3ZlclpvbmUsIFNsYW1TdHlsZSB9IGZyb20gJy4vdHlwZXMuanMnO1xuXG5leHBvcnQgdHlwZSBIYW5kU3RhdGUgPSAnc3RhbGtpbmcnIHwgJ3RlbGVncmFwaCcgfCAnbHVuZ2luZycgfCAncmVjb3ZlcmluZyc7XG5leHBvcnQgdHlwZSBIYW5kU2lkZSA9IDEgfCAtMTtcblxuZXhwb3J0IGNvbnN0IERVQUxfSEFORFNfU0NPUkVfVEhSRVNIT0xEID0gNTAwMDtcbmNvbnN0IExBTkVfWCA9IFstMS42MiwgMC4wLCAxLjYyXSBhcyBjb25zdDtcblxuZXhwb3J0IGludGVyZmFjZSBIYW5kVXBkYXRlQ2FsbGJhY2tzIHtcbiAgb25XYXJuaW5nOiAoc3R5bGU6IFNsYW1TdHlsZSwgaXNEb3VibGVTbGFtOiBib29sZWFuKSA9PiB2b2lkO1xuICBvblNsYW06IChpbnRlbnNpdHk6IG51bWJlciwgc3R5bGU6IFNsYW1TdHlsZSkgPT4gdm9pZDtcbiAgb25Db3ZlckJsb2NrOiAoKSA9PiB2b2lkO1xuICBvbk5lYXJNaXNzOiAoKSA9PiB2b2lkO1xuICBvbkp1c3REb2RnZTogKCkgPT4gdm9pZDtcbiAgb25DYXRjaDogKCkgPT4gdm9pZDtcbiAgb25EdWFsSGFuZHNBY3RpdmF0ZT86ICgpID0+IHZvaWQ7XG59XG5cbmZ1bmN0aW9uIHJhbmRSYW5nZShtaW46IG51bWJlciwgbWF4OiBudW1iZXIpOiBudW1iZXIge1xuICByZXR1cm4gbWluICsgTWF0aC5yYW5kb20oKSAqIChtYXggLSBtaW4pO1xufVxuXG5pbnRlcmZhY2UgRmluZ2VyUmlnRW50cnkge1xuICBwcm94OiBUSFJFRS5PYmplY3QzRDtcbiAgcHJveFJlc3Q6IFRIUkVFLlF1YXRlcm5pb247XG4gIG1pZDogVEhSRUUuT2JqZWN0M0QgfCBudWxsO1xuICBtaWRSZXN0OiBUSFJFRS5RdWF0ZXJuaW9uO1xuICBzcGxheVNpZ246IG51bWJlcjtcbiAgcGhhc2U6IG51bWJlcjtcbn1cblxuY2xhc3MgU2luZ2xlQ2hlZkhhbmQge1xuICBwdWJsaWMgcmVhZG9ubHkgcm9vdCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICBwdWJsaWMgcmVhZG9ubHkgd2FybmluZ0dyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG5cbiAgcHVibGljIGFjdGl2ZSA9IHRydWU7XG4gIHB1YmxpYyBzdGF0ZTogSGFuZFN0YXRlID0gJ3N0YWxraW5nJztcbiAgcHVibGljIHNsYW1TdHlsZTogU2xhbVN0eWxlID0gJ25vcm1hbCc7XG4gIHB1YmxpYyBzaWRlOiBIYW5kU2lkZTtcbiAgcHVibGljIGxvY2tTaWRlID0gZmFsc2U7XG4gIHB1YmxpYyBsb2NrZWRUYXJnZXQgPSBmYWxzZTtcbiAgcHVibGljIGN1cnJlbnRUZWxlZ3JhcGhEdXJhdGlvbiA9IDAuNTQ7XG4gIHB1YmxpYyBjdXJyZW50THVuZ2VEdXJhdGlvbiA9IDAuMTE1O1xuICBwdWJsaWMgZGlzdGFuY2VCZWhpbmQgPSAxLjE1O1xuICBwdWJsaWMgZGFuZ2VyTGV2ZWwgPSAwO1xuICBwdWJsaWMgbHVuZ2VDb29sZG93biA9IDIuMTtcblxuICBwcml2YXRlIHJlYWRvbmx5IGhhbmRNZXNoOiBUSFJFRS5Hcm91cDtcbiAgcHJpdmF0ZSByZWFkb25seSB3cmlzdFBpdm90OiB7IGJvbmU6IFRIUkVFLk9iamVjdDNEOyByZXN0UXVhdDogVEhSRUUuUXVhdGVybmlvbiB9IHwgbnVsbDtcbiAgcHJpdmF0ZSByZWFkb25seSBmaW5nZXJSaWc6IEZpbmdlclJpZ0VudHJ5W10gPSBbXTtcbiAgcHJpdmF0ZSByZWFkb25seSB0aHVtYlByb3g6IHsgYm9uZTogVEhSRUUuT2JqZWN0M0Q7IHJlc3RRdWF0OiBUSFJFRS5RdWF0ZXJuaW9uIH0gfCBudWxsO1xuICBwcml2YXRlIHJlYWRvbmx5IHRodW1iRGlzdGFsOiB7IGJvbmU6IFRIUkVFLk9iamVjdDNEOyByZXN0UXVhdDogVEhSRUUuUXVhdGVybmlvbiB9IHwgbnVsbDtcbiAgcHJpdmF0ZSByZWFkb25seSB0bXBFdWxlciA9IG5ldyBUSFJFRS5FdWxlcigpO1xuICBwcml2YXRlIHJlYWRvbmx5IHRtcFF1YXQgPSBuZXcgVEhSRUUuUXVhdGVybmlvbigpO1xuICBwcml2YXRlIHJlYWRvbmx5IHdhcm5pbmdSaW5nOiBUSFJFRS5NZXNoO1xuICBwcml2YXRlIHJlYWRvbmx5IHNoYWRvd0Rpc2M6IFRIUkVFLk1lc2g7XG4gIHByaXZhdGUgcmVhZG9ubHkgcmluZ01hdDogVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWw7XG4gIHByaXZhdGUgcmVhZG9ubHkgc2hhZG93TWF0OiBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbDtcblxuICBwcml2YXRlIHN0YXRlVGltZXIgPSAwO1xuICBwcml2YXRlIG5leHRTaWRlOiBIYW5kU2lkZTtcbiAgcHJpdmF0ZSBzYW1lU2lkZVN0cmVhayA9IDA7XG4gIHByaXZhdGUgY3VycmVudFJlY292ZXJ5RHVyYXRpb24gPSAwLjUwO1xuICBwcml2YXRlIGN1cnJlbnRXaW5kdXBIZWlnaHQgPSAzLjQ1O1xuICBwcml2YXRlIGN1cnJlbnRTbGFtUG93ZXIgPSAxLjA7XG4gIHByaXZhdGUgY3VycmVudFRyYWNrQ3V0b2ZmID0gMC4zMjtcbiAgcHJpdmF0ZSBjdXJyZW50UmluZ1B1bHNlRnJlcSA9IDMwO1xuICBwcml2YXRlIGN1cnJlbnRSaW5nQmFzZVNjYWxlID0gMS4wO1xuICBwcml2YXRlIGN1cnJlbnRBbmdsZVJvbGwgPSAwO1xuICBwcml2YXRlIGN1cnJlbnRBbmdsZVlhd09mZnNldCA9IDA7XG4gIHByaXZhdGUgY3VycmVudEVhc2VFeHBvbmVudCA9IDMuMjtcbiAgcHJpdmF0ZSBmZWludERpcEFtcCA9IDA7XG4gIHByaXZhdGUgZmVpbnRBZGp1c3RlZCA9IGZhbHNlO1xuICBwcml2YXRlIHRhcmdldFggPSAwO1xuICBwcml2YXRlIHRhcmdldFogPSAwO1xuICBwcml2YXRlIHN0YXJ0WCA9IDA7XG4gIHByaXZhdGUgc3RhcnRZID0gMi42O1xuICBwcml2YXRlIHN0YXJ0WiA9IDMuNTtcbiAgcHJpdmF0ZSBzbGFtSGl0Q2hlY2tlZCA9IGZhbHNlO1xuICBwcml2YXRlIGN1cnJlbnRDdXJsID0gMDtcbiAgcHJpdmF0ZSBjdXJyZW50U3ByZWFkID0gMDtcbiAgcHJpdmF0ZSBjdXJyZW50V3Jpc3RQaXRjaCA9IDA7XG5cbiAgY29uc3RydWN0b3Ioc2NlbmU6IFRIUkVFLlNjZW5lLCBoYW5kTWVzaDogVEhSRUUuR3JvdXAsIGRlZmF1bHRTaWRlOiBIYW5kU2lkZSkge1xuICAgIHRoaXMuc2lkZSA9IGRlZmF1bHRTaWRlO1xuICAgIHRoaXMubmV4dFNpZGUgPSBkZWZhdWx0U2lkZTtcbiAgICB0aGlzLmhhbmRNZXNoID0gaGFuZE1lc2g7XG4gICAgdGhpcy5oYW5kTWVzaC5zY2FsZS5zZXQoZGVmYXVsdFNpZGUgKiAwLjc2LCAwLjc2LCAwLjc2KTtcbiAgICB0aGlzLmhhbmRNZXNoLnRyYXZlcnNlKChvYmopID0+IHtcbiAgICAgIGlmIChvYmogaW5zdGFuY2VvZiBUSFJFRS5Ta2lubmVkTWVzaCkge1xuICAgICAgICBvYmouZnJ1c3R1bUN1bGxlZCA9IGZhbHNlO1xuICAgICAgfVxuICAgIH0pO1xuICAgIHRoaXMucm9vdC5hZGQodGhpcy5oYW5kTWVzaCk7XG4gICAgc2NlbmUuYWRkKHRoaXMucm9vdCk7XG5cbiAgICAvLyBCaW5kIGFydGljdWxhdGVkIHNrZWxldG9uIGJvbmVzIGZyb20gY2hlZl9oYW5kLmdsYiBhbmQgc25hcHNob3QgdGhlaXIgcmVzdCBwb3Nlc1xuICAgIGNvbnN0IHdCb25lID0gdGhpcy5oYW5kTWVzaC5nZXRPYmplY3RCeU5hbWUoJ1dyaXN0UGl2b3QnKTtcbiAgICB0aGlzLndyaXN0UGl2b3QgPSB3Qm9uZSA/IHsgYm9uZTogd0JvbmUsIHJlc3RRdWF0OiB3Qm9uZS5xdWF0ZXJuaW9uLmNsb25lKCkgfSA6IG51bGw7XG4gICAgY29uc3QgZmluZ2VyU3BlY3M6IEFycmF5PHsgbmFtZTogc3RyaW5nOyBzcGxheVNpZ246IG51bWJlcjsgcGhhc2U6IG51bWJlciB9PiA9IFtcbiAgICAgIHsgbmFtZTogJ0luZGV4Jywgc3BsYXlTaWduOiAxLjAsIHBoYXNlOiAwLjAgfSxcbiAgICAgIHsgbmFtZTogJ01pZGRsZScsIHNwbGF5U2lnbjogMC4yNSwgcGhhc2U6IDAuODUgfSxcbiAgICAgIHsgbmFtZTogJ1JpbmcnLCBzcGxheVNpZ246IC0wLjQ1LCBwaGFzZTogMS43IH0sXG4gICAgICB7IG5hbWU6ICdQaW5reScsIHNwbGF5U2lnbjogLTEuMTUsIHBoYXNlOiAyLjU1IH0sXG4gICAgXTtcbiAgICBmb3IgKGNvbnN0IHNwZWMgb2YgZmluZ2VyU3BlY3MpIHtcbiAgICAgIGNvbnN0IHByb3ggPSB0aGlzLmhhbmRNZXNoLmdldE9iamVjdEJ5TmFtZShgRmluZ2VyXyR7c3BlYy5uYW1lfV9QaXZvdGApO1xuICAgICAgaWYgKHByb3gpIHtcbiAgICAgICAgY29uc3QgbWlkID0gcHJveC5nZXRPYmplY3RCeU5hbWUoYEZpbmdlcl8ke3NwZWMubmFtZX1fTWlkUGl2b3RgKSA/PyBudWxsO1xuICAgICAgICB0aGlzLmZpbmdlclJpZy5wdXNoKHtcbiAgICAgICAgICBwcm94LFxuICAgICAgICAgIHByb3hSZXN0OiBwcm94LnF1YXRlcm5pb24uY2xvbmUoKSxcbiAgICAgICAgICBtaWQsXG4gICAgICAgICAgbWlkUmVzdDogbWlkID8gbWlkLnF1YXRlcm5pb24uY2xvbmUoKSA6IG5ldyBUSFJFRS5RdWF0ZXJuaW9uKCksXG4gICAgICAgICAgc3BsYXlTaWduOiBzcGVjLnNwbGF5U2lnbixcbiAgICAgICAgICBwaGFzZTogc3BlYy5waGFzZSxcbiAgICAgICAgfSk7XG4gICAgICB9XG4gICAgfVxuICAgIGNvbnN0IHRQcm94ID0gdGhpcy5oYW5kTWVzaC5nZXRPYmplY3RCeU5hbWUoJ1RodW1iX1Bpdm90Jyk7XG4gICAgdGhpcy50aHVtYlByb3ggPSB0UHJveCA/IHsgYm9uZTogdFByb3gsIHJlc3RRdWF0OiB0UHJveC5xdWF0ZXJuaW9uLmNsb25lKCkgfSA6IG51bGw7XG4gICAgY29uc3QgdERpc3QgPSB0UHJveD8uZ2V0T2JqZWN0QnlOYW1lKCdUaHVtYl9EaXN0YWxQaXZvdCcpO1xuICAgIHRoaXMudGh1bWJEaXN0YWwgPSB0RGlzdCA/IHsgYm9uZTogdERpc3QsIHJlc3RRdWF0OiB0RGlzdC5xdWF0ZXJuaW9uLmNsb25lKCkgfSA6IG51bGw7XG5cbiAgICAvLyBQdWxzaW5nIGRhbmdlciByaW5nIG9uIHRoZSB3b29kZW4gY291bnRlciBmb3IgY2xlYXIgbHVuZ2UgdGVsZWdyYXBoaW5nXG4gICAgdGhpcy5yaW5nTWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAweGZmM2MyOCxcbiAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgb3BhY2l0eTogMC4wLFxuICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICBzaWRlOiBUSFJFRS5Eb3VibGVTaWRlLFxuICAgIH0pO1xuICAgIHRoaXMud2FybmluZ1JpbmcgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuUmluZ0dlb21ldHJ5KDAuNzUsIDEuMDgsIDMyKSwgdGhpcy5yaW5nTWF0KTtcbiAgICB0aGlzLndhcm5pbmdSaW5nLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgdGhpcy53YXJuaW5nUmluZy5wb3NpdGlvbi55ID0gMC4wMTg7XG5cbiAgICB0aGlzLnNoYWRvd01hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHgwYjA1MDMsXG4gICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgIG9wYWNpdHk6IDAuMCxcbiAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgIH0pO1xuICAgIHRoaXMuc2hhZG93RGlzYyA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5DaXJjbGVHZW9tZXRyeSgwLjk1LCAyOCksIHRoaXMuc2hhZG93TWF0KTtcbiAgICB0aGlzLnNoYWRvd0Rpc2Mucm90YXRpb24ueCA9IC1NYXRoLlBJIC8gMjtcbiAgICB0aGlzLnNoYWRvd0Rpc2MucG9zaXRpb24ueSA9IDAuMDEyO1xuXG4gICAgdGhpcy53YXJuaW5nR3JvdXAuYWRkKHRoaXMuc2hhZG93RGlzYywgdGhpcy53YXJuaW5nUmluZyk7XG4gICAgc2NlbmUuYWRkKHRoaXMud2FybmluZ0dyb3VwKTtcbiAgfVxuXG4gIHB1YmxpYyBzZXRWaXNpYmxlKHZpc2libGU6IGJvb2xlYW4pOiB2b2lkIHtcbiAgICB0aGlzLmFjdGl2ZSA9IHZpc2libGU7XG4gICAgdGhpcy5yb290LnZpc2libGUgPSB2aXNpYmxlO1xuICAgIHRoaXMud2FybmluZ0dyb3VwLnZpc2libGUgPSB2aXNpYmxlO1xuICAgIGlmICghdmlzaWJsZSkge1xuICAgICAgdGhpcy5yaW5nTWF0Lm9wYWNpdHkgPSAwO1xuICAgICAgdGhpcy5zaGFkb3dNYXQub3BhY2l0eSA9IDA7XG4gICAgICB0aGlzLmRhbmdlckxldmVsID0gMDtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgc2V0U2lkZShzaWRlOiBIYW5kU2lkZSk6IHZvaWQge1xuICAgIHRoaXMuc2lkZSA9IHNpZGU7XG4gICAgdGhpcy5uZXh0U2lkZSA9IHNpZGU7XG4gICAgdGhpcy5zYW1lU2lkZVN0cmVhayA9IDA7XG4gICAgdGhpcy5oYW5kTWVzaC5zY2FsZS5zZXQoc2lkZSAqIDAuNzYsIDAuNzYsIDAuNzYpO1xuICB9XG5cbiAgcHVibGljIHNuYXBUb0VudHJ5UG9zZShwbGF5ZXJaOiBudW1iZXIpOiB2b2lkIHtcbiAgICB0aGlzLnJvb3QucG9zaXRpb24uc2V0KHRoaXMuc2lkZSAqIDQuNSwgNC4xLCBwbGF5ZXJaICsgdGhpcy5kaXN0YW5jZUJlaGluZCArIDAuNSk7XG4gICAgdGhpcy5yb290LnJvdGF0aW9uLnNldCgwLjMyLCB0aGlzLnNpZGUgKiAwLjU4LCB0aGlzLnNpZGUgKiAtMC4yMik7XG4gICAgdGhpcy5yaW5nTWF0Lm9wYWNpdHkgPSAwO1xuICAgIHRoaXMuc2hhZG93TWF0Lm9wYWNpdHkgPSAwO1xuICB9XG5cbiAgcHVibGljIHJlc2V0KGRlZmF1bHRTaWRlOiBIYW5kU2lkZSwgdmlzaWJsZTogYm9vbGVhbik6IHZvaWQge1xuICAgIHRoaXMuc2V0U2lkZShkZWZhdWx0U2lkZSk7XG4gICAgdGhpcy5sb2NrU2lkZSA9IGZhbHNlO1xuICAgIHRoaXMubG9ja2VkVGFyZ2V0ID0gZmFsc2U7XG4gICAgdGhpcy5zdGF0ZSA9ICdzdGFsa2luZyc7XG4gICAgdGhpcy5zbGFtU3R5bGUgPSAnbm9ybWFsJztcbiAgICB0aGlzLnNhbWVTaWRlU3RyZWFrID0gMDtcbiAgICB0aGlzLmN1cnJlbnRUZWxlZ3JhcGhEdXJhdGlvbiA9IDAuNTQ7XG4gICAgdGhpcy5jdXJyZW50THVuZ2VEdXJhdGlvbiA9IDAuMTE1O1xuICAgIHRoaXMuY3VycmVudFJlY292ZXJ5RHVyYXRpb24gPSAwLjUwO1xuICAgIHRoaXMuY3VycmVudFdpbmR1cEhlaWdodCA9IDMuNDU7XG4gICAgdGhpcy5jdXJyZW50U2xhbVBvd2VyID0gMS4wO1xuICAgIHRoaXMuY3VycmVudFRyYWNrQ3V0b2ZmID0gMC4zMjtcbiAgICB0aGlzLmN1cnJlbnRSaW5nUHVsc2VGcmVxID0gMzA7XG4gICAgdGhpcy5jdXJyZW50UmluZ0Jhc2VTY2FsZSA9IDEuMDtcbiAgICB0aGlzLmN1cnJlbnRBbmdsZVJvbGwgPSAwO1xuICAgIHRoaXMuY3VycmVudEFuZ2xlWWF3T2Zmc2V0ID0gMDtcbiAgICB0aGlzLmN1cnJlbnRFYXNlRXhwb25lbnQgPSAzLjI7XG4gICAgdGhpcy5mZWludERpcEFtcCA9IDA7XG4gICAgdGhpcy5mZWludEFkanVzdGVkID0gZmFsc2U7XG4gICAgdGhpcy5kaXN0YW5jZUJlaGluZCA9IDEuMTU7XG4gICAgdGhpcy5kYW5nZXJMZXZlbCA9IDA7XG4gICAgdGhpcy5zdGF0ZVRpbWVyID0gMDtcbiAgICB0aGlzLmx1bmdlQ29vbGRvd24gPSByYW5kUmFuZ2UoMi4wNSwgMi44NSk7XG4gICAgdGhpcy5zbGFtSGl0Q2hlY2tlZCA9IGZhbHNlO1xuICAgIHRoaXMuY3VycmVudEN1cmwgPSAwLjA1O1xuICAgIHRoaXMuY3VycmVudFNwcmVhZCA9IDAuMTtcbiAgICB0aGlzLmN1cnJlbnRXcmlzdFBpdGNoID0gMDtcblxuICAgIHRoaXMucm9vdC5wb3NpdGlvbi5zZXQoZGVmYXVsdFNpZGUgKiAyLjQ1LCAyLjc1LCAxLjA1KTtcbiAgICB0aGlzLnJvb3Qucm90YXRpb24uc2V0KDAuMzIsIGRlZmF1bHRTaWRlICogMC41NiwgZGVmYXVsdFNpZGUgKiAtMC4yMik7XG4gICAgdGhpcy5hbmltYXRlRmluZ2VycygxLCAwLCAwLjA1LCAwLjEsIDAsIDAsIDEpO1xuICAgIHRoaXMucmluZ01hdC5jb2xvci5zZXRIZXgoMHhmZjNjMjgpO1xuICAgIHRoaXMucmluZ01hdC5vcGFjaXR5ID0gMDtcbiAgICB0aGlzLnNoYWRvd01hdC5vcGFjaXR5ID0gMDtcbiAgICB0aGlzLnNldFZpc2libGUodmlzaWJsZSk7XG4gIH1cblxuICBwdWJsaWMgcGlja1NsYW1Qcm9maWxlKFxuICAgIGRpZmZpY3VsdHk6IG51bWJlcixcbiAgICBzcGVlZExldmVsOiBudW1iZXIsXG4gICAgZm9yY2VkU3R5bGU/OiBTbGFtU3R5bGUsXG4gICk6IHZvaWQge1xuICAgIGNvbnN0IGxldmVsSW5kZXggPSBNYXRoLm1heCgwLCBzcGVlZExldmVsIC0gMSk7XG4gICAgbGV0IHN0eWxlOiBTbGFtU3R5bGU7XG4gICAgaWYgKGZvcmNlZFN0eWxlKSB7XG4gICAgICBzdHlsZSA9IGZvcmNlZFN0eWxlO1xuICAgIH0gZWxzZSB7XG4gICAgICBjb25zdCByb2xsID0gTWF0aC5yYW5kb20oKTtcbiAgICAgIGlmIChkaWZmaWN1bHR5IDwgMC4xNCkge1xuICAgICAgICBpZiAocm9sbCA8IDAuMjgpIHN0eWxlID0gJ3F1aWNrJztcbiAgICAgICAgZWxzZSBpZiAocm9sbCA8IDAuNzQpIHN0eWxlID0gJ25vcm1hbCc7XG4gICAgICAgIGVsc2Ugc3R5bGUgPSAnaGVhdnknO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgY29uc3QgcXVpY2tDaGFuY2UgPSAwLjMwICsgZGlmZmljdWx0eSAqIDAuMDg7XG4gICAgICAgIGNvbnN0IG5vcm1hbENoYW5jZSA9IDAuMzAgLSBkaWZmaWN1bHR5ICogMC4wODtcbiAgICAgICAgY29uc3QgaGVhdnlDaGFuY2UgPSAwLjI0O1xuICAgICAgICBpZiAocm9sbCA8IHF1aWNrQ2hhbmNlKSBzdHlsZSA9ICdxdWljayc7XG4gICAgICAgIGVsc2UgaWYgKHJvbGwgPCBxdWlja0NoYW5jZSArIG5vcm1hbENoYW5jZSkgc3R5bGUgPSAnbm9ybWFsJztcbiAgICAgICAgZWxzZSBpZiAocm9sbCA8IHF1aWNrQ2hhbmNlICsgbm9ybWFsQ2hhbmNlICsgaGVhdnlDaGFuY2UpIHN0eWxlID0gJ2hlYXZ5JztcbiAgICAgICAgZWxzZSBzdHlsZSA9ICdmZWludCc7XG4gICAgICB9XG4gICAgfVxuXG4gICAgdGhpcy5zbGFtU3R5bGUgPSBzdHlsZTtcbiAgICAvLyBGYXN0ZXIsIHNuYXBwaWVyIHNsYW0gYWZ0ZXIgdGhlIHJlZCBkYW5nZXIgbWFyayBhcHBlYXJzLCB3aGlsZSBzdGlsbCBzY2FsaW5nIHNtb290aGx5IHdpdGggbGV2ZWxcbiAgICBjb25zdCB0ZWxlTGV2ZWxTY2FsZSA9IE1hdGgubWF4KDAuMzgsIE1hdGgucG93KDAuODg1LCBsZXZlbEluZGV4KSk7XG4gICAgY29uc3QgbHVuZ2VMZXZlbFNjYWxlID0gTWF0aC5tYXgoMC40NCwgTWF0aC5wb3coMC45MCwgbGV2ZWxJbmRleCkpO1xuICAgIGNvbnN0IHJlY0xldmVsU2NhbGUgPSBNYXRoLm1heCgwLjQ1LCBNYXRoLnBvdygwLjkxLCBsZXZlbEluZGV4KSk7XG4gICAgY29uc3QgcHVsc2VMZXZlbEJvb3N0ID0gMSArIE1hdGgubWluKDAuNzUsIGxldmVsSW5kZXggKiAwLjA4NSk7XG5cbiAgICBjb25zdCBiYXNlVGVsZSA9IDAuNTUgKiB0ZWxlTGV2ZWxTY2FsZTtcbiAgICBjb25zdCBiYXNlUmVjID0gMC41MiAqIHJlY0xldmVsU2NhbGU7XG4gICAgdGhpcy5jdXJyZW50QW5nbGVSb2xsID0gcmFuZFJhbmdlKC0wLjE1LCAwLjE1KTtcbiAgICB0aGlzLmN1cnJlbnRBbmdsZVlhd09mZnNldCA9IHJhbmRSYW5nZSgtMC4xNCwgMC4xNCk7XG4gICAgdGhpcy5mZWludEFkanVzdGVkID0gZmFsc2U7XG5cbiAgICBpZiAoc3R5bGUgPT09ICdxdWljaycpIHtcbiAgICAgIHRoaXMuY3VycmVudFRlbGVncmFwaER1cmF0aW9uID0gTWF0aC5tYXgoMC4xOCwgYmFzZVRlbGUgKiByYW5kUmFuZ2UoMC43NCwgMC44NikpO1xuICAgICAgdGhpcy5jdXJyZW50THVuZ2VEdXJhdGlvbiA9IE1hdGgubWF4KDAuMDUwLCByYW5kUmFuZ2UoMC4wNzgsIDAuMTAyKSAqIGx1bmdlTGV2ZWxTY2FsZSk7XG4gICAgICB0aGlzLmN1cnJlbnRSZWNvdmVyeUR1cmF0aW9uID0gTWF0aC5tYXgoMC4yMCwgYmFzZVJlYyAqIHJhbmRSYW5nZSgwLjc0LCAwLjkwKSk7XG4gICAgICB0aGlzLmN1cnJlbnRXaW5kdXBIZWlnaHQgPSByYW5kUmFuZ2UoMy4wNSwgMy4yOCk7XG4gICAgICB0aGlzLmN1cnJlbnRTbGFtUG93ZXIgPSByYW5kUmFuZ2UoMC43OCwgMC45Mik7XG4gICAgICB0aGlzLmN1cnJlbnRUcmFja0N1dG9mZiA9IDAuMjg7XG4gICAgICB0aGlzLmN1cnJlbnRSaW5nUHVsc2VGcmVxID0gNDAgKiBwdWxzZUxldmVsQm9vc3Q7XG4gICAgICB0aGlzLmN1cnJlbnRSaW5nQmFzZVNjYWxlID0gMC45NjtcbiAgICAgIHRoaXMuY3VycmVudEVhc2VFeHBvbmVudCA9IDIuNztcbiAgICAgIHRoaXMuZmVpbnREaXBBbXAgPSAwO1xuICAgICAgdGhpcy5yaW5nTWF0LmNvbG9yLnNldEhleCgweGZmNmIyNCk7XG4gICAgfSBlbHNlIGlmIChzdHlsZSA9PT0gJ2hlYXZ5Jykge1xuICAgICAgdGhpcy5jdXJyZW50VGVsZWdyYXBoRHVyYXRpb24gPSBNYXRoLm1heCgwLjMwLCBiYXNlVGVsZSAqIHJhbmRSYW5nZSgxLjIyLCAxLjQ0KSk7XG4gICAgICB0aGlzLmN1cnJlbnRMdW5nZUR1cmF0aW9uID0gTWF0aC5tYXgoMC4wNzgsIHJhbmRSYW5nZSgwLjE0NSwgMC4xODgpICogbHVuZ2VMZXZlbFNjYWxlKTtcbiAgICAgIHRoaXMuY3VycmVudFJlY292ZXJ5RHVyYXRpb24gPSBNYXRoLm1heCgwLjI4LCBiYXNlUmVjICogcmFuZFJhbmdlKDEuMTAsIDEuMzIpKTtcbiAgICAgIHRoaXMuY3VycmVudFdpbmR1cEhlaWdodCA9IHJhbmRSYW5nZSgzLjcyLCA0LjA0KTtcbiAgICAgIHRoaXMuY3VycmVudFNsYW1Qb3dlciA9IHJhbmRSYW5nZSgxLjE4LCAxLjM1KTtcbiAgICAgIHRoaXMuY3VycmVudFRyYWNrQ3V0b2ZmID0gMC4zNjtcbiAgICAgIHRoaXMuY3VycmVudFJpbmdQdWxzZUZyZXEgPSAyMiAqIHB1bHNlTGV2ZWxCb29zdDtcbiAgICAgIHRoaXMuY3VycmVudFJpbmdCYXNlU2NhbGUgPSAxLjEyO1xuICAgICAgdGhpcy5jdXJyZW50RWFzZUV4cG9uZW50ID0gNC40O1xuICAgICAgdGhpcy5mZWludERpcEFtcCA9IDA7XG4gICAgICB0aGlzLnJpbmdNYXQuY29sb3Iuc2V0SGV4KDB4ZDkxNjM2KTtcbiAgICB9IGVsc2UgaWYgKHN0eWxlID09PSAnZmVpbnQnKSB7XG4gICAgICB0aGlzLmN1cnJlbnRUZWxlZ3JhcGhEdXJhdGlvbiA9IE1hdGgubWF4KDAuMzIsIGJhc2VUZWxlICogcmFuZFJhbmdlKDEuMjIsIDEuNDIpKTtcbiAgICAgIHRoaXMuY3VycmVudEx1bmdlRHVyYXRpb24gPSBNYXRoLm1heCgwLjA1MiwgcmFuZFJhbmdlKDAuMDg4LCAwLjExNSkgKiBsdW5nZUxldmVsU2NhbGUpO1xuICAgICAgdGhpcy5jdXJyZW50UmVjb3ZlcnlEdXJhdGlvbiA9IE1hdGgubWF4KDAuMjIsIGJhc2VSZWMgKiByYW5kUmFuZ2UoMC44NCwgMS4wNSkpO1xuICAgICAgdGhpcy5jdXJyZW50V2luZHVwSGVpZ2h0ID0gcmFuZFJhbmdlKDMuMzUsIDMuNjIpO1xuICAgICAgdGhpcy5jdXJyZW50U2xhbVBvd2VyID0gcmFuZFJhbmdlKDAuOTYsIDEuMTIpO1xuICAgICAgdGhpcy5jdXJyZW50VHJhY2tDdXRvZmYgPSAwLjM2O1xuICAgICAgdGhpcy5jdXJyZW50UmluZ1B1bHNlRnJlcSA9IDM2ICogcHVsc2VMZXZlbEJvb3N0O1xuICAgICAgdGhpcy5jdXJyZW50UmluZ0Jhc2VTY2FsZSA9IDEuMDI7XG4gICAgICB0aGlzLmN1cnJlbnRFYXNlRXhwb25lbnQgPSAzLjQ7XG4gICAgICB0aGlzLmZlaW50RGlwQW1wID0gcmFuZFJhbmdlKDAuNTUsIDAuODUpO1xuICAgICAgdGhpcy5yaW5nTWF0LmNvbG9yLnNldEhleCgweGZmNGMzOCk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuY3VycmVudFRlbGVncmFwaER1cmF0aW9uID0gTWF0aC5tYXgoMC4yMiwgYmFzZVRlbGUgKiByYW5kUmFuZ2UoMC45MiwgMS4xMCkpO1xuICAgICAgdGhpcy5jdXJyZW50THVuZ2VEdXJhdGlvbiA9IE1hdGgubWF4KDAuMDU4LCByYW5kUmFuZ2UoMC4xMDgsIDAuMTQwKSAqIGx1bmdlTGV2ZWxTY2FsZSk7XG4gICAgICB0aGlzLmN1cnJlbnRSZWNvdmVyeUR1cmF0aW9uID0gTWF0aC5tYXgoMC4yNCwgYmFzZVJlYyAqIHJhbmRSYW5nZSgwLjg4LCAxLjA4KSk7XG4gICAgICB0aGlzLmN1cnJlbnRXaW5kdXBIZWlnaHQgPSByYW5kUmFuZ2UoMy4zNiwgMy41OCk7XG4gICAgICB0aGlzLmN1cnJlbnRTbGFtUG93ZXIgPSByYW5kUmFuZ2UoMC45NSwgMS4wOCk7XG4gICAgICB0aGlzLmN1cnJlbnRUcmFja0N1dG9mZiA9IDAuMzI7XG4gICAgICB0aGlzLmN1cnJlbnRSaW5nUHVsc2VGcmVxID0gMzAgKiBwdWxzZUxldmVsQm9vc3Q7XG4gICAgICB0aGlzLmN1cnJlbnRSaW5nQmFzZVNjYWxlID0gMS4wO1xuICAgICAgdGhpcy5jdXJyZW50RWFzZUV4cG9uZW50ID0gMy4yO1xuICAgICAgdGhpcy5mZWludERpcEFtcCA9IDA7XG4gICAgICB0aGlzLnJpbmdNYXQuY29sb3Iuc2V0SGV4KDB4ZmYzYzI4KTtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgc3RhcnRUZWxlZ3JhcGgoXG4gICAgdGFyZ2V0WDogbnVtYmVyLFxuICAgIHRhcmdldFo6IG51bWJlcixcbiAgICBsb2NrZWRUYXJnZXQ6IGJvb2xlYW4sXG4gICAgdGVsZWdyYXBoRHVyYXRpb25PdmVycmlkZT86IG51bWJlcixcbiAgICBsdW5nZUR1cmF0aW9uT3ZlcnJpZGU/OiBudW1iZXIsXG4gICk6IHZvaWQge1xuICAgIGlmICh0ZWxlZ3JhcGhEdXJhdGlvbk92ZXJyaWRlICE9PSB1bmRlZmluZWQpIHtcbiAgICAgIHRoaXMuY3VycmVudFRlbGVncmFwaER1cmF0aW9uID0gdGVsZWdyYXBoRHVyYXRpb25PdmVycmlkZTtcbiAgICB9XG4gICAgaWYgKGx1bmdlRHVyYXRpb25PdmVycmlkZSAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICB0aGlzLmN1cnJlbnRMdW5nZUR1cmF0aW9uID0gbHVuZ2VEdXJhdGlvbk92ZXJyaWRlO1xuICAgIH1cbiAgICB0aGlzLmxvY2tlZFRhcmdldCA9IGxvY2tlZFRhcmdldDtcbiAgICB0aGlzLnN0YXRlID0gJ3RlbGVncmFwaCc7XG4gICAgdGhpcy5zdGF0ZVRpbWVyID0gdGhpcy5jdXJyZW50VGVsZWdyYXBoRHVyYXRpb247XG4gICAgdGhpcy50YXJnZXRYID0gVEhSRUUuTWF0aFV0aWxzLmNsYW1wKHRhcmdldFgsIC0yLjE1LCAyLjE1KTtcbiAgICB0aGlzLnRhcmdldFogPSB0YXJnZXRaO1xuICAgIHRoaXMuc3RhcnRYID0gdGhpcy5yb290LnBvc2l0aW9uLng7XG4gICAgdGhpcy5zdGFydFkgPSB0aGlzLnJvb3QucG9zaXRpb24ueTtcbiAgICB0aGlzLnN0YXJ0WiA9IHRoaXMucm9vdC5wb3NpdGlvbi56O1xuICAgIHRoaXMuc2xhbUhpdENoZWNrZWQgPSBmYWxzZTtcbiAgfVxuXG4gIHByaXZhdGUgcGlja05leHRDb29sZG93bihkaWZmaWN1bHR5OiBudW1iZXIsIHNwZWVkTGV2ZWw6IG51bWJlciwgZWFybHlFYXNlRmFjdG9yOiBudW1iZXIpOiBudW1iZXIge1xuICAgIGNvbnN0IGxldmVsSW5kZXggPSBNYXRoLm1heCgwLCBzcGVlZExldmVsIC0gMSk7XG4gICAgY29uc3QgbGV2ZWxTY2FsZSA9IE1hdGgubWF4KDAuMzgsIE1hdGgucG93KDAuOTAsIGxldmVsSW5kZXgpKTtcbiAgICBjb25zdCBiYXNlQ2QgPSBNYXRoLm1pbihUSFJFRS5NYXRoVXRpbHMubGVycCgyLjM1LCAwLjkwLCBkaWZmaWN1bHR5KSwgMi4zNSAqIGxldmVsU2NhbGUpO1xuICAgIGNvbnN0IGNhZGVuY2VSb2xsID0gTWF0aC5yYW5kb20oKTtcbiAgICBsZXQgbXVsdDogbnVtYmVyO1xuICAgIGlmIChkaWZmaWN1bHR5ID4gMC4xNCAmJiBjYWRlbmNlUm9sbCA8IDAuMjIpIHtcbiAgICAgIG11bHQgPSByYW5kUmFuZ2UoMC41MCwgMC43NCk7XG4gICAgfSBlbHNlIGlmIChjYWRlbmNlUm9sbCA+IDAuODApIHtcbiAgICAgIG11bHQgPSByYW5kUmFuZ2UoMS4yNCwgMS41Mik7XG4gICAgfSBlbHNlIHtcbiAgICAgIG11bHQgPSByYW5kUmFuZ2UoMC43OCwgMS4yMik7XG4gICAgfVxuICAgIC8vIFNsaWdodCBleHRyYSBicmVhdGhpbmcgcm9vbSBiZWZvcmUgMjAwMG0gKHVwIHRvICsxNCUgY29vbGRvd24gYXQgMG0sIGZhZGluZyB0byAwJSBhdCAyMDAwbSlcbiAgICBjb25zdCBlYXNlTXVsdCA9IDEgKyBlYXJseUVhc2VGYWN0b3IgKiAwLjE0O1xuICAgIHJldHVybiBNYXRoLm1heCgwLjQwLCBiYXNlQ2QgKiBtdWx0ICogZWFzZU11bHQpO1xuICB9XG5cbiAgcHJpdmF0ZSBwaWNrTmV4dFNpZGUoKTogSGFuZFNpZGUge1xuICAgIGlmICh0aGlzLmxvY2tTaWRlKSByZXR1cm4gdGhpcy5zaWRlO1xuICAgIGNvbnN0IHN3aXRjaENoYW5jZSA9IHRoaXMuc2FtZVNpZGVTdHJlYWsgPj0gMiA/IDAuODUgOiAwLjUyO1xuICAgIGlmIChNYXRoLnJhbmRvbSgpIDwgc3dpdGNoQ2hhbmNlKSB7XG4gICAgICByZXR1cm4gdGhpcy5zaWRlID09PSAxID8gLTEgOiAxO1xuICAgIH1cbiAgICByZXR1cm4gdGhpcy5zaWRlO1xuICB9XG5cbiAgcHJpdmF0ZSBhcHBseUJvbmVEZWx0YShcbiAgICBib25lOiBUSFJFRS5PYmplY3QzRCxcbiAgICByZXN0UXVhdDogVEhSRUUuUXVhdGVybmlvbixcbiAgICByeDogbnVtYmVyLFxuICAgIHJ5OiBudW1iZXIsXG4gICAgcno6IG51bWJlcixcbiAgKTogdm9pZCB7XG4gICAgdGhpcy50bXBFdWxlci5zZXQocngsIHJ5LCByeik7XG4gICAgdGhpcy50bXBRdWF0LnNldEZyb21FdWxlcih0aGlzLnRtcEV1bGVyKTtcbiAgICBib25lLnF1YXRlcm5pb24uY29weShyZXN0UXVhdCkubXVsdGlwbHkodGhpcy50bXBRdWF0KTtcbiAgfVxuXG4gIHB1YmxpYyBhbmltYXRlRmluZ2VycyhcbiAgICBkdDogbnVtYmVyLFxuICAgIHRpbWU6IG51bWJlcixcbiAgICB0YXJnZXRDdXJsOiBudW1iZXIsXG4gICAgdGFyZ2V0U3ByZWFkOiBudW1iZXIsXG4gICAgdGFyZ2V0V3Jpc3RQaXRjaDogbnVtYmVyLFxuICAgIHdhdmVBbXA6IG51bWJlcixcbiAgICB3YXZlU3BlZWQ6IG51bWJlcixcbiAgKTogdm9pZCB7XG4gICAgY29uc3QgYmxlbmQgPSBNYXRoLm1pbigxLCBkdCAqIDE0KTtcbiAgICB0aGlzLmN1cnJlbnRDdXJsID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAodGhpcy5jdXJyZW50Q3VybCwgdGFyZ2V0Q3VybCwgYmxlbmQpO1xuICAgIHRoaXMuY3VycmVudFNwcmVhZCA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKHRoaXMuY3VycmVudFNwcmVhZCwgdGFyZ2V0U3ByZWFkLCBibGVuZCk7XG4gICAgdGhpcy5jdXJyZW50V3Jpc3RQaXRjaCA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKHRoaXMuY3VycmVudFdyaXN0UGl0Y2gsIHRhcmdldFdyaXN0UGl0Y2gsIGJsZW5kKTtcblxuICAgIGlmICh0aGlzLndyaXN0UGl2b3QpIHtcbiAgICAgIHRoaXMuYXBwbHlCb25lRGVsdGEoXG4gICAgICAgIHRoaXMud3Jpc3RQaXZvdC5ib25lLFxuICAgICAgICB0aGlzLndyaXN0UGl2b3QucmVzdFF1YXQsXG4gICAgICAgIHRoaXMuY3VycmVudFdyaXN0UGl0Y2gsXG4gICAgICAgIE1hdGguc2luKHRpbWUgKiAyLjEpICogMC4wNCxcbiAgICAgICAgMCxcbiAgICAgICk7XG4gICAgfVxuXG4gICAgZm9yIChjb25zdCBmIG9mIHRoaXMuZmluZ2VyUmlnKSB7XG4gICAgICBjb25zdCB3YXZlID0gTWF0aC5zaW4odGltZSAqIHdhdmVTcGVlZCArIGYucGhhc2UpICogd2F2ZUFtcDtcbiAgICAgIGNvbnN0IHByb3hDdXJsID0gLSh0aGlzLmN1cnJlbnRDdXJsICogMC40MiArIHdhdmUgKiAwLjYwKTtcbiAgICAgIGNvbnN0IHByb3hTcGxheSA9IGYuc3BsYXlTaWduICogdGhpcy5jdXJyZW50U3ByZWFkICogMC4xNDtcbiAgICAgIHRoaXMuYXBwbHlCb25lRGVsdGEoZi5wcm94LCBmLnByb3hSZXN0LCBwcm94Q3VybCwgMCwgcHJveFNwbGF5KTtcbiAgICAgIGlmIChmLm1pZCkge1xuICAgICAgICBjb25zdCBtaWRDdXJsID0gLSh0aGlzLmN1cnJlbnRDdXJsICogMC42NSArIHdhdmUgKiAwLjg1KTtcbiAgICAgICAgdGhpcy5hcHBseUJvbmVEZWx0YShmLm1pZCwgZi5taWRSZXN0LCBtaWRDdXJsLCAwLCAwKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBpZiAodGhpcy50aHVtYlByb3gpIHtcbiAgICAgIGNvbnN0IHR3ID0gTWF0aC5zaW4odGltZSAqIHdhdmVTcGVlZCAqIDAuOCArIDAuNSkgKiB3YXZlQW1wICogMC41O1xuICAgICAgdGhpcy5hcHBseUJvbmVEZWx0YShcbiAgICAgICAgdGhpcy50aHVtYlByb3guYm9uZSxcbiAgICAgICAgdGhpcy50aHVtYlByb3gucmVzdFF1YXQsXG4gICAgICAgIC0odGhpcy5jdXJyZW50Q3VybCAqIDAuMjIgKyB0dyksXG4gICAgICAgIDAsXG4gICAgICAgIHRoaXMuY3VycmVudFNwcmVhZCAqIDAuMjAsXG4gICAgICApO1xuICAgIH1cbiAgICBpZiAodGhpcy50aHVtYkRpc3RhbCkge1xuICAgICAgdGhpcy5hcHBseUJvbmVEZWx0YShcbiAgICAgICAgdGhpcy50aHVtYkRpc3RhbC5ib25lLFxuICAgICAgICB0aGlzLnRodW1iRGlzdGFsLnJlc3RRdWF0LFxuICAgICAgICAtKHRoaXMuY3VycmVudEN1cmwgKiAwLjQyKSxcbiAgICAgICAgMCxcbiAgICAgICAgMCxcbiAgICAgICk7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHB1c2hCYWNrKGFtb3VudDogbnVtYmVyKTogdm9pZCB7XG4gICAgdGhpcy5kaXN0YW5jZUJlaGluZCA9IE1hdGgubWluKDIuMjUsIHRoaXMuZGlzdGFuY2VCZWhpbmQgKyBhbW91bnQgKiAwLjUyKTtcbiAgfVxuXG4gIHB1YmxpYyBwdWxsQ2xvc2VyKGFtb3VudDogbnVtYmVyKTogdm9pZCB7XG4gICAgdGhpcy5kaXN0YW5jZUJlaGluZCA9IE1hdGgubWF4KDAuMzUsIHRoaXMuZGlzdGFuY2VCZWhpbmQgLSBhbW91bnQgKiAwLjY1KTtcbiAgfVxuXG4gIHB1YmxpYyB1cGRhdGVJZGxlKHRpbWU6IG51bWJlcik6IHZvaWQge1xuICAgIHRoaXMuZGFuZ2VyTGV2ZWwgPSAwO1xuICAgIHRoaXMuaGFuZE1lc2guc2NhbGUuc2V0KDAuNzYsIDAuNzYsIDAuNzYpO1xuICAgIHRoaXMucm9vdC5wb3NpdGlvbi5zZXQoXG4gICAgICAyLjQ1ICsgTWF0aC5zaW4odGltZSAqIDEuMSkgKiAwLjMwLFxuICAgICAgMi42NSArIE1hdGguc2luKHRpbWUgKiAyLjEpICogMC4xNCxcbiAgICAgIDAuODUgKyBNYXRoLmNvcyh0aW1lICogMS4zKSAqIDAuMjIsXG4gICAgKTtcbiAgICB0aGlzLnJvb3Qucm90YXRpb24uc2V0KDAuMzQgKyBNYXRoLnNpbih0aW1lICogMS44KSAqIDAuMDYsIDAuNjAsIC0wLjIyICsgTWF0aC5zaW4odGltZSAqIDEuMSkgKiAwLjA2KTtcbiAgICB0aGlzLmFuaW1hdGVGaW5nZXJzKDAuMDUsIHRpbWUsIDAuMTIsIDAuMTgsIDAuMDYsIDAuMTAsIDMuMik7XG4gICAgdGhpcy5yaW5nTWF0Lm9wYWNpdHkgPSAwO1xuICAgIHRoaXMuc2hhZG93TWF0Lm9wYWNpdHkgPSAwO1xuICB9XG5cbiAgLyoqXG4gICAqIEFkdmFuY2VzIHRoaXMgaGFuZCdzIHN0YXRlIG1hY2hpbmUuIFJldHVybnMgYCdjYXVnaHQnYCBpZiBpdCBjYXVnaHQgdGhlIHBsYXllcixcbiAgICogYCdzbGFtbWVkJ2Agb24gdGhlIGZyYW1lIGEgc2xhbSBsYW5kcywgYCdyZWFkeV90b19hdHRhY2snYCB3aGVuIHN0YWxraW5nIGNvb2xkb3duIGhpdHMgMCxcbiAgICogb3IgYCdvaydgIG90aGVyd2lzZS5cbiAgICovXG4gIHB1YmxpYyB1cGRhdGUoXG4gICAgZHQ6IG51bWJlcixcbiAgICBlbGFwc2VkOiBudW1iZXIsXG4gICAgZGlmZmljdWx0eTogbnVtYmVyLFxuICAgIHNwZWVkTGV2ZWw6IG51bWJlcixcbiAgICBlYXJseUVhc2VGYWN0b3I6IG51bWJlcixcbiAgICBwbGF5ZXJYOiBudW1iZXIsXG4gICAgcGxheWVyWTogbnVtYmVyLFxuICAgIHBsYXllclo6IG51bWJlcixcbiAgICBjb3ZlclpvbmU6IENvdmVyWm9uZSB8IG51bGwsXG4gICAgaXNJbnZpbmNpYmxlOiBib29sZWFuLFxuICAgIGNhbGxiYWNrczogSGFuZFVwZGF0ZUNhbGxiYWNrcyxcbiAgKTogJ29rJyB8ICdyZWFkeV90b19hdHRhY2snIHwgJ3NsYW1tZWQnIHwgJ2NhdWdodCcge1xuICAgIGlmICghdGhpcy5hY3RpdmUpIHJldHVybiAnb2snO1xuXG4gICAgY29uc3QgdHJhY2tTcGVlZCA9IDQuOCArIGRpZmZpY3VsdHkgKiA1LjI7XG4gICAgY29uc3QgcyA9IHRoaXMuc2lkZTtcblxuICAgIGlmICh0aGlzLnN0YXRlID09PSAnc3RhbGtpbmcnKSB7XG4gICAgICBjb25zdCB0YXJnZXRUcmFpbCA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKDEuMDUsIDAuMzUsIGRpZmZpY3VsdHkpO1xuICAgICAgdGhpcy5kaXN0YW5jZUJlaGluZCA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKHRoaXMuZGlzdGFuY2VCZWhpbmQsIHRhcmdldFRyYWlsLCBkdCAqIDAuNDUpO1xuXG4gICAgICBjb25zdCByYXdEZXNpcmVkWCA9IHBsYXllclggKyBzICogMi4zNTtcbiAgICAgIGNvbnN0IGRlc2lyZWRYID1cbiAgICAgICAgcyA9PT0gMVxuICAgICAgICAgID8gVEhSRUUuTWF0aFV0aWxzLmNsYW1wKHJhd0Rlc2lyZWRYLCAxLjY1LCAzLjM1KVxuICAgICAgICAgIDogVEhSRUUuTWF0aFV0aWxzLmNsYW1wKHJhd0Rlc2lyZWRYLCAtMy4zNSwgLTEuNjUpO1xuICAgICAgY29uc3QgZGVzaXJlZFogPSBwbGF5ZXJaICsgdGhpcy5kaXN0YW5jZUJlaGluZDtcbiAgICAgIGNvbnN0IHBoYXNlT2Zmc2V0ID0gcyA9PT0gMSA/IDAgOiAxLjc7XG4gICAgICBjb25zdCBkZXNpcmVkWSA9IDIuNzUgKyBNYXRoLnNpbihlbGFwc2VkICogKDMuNSArIGRpZmZpY3VsdHkgKiAzKSArIHBoYXNlT2Zmc2V0KSAqIDAuMTU7XG5cbiAgICAgIHRoaXMucm9vdC5wb3NpdGlvbi54ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAodGhpcy5yb290LnBvc2l0aW9uLngsIGRlc2lyZWRYLCBNYXRoLm1pbigxLCBkdCAqIHRyYWNrU3BlZWQpKTtcbiAgICAgIHRoaXMucm9vdC5wb3NpdGlvbi55ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAodGhpcy5yb290LnBvc2l0aW9uLnksIGRlc2lyZWRZLCBNYXRoLm1pbigxLCBkdCAqIDUpKTtcbiAgICAgIHRoaXMucm9vdC5wb3NpdGlvbi56ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAodGhpcy5yb290LnBvc2l0aW9uLnosIGRlc2lyZWRaLCBNYXRoLm1pbigxLCBkdCAqIDYpKTtcbiAgICAgIHRoaXMucm9vdC5yb3RhdGlvbi5zZXQoXG4gICAgICAgIDAuMzIgKyBNYXRoLnNpbihlbGFwc2VkICogNCArIHBoYXNlT2Zmc2V0KSAqIDAuMDYsXG4gICAgICAgIHMgKiAwLjU4LFxuICAgICAgICBzICogLTAuMjIgKyAoZGVzaXJlZFggLSB0aGlzLnJvb3QucG9zaXRpb24ueCkgKiAtMC4wOCxcbiAgICAgICk7XG4gICAgICB0aGlzLmFuaW1hdGVGaW5nZXJzKGR0LCBlbGFwc2VkICsgcGhhc2VPZmZzZXQsIDAuMTQgKyBkaWZmaWN1bHR5ICogMC4wOCwgMC4xNiwgMC4wNSwgMC4xMiwgMy44ICsgZGlmZmljdWx0eSAqIDIuMik7XG5cbiAgICAgIHRoaXMucmluZ01hdC5vcGFjaXR5ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAodGhpcy5yaW5nTWF0Lm9wYWNpdHksIDAsIGR0ICogMTApO1xuICAgICAgdGhpcy5zaGFkb3dNYXQub3BhY2l0eSA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKHRoaXMuc2hhZG93TWF0Lm9wYWNpdHksIDAuMTgsIGR0ICogNik7XG4gICAgICB0aGlzLndhcm5pbmdHcm91cC5wb3NpdGlvbi5zZXQodGhpcy5yb290LnBvc2l0aW9uLnggLSBzICogMC41NSwgMCwgdGhpcy5yb290LnBvc2l0aW9uLnogLSAwLjc1KTtcbiAgICAgIHRoaXMuc2hhZG93RGlzYy5zY2FsZS5zZXRTY2FsYXIoMC42KTtcblxuICAgICAgY29uc3QgcHJveCA9IFRIUkVFLk1hdGhVdGlscy5jbGFtcCgoMS41NSAtIHRoaXMuZGlzdGFuY2VCZWhpbmQpIC8gMS4yNSwgMCwgMSk7XG4gICAgICBjb25zdCBpbW1pbmVudCA9IHRoaXMubHVuZ2VDb29sZG93biA8IDAuNyA/ICgwLjcgLSB0aGlzLmx1bmdlQ29vbGRvd24pIC8gMC43IDogMDtcbiAgICAgIHRoaXMuZGFuZ2VyTGV2ZWwgPSBUSFJFRS5NYXRoVXRpbHMuY2xhbXAocHJveCAqIDAuNTIgKyBpbW1pbmVudCAqIDAuMjgsIDAsIDAuNzUpO1xuXG4gICAgICB0aGlzLmx1bmdlQ29vbGRvd24gLT0gZHQ7XG4gICAgICBpZiAodGhpcy5sdW5nZUNvb2xkb3duIDw9IDApIHtcbiAgICAgICAgcmV0dXJuICdyZWFkeV90b19hdHRhY2snO1xuICAgICAgfVxuICAgICAgcmV0dXJuICdvayc7XG4gICAgfVxuXG4gICAgaWYgKHRoaXMuc3RhdGUgPT09ICd0ZWxlZ3JhcGgnKSB7XG4gICAgICB0aGlzLnN0YXRlVGltZXIgLT0gZHQ7XG4gICAgICBjb25zdCB0ID0gMSAtIE1hdGgubWF4KDAsIHRoaXMuc3RhdGVUaW1lciAvIHRoaXMuY3VycmVudFRlbGVncmFwaER1cmF0aW9uKTtcblxuICAgICAgLy8gU2xpZ2h0IHRyYWNraW5nIGVhcmx5IGluIHRlbGVncmFwaCAoZGlzYWJsZWQgZm9yIGxhbmUtbG9ja2VkIHNpbXVsdGFuZW91cyBkb3VibGUgc2xhbXMpXG4gICAgICBpZiAoIXRoaXMubG9ja2VkVGFyZ2V0KSB7XG4gICAgICAgIGlmICh0IDwgdGhpcy5jdXJyZW50VHJhY2tDdXRvZmYpIHtcbiAgICAgICAgICBjb25zdCB0cmFja1JhdGUgPSB0aGlzLnNsYW1TdHlsZSA9PT0gJ2hlYXZ5JyA/IDUuMiA6IDQuNTtcbiAgICAgICAgICB0aGlzLnRhcmdldFggPSBUSFJFRS5NYXRoVXRpbHMubGVycCh0aGlzLnRhcmdldFgsIFRIUkVFLk1hdGhVdGlscy5jbGFtcChwbGF5ZXJYLCAtMi4xNSwgMi4xNSksIGR0ICogdHJhY2tSYXRlKTtcbiAgICAgICAgICB0aGlzLnRhcmdldFogPSBUSFJFRS5NYXRoVXRpbHMubGVycCh0aGlzLnRhcmdldFosIHBsYXllclogLSAxLjEsIGR0ICogdHJhY2tSYXRlKTtcbiAgICAgICAgfSBlbHNlIGlmICh0aGlzLnNsYW1TdHlsZSA9PT0gJ2ZlaW50JyAmJiAhdGhpcy5mZWludEFkanVzdGVkICYmIHQgPj0gMC40OCkge1xuICAgICAgICAgIHRoaXMuZmVpbnRBZGp1c3RlZCA9IHRydWU7XG4gICAgICAgICAgdGhpcy50YXJnZXRYID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAodGhpcy50YXJnZXRYLCBUSFJFRS5NYXRoVXRpbHMuY2xhbXAocGxheWVyWCwgLTIuMTUsIDIuMTUpLCAwLjM1KTtcbiAgICAgICAgfVxuICAgICAgfSBlbHNlIGlmICh0IDwgMC4yNSkge1xuICAgICAgICAvLyBLZWVwIFogYWxpZ25lZCB3aXRoIHBsYXllcidzIGZvcndhcmQgc3BlZWQgZHVyaW5nIGxvY2tlZCBkb3VibGUtaGFuZCBzbGFtIHdoaWxlIHByZXNlcnZpbmcgc2FmZSBYIGxhbmVcbiAgICAgICAgdGhpcy50YXJnZXRaID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAodGhpcy50YXJnZXRaLCBwbGF5ZXJaIC0gMS4wNSwgZHQgKiA0LjUpO1xuICAgICAgfVxuXG4gICAgICBsZXQgZmVpbnREaXAgPSAwO1xuICAgICAgaWYgKHRoaXMuZmVpbnREaXBBbXAgPiAwICYmIHQgPiAwLjM0ICYmIHQgPCAwLjcyKSB7XG4gICAgICAgIGNvbnN0IGZ0ID0gKHQgLSAwLjM0KSAvIDAuMzg7XG4gICAgICAgIGZlaW50RGlwID0gTWF0aC5zaW4oZnQgKiBNYXRoLlBJKSAqIHRoaXMuZmVpbnREaXBBbXA7XG4gICAgICB9XG5cbiAgICAgIHRoaXMucm9vdC5wb3NpdGlvbi54ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAodGhpcy5zdGFydFgsIHRoaXMudGFyZ2V0WCArIHMgKiAwLjM1LCB0ICogMC44NSk7XG4gICAgICB0aGlzLnJvb3QucG9zaXRpb24ueSA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKHRoaXMuc3RhcnRZLCB0aGlzLmN1cnJlbnRXaW5kdXBIZWlnaHQsIHQpIC0gZmVpbnREaXA7XG4gICAgICB0aGlzLnJvb3QucG9zaXRpb24ueiA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKHRoaXMuc3RhcnRaLCB0aGlzLnRhcmdldFogKyAwLjc1LCB0KTtcbiAgICAgIHRoaXMucm9vdC5yb3RhdGlvbi5zZXQoXG4gICAgICAgIFRIUkVFLk1hdGhVdGlscy5sZXJwKDAuMjQsIC0wLjI2LCB0KSArIGZlaW50RGlwICogMC4yNSxcbiAgICAgICAgVEhSRUUuTWF0aFV0aWxzLmxlcnAocyAqIDAuNTgsIHMgKiAwLjI0ICsgdGhpcy5jdXJyZW50QW5nbGVZYXdPZmZzZXQsIHQpLFxuICAgICAgICBzICogLTAuMTAgKiAoMSAtIHQpICsgdGhpcy5jdXJyZW50QW5nbGVSb2xsICogdCxcbiAgICAgICk7XG4gICAgICB0aGlzLmFuaW1hdGVGaW5nZXJzKFxuICAgICAgICBkdCxcbiAgICAgICAgZWxhcHNlZCxcbiAgICAgICAgVEhSRUUuTWF0aFV0aWxzLmxlcnAoMC4xLCB0aGlzLnNsYW1TdHlsZSA9PT0gJ2hlYXZ5JyA/IC0wLjQ1IDogLTAuMzUsIHQpLFxuICAgICAgICAwLjc1ICsgdCAqICh0aGlzLnNsYW1TdHlsZSA9PT0gJ2hlYXZ5JyA/IDAuNTAgOiAwLjM1KSxcbiAgICAgICAgLTAuMjIgKiB0LFxuICAgICAgICAwLjA1LFxuICAgICAgICA4LjAsXG4gICAgICApO1xuXG4gICAgICAvLyBJbW1lZGlhdGVseSB2aXNpYmxlLCBwdWxzaW5nIGRhbmdlciB0YXJnZXQgcmluZyBvbiB0aGUgd29vZGVuIGNvdW50ZXJcbiAgICAgIHRoaXMud2FybmluZ0dyb3VwLnBvc2l0aW9uLnNldCh0aGlzLnRhcmdldFgsIDAsIHRoaXMudGFyZ2V0Wik7XG4gICAgICBjb25zdCBwdWxzZSA9IDAuODggKyBNYXRoLnNpbihlbGFwc2VkICogdGhpcy5jdXJyZW50UmluZ1B1bHNlRnJlcSkgKiAwLjE0O1xuICAgICAgdGhpcy53YXJuaW5nUmluZy5zY2FsZS5zZXRTY2FsYXIoKDEuMjggLSB0ICogMC4zNCkgKiBwdWxzZSAqIHRoaXMuY3VycmVudFJpbmdCYXNlU2NhbGUpO1xuICAgICAgdGhpcy5zaGFkb3dEaXNjLnNjYWxlLnNldFNjYWxhcigoMC41NSArIHQgKiAwLjU1KSAqIHRoaXMuY3VycmVudFJpbmdCYXNlU2NhbGUpO1xuICAgICAgdGhpcy5yaW5nTWF0Lm9wYWNpdHkgPSAwLjY4ICsgdCAqIDAuMzI7XG4gICAgICB0aGlzLnNoYWRvd01hdC5vcGFjaXR5ID0gMC4zMiArIHQgKiAwLjM2O1xuXG4gICAgICBjb25zdCBkaXN0VG9UYXJnZXQgPSBNYXRoLmh5cG90KHBsYXllclggLSB0aGlzLnRhcmdldFgsIHBsYXllclogLSB0aGlzLnRhcmdldFopO1xuICAgICAgY29uc3Qgb25UYXJnZXRGYWN0b3IgPSBUSFJFRS5NYXRoVXRpbHMuY2xhbXAoMS4yNSAtIGRpc3RUb1RhcmdldCAqIDAuNCwgMC4zNSwgMS4wKTtcbiAgICAgIHRoaXMuZGFuZ2VyTGV2ZWwgPSBUSFJFRS5NYXRoVXRpbHMuY2xhbXAoKDAuNzIgKyB0ICogMC4yOCkgKiBvblRhcmdldEZhY3RvciwgMC4zNSwgMS4wKTtcblxuICAgICAgaWYgKHRoaXMuc3RhdGVUaW1lciA8PSAwKSB7XG4gICAgICAgIHRoaXMuc3RhdGUgPSAnbHVuZ2luZyc7XG4gICAgICAgIHRoaXMuc3RhdGVUaW1lciA9IHRoaXMuY3VycmVudEx1bmdlRHVyYXRpb247XG4gICAgICAgIHRoaXMuc3RhcnRYID0gdGhpcy5yb290LnBvc2l0aW9uLng7XG4gICAgICAgIHRoaXMuc3RhcnRZID0gdGhpcy5yb290LnBvc2l0aW9uLnk7XG4gICAgICAgIHRoaXMuc3RhcnRaID0gdGhpcy5yb290LnBvc2l0aW9uLno7XG4gICAgICB9XG4gICAgICByZXR1cm4gJ29rJztcbiAgICB9XG5cbiAgICBpZiAodGhpcy5zdGF0ZSA9PT0gJ2x1bmdpbmcnKSB7XG4gICAgICB0aGlzLnN0YXRlVGltZXIgLT0gZHQ7XG4gICAgICBjb25zdCB0ID0gMSAtIE1hdGgubWF4KDAsIHRoaXMuc3RhdGVUaW1lciAvIHRoaXMuY3VycmVudEx1bmdlRHVyYXRpb24pO1xuICAgICAgY29uc3QgZWFzZSA9IE1hdGgucG93KHQsIHRoaXMuY3VycmVudEVhc2VFeHBvbmVudCk7XG5cbiAgICAgIGNvbnN0IGJsb2NrZWRCeUNvdmVyID1cbiAgICAgICAgY292ZXJab25lICE9PSBudWxsICYmXG4gICAgICAgIHRoaXMudGFyZ2V0WCA+PSBjb3ZlclpvbmUubWluWCAtIDAuNTUgJiZcbiAgICAgICAgdGhpcy50YXJnZXRYIDw9IGNvdmVyWm9uZS5tYXhYICsgMC41NSAmJlxuICAgICAgICB0aGlzLnRhcmdldFogPj0gY292ZXJab25lLm1pblogLSAwLjY1ICYmXG4gICAgICAgIHRoaXMudGFyZ2V0WiA8PSBjb3ZlclpvbmUubWF4WiArIDAuNjU7XG5cbiAgICAgIGNvbnN0IGxhbmRZID0gYmxvY2tlZEJ5Q292ZXIgPyAxLjI1IDogMC4wODtcblxuICAgICAgdGhpcy5yb290LnBvc2l0aW9uLnggPSBUSFJFRS5NYXRoVXRpbHMubGVycCh0aGlzLnN0YXJ0WCwgdGhpcy50YXJnZXRYLCBlYXNlKTtcbiAgICAgIHRoaXMucm9vdC5wb3NpdGlvbi55ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAodGhpcy5zdGFydFksIGxhbmRZLCBlYXNlKTtcbiAgICAgIHRoaXMucm9vdC5wb3NpdGlvbi56ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAodGhpcy5zdGFydFosIHRoaXMudGFyZ2V0WiArIDAuMzAsIGVhc2UpO1xuICAgICAgdGhpcy5yb290LnJvdGF0aW9uLnNldChcbiAgICAgICAgVEhSRUUuTWF0aFV0aWxzLmxlcnAoLTAuMjYsIDAuMjQsIGVhc2UpLFxuICAgICAgICBUSFJFRS5NYXRoVXRpbHMubGVycChzICogMC4yNCArIHRoaXMuY3VycmVudEFuZ2xlWWF3T2Zmc2V0LCBzICogMC4yMiArIHRoaXMuY3VycmVudEFuZ2xlWWF3T2Zmc2V0ICogMC41LCBlYXNlKSxcbiAgICAgICAgdGhpcy5jdXJyZW50QW5nbGVSb2xsICogKDEgLSBlYXNlICogMC43KSxcbiAgICAgICk7XG4gICAgICB0aGlzLmFuaW1hdGVGaW5nZXJzKGR0ICogMi4yLCBlbGFwc2VkLCBUSFJFRS5NYXRoVXRpbHMubGVycCgtMC4zLCAwLjcyLCBlYXNlKSwgVEhSRUUuTWF0aFV0aWxzLmxlcnAoMC45NSwgMC4wNSwgZWFzZSksIDAuMTggKiBlYXNlLCAwLCAxKTtcblxuICAgICAgdGhpcy5yaW5nTWF0Lm9wYWNpdHkgPSAoMSAtIHQpICogMC44NTtcbiAgICAgIHRoaXMuc2hhZG93TWF0Lm9wYWNpdHkgPSAwLjYyO1xuICAgICAgdGhpcy5kYW5nZXJMZXZlbCA9IDEuMDtcblxuICAgICAgaWYgKHRoaXMuc3RhdGVUaW1lciA8PSAwICYmICF0aGlzLnNsYW1IaXRDaGVja2VkKSB7XG4gICAgICAgIHRoaXMuc2xhbUhpdENoZWNrZWQgPSB0cnVlO1xuICAgICAgICBjb25zdCBzbGFtSW50ZW5zaXR5ID0gKGJsb2NrZWRCeUNvdmVyID8gMC41IDogMS4wKSAqIHRoaXMuY3VycmVudFNsYW1Qb3dlcjtcbiAgICAgICAgY2FsbGJhY2tzLm9uU2xhbShzbGFtSW50ZW5zaXR5LCB0aGlzLnNsYW1TdHlsZSk7XG5cbiAgICAgICAgY29uc3QgZHggPSBwbGF5ZXJYIC0gdGhpcy50YXJnZXRYO1xuICAgICAgICBjb25zdCBkeiA9IHBsYXllclogLSB0aGlzLnRhcmdldFo7XG4gICAgICAgIGNvbnN0IGhvcml6RGlzdCA9IE1hdGguaHlwb3QoZHgsIGR6KTtcblxuICAgICAgICBpZiAoY292ZXJab25lICE9PSBudWxsKSB7XG4gICAgICAgICAgY2FsbGJhY2tzLm9uQ292ZXJCbG9jaygpO1xuICAgICAgICAgIHRoaXMucHVzaEJhY2soMS40KTtcbiAgICAgICAgfSBlbHNlIGlmIChob3JpekRpc3QgPCAwLjkyICYmIHBsYXllclkgPCAxLjA1KSB7XG4gICAgICAgICAgaWYgKGlzSW52aW5jaWJsZSkge1xuICAgICAgICAgICAgY2FsbGJhY2tzLm9uSnVzdERvZGdlKCk7XG4gICAgICAgICAgICB0aGlzLnB1c2hCYWNrKDEuMjUpO1xuICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICB0aGlzLnJpbmdNYXQub3BhY2l0eSA9IDA7XG4gICAgICAgICAgICBjYWxsYmFja3Mub25DYXRjaCgpO1xuICAgICAgICAgICAgcmV0dXJuICdjYXVnaHQnO1xuICAgICAgICAgIH1cbiAgICAgICAgfSBlbHNlIGlmIChob3JpekRpc3QgPCAyLjU1KSB7XG4gICAgICAgICAgaWYgKGlzSW52aW5jaWJsZSAmJiBob3JpekRpc3QgPCAxLjc1KSB7XG4gICAgICAgICAgICBjYWxsYmFja3Mub25KdXN0RG9kZ2UoKTtcbiAgICAgICAgICAgIHRoaXMucHVzaEJhY2soMS4wKTtcbiAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgY2FsbGJhY2tzLm9uTmVhck1pc3MoKTtcbiAgICAgICAgICAgIHRoaXMucHVzaEJhY2soMC43NSk7XG4gICAgICAgICAgfVxuICAgICAgICB9XG5cbiAgICAgICAgdGhpcy5uZXh0U2lkZSA9IHRoaXMucGlja05leHRTaWRlKCk7XG4gICAgICAgIHRoaXMuc3RhdGUgPSAncmVjb3ZlcmluZyc7XG4gICAgICAgIHRoaXMuc3RhdGVUaW1lciA9IHRoaXMuY3VycmVudFJlY292ZXJ5RHVyYXRpb247XG4gICAgICAgIHJldHVybiAnc2xhbW1lZCc7XG4gICAgICB9XG4gICAgICByZXR1cm4gJ29rJztcbiAgICB9XG5cbiAgICBpZiAodGhpcy5zdGF0ZSA9PT0gJ3JlY292ZXJpbmcnKSB7XG4gICAgICB0aGlzLnN0YXRlVGltZXIgLT0gZHQ7XG4gICAgICBjb25zdCB0ID0gMSAtIE1hdGgubWF4KDAsIHRoaXMuc3RhdGVUaW1lciAvIHRoaXMuY3VycmVudFJlY292ZXJ5RHVyYXRpb24pO1xuICAgICAgY29uc3Qgc3dpdGNoaW5nU2lkZSA9ICF0aGlzLmxvY2tTaWRlICYmIHRoaXMubmV4dFNpZGUgIT09IHRoaXMuc2lkZTtcblxuICAgICAgaWYgKHN3aXRjaGluZ1NpZGUpIHtcbiAgICAgICAgdGhpcy5yb290LnBvc2l0aW9uLnggPSBUSFJFRS5NYXRoVXRpbHMubGVycCh0aGlzLnJvb3QucG9zaXRpb24ueCwgcyAqIDQuNjUsIE1hdGgubWluKDEsIGR0ICogNi41KSk7XG4gICAgICAgIHRoaXMucm9vdC5wb3NpdGlvbi55ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAodGhpcy5yb290LnBvc2l0aW9uLnksIDQuMzUsIE1hdGgubWluKDEsIGR0ICogNi41KSk7XG4gICAgICAgIHRoaXMucm9vdC5wb3NpdGlvbi56ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAodGhpcy5yb290LnBvc2l0aW9uLnosIHBsYXllclogKyB0aGlzLmRpc3RhbmNlQmVoaW5kICsgMC42LCBNYXRoLm1pbigxLCBkdCAqIDUuMCkpO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgdGhpcy5yb290LnBvc2l0aW9uLnkgPSBUSFJFRS5NYXRoVXRpbHMubGVycCh0aGlzLnJvb3QucG9zaXRpb24ueSwgMi41NSwgTWF0aC5taW4oMSwgZHQgKiA2KSk7XG4gICAgICAgIHRoaXMucm9vdC5wb3NpdGlvbi56ID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAodGhpcy5yb290LnBvc2l0aW9uLnosIHBsYXllclogKyB0aGlzLmRpc3RhbmNlQmVoaW5kLCBNYXRoLm1pbigxLCBkdCAqIDQuNSkpO1xuICAgICAgfVxuXG4gICAgICB0aGlzLnJvb3Qucm90YXRpb24ueCA9IFRIUkVFLk1hdGhVdGlscy5sZXJwKHRoaXMucm9vdC5yb3RhdGlvbi54LCAwLjIsIE1hdGgubWluKDEsIGR0ICogNikpO1xuICAgICAgdGhpcy5yb290LnJvdGF0aW9uLnkgPSBUSFJFRS5NYXRoVXRpbHMubGVycCh0aGlzLnJvb3Qucm90YXRpb24ueSwgcyAqIDAuNTIsIE1hdGgubWluKDEsIGR0ICogNSkpO1xuICAgICAgdGhpcy5yb290LnJvdGF0aW9uLnogPSBUSFJFRS5NYXRoVXRpbHMubGVycCh0aGlzLnJvb3Qucm90YXRpb24ueiwgcyAqIC0wLjE4LCBNYXRoLm1pbigxLCBkdCAqIDUpKTtcbiAgICAgIHRoaXMuYW5pbWF0ZUZpbmdlcnMoZHQsIGVsYXBzZWQsIFRIUkVFLk1hdGhVdGlscy5sZXJwKDAuNjUsIDAuMTQsIHQpLCBUSFJFRS5NYXRoVXRpbHMubGVycCgwLjA1LCAwLjE4LCB0KSwgMC4wNCwgMC4wNiwgMy4wKTtcbiAgICAgIHRoaXMucmluZ01hdC5vcGFjaXR5ID0gMDtcbiAgICAgIHRoaXMuc2hhZG93TWF0Lm9wYWNpdHkgPSBUSFJFRS5NYXRoVXRpbHMubGVycCgwLjU1LCBzd2l0Y2hpbmdTaWRlID8gMC4wIDogMC4yLCB0KTtcbiAgICAgIHRoaXMuZGFuZ2VyTGV2ZWwgPSBUSFJFRS5NYXRoVXRpbHMubGVycCgwLjUsIDAuMTUsIHQpO1xuXG4gICAgICBpZiAodGhpcy5zdGF0ZVRpbWVyIDw9IDApIHtcbiAgICAgICAgaWYgKHN3aXRjaGluZ1NpZGUpIHtcbiAgICAgICAgICB0aGlzLnNldFNpZGUodGhpcy5uZXh0U2lkZSk7XG4gICAgICAgICAgdGhpcy5zbmFwVG9FbnRyeVBvc2UocGxheWVyWik7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgdGhpcy5zYW1lU2lkZVN0cmVhayArPSAxO1xuICAgICAgICB9XG4gICAgICAgIHRoaXMuc3RhdGUgPSAnc3RhbGtpbmcnO1xuICAgICAgICB0aGlzLmxvY2tlZFRhcmdldCA9IGZhbHNlO1xuICAgICAgICB0aGlzLmx1bmdlQ29vbGRvd24gPSB0aGlzLnBpY2tOZXh0Q29vbGRvd24oZGlmZmljdWx0eSwgc3BlZWRMZXZlbCwgZWFybHlFYXNlRmFjdG9yKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICByZXR1cm4gJ29rJztcbiAgfVxufVxuXG5leHBvcnQgY2xhc3MgQ2hlZkhhbmRDb250cm9sbGVyIHtcbiAgcHVibGljIHJlYWRvbmx5IHByaW1hcnk6IFNpbmdsZUNoZWZIYW5kO1xuICBwdWJsaWMgcmVhZG9ubHkgc2Vjb25kYXJ5OiBTaW5nbGVDaGVmSGFuZDtcblxuICBwdWJsaWMgc3BlZWRMZXZlbCA9IDE7XG4gIHB1YmxpYyBkdWFsSGFuZHNBY3RpdmUgPSBmYWxzZTtcbiAgcHVibGljIGlzRG91YmxlU2xhbVRlbGVncmFwaCA9IGZhbHNlO1xuICBwdWJsaWMgZGFuZ2VyTGV2ZWwgPSAwO1xuXG4gIHByaXZhdGUgY2F1Z2h0ID0gZmFsc2U7XG5cbiAgY29uc3RydWN0b3Ioc2NlbmU6IFRIUkVFLlNjZW5lLCBoYW5kVGVtcGxhdGU6IFRIUkVFLkdyb3VwKSB7XG4gICAgLy8gQ2xvbmUgc2Vjb25kYXJ5IGhhbmQgdmlhIFNrZWxldG9uVXRpbHMgc28gYm90aCBTa2lubmVkTWVzaGVzIGhhdmUgaW5kZXBlbmRlbnQgYm9uZSByaWdzXG4gICAgY29uc3Qgc2Vjb25kYXJ5Q2xvbmUgPSBTa2VsZXRvblV0aWxzLmNsb25lKGhhbmRUZW1wbGF0ZSkgYXMgVEhSRUUuR3JvdXA7XG4gICAgdGhpcy5wcmltYXJ5ID0gbmV3IFNpbmdsZUNoZWZIYW5kKHNjZW5lLCBoYW5kVGVtcGxhdGUsIDEpO1xuICAgIHRoaXMuc2Vjb25kYXJ5ID0gbmV3IFNpbmdsZUNoZWZIYW5kKHNjZW5lLCBzZWNvbmRhcnlDbG9uZSwgLTEpO1xuICAgIHRoaXMucmVzZXQoKTtcbiAgfVxuXG4gIC8vIENvbXBhdGliaWxpdHkgZ2V0dGVycyByZWZsZWN0aW5nIHRoZSBtb3N0IHVyZ2VudCBhY3RpdmUgaGFuZFxuICBwdWJsaWMgZ2V0IHJvb3QoKTogVEhSRUUuR3JvdXAge1xuICAgIHJldHVybiB0aGlzLmdldExlYWRIYW5kKCkucm9vdDtcbiAgfVxuXG4gIHB1YmxpYyBnZXQgc3RhdGUoKTogSGFuZFN0YXRlIHtcbiAgICBpZiAodGhpcy5wcmltYXJ5LnN0YXRlID09PSAnbHVuZ2luZycgfHwgKHRoaXMuc2Vjb25kYXJ5LmFjdGl2ZSAmJiB0aGlzLnNlY29uZGFyeS5zdGF0ZSA9PT0gJ2x1bmdpbmcnKSkge1xuICAgICAgcmV0dXJuICdsdW5naW5nJztcbiAgICB9XG4gICAgaWYgKHRoaXMucHJpbWFyeS5zdGF0ZSA9PT0gJ3RlbGVncmFwaCcgfHwgKHRoaXMuc2Vjb25kYXJ5LmFjdGl2ZSAmJiB0aGlzLnNlY29uZGFyeS5zdGF0ZSA9PT0gJ3RlbGVncmFwaCcpKSB7XG4gICAgICByZXR1cm4gJ3RlbGVncmFwaCc7XG4gICAgfVxuICAgIHJldHVybiB0aGlzLnByaW1hcnkuc3RhdGU7XG4gIH1cblxuICBwdWJsaWMgZ2V0IHNsYW1TdHlsZSgpOiBTbGFtU3R5bGUge1xuICAgIHJldHVybiB0aGlzLmdldExlYWRIYW5kKCkuc2xhbVN0eWxlO1xuICB9XG5cbiAgcHVibGljIGdldCBzaWRlKCk6IEhhbmRTaWRlIHtcbiAgICByZXR1cm4gdGhpcy5nZXRMZWFkSGFuZCgpLnNpZGU7XG4gIH1cblxuICBwdWJsaWMgZ2V0IGN1cnJlbnRUZWxlZ3JhcGhEdXJhdGlvbigpOiBudW1iZXIge1xuICAgIHJldHVybiB0aGlzLmdldExlYWRIYW5kKCkuY3VycmVudFRlbGVncmFwaER1cmF0aW9uO1xuICB9XG5cbiAgcHVibGljIGdldCBjdXJyZW50THVuZ2VEdXJhdGlvbigpOiBudW1iZXIge1xuICAgIHJldHVybiB0aGlzLmdldExlYWRIYW5kKCkuY3VycmVudEx1bmdlRHVyYXRpb247XG4gIH1cblxuICBwdWJsaWMgZ2V0IGRpc3RhbmNlQmVoaW5kKCk6IG51bWJlciB7XG4gICAgcmV0dXJuIHRoaXMuc2Vjb25kYXJ5LmFjdGl2ZVxuICAgICAgPyBNYXRoLm1pbih0aGlzLnByaW1hcnkuZGlzdGFuY2VCZWhpbmQsIHRoaXMuc2Vjb25kYXJ5LmRpc3RhbmNlQmVoaW5kKVxuICAgICAgOiB0aGlzLnByaW1hcnkuZGlzdGFuY2VCZWhpbmQ7XG4gIH1cblxuICBwdWJsaWMgZ2V0IGFjdGl2ZUhhbmRzQ291bnQoKTogbnVtYmVyIHtcbiAgICByZXR1cm4gdGhpcy5kdWFsSGFuZHNBY3RpdmUgPyAyIDogMTtcbiAgfVxuXG4gIHByaXZhdGUgZ2V0TGVhZEhhbmQoKTogU2luZ2xlQ2hlZkhhbmQge1xuICAgIGlmICghdGhpcy5zZWNvbmRhcnkuYWN0aXZlKSByZXR1cm4gdGhpcy5wcmltYXJ5O1xuICAgIGlmICh0aGlzLnNlY29uZGFyeS5zdGF0ZSA9PT0gJ3RlbGVncmFwaCcgJiYgdGhpcy5wcmltYXJ5LnN0YXRlICE9PSAndGVsZWdyYXBoJykgcmV0dXJuIHRoaXMuc2Vjb25kYXJ5O1xuICAgIGlmICh0aGlzLnNlY29uZGFyeS5zdGF0ZSA9PT0gJ2x1bmdpbmcnICYmIHRoaXMucHJpbWFyeS5zdGF0ZSAhPT0gJ2x1bmdpbmcnKSByZXR1cm4gdGhpcy5zZWNvbmRhcnk7XG4gICAgcmV0dXJuIHRoaXMucHJpbWFyeTtcbiAgfVxuXG4gIHB1YmxpYyByZXNldCgpOiB2b2lkIHtcbiAgICB0aGlzLnNwZWVkTGV2ZWwgPSAxO1xuICAgIHRoaXMuZHVhbEhhbmRzQWN0aXZlID0gZmFsc2U7XG4gICAgdGhpcy5pc0RvdWJsZVNsYW1UZWxlZ3JhcGggPSBmYWxzZTtcbiAgICB0aGlzLmRhbmdlckxldmVsID0gMDtcbiAgICB0aGlzLmNhdWdodCA9IGZhbHNlO1xuICAgIHRoaXMucHJpbWFyeS5yZXNldCgxLCB0cnVlKTtcbiAgICB0aGlzLnNlY29uZGFyeS5yZXNldCgtMSwgZmFsc2UpO1xuICB9XG5cbiAgcHVibGljIHB1c2hCYWNrKGFtb3VudDogbnVtYmVyKTogdm9pZCB7XG4gICAgdGhpcy5wcmltYXJ5LnB1c2hCYWNrKGFtb3VudCk7XG4gICAgaWYgKHRoaXMuc2Vjb25kYXJ5LmFjdGl2ZSkgdGhpcy5zZWNvbmRhcnkucHVzaEJhY2soYW1vdW50ICogMC44NSk7XG4gIH1cblxuICBwdWJsaWMgcHVsbENsb3NlcihhbW91bnQ6IG51bWJlcik6IHZvaWQge1xuICAgIHRoaXMucHJpbWFyeS5wdWxsQ2xvc2VyKGFtb3VudCk7XG4gICAgaWYgKHRoaXMuc2Vjb25kYXJ5LmFjdGl2ZSkgdGhpcy5zZWNvbmRhcnkucHVsbENsb3NlcihhbW91bnQpO1xuICB9XG5cbiAgcHVibGljIHVwZGF0ZUlkbGUodGltZTogbnVtYmVyKTogdm9pZCB7XG4gICAgdGhpcy5kYW5nZXJMZXZlbCA9IDA7XG4gICAgdGhpcy5wcmltYXJ5LnVwZGF0ZUlkbGUodGltZSk7XG4gICAgdGhpcy5zZWNvbmRhcnkuc2V0VmlzaWJsZShmYWxzZSk7XG4gIH1cblxuICBwcml2YXRlIGxhdW5jaFNpbmdsZUF0dGFjayhcbiAgICBoYW5kOiBTaW5nbGVDaGVmSGFuZCxcbiAgICBvdGhlcjogU2luZ2xlQ2hlZkhhbmQsXG4gICAgZGlmZmljdWx0eTogbnVtYmVyLFxuICAgIHBsYXllclg6IG51bWJlcixcbiAgICBwbGF5ZXJaOiBudW1iZXIsXG4gICAgcGxheWVyVno6IG51bWJlcixcbiAgICBjYWxsYmFja3M6IEhhbmRVcGRhdGVDYWxsYmFja3MsXG4gICk6IHZvaWQge1xuICAgIGhhbmQucGlja1NsYW1Qcm9maWxlKGRpZmZpY3VsdHksIHRoaXMuc3BlZWRMZXZlbCk7XG4gICAgY29uc3QgbGVhZFRpbWUgPSByYW5kUmFuZ2UoMC4xNiwgMC4zMCk7XG4gICAgY29uc3QgbGF0ZXJhbEppdHRlciA9IHJhbmRSYW5nZSgtMC4xOCwgMC4xOCk7XG4gICAgbGV0IHRhcmdldFggPSBUSFJFRS5NYXRoVXRpbHMuY2xhbXAocGxheWVyWCArIGxhdGVyYWxKaXR0ZXIsIC0yLjE1LCAyLjE1KTtcblxuICAgIC8vIElmIHRoZSBvdGhlciBoYW5kIGlzIGN1cnJlbnRseSB0ZWxlZ3JhcGhpbmcvbHVuZ2luZywga2VlcCBob3Jpem9udGFsIHNlcGFyYXRpb24gc28gdGhlcmUncyBhbHdheXMgcm9vbSB0byBkb2RnZVxuICAgIGlmIChvdGhlci5hY3RpdmUgJiYgKG90aGVyLnN0YXRlID09PSAndGVsZWdyYXBoJyB8fCBvdGhlci5zdGF0ZSA9PT0gJ2x1bmdpbmcnKSkge1xuICAgICAgY29uc3Qgb3RoZXJYID0gb3RoZXIud2FybmluZ0dyb3VwLnBvc2l0aW9uLng7XG4gICAgICBpZiAoTWF0aC5hYnModGFyZ2V0WCAtIG90aGVyWCkgPCAxLjQ1KSB7XG4gICAgICAgIHRhcmdldFggPSBvdGhlclggPj0gMCA/IFRIUkVFLk1hdGhVdGlscy5jbGFtcChvdGhlclggLSAxLjYyLCAtMi4wLCAyLjApIDogVEhSRUUuTWF0aFV0aWxzLmNsYW1wKG90aGVyWCArIDEuNjIsIC0yLjAsIDIuMCk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgY29uc3QgdGFyZ2V0WiA9IHBsYXllclogKyBNYXRoLm1pbigtMC41NSwgcGxheWVyVnogKiBsZWFkVGltZSk7XG4gICAgaGFuZC5zdGFydFRlbGVncmFwaCh0YXJnZXRYLCB0YXJnZXRaLCBmYWxzZSk7XG4gICAgY2FsbGJhY2tzLm9uV2FybmluZyhoYW5kLnNsYW1TdHlsZSwgZmFsc2UpO1xuICB9XG5cbiAgcHJpdmF0ZSBsYXVuY2hEb3VibGVTbGFtKFxuICAgIGRpZmZpY3VsdHk6IG51bWJlcixcbiAgICBwbGF5ZXJYOiBudW1iZXIsXG4gICAgcGxheWVyWjogbnVtYmVyLFxuICAgIHBsYXllclZ6OiBudW1iZXIsXG4gICAgY2FsbGJhY2tzOiBIYW5kVXBkYXRlQ2FsbGJhY2tzLFxuICApOiB2b2lkIHtcbiAgICAvLyBQaWNrIGEgZmFpciAyLWxhbmUgcGluY2VyIGZvcm1hdGlvbiB0aGF0IEFMV0FZUyBsZWF2ZXMgMSBzYWZlIGxhbmUgKD49IDEuNTVtIGF3YXkgZnJvbSBib3RoIGhhbmRzKVxuICAgIC8vIEZvcm1hdGlvbnM6IFtsZWZ0SGFuZFgsIHJpZ2h0SGFuZFhdXG4gICAgY29uc3QgZm9ybWF0aW9uczogQXJyYXk8W251bWJlciwgbnVtYmVyLCBudW1iZXJdPiA9IFtcbiAgICAgIFtMQU5FX1hbMF0sIExBTkVfWFsyXSwgTEFORV9YWzFdXSwgLy8gT3V0ZXIgcGluY2VyOiBjZW50ZXIgc2FmZVxuICAgICAgW0xBTkVfWFswXSwgTEFORV9YWzFdLCBMQU5FX1hbMl1dLCAvLyBMZWZ0K0NlbnRlcjogcmlnaHQgc2FmZVxuICAgICAgW0xBTkVfWFsxXSwgTEFORV9YWzJdLCBMQU5FX1hbMF1dLCAvLyBDZW50ZXIrUmlnaHQ6IGxlZnQgc2FmZVxuICAgIF07XG5cbiAgICAvLyBQcmVmZXIgYSBmb3JtYXRpb24gdGhhdCB0aHJlYXRlbnMgdGhlIHBsYXllcidzIGN1cnJlbnQgbGFuZSB3aGlsZSBrZWVwaW5nIGFuIGFkamFjZW50IGxhbmUgc2FmZVxuICAgIGNvbnN0IHBsYXllckxhbmUgPSBwbGF5ZXJYIDwgLTAuNzUgPyAwIDogcGxheWVyWCA+IDAuNzUgPyAyIDogMTtcbiAgICBjb25zdCB0aHJlYXRlbmluZyA9IGZvcm1hdGlvbnMuZmlsdGVyKChbLCAsIHNhZmVYXSkgPT4gc2FmZVggIT09IExBTkVfWFtwbGF5ZXJMYW5lXSk7XG4gICAgY29uc3QgcG9vbCA9IHRocmVhdGVuaW5nLmxlbmd0aCA+IDAgPyB0aHJlYXRlbmluZyA6IGZvcm1hdGlvbnM7XG4gICAgY29uc3QgW2xlZnRYLCByaWdodFhdID0gcG9vbFtNYXRoLmZsb29yKE1hdGgucmFuZG9tKCkgKiBwb29sLmxlbmd0aCldO1xuXG4gICAgLy8gVXNlIG5vcm1hbCBvciBoZWF2eSBwcm9maWxlIHNvIHNpbXVsdGFuZW91cyBkb3VibGUgc2xhbSBmZWVscyBpbXBhY3RmdWwgYW5kIGZhaXJcbiAgICBjb25zdCBzdHlsZTogU2xhbVN0eWxlID0gTWF0aC5yYW5kb20oKSA8IDAuMzUgPyAnaGVhdnknIDogJ25vcm1hbCc7XG4gICAgdGhpcy5wcmltYXJ5LnBpY2tTbGFtUHJvZmlsZShkaWZmaWN1bHR5LCB0aGlzLnNwZWVkTGV2ZWwsIHN0eWxlKTtcbiAgICB0aGlzLnNlY29uZGFyeS5waWNrU2xhbVByb2ZpbGUoZGlmZmljdWx0eSwgdGhpcy5zcGVlZExldmVsLCBzdHlsZSk7XG5cbiAgICAvLyBHaXZlIGRvdWJsZSBzbGFtIGEgdGlueSArMC4wOHMgcmVhZGFiaWxpdHkgYnVtcCBvdmVyIHNpbmdsZSBzbGFtIHNvIHBsYXllciBjYW4gc3BvdCB0aGUgc2FmZSBsYW5lIGNsZWFubHlcbiAgICBjb25zdCBzeW5jZWRUZWxlID0gTWF0aC5tYXgoMC4zMiwgdGhpcy5wcmltYXJ5LmN1cnJlbnRUZWxlZ3JhcGhEdXJhdGlvbiArIDAuMDgpO1xuICAgIGNvbnN0IHN5bmNlZEx1bmdlID0gdGhpcy5wcmltYXJ5LmN1cnJlbnRMdW5nZUR1cmF0aW9uO1xuICAgIGNvbnN0IGxlYWRUaW1lID0gcmFuZFJhbmdlKDAuMTgsIDAuMjgpO1xuICAgIGNvbnN0IHRhcmdldFogPSBwbGF5ZXJaICsgTWF0aC5taW4oLTAuNTUsIHBsYXllclZ6ICogbGVhZFRpbWUpO1xuXG4gICAgLy8gUHJpbWFyeSBpcyByaWdodCBoYW5kICgrMSksIHNlY29uZGFyeSBpcyBsZWZ0IGhhbmQgKC0xKVxuICAgIHRoaXMucHJpbWFyeS5zdGFydFRlbGVncmFwaChyaWdodFgsIHRhcmdldFosIHRydWUsIHN5bmNlZFRlbGUsIHN5bmNlZEx1bmdlKTtcbiAgICB0aGlzLnNlY29uZGFyeS5zdGFydFRlbGVncmFwaChsZWZ0WCwgdGFyZ2V0WiwgdHJ1ZSwgc3luY2VkVGVsZSwgc3luY2VkTHVuZ2UpO1xuICAgIGNhbGxiYWNrcy5vbldhcm5pbmcoc3R5bGUsIHRydWUpO1xuICB9XG5cbiAgcHVibGljIHVwZGF0ZShcbiAgICBkdDogbnVtYmVyLFxuICAgIGVsYXBzZWQ6IG51bWJlcixcbiAgICBkaXN0YW5jZU1ldGVyczogbnVtYmVyLFxuICAgIHNjb3JlOiBudW1iZXIsXG4gICAgcGxheWVyWDogbnVtYmVyLFxuICAgIHBsYXllclk6IG51bWJlcixcbiAgICBwbGF5ZXJaOiBudW1iZXIsXG4gICAgcGxheWVyVno6IG51bWJlcixcbiAgICBjb3ZlclpvbmU6IENvdmVyWm9uZSB8IG51bGwsXG4gICAgaXNJbnZpbmNpYmxlOiBib29sZWFuLFxuICAgIGNhbGxiYWNrczogSGFuZFVwZGF0ZUNhbGxiYWNrcyxcbiAgKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuY2F1Z2h0KSByZXR1cm47XG5cbiAgICAvLyBTbGlnaHRseSBnZW50bGVyIGxldmVsIHJhbXAgYmVmb3JlIDIwMDBtLCB0aGVuIG5vcm1hbCByYW1wIGFmdGVyIDIwMDBtXG4gICAgY29uc3QgZWFybHlFYXNlRmFjdG9yID0gMSAtIFRIUkVFLk1hdGhVdGlscy5jbGFtcChkaXN0YW5jZU1ldGVycyAvIDIwMDAsIDAsIDEpO1xuICAgIGNvbnN0IGVmZmVjdGl2ZUxldmVsVGltZSA9IGRpc3RhbmNlTWV0ZXJzIDwgMjAwMCA/IGVsYXBzZWQgKiAwLjcyIDogZWxhcHNlZCAtIDQwICsgKGRpc3RhbmNlTWV0ZXJzIC0gMjAwMCkgKiAwLjAyO1xuICAgIHRoaXMuc3BlZWRMZXZlbCA9IDEgKyBNYXRoLm1heCgwLCBNYXRoLmZsb29yKGVmZmVjdGl2ZUxldmVsVGltZSAvIDEyKSk7XG4gICAgY29uc3QgZGlmZmljdWx0eSA9IE1hdGgubWluKDEuMCwgTWF0aC5tYXgoZWxhcHNlZCAvIDExNSwgZGlzdGFuY2VNZXRlcnMgLyAyNjAwKSk7XG5cbiAgICAvLyBBY3RpdmF0ZSBCT1RIIGNoZWYgaGFuZHMgb25jZSBzY29yZSByZWFjaGVzIH41MDAwKyFcbiAgICBpZiAoIXRoaXMuZHVhbEhhbmRzQWN0aXZlICYmIHNjb3JlID49IERVQUxfSEFORFNfU0NPUkVfVEhSRVNIT0xEKSB7XG4gICAgICB0aGlzLmR1YWxIYW5kc0FjdGl2ZSA9IHRydWU7XG4gICAgICAvLyBMb2NrIHByaW1hcnkgdG8gcmlnaHQgc2lkZSAoKzEpIGFuZCBzZWNvbmRhcnkgdG8gbGVmdCBzaWRlICgtMSlcbiAgICAgIHRoaXMucHJpbWFyeS5sb2NrU2lkZSA9IHRydWU7XG4gICAgICBpZiAodGhpcy5wcmltYXJ5LnNpZGUgIT09IDEgJiYgdGhpcy5wcmltYXJ5LnN0YXRlID09PSAnc3RhbGtpbmcnKSB7XG4gICAgICAgIHRoaXMucHJpbWFyeS5zZXRTaWRlKDEpO1xuICAgICAgICB0aGlzLnByaW1hcnkuc25hcFRvRW50cnlQb3NlKHBsYXllclopO1xuICAgICAgfVxuICAgICAgdGhpcy5zZWNvbmRhcnkucmVzZXQoLTEsIHRydWUpO1xuICAgICAgdGhpcy5zZWNvbmRhcnkubG9ja1NpZGUgPSB0cnVlO1xuICAgICAgdGhpcy5zZWNvbmRhcnkuc25hcFRvRW50cnlQb3NlKHBsYXllclopO1xuICAgICAgdGhpcy5zZWNvbmRhcnkubHVuZ2VDb29sZG93biA9IHJhbmRSYW5nZSgwLjk1LCAxLjM1KTtcbiAgICAgIGNhbGxiYWNrcy5vbkR1YWxIYW5kc0FjdGl2YXRlPy4oKTtcbiAgICB9XG5cbiAgICAvLyBJZiBwcmltYXJ5IHdhcyBtaWQtYXR0YWNrIG9uIHRoZSBsZWZ0IHdoZW4gZHVhbCBoYW5kcyBhY3RpdmF0ZWQsIG1vdmUgaXQgY2xlYW5seSB0byByaWdodCBvbmNlIHN0YWxraW5nXG4gICAgaWYgKHRoaXMuZHVhbEhhbmRzQWN0aXZlICYmIHRoaXMucHJpbWFyeS5zaWRlICE9PSAxICYmIHRoaXMucHJpbWFyeS5zdGF0ZSA9PT0gJ3N0YWxraW5nJykge1xuICAgICAgdGhpcy5wcmltYXJ5LnNldFNpZGUoMSk7XG4gICAgICB0aGlzLnByaW1hcnkuc25hcFRvRW50cnlQb3NlKHBsYXllclopO1xuICAgIH1cblxuICAgIGNvbnN0IHJlczEgPSB0aGlzLnByaW1hcnkudXBkYXRlKFxuICAgICAgZHQsXG4gICAgICBlbGFwc2VkLFxuICAgICAgZGlmZmljdWx0eSxcbiAgICAgIHRoaXMuc3BlZWRMZXZlbCxcbiAgICAgIGVhcmx5RWFzZUZhY3RvcixcbiAgICAgIHBsYXllclgsXG4gICAgICBwbGF5ZXJZLFxuICAgICAgcGxheWVyWixcbiAgICAgIGNvdmVyWm9uZSxcbiAgICAgIGlzSW52aW5jaWJsZSxcbiAgICAgIGNhbGxiYWNrcyxcbiAgICApO1xuICAgIGlmIChyZXMxID09PSAnY2F1Z2h0Jykge1xuICAgICAgdGhpcy5jYXVnaHQgPSB0cnVlO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIGxldCByZXMyOiAnb2snIHwgJ3JlYWR5X3RvX2F0dGFjaycgfCAnc2xhbW1lZCcgfCAnY2F1Z2h0JyA9ICdvayc7XG4gICAgaWYgKHRoaXMuZHVhbEhhbmRzQWN0aXZlKSB7XG4gICAgICByZXMyID0gdGhpcy5zZWNvbmRhcnkudXBkYXRlKFxuICAgICAgICBkdCxcbiAgICAgICAgZWxhcHNlZCxcbiAgICAgICAgZGlmZmljdWx0eSxcbiAgICAgICAgdGhpcy5zcGVlZExldmVsLFxuICAgICAgICBlYXJseUVhc2VGYWN0b3IsXG4gICAgICAgIHBsYXllclgsXG4gICAgICAgIHBsYXllclksXG4gICAgICAgIHBsYXllclosXG4gICAgICAgIGNvdmVyWm9uZSxcbiAgICAgICAgaXNJbnZpbmNpYmxlLFxuICAgICAgICBjYWxsYmFja3MsXG4gICAgICApO1xuICAgICAgaWYgKHJlczIgPT09ICdjYXVnaHQnKSB7XG4gICAgICAgIHRoaXMuY2F1Z2h0ID0gdHJ1ZTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIENvb3JkaW5hdGUgYXR0YWNrc1xuICAgIGlmICghdGhpcy5kdWFsSGFuZHNBY3RpdmUpIHtcbiAgICAgIGlmIChyZXMxID09PSAncmVhZHlfdG9fYXR0YWNrJykge1xuICAgICAgICB0aGlzLmxhdW5jaFNpbmdsZUF0dGFjayh0aGlzLnByaW1hcnksIHRoaXMuc2Vjb25kYXJ5LCBkaWZmaWN1bHR5LCBwbGF5ZXJYLCBwbGF5ZXJaLCBwbGF5ZXJWeiwgY2FsbGJhY2tzKTtcbiAgICAgIH1cbiAgICB9IGVsc2Uge1xuICAgICAgLy8gRHVhbC1oYW5kIGNvb3JkaW5hdGlvbjpcbiAgICAgIC8vIDEpIElmIG9uZSBoYW5kIGlzIHJlYWR5IGFuZCB0aGUgb3RoZXIgaXMgYWxzbyBzdGFsa2luZyAmIGNsb3NlIHRvIHJlYWR5LCB+MzglIGNoYW5jZSBvZiBjb29yZGluYXRlZCBkb3VibGUtaGFuZCBzbGFtIVxuICAgICAgLy8gMikgT3RoZXJ3aXNlIGFsdGVybmF0aW5nIHF1aWNrLXN1Y2Nlc3Npb24gYXR0YWNrcyFcbiAgICAgIGNvbnN0IHByaW1hcnlSZWFkeSA9IHJlczEgPT09ICdyZWFkeV90b19hdHRhY2snO1xuICAgICAgY29uc3Qgc2Vjb25kYXJ5UmVhZHkgPSByZXMyID09PSAncmVhZHlfdG9fYXR0YWNrJztcblxuICAgICAgaWYgKHByaW1hcnlSZWFkeSAmJiBzZWNvbmRhcnlSZWFkeSkge1xuICAgICAgICB0aGlzLmxhdW5jaERvdWJsZVNsYW0oZGlmZmljdWx0eSwgcGxheWVyWCwgcGxheWVyWiwgcGxheWVyVnosIGNhbGxiYWNrcyk7XG4gICAgICB9IGVsc2UgaWYgKHByaW1hcnlSZWFkeSkge1xuICAgICAgICBpZiAodGhpcy5zZWNvbmRhcnkuc3RhdGUgPT09ICdzdGFsa2luZycgJiYgTWF0aC5yYW5kb20oKSA8IDAuMzgpIHtcbiAgICAgICAgICB0aGlzLmxhdW5jaERvdWJsZVNsYW0oZGlmZmljdWx0eSwgcGxheWVyWCwgcGxheWVyWiwgcGxheWVyVnosIGNhbGxiYWNrcyk7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgdGhpcy5sYXVuY2hTaW5nbGVBdHRhY2sodGhpcy5wcmltYXJ5LCB0aGlzLnNlY29uZGFyeSwgZGlmZmljdWx0eSwgcGxheWVyWCwgcGxheWVyWiwgcGxheWVyVnosIGNhbGxiYWNrcyk7XG4gICAgICAgICAgLy8gU3RhZ2dlciBzZWNvbmRhcnkgaGFuZCBmb3IgYnJpc2sgYWx0ZXJuYXRpbmcgZm9sbG93LXVwIGlmIGl0J3Mgc3RhbGtpbmdcbiAgICAgICAgICBpZiAodGhpcy5zZWNvbmRhcnkuc3RhdGUgPT09ICdzdGFsa2luZycpIHtcbiAgICAgICAgICAgIHRoaXMuc2Vjb25kYXJ5Lmx1bmdlQ29vbGRvd24gPSBNYXRoLm1heCgwLjQ2LCBNYXRoLm1pbih0aGlzLnNlY29uZGFyeS5sdW5nZUNvb2xkb3duLCByYW5kUmFuZ2UoMC41MiwgMC44NSkpKTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH0gZWxzZSBpZiAoc2Vjb25kYXJ5UmVhZHkpIHtcbiAgICAgICAgaWYgKHRoaXMucHJpbWFyeS5zdGF0ZSA9PT0gJ3N0YWxraW5nJyAmJiBNYXRoLnJhbmRvbSgpIDwgMC4zOCkge1xuICAgICAgICAgIHRoaXMubGF1bmNoRG91YmxlU2xhbShkaWZmaWN1bHR5LCBwbGF5ZXJYLCBwbGF5ZXJaLCBwbGF5ZXJWeiwgY2FsbGJhY2tzKTtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICB0aGlzLmxhdW5jaFNpbmdsZUF0dGFjayh0aGlzLnNlY29uZGFyeSwgdGhpcy5wcmltYXJ5LCBkaWZmaWN1bHR5LCBwbGF5ZXJYLCBwbGF5ZXJaLCBwbGF5ZXJWeiwgY2FsbGJhY2tzKTtcbiAgICAgICAgICBpZiAodGhpcy5wcmltYXJ5LnN0YXRlID09PSAnc3RhbGtpbmcnKSB7XG4gICAgICAgICAgICB0aGlzLnByaW1hcnkubHVuZ2VDb29sZG93biA9IE1hdGgubWF4KDAuNDYsIE1hdGgubWluKHRoaXMucHJpbWFyeS5sdW5nZUNvb2xkb3duLCByYW5kUmFuZ2UoMC41MiwgMC44NSkpKTtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG5cbiAgICB0aGlzLmlzRG91YmxlU2xhbVRlbGVncmFwaCA9XG4gICAgICB0aGlzLmR1YWxIYW5kc0FjdGl2ZSAmJlxuICAgICAgdGhpcy5wcmltYXJ5LnN0YXRlID09PSAndGVsZWdyYXBoJyAmJlxuICAgICAgdGhpcy5zZWNvbmRhcnkuc3RhdGUgPT09ICd0ZWxlZ3JhcGgnO1xuXG4gICAgdGhpcy5kYW5nZXJMZXZlbCA9IHRoaXMuZHVhbEhhbmRzQWN0aXZlXG4gICAgICA/IE1hdGgubWF4KHRoaXMucHJpbWFyeS5kYW5nZXJMZXZlbCwgdGhpcy5zZWNvbmRhcnkuZGFuZ2VyTGV2ZWwpXG4gICAgICA6IHRoaXMucHJpbWFyeS5kYW5nZXJMZXZlbDtcbiAgfVxufVxuIiwgImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcbmltcG9ydCB0eXBlIHsgRGVhdGhDYXVzZSB9IGZyb20gJy4vdHlwZXMuanMnO1xuXG5pbnRlcmZhY2UgU2hlbGxTaGFyZCB7XG4gIG1lc2g6IFRIUkVFLk1lc2g7XG4gIHZ4OiBudW1iZXI7XG4gIHZ5OiBudW1iZXI7XG4gIHZ6OiBudW1iZXI7XG4gIHJ4OiBudW1iZXI7XG4gIHJ5OiBudW1iZXI7XG4gIHJ6OiBudW1iZXI7XG4gIHJlc3RZOiBudW1iZXI7XG4gIGJvdW5jZXM6IG51bWJlcjtcbiAgYWN0aXZlOiBib29sZWFuO1xufVxuXG5pbnRlcmZhY2UgU3BsYXNoRHJvcGxldCB7XG4gIG1lc2g6IFRIUkVFLk1lc2g7XG4gIHZ4OiBudW1iZXI7XG4gIHZ5OiBudW1iZXI7XG4gIHZ6OiBudW1iZXI7XG4gIGJhc2VTY2FsZTogbnVtYmVyO1xuICBzcGxhdHRlZDogYm9vbGVhbjtcbiAgYWN0aXZlOiBib29sZWFuO1xufVxuXG5pbnRlcmZhY2UgQWxidW1lbkxvYmUge1xuICBtZXNoOiBUSFJFRS5NZXNoO1xuICBvZmZzZXRYOiBudW1iZXI7XG4gIG9mZnNldFo6IG51bWJlcjtcbiAgdGFyZ2V0U2NhbGVYOiBudW1iZXI7XG4gIHRhcmdldFNjYWxlWjogbnVtYmVyO1xuICBkZWxheTogbnVtYmVyO1xufVxuXG5pbnRlcmZhY2UgRGFzaFB1ZmYge1xuICBtZXNoOiBUSFJFRS5NZXNoO1xuICBtYXQ6IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsO1xuICBsaWZlOiBudW1iZXI7XG4gIG1heExpZmU6IG51bWJlcjtcbn1cblxuaW50ZXJmYWNlIERhc2hBZnRlcmltYWdlIHtcbiAgbWVzaDogVEhSRUUuTWVzaDtcbiAgbWF0OiBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbDtcbiAgbGlmZTogbnVtYmVyO1xuICBtYXhMaWZlOiBudW1iZXI7XG59XG5cbmludGVyZmFjZSBOZWFyTWlzc1NwYXJrIHtcbiAgbWVzaDogVEhSRUUuTWVzaDtcbiAgbWF0OiBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbDtcbiAgdng6IG51bWJlcjtcbiAgdnk6IG51bWJlcjtcbiAgdno6IG51bWJlcjtcbiAgbGlmZTogbnVtYmVyO1xuICBtYXhMaWZlOiBudW1iZXI7XG59XG5cbmludGVyZmFjZSBTd2VhdERyb3Age1xuICBtZXNoOiBUSFJFRS5NZXNoO1xuICBtYXQ6IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsO1xuICB2eDogbnVtYmVyO1xuICB2eTogbnVtYmVyO1xuICB2ejogbnVtYmVyO1xuICBsaWZlOiBudW1iZXI7XG4gIG1heExpZmU6IG51bWJlcjtcbn1cblxuaW50ZXJmYWNlIFN0ZWFtUHVmZkRhdGEge1xuICBiYXNlWDogbnVtYmVyO1xuICBwaGFzZTogbnVtYmVyO1xuICBzcGVlZDogbnVtYmVyO1xuICB6T2Zmc2V0OiBudW1iZXI7XG59XG5cbmV4cG9ydCBjbGFzcyBFZ2dFZmZlY3RzIHtcbiAgcHVibGljIHJlYWRvbmx5IGdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG5cbiAgcHJpdmF0ZSByZWFkb25seSBzaGFyZHM6IFNoZWxsU2hhcmRbXSA9IFtdO1xuICBwcml2YXRlIHJlYWRvbmx5IGRyb3BsZXRzOiBTcGxhc2hEcm9wbGV0W10gPSBbXTtcbiAgcHJpdmF0ZSByZWFkb25seSBhbGJ1bWVuTG9iZXM6IEFsYnVtZW5Mb2JlW10gPSBbXTtcbiAgcHJpdmF0ZSByZWFkb25seSB5b2xrTWVzaDogVEhSRUUuTWVzaDtcbiAgcHJpdmF0ZSByZWFkb25seSB5b2xrSGlnaGxpZ2h0OiBUSFJFRS5NZXNoO1xuICBwcml2YXRlIHJlYWRvbmx5IHNwbGFzaENyb3duOiBUSFJFRS5NZXNoO1xuICBwcml2YXRlIHJlYWRvbmx5IHNwbGFzaENyb3duTWF0OiBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbDtcbiAgcHJpdmF0ZSByZWFkb25seSBjcmFja1JpbmdJbm5lcjogVEhSRUUuTWVzaDtcbiAgcHJpdmF0ZSByZWFkb25seSBjcmFja1JpbmdJbm5lck1hdDogVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWw7XG4gIHByaXZhdGUgcmVhZG9ubHkgY3JhY2tSaW5nT3V0ZXI6IFRIUkVFLk1lc2g7XG4gIHByaXZhdGUgcmVhZG9ubHkgY3JhY2tSaW5nT3V0ZXJNYXQ6IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsO1xuICBwcml2YXRlIHJlYWRvbmx5IGNyYWNrU2xhc2hQbGFuZTogVEhSRUUuTWVzaDtcbiAgcHJpdmF0ZSByZWFkb25seSBjcmFja1NsYXNoTWF0OiBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbDtcbiAgcHJpdmF0ZSByZWFkb25seSBkYXNoUHVmZnM6IERhc2hQdWZmW10gPSBbXTtcbiAgcHJpdmF0ZSByZWFkb25seSBhZnRlcmltYWdlczogRGFzaEFmdGVyaW1hZ2VbXSA9IFtdO1xuICBwcml2YXRlIHJlYWRvbmx5IHNwYXJrczogTmVhck1pc3NTcGFya1tdID0gW107XG4gIHByaXZhdGUgcmVhZG9ubHkgc3dlYXREcm9wczogU3dlYXREcm9wW10gPSBbXTtcbiAgcHJpdmF0ZSByZWFkb25seSBzdGVhbVB1ZmZzOiBTdGVhbVB1ZmZEYXRhW10gPSBbXTtcbiAgcHJpdmF0ZSByZWFkb25seSBzdGVhbUluc3RhbmNlZDogVEhSRUUuSW5zdGFuY2VkTWVzaDtcbiAgcHJpdmF0ZSByZWFkb25seSB0bXBNYXQ0ID0gbmV3IFRIUkVFLk1hdHJpeDQoKTtcbiAgcHJpdmF0ZSByZWFkb25seSB0bXBQb3MgPSBuZXcgVEhSRUUuVmVjdG9yMygpO1xuICBwcml2YXRlIHJlYWRvbmx5IHRtcFF1YXQgPSBuZXcgVEhSRUUuUXVhdGVybmlvbigpO1xuICBwcml2YXRlIHJlYWRvbmx5IHRtcFNjYWxlID0gbmV3IFRIUkVFLlZlY3RvcjMoKTtcblxuICBwcml2YXRlIHJlYWRvbmx5IHNob2NrUmluZzogVEhSRUUuTWVzaDtcbiAgcHJpdmF0ZSByZWFkb25seSBzaG9ja1JpbmdNYXQ6IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsO1xuICBwcml2YXRlIHNob2NrTGlmZSA9IDA7XG4gIHByaXZhdGUgcmVhZG9ubHkgc2hvY2tNYXhMaWZlID0gMC4zODtcblxuICBwcml2YXRlIHJlYWRvbmx5IGVnZ0F1cmE6IFRIUkVFLk1lc2g7XG4gIHByaXZhdGUgcmVhZG9ubHkgZWdnQXVyYU1hdDogVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWw7XG4gIHByaXZhdGUgcmVhZG9ubHkgZWdnU2hlbGxHbG93OiBUSFJFRS5NZXNoO1xuICBwcml2YXRlIHJlYWRvbmx5IGVnZ1NoZWxsR2xvd01hdDogVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWw7XG4gIHByaXZhdGUgcmVhZG9ubHkgZWdnU2hhZG93OiBUSFJFRS5NZXNoO1xuICBwcml2YXRlIHJlYWRvbmx5IGVnZ1NoYWRvd01hdDogVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWw7XG5cbiAgcHJpdmF0ZSBzcGxhdFRpbWVyID0gMDtcbiAgcHJpdmF0ZSBzcGxhdEFjdGl2ZSA9IGZhbHNlO1xuICBwcml2YXRlIHlvbGtMYW5kZWQgPSBmYWxzZTtcbiAgcHJpdmF0ZSB5b2xrTGFuZFRpbWVyID0gMDtcbiAgcHJpdmF0ZSB5b2xrVnggPSAwO1xuICBwcml2YXRlIHlvbGtWeSA9IDA7XG4gIHByaXZhdGUgeW9sa1Z6ID0gMDtcbiAgcHJpdmF0ZSB5b2xrQmFzZVggPSAwO1xuICBwcml2YXRlIHlvbGtCYXNlWiA9IDA7XG4gIHByaXZhdGUgZGFzaEN1cnNvciA9IDA7XG4gIHByaXZhdGUgYWZ0ZXJpbWFnZUN1cnNvciA9IDA7XG4gIHByaXZhdGUgc3dlYXRDdXJzb3IgPSAwO1xuICBwcml2YXRlIHN3ZWF0Q29vbGRvd24gPSAwO1xuXG4gIGNvbnN0cnVjdG9yKHNjZW5lOiBUSFJFRS5TY2VuZSkge1xuICAgIC8vIDEuIFByZS1wb29sZWQgZWdnc2hlbGwgc2hhcmRzICgyIGhlcm8gc3BsaXR0aW5nIGhhbHZlcyArIDQyIHZhcmllZCBjdXJ2ZWQgY2Fwcywgd2VkZ2VzLCBhbmQgY3Jpc3AgY2hpcHMpXG4gICAgY29uc3QgaGVyb0hhbGZHZW8gPSBuZXcgVEhSRUUuU3BoZXJlR2VvbWV0cnkoMC4zMSwgMTQsIDEwLCAwLCBNYXRoLlBJICogMiwgMCwgTWF0aC5QSSAqIDAuNTQpO1xuICAgIGhlcm9IYWxmR2VvLnNjYWxlKDAuOTUsIDEuMjQsIDAuOTUpO1xuICAgIGNvbnN0IGxhcmdlU2hhcmRHZW8gPSBuZXcgVEhSRUUuU3BoZXJlR2VvbWV0cnkoMC4yNCwgNywgNSwgMCwgTWF0aC5QSSAqIDAuODUsIDAuMjUsIE1hdGguUEkgKiAwLjYyKTtcbiAgICBjb25zdCBtZWRTaGFyZEdlbyA9IG5ldyBUSFJFRS5TcGhlcmVHZW9tZXRyeSgwLjE3LCA1LCA0LCAwLCBNYXRoLlBJICogMC41OCwgMC4zNSwgTWF0aC5QSSAqIDAuNTIpO1xuICAgIGNvbnN0IGNoaXBHZW8gPSBuZXcgVEhSRUUuVGV0cmFoZWRyb25HZW9tZXRyeSgwLjA4NSwgMCk7XG4gICAgY2hpcEdlby5zY2FsZSgxLjI1LCAwLjMyLCAxLjApO1xuXG4gICAgY29uc3Qgc2hhcmRNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4ZmJmNGU2LFxuICAgICAgcm91Z2huZXNzOiAwLjMwLFxuICAgICAgbWV0YWxuZXNzOiAwLjAsXG4gICAgICBzaWRlOiBUSFJFRS5Eb3VibGVTaWRlLFxuICAgIH0pO1xuICAgIGNvbnN0IGlubmVyU2hhcmRNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4ZmZmYWYwLFxuICAgICAgcm91Z2huZXNzOiAwLjI0LFxuICAgICAgbWV0YWxuZXNzOiAwLjAyLFxuICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICB9KTtcblxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMzA7IGkrKykge1xuICAgICAgY29uc3QgZ2VvID0gaSA8IDIgPyBoZXJvSGFsZkdlbyA6IGkgPCA4ID8gbGFyZ2VTaGFyZEdlbyA6IGkgPCAyMCA/IG1lZFNoYXJkR2VvIDogY2hpcEdlbztcbiAgICAgIGNvbnN0IG1hdCA9IGkgPCAyID8gaW5uZXJTaGFyZE1hdCA6IGkgJSAzID09PSAwID8gaW5uZXJTaGFyZE1hdCA6IHNoYXJkTWF0O1xuICAgICAgY29uc3QgbWVzaCA9IG5ldyBUSFJFRS5NZXNoKGdlbywgbWF0KTtcbiAgICAgIG1lc2guY2FzdFNoYWRvdyA9IGkgPCA4O1xuICAgICAgbWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB0aGlzLmdyb3VwLmFkZChtZXNoKTtcbiAgICAgIHRoaXMuc2hhcmRzLnB1c2goe1xuICAgICAgICBtZXNoLFxuICAgICAgICB2eDogMCxcbiAgICAgICAgdnk6IDAsXG4gICAgICAgIHZ6OiAwLFxuICAgICAgICByeDogMCxcbiAgICAgICAgcnk6IDAsXG4gICAgICAgIHJ6OiAwLFxuICAgICAgICByZXN0WTogaSA8IDIgPyAwLjE0IDogaSA8IDggPyAwLjA2NSA6IGkgPCAyMCA/IDAuMDQ1IDogMC4wMjgsXG4gICAgICAgIGJvdW5jZXM6IDAsXG4gICAgICAgIGFjdGl2ZTogZmFsc2UsXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICAvLyAyLiBHbG9zc3kgM0QgZ29sZGVuIGVnZyB5b2xrIGRvbWUgKyBzcGVjdWxhciBoaWdobGlnaHQgKyBtdWx0aS1sb2JlIGFsYnVtZW4gcHVkZGxlXG4gICAgY29uc3QgeW9sa0dlbyA9IG5ldyBUSFJFRS5TcGhlcmVHZW9tZXRyeSgwLjI4LCAxOCwgMTQpO1xuICAgIGNvbnN0IHlvbGtNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4ZmZhNDEyLFxuICAgICAgZW1pc3NpdmU6IDB4N2MzNDAwLFxuICAgICAgZW1pc3NpdmVJbnRlbnNpdHk6IDAuMjgsXG4gICAgICByb3VnaG5lc3M6IDAuMDYsXG4gICAgICBtZXRhbG5lc3M6IDAuMDgsXG4gICAgfSk7XG4gICAgdGhpcy55b2xrTWVzaCA9IG5ldyBUSFJFRS5NZXNoKHlvbGtHZW8sIHlvbGtNYXQpO1xuICAgIHRoaXMueW9sa01lc2guY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgdGhpcy55b2xrTWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5ncm91cC5hZGQodGhpcy55b2xrTWVzaCk7XG5cbiAgICBjb25zdCBoaWdobGlnaHRHZW8gPSBuZXcgVEhSRUUuU3BoZXJlR2VvbWV0cnkoMC4wODUsIDEwLCA4KTtcbiAgICBjb25zdCBoaWdobGlnaHRNYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4ZmZmNmQ2LFxuICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICBvcGFjaXR5OiAwLjcyLFxuICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgfSk7XG4gICAgdGhpcy55b2xrSGlnaGxpZ2h0ID0gbmV3IFRIUkVFLk1lc2goaGlnaGxpZ2h0R2VvLCBoaWdobGlnaHRNYXQpO1xuICAgIHRoaXMueW9sa0hpZ2hsaWdodC52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5ncm91cC5hZGQodGhpcy55b2xrSGlnaGxpZ2h0KTtcblxuICAgIGNvbnN0IHdoaXRlR2VvID0gbmV3IFRIUkVFLkNpcmNsZUdlb21ldHJ5KDAuNjIsIDIwKTtcbiAgICBjb25zdCB3aGl0ZU1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHhmZmZkZjYsXG4gICAgICBlbWlzc2l2ZTogMHgzYTMyMjgsXG4gICAgICBlbWlzc2l2ZUludGVuc2l0eTogMC4xNCxcbiAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgb3BhY2l0eTogMC43OCxcbiAgICAgIHJvdWdobmVzczogMC4wNSxcbiAgICAgIG1ldGFsbmVzczogMC4wOCxcbiAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgIH0pO1xuICAgIGNvbnN0IGxvYmVDb25maWdzID0gW1xuICAgICAgeyBveDogMC4wLCBvejogMC4wLCBzeDogMS40OCwgc3o6IDEuMzgsIGRlbGF5OiAwLjAgfSxcbiAgICAgIHsgb3g6IDAuNDIsIG96OiAtMC4yNiwgc3g6IDAuOTIsIHN6OiAwLjc2LCBkZWxheTogMC4wMyB9LFxuICAgICAgeyBveDogLTAuNDUsIG96OiAwLjIyLCBzeDogMC44OCwgc3o6IDAuNzIsIGRlbGF5OiAwLjA0IH0sXG4gICAgICB7IG94OiAwLjI0LCBvejogMC40NCwgc3g6IDAuNzgsIHN6OiAwLjY0LCBkZWxheTogMC4wNiB9LFxuICAgICAgeyBveDogLTAuMjgsIG96OiAtMC40Miwgc3g6IDAuODIsIHN6OiAwLjY4LCBkZWxheTogMC4wNSB9LFxuICAgIF07XG4gICAgZm9yIChjb25zdCBjZmcgb2YgbG9iZUNvbmZpZ3MpIHtcbiAgICAgIGNvbnN0IG1lc2ggPSBuZXcgVEhSRUUuTWVzaCh3aGl0ZUdlbywgd2hpdGVNYXQpO1xuICAgICAgbWVzaC5yb3RhdGlvbi54ID0gLU1hdGguUEkgLyAyO1xuICAgICAgbWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB0aGlzLmdyb3VwLmFkZChtZXNoKTtcbiAgICAgIHRoaXMuYWxidW1lbkxvYmVzLnB1c2goe1xuICAgICAgICBtZXNoLFxuICAgICAgICBvZmZzZXRYOiBjZmcub3gsXG4gICAgICAgIG9mZnNldFo6IGNmZy5veixcbiAgICAgICAgdGFyZ2V0U2NhbGVYOiBjZmcuc3gsXG4gICAgICAgIHRhcmdldFNjYWxlWjogY2ZnLnN6LFxuICAgICAgICBkZWxheTogY2ZnLmRlbGF5LFxuICAgICAgfSk7XG4gICAgfVxuXG4gICAgLy8gMmIuIEdsb3NzeSAzRCB5b2xrICYgYWxidW1lbiBzcGxhc2ggZHJvcGxldHMgKDIwIGJ1cnN0aW5nIGRyb3BsZXRzIHRoYXQgc3BsYXQgb250byBjb3VudGVyKVxuICAgIGNvbnN0IGRyb3BsZXRHZW8gPSBuZXcgVEhSRUUuU3BoZXJlR2VvbWV0cnkoMC4wODUsIDgsIDYpO1xuICAgIGNvbnN0IHlvbGtEcm9wTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAweGZmYjAxOCxcbiAgICAgIGVtaXNzaXZlOiAweDgwMzgwMCxcbiAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAwLjI0LFxuICAgICAgcm91Z2huZXNzOiAwLjA2LFxuICAgICAgbWV0YWxuZXNzOiAwLjA4LFxuICAgIH0pO1xuICAgIGNvbnN0IHdoaXRlRHJvcE1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHhmZmZjZjIsXG4gICAgICBlbWlzc2l2ZTogMHg0NTNiMmMsXG4gICAgICBlbWlzc2l2ZUludGVuc2l0eTogMC4xNixcbiAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgb3BhY2l0eTogMC44NCxcbiAgICAgIHJvdWdobmVzczogMC4wNSxcbiAgICAgIG1ldGFsbmVzczogMC4wNixcbiAgICB9KTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDIwOyBpKyspIHtcbiAgICAgIGNvbnN0IGlzWW9sayA9IGkgPCAxMjtcbiAgICAgIGNvbnN0IG1lc2ggPSBuZXcgVEhSRUUuTWVzaChkcm9wbGV0R2VvLCBpc1lvbGsgPyB5b2xrRHJvcE1hdCA6IHdoaXRlRHJvcE1hdCk7XG4gICAgICBtZXNoLmNhc3RTaGFkb3cgPSBmYWxzZTtcbiAgICAgIG1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgdGhpcy5ncm91cC5hZGQobWVzaCk7XG4gICAgICB0aGlzLmRyb3BsZXRzLnB1c2goe1xuICAgICAgICBtZXNoLFxuICAgICAgICB2eDogMCxcbiAgICAgICAgdnk6IDAsXG4gICAgICAgIHZ6OiAwLFxuICAgICAgICBiYXNlU2NhbGU6IGlzWW9sayA/IDAuNjUgKyAoaSAlIDQpICogMC4yMiA6IDAuNzIgKyAoaSAlIDMpICogMC4yNSxcbiAgICAgICAgc3BsYXR0ZWQ6IGZhbHNlLFxuICAgICAgICBhY3RpdmU6IGZhbHNlLFxuICAgICAgfSk7XG4gICAgfVxuXG4gICAgLy8gMmMuIDNEIGxpcXVpZCBzcGxhc2ggY3Jvd24gJiBkdWFsIGNvdW50ZXIgaW1wYWN0IHNob2Nrd2F2ZSByaW5nc1xuICAgIHRoaXMuc3BsYXNoQ3Jvd25NYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4ZmZkMDU4LFxuICAgICAgZW1pc3NpdmU6IDB4OTk0YTAwLFxuICAgICAgZW1pc3NpdmVJbnRlbnNpdHk6IDAuMzUsXG4gICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgIG9wYWNpdHk6IDAuMCxcbiAgICAgIHJvdWdobmVzczogMC4wOCxcbiAgICAgIG1ldGFsbmVzczogMC4wNSxcbiAgICAgIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUsXG4gICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICB9KTtcbiAgICB0aGlzLnNwbGFzaENyb3duID0gbmV3IFRIUkVFLk1lc2goXG4gICAgICBuZXcgVEhSRUUuQ3lsaW5kZXJHZW9tZXRyeSgwLjY4LCAwLjI0LCAwLjU2LCAxNiwgMSwgdHJ1ZSksXG4gICAgICB0aGlzLnNwbGFzaENyb3duTWF0LFxuICAgICk7XG4gICAgdGhpcy5zcGxhc2hDcm93bi52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5ncm91cC5hZGQodGhpcy5zcGxhc2hDcm93bik7XG5cbiAgICB0aGlzLmNyYWNrUmluZ0lubmVyTWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAweGZmYTYzOCxcbiAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgb3BhY2l0eTogMC4wLFxuICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICBzaWRlOiBUSFJFRS5Eb3VibGVTaWRlLFxuICAgICAgYmxlbmRpbmc6IFRIUkVFLkFkZGl0aXZlQmxlbmRpbmcsXG4gICAgfSk7XG4gICAgdGhpcy5jcmFja1JpbmdJbm5lciA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkoMC40MiwgMC41MCwgMjQpLCB0aGlzLmNyYWNrUmluZ0lubmVyTWF0KTtcbiAgICB0aGlzLmNyYWNrUmluZ0lubmVyLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgdGhpcy5jcmFja1JpbmdJbm5lci52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5ncm91cC5hZGQodGhpcy5jcmFja1JpbmdJbm5lcik7XG5cbiAgICB0aGlzLmNyYWNrUmluZ091dGVyTWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAweGZmZjBjNCxcbiAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgb3BhY2l0eTogMC4wLFxuICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICBzaWRlOiBUSFJFRS5Eb3VibGVTaWRlLFxuICAgICAgYmxlbmRpbmc6IFRIUkVFLkFkZGl0aXZlQmxlbmRpbmcsXG4gICAgfSk7XG4gICAgdGhpcy5jcmFja1JpbmdPdXRlciA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkoMC40OCwgMC41MywgMjQpLCB0aGlzLmNyYWNrUmluZ091dGVyTWF0KTtcbiAgICB0aGlzLmNyYWNrUmluZ091dGVyLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgdGhpcy5jcmFja1JpbmdPdXRlci52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5ncm91cC5hZGQodGhpcy5jcmFja1JpbmdPdXRlcik7XG5cbiAgICB0aGlzLmNyYWNrU2xhc2hNYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4ZmZmNGNjLFxuICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICBvcGFjaXR5OiAwLjAsXG4gICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUsXG4gICAgICBibGVuZGluZzogVEhSRUUuQWRkaXRpdmVCbGVuZGluZyxcbiAgICB9KTtcbiAgICB0aGlzLmNyYWNrU2xhc2hQbGFuZSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5QbGFuZUdlb21ldHJ5KDIuNiwgMC4yNCksIHRoaXMuY3JhY2tTbGFzaE1hdCk7XG4gICAgdGhpcy5jcmFja1NsYXNoUGxhbmUudmlzaWJsZSA9IGZhbHNlO1xuICAgIHRoaXMuZ3JvdXAuYWRkKHRoaXMuY3JhY2tTbGFzaFBsYW5lKTtcblxuICAgIC8vIDMuIERhc2ggdHJhaWwgcHVmZnNcbiAgICBjb25zdCBwdWZmR2VvID0gbmV3IFRIUkVFLlNwaGVyZUdlb21ldHJ5KDAuMTYsIDgsIDYpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMTI7IGkrKykge1xuICAgICAgY29uc3QgbWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgICAgY29sb3I6IDB4ZmZlNGE4LFxuICAgICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgICAgb3BhY2l0eTogMC41NSxcbiAgICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICB9KTtcbiAgICAgIGNvbnN0IG1lc2ggPSBuZXcgVEhSRUUuTWVzaChwdWZmR2VvLCBtYXQpO1xuICAgICAgbWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB0aGlzLmdyb3VwLmFkZChtZXNoKTtcbiAgICAgIHRoaXMuZGFzaFB1ZmZzLnB1c2goeyBtZXNoLCBtYXQsIGxpZmU6IDAsIG1heExpZmU6IDAuMzAgfSk7XG4gICAgfVxuXG4gICAgLy8gNC4gRGFzaCBlZ2cgYWZ0ZXJpbWFnZXMgKFx1NkI4Qlx1NTBDRilcbiAgICBjb25zdCBnaG9zdEdlbyA9IG5ldyBUSFJFRS5TcGhlcmVHZW9tZXRyeSgwLjMxLCAxMiwgMTApO1xuICAgIGdob3N0R2VvLnNjYWxlKDAuOTUsIDEuMjgsIDAuOTUpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgNTsgaSsrKSB7XG4gICAgICBjb25zdCBtYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgICBjb2xvcjogMHhmZmUwOGEsXG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBvcGFjaXR5OiAwLjAsXG4gICAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgICAgICBibGVuZGluZzogVEhSRUUuQWRkaXRpdmVCbGVuZGluZyxcbiAgICAgIH0pO1xuICAgICAgY29uc3QgbWVzaCA9IG5ldyBUSFJFRS5NZXNoKGdob3N0R2VvLCBtYXQpO1xuICAgICAgbWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB0aGlzLmdyb3VwLmFkZChtZXNoKTtcbiAgICAgIHRoaXMuYWZ0ZXJpbWFnZXMucHVzaCh7IG1lc2gsIG1hdCwgbGlmZTogMCwgbWF4TGlmZTogMC4yNCB9KTtcbiAgICB9XG5cbiAgICAvLyA1LiBOZWFyLW1pc3MgLyBKdXN0LWRvZGdlIHNob2Nrd2F2ZSByaW5nICsgcmFkaWFsIGdvbGRlbiBzcGFya3NcbiAgICB0aGlzLnNob2NrUmluZ01hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHhmZmU0ODQsXG4gICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgIG9wYWNpdHk6IDAuMCxcbiAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICAgIGJsZW5kaW5nOiBUSFJFRS5BZGRpdGl2ZUJsZW5kaW5nLFxuICAgIH0pO1xuICAgIHRoaXMuc2hvY2tSaW5nID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLlJpbmdHZW9tZXRyeSgwLjMyLCAwLjUyLCAyNCksIHRoaXMuc2hvY2tSaW5nTWF0KTtcbiAgICB0aGlzLnNob2NrUmluZy5yb3RhdGlvbi54ID0gLU1hdGguUEkgLyAyO1xuICAgIHRoaXMuc2hvY2tSaW5nLnZpc2libGUgPSBmYWxzZTtcbiAgICB0aGlzLmdyb3VwLmFkZCh0aGlzLnNob2NrUmluZyk7XG5cbiAgICBjb25zdCBzcGFya0dlbyA9IG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjA1LCAwLjA1LCAwLjM0KTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDEwOyBpKyspIHtcbiAgICAgIGNvbnN0IG1hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiBpICUgMiA9PT0gMCA/IDB4ZmZlNzg4IDogMHhmZmZmZmYsXG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBvcGFjaXR5OiAwLjAsXG4gICAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgICAgICBibGVuZGluZzogVEhSRUUuQWRkaXRpdmVCbGVuZGluZyxcbiAgICAgIH0pO1xuICAgICAgY29uc3QgbWVzaCA9IG5ldyBUSFJFRS5NZXNoKHNwYXJrR2VvLCBtYXQpO1xuICAgICAgbWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB0aGlzLmdyb3VwLmFkZChtZXNoKTtcbiAgICAgIHRoaXMuc3BhcmtzLnB1c2goeyBtZXNoLCBtYXQsIHZ4OiAwLCB2eTogMCwgdno6IDAsIGxpZmU6IDAsIG1heExpZmU6IDAuMzYgfSk7XG4gICAgfVxuXG4gICAgLy8gNi4gRWdnIHRlbnNpb24gc3dlYXQgZHJvcHMgKFx1NTFCN1x1MzA4NFx1NkM1NyBcdTIwMTQgbGlnaHR3ZWlnaHQgdW5saXQgbWF0ZXJpYWwpXG4gICAgY29uc3Qgc3dlYXRHZW8gPSBuZXcgVEhSRUUuU3BoZXJlR2VvbWV0cnkoMC4wNTIsIDgsIDYpO1xuICAgIHN3ZWF0R2VvLnNjYWxlKDAuNzUsIDEuNDUsIDAuNzUpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgNDsgaSsrKSB7XG4gICAgICBjb25zdCBtYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgICBjb2xvcjogMHhkOGY3ZmYsXG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBvcGFjaXR5OiAwLjksXG4gICAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgICAgfSk7XG4gICAgICBjb25zdCBtZXNoID0gbmV3IFRIUkVFLk1lc2goc3dlYXRHZW8sIG1hdCk7XG4gICAgICBtZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIHRoaXMuZ3JvdXAuYWRkKG1lc2gpO1xuICAgICAgdGhpcy5zd2VhdERyb3BzLnB1c2goeyBtZXNoLCBtYXQsIHZ4OiAwLCB2eTogMCwgdno6IDAsIGxpZmU6IDAsIG1heExpZmU6IDAuNDIgfSk7XG4gICAgfVxuXG4gICAgLy8gNy4gRWdnIGF1cmEgcmluZyBvbiBjb3VudGVyICsgc3VidGxlIGktZnJhbWUgc2hlbGwgaGFsb1xuICAgIHRoaXMuZWdnQXVyYU1hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHhmZmQ3NzAsXG4gICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgIG9wYWNpdHk6IDAuMCxcbiAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICAgIGJsZW5kaW5nOiBUSFJFRS5BZGRpdGl2ZUJsZW5kaW5nLFxuICAgIH0pO1xuICAgIHRoaXMuZWdnQXVyYSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkoMC4zNiwgMC41NiwgMjApLCB0aGlzLmVnZ0F1cmFNYXQpO1xuICAgIHRoaXMuZWdnQXVyYS5yb3RhdGlvbi54ID0gLU1hdGguUEkgLyAyO1xuICAgIHRoaXMuZWdnQXVyYS52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5ncm91cC5hZGQodGhpcy5lZ2dBdXJhKTtcblxuICAgIHRoaXMuZWdnU2hlbGxHbG93TWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAweGZmZjBiMCxcbiAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgb3BhY2l0eTogMC4wLFxuICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICBibGVuZGluZzogVEhSRUUuQWRkaXRpdmVCbGVuZGluZyxcbiAgICB9KTtcbiAgICB0aGlzLmVnZ1NoZWxsR2xvdyA9IG5ldyBUSFJFRS5NZXNoKGdob3N0R2VvLCB0aGlzLmVnZ1NoZWxsR2xvd01hdCk7XG4gICAgdGhpcy5lZ2dTaGVsbEdsb3cuc2NhbGUuc2V0U2NhbGFyKDEuMTYpO1xuICAgIHRoaXMuZWdnU2hlbGxHbG93LnZpc2libGUgPSBmYWxzZTtcbiAgICB0aGlzLmdyb3VwLmFkZCh0aGlzLmVnZ1NoZWxsR2xvdyk7XG5cbiAgICAvLyA3Yi4gU29mdCBncm91bmQgY29udGFjdCBzaGFkb3cgZGlyZWN0bHkgdW5kZXIgdGhlIGVnZyBmb3IgY3Jpc3AgZGVwdGgvanVtcCBsYW5kaW5nIHJlYWRhYmlsaXR5XG4gICAgY29uc3Qgc2hhZG93VGV4ID0gdGhpcy5jcmVhdGVDb250YWN0U2hhZG93VGV4dHVyZSgpO1xuICAgIHRoaXMuZWdnU2hhZG93TWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgIG1hcDogc2hhZG93VGV4LFxuICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICBvcGFjaXR5OiAwLjQ2LFxuICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgfSk7XG4gICAgdGhpcy5lZ2dTaGFkb3cgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSgxLjA1LCAxLjA1KSwgdGhpcy5lZ2dTaGFkb3dNYXQpO1xuICAgIHRoaXMuZWdnU2hhZG93LnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gICAgdGhpcy5lZ2dTaGFkb3cucG9zaXRpb24ueSA9IDAuMDE1O1xuICAgIHRoaXMuZWdnU2hhZG93LnZpc2libGUgPSBmYWxzZTtcbiAgICB0aGlzLmdyb3VwLmFkZCh0aGlzLmVnZ1NoYWRvdyk7XG5cbiAgICAvLyA4LiBSaXNpbmcga2l0Y2hlbiBzdGVhbSBjbG91ZHMgaW4gdGhlIGJhY2tncm91bmQgKDEgSW5zdGFuY2VkTWVzaCA9IDEgZHJhdyBjYWxsISlcbiAgICBjb25zdCBzdGVhbVRleCA9IHRoaXMuY3JlYXRlU29mdFB1ZmZUZXh0dXJlKCk7XG4gICAgY29uc3Qgc3RlYW1HZW8gPSBuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSgzLjIsIDMuMik7XG4gICAgY29uc3Qgc3RlYW1NYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgbWFwOiBzdGVhbVRleCxcbiAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgb3BhY2l0eTogMC4xNCxcbiAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgIH0pO1xuICAgIGNvbnN0IHN0ZWFtQ291bnQgPSAxNDtcbiAgICB0aGlzLnN0ZWFtSW5zdGFuY2VkID0gbmV3IFRIUkVFLkluc3RhbmNlZE1lc2goc3RlYW1HZW8sIHN0ZWFtTWF0LCBzdGVhbUNvdW50KTtcbiAgICB0aGlzLnN0ZWFtSW5zdGFuY2VkLmZydXN0dW1DdWxsZWQgPSBmYWxzZTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHN0ZWFtQ291bnQ7IGkrKykge1xuICAgICAgY29uc3QgYmFzZVggPSAoaSAlIDIgPT09IDAgPyAtMy40IDogMy40KSArIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDIuMjtcbiAgICAgIGNvbnN0IHpPZmZzZXQgPSAoaSAlIDMpICogMS4xO1xuICAgICAgdGhpcy5zdGVhbVB1ZmZzLnB1c2goe1xuICAgICAgICBiYXNlWCxcbiAgICAgICAgcGhhc2U6IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMixcbiAgICAgICAgc3BlZWQ6IDAuNTUgKyBNYXRoLnJhbmRvbSgpICogMC40NSxcbiAgICAgICAgek9mZnNldCxcbiAgICAgIH0pO1xuICAgICAgdGhpcy50bXBQb3Muc2V0KGJhc2VYLCAxLjUgKyBNYXRoLnJhbmRvbSgpICogNS4wLCAtMzQpO1xuICAgICAgdGhpcy50bXBTY2FsZS5zZXRTY2FsYXIoMSk7XG4gICAgICB0aGlzLnRtcE1hdDQuY29tcG9zZSh0aGlzLnRtcFBvcywgdGhpcy50bXBRdWF0LCB0aGlzLnRtcFNjYWxlKTtcbiAgICAgIHRoaXMuc3RlYW1JbnN0YW5jZWQuc2V0TWF0cml4QXQoaSwgdGhpcy50bXBNYXQ0KTtcbiAgICB9XG4gICAgdGhpcy5zdGVhbUluc3RhbmNlZC5pbnN0YW5jZU1hdHJpeC5uZWVkc1VwZGF0ZSA9IHRydWU7XG4gICAgdGhpcy5ncm91cC5hZGQodGhpcy5zdGVhbUluc3RhbmNlZCk7XG5cbiAgICBzY2VuZS5hZGQodGhpcy5ncm91cCk7XG4gIH1cblxuICBwcml2YXRlIGNyZWF0ZVNvZnRQdWZmVGV4dHVyZSgpOiBUSFJFRS5DYW52YXNUZXh0dXJlIHtcbiAgICBjb25zdCBjID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnY2FudmFzJyk7XG4gICAgYy53aWR0aCA9IDEyODtcbiAgICBjLmhlaWdodCA9IDEyODtcbiAgICBjb25zdCBjdHggPSBjLmdldENvbnRleHQoJzJkJykhO1xuICAgIGNvbnN0IGcgPSBjdHguY3JlYXRlUmFkaWFsR3JhZGllbnQoNjQsIDY0LCA4LCA2NCwgNjQsIDYwKTtcbiAgICBnLmFkZENvbG9yU3RvcCgwLCAncmdiYSgyNTUsIDI0OCwgMjM4LCAwLjg1KScpO1xuICAgIGcuYWRkQ29sb3JTdG9wKDAuNSwgJ3JnYmEoMjM1LCAyMjgsIDIxOCwgMC4zNSknKTtcbiAgICBnLmFkZENvbG9yU3RvcCgxLCAncmdiYSgyMzUsIDIyOCwgMjE4LCAwLjApJyk7XG4gICAgY3R4LmZpbGxTdHlsZSA9IGc7XG4gICAgY3R4LmZpbGxSZWN0KDAsIDAsIDEyOCwgMTI4KTtcbiAgICBjb25zdCB0ZXggPSBuZXcgVEhSRUUuQ2FudmFzVGV4dHVyZShjKTtcbiAgICB0ZXguY29sb3JTcGFjZSA9IFRIUkVFLlNSR0JDb2xvclNwYWNlO1xuICAgIHJldHVybiB0ZXg7XG4gIH1cblxuICBwcml2YXRlIGNyZWF0ZUNvbnRhY3RTaGFkb3dUZXh0dXJlKCk6IFRIUkVFLkNhbnZhc1RleHR1cmUge1xuICAgIGNvbnN0IGMgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdjYW52YXMnKTtcbiAgICBjLndpZHRoID0gMTI4O1xuICAgIGMuaGVpZ2h0ID0gMTI4O1xuICAgIGNvbnN0IGN0eCA9IGMuZ2V0Q29udGV4dCgnMmQnKSE7XG4gICAgY29uc3QgZyA9IGN0eC5jcmVhdGVSYWRpYWxHcmFkaWVudCg2NCwgNjQsIDQsIDY0LCA2NCwgNTgpO1xuICAgIGcuYWRkQ29sb3JTdG9wKDAsICdyZ2JhKDEyLCA3LCA0LCAwLjgyKScpO1xuICAgIGcuYWRkQ29sb3JTdG9wKDAuNDgsICdyZ2JhKDE4LCAxMCwgNiwgMC40MiknKTtcbiAgICBnLmFkZENvbG9yU3RvcCgxLCAncmdiYSgxOCwgMTAsIDYsIDAuMCknKTtcbiAgICBjdHguZmlsbFN0eWxlID0gZztcbiAgICBjdHguZmlsbFJlY3QoMCwgMCwgMTI4LCAxMjgpO1xuICAgIGNvbnN0IHRleCA9IG5ldyBUSFJFRS5DYW52YXNUZXh0dXJlKGMpO1xuICAgIHRleC5jb2xvclNwYWNlID0gVEhSRUUuU1JHQkNvbG9yU3BhY2U7XG4gICAgcmV0dXJuIHRleDtcbiAgfVxuXG4gIHB1YmxpYyByZXNldCgpOiB2b2lkIHtcbiAgICB0aGlzLnNwbGF0QWN0aXZlID0gZmFsc2U7XG4gICAgdGhpcy5zcGxhdFRpbWVyID0gMDtcbiAgICB0aGlzLnlvbGtMYW5kZWQgPSBmYWxzZTtcbiAgICB0aGlzLnlvbGtMYW5kVGltZXIgPSAwO1xuICAgIHRoaXMuc2hvY2tMaWZlID0gMDtcbiAgICB0aGlzLnN3ZWF0Q29vbGRvd24gPSAwO1xuICAgIHRoaXMueW9sa01lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgIHRoaXMueW9sa0hpZ2hsaWdodC52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5zcGxhc2hDcm93bi52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5jcmFja1JpbmdJbm5lci52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5jcmFja1JpbmdPdXRlci52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5jcmFja1NsYXNoUGxhbmUudmlzaWJsZSA9IGZhbHNlO1xuICAgIHRoaXMuc2hvY2tSaW5nLnZpc2libGUgPSBmYWxzZTtcbiAgICB0aGlzLmVnZ0F1cmEudmlzaWJsZSA9IGZhbHNlO1xuICAgIHRoaXMuZWdnU2hlbGxHbG93LnZpc2libGUgPSBmYWxzZTtcbiAgICB0aGlzLmVnZ1NoYWRvdy52aXNpYmxlID0gZmFsc2U7XG4gICAgZm9yIChjb25zdCBsb2JlIG9mIHRoaXMuYWxidW1lbkxvYmVzKSB7XG4gICAgICBsb2JlLm1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgIH1cbiAgICBmb3IgKGNvbnN0IHMgb2YgdGhpcy5zaGFyZHMpIHtcbiAgICAgIHMuYWN0aXZlID0gZmFsc2U7XG4gICAgICBzLm1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgIH1cbiAgICBmb3IgKGNvbnN0IGQgb2YgdGhpcy5kcm9wbGV0cykge1xuICAgICAgZC5hY3RpdmUgPSBmYWxzZTtcbiAgICAgIGQuc3BsYXR0ZWQgPSBmYWxzZTtcbiAgICAgIGQubWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgfVxuICAgIGZvciAoY29uc3QgcCBvZiB0aGlzLmRhc2hQdWZmcykge1xuICAgICAgcC5saWZlID0gMDtcbiAgICAgIHAubWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgfVxuICAgIGZvciAoY29uc3QgYSBvZiB0aGlzLmFmdGVyaW1hZ2VzKSB7XG4gICAgICBhLmxpZmUgPSAwO1xuICAgICAgYS5tZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICB9XG4gICAgZm9yIChjb25zdCBzcCBvZiB0aGlzLnNwYXJrcykge1xuICAgICAgc3AubGlmZSA9IDA7XG4gICAgICBzcC5tZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICB9XG4gICAgZm9yIChjb25zdCBzdyBvZiB0aGlzLnN3ZWF0RHJvcHMpIHtcbiAgICAgIHN3LmxpZmUgPSAwO1xuICAgICAgc3cubWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHRyaWdnZXJFZ2dDcmFjayh4OiBudW1iZXIsIHk6IG51bWJlciwgejogbnVtYmVyLCBjYXVzZTogRGVhdGhDYXVzZSA9ICdoYW5kJyk6IHZvaWQge1xuICAgIHRoaXMuc3BsYXRBY3RpdmUgPSB0cnVlO1xuICAgIHRoaXMuc3BsYXRUaW1lciA9IDA7XG4gICAgdGhpcy55b2xrTGFuZGVkID0gZmFsc2U7XG4gICAgdGhpcy55b2xrTGFuZFRpbWVyID0gMDtcbiAgICB0aGlzLnlvbGtCYXNlWCA9IHg7XG4gICAgdGhpcy55b2xrQmFzZVogPSB6O1xuICAgIHRoaXMuZWdnQXVyYS52aXNpYmxlID0gZmFsc2U7XG4gICAgdGhpcy5lZ2dTaGVsbEdsb3cudmlzaWJsZSA9IGZhbHNlO1xuICAgIHRoaXMuZWdnU2hhZG93LnZpc2libGUgPSBmYWxzZTtcblxuICAgIGNvbnN0IGltcGFjdFkgPSBNYXRoLm1heCgwLjM2LCB5ICsgMC4xNCk7XG5cbiAgICAvLyAzRCBsdW1pbm91cyBpbXBhY3Qgc2xhc2ggLyBmcmFjdHVyZSBmbGFzaCByaWdodCBhY3Jvc3MgdGhlIGVnZyBjZW50ZXJcbiAgICB0aGlzLmNyYWNrU2xhc2hQbGFuZS52aXNpYmxlID0gdHJ1ZTtcbiAgICB0aGlzLmNyYWNrU2xhc2hQbGFuZS5wb3NpdGlvbi5zZXQoeCwgaW1wYWN0WSArIDAuMDQsIHopO1xuICAgIHRoaXMuY3JhY2tTbGFzaFBsYW5lLnJvdGF0aW9uLnNldChcbiAgICAgIGNhdXNlID09PSAnaGFuZCcgfHwgY2F1c2UgPT09ICdwYW4nID8gLTAuMzggOiAtMC4xMixcbiAgICAgIGNhdXNlID09PSAna25pZmUnID8gMC4xOCA6IGNhdXNlID09PSAncGFuJyA/IC0wLjIyIDogMCxcbiAgICAgIGNhdXNlID09PSAna25pZmUnXG4gICAgICAgID8gMC41NlxuICAgICAgICA6IGNhdXNlID09PSAnc3RlYW0nXG4gICAgICAgICAgPyAtMC40MlxuICAgICAgICAgIDogY2F1c2UgPT09ICdmaXJlJ1xuICAgICAgICAgICAgPyAtMC42OFxuICAgICAgICAgICAgOiBjYXVzZSA9PT0gJ3BhbidcbiAgICAgICAgICAgICAgPyAwLjM0XG4gICAgICAgICAgICAgIDogLTAuMjIsXG4gICAgKTtcbiAgICB0aGlzLmNyYWNrU2xhc2hQbGFuZS5zY2FsZS5zZXQoY2F1c2UgPT09ICdmaXJlJyA/IDAuNDggOiAwLjM1LCBjYXVzZSA9PT0gJ2ZpcmUnID8gMS41NSA6IDEuMjUsIDEpO1xuICAgIHRoaXMuY3JhY2tTbGFzaE1hdC5jb2xvci5zZXRIZXgoXG4gICAgICBjYXVzZSA9PT0gJ2tuaWZlJ1xuICAgICAgICA/IDB4ZmZmOGRjXG4gICAgICAgIDogY2F1c2UgPT09ICdzdGVhbSdcbiAgICAgICAgICA/IDB4ZmZkMjdhXG4gICAgICAgICAgOiBjYXVzZSA9PT0gJ2ZpcmUnXG4gICAgICAgICAgICA/IDB4ZmY1ZTE0XG4gICAgICAgICAgICA6IGNhdXNlID09PSAncGFuJ1xuICAgICAgICAgICAgICA/IDB4ZmZmMmMyXG4gICAgICAgICAgICAgIDogMHhmZmU0OWMsXG4gICAgKTtcbiAgICB0aGlzLmNyYWNrU2xhc2hNYXQub3BhY2l0eSA9IDEuMDtcblxuICAgIC8vIEdsb3NzeSAzRCBnb2xkZW4geW9sayBzdGFydHMgYWlyYm9ybmUgaW5zaWRlIHRoZSBjcmFja2luZyBlZ2cgYW5kIGRyb3BzIGluIHNsb3cgbW90aW9uIGJlZm9yZSBzcGxhdHRpbmchXG4gICAgdGhpcy55b2xrTWVzaC52aXNpYmxlID0gdHJ1ZTtcbiAgICB0aGlzLnlvbGtNZXNoLnBvc2l0aW9uLnNldCh4LCBpbXBhY3RZLCB6KTtcbiAgICB0aGlzLnlvbGtNZXNoLnNjYWxlLnNldCgwLjc2LCAwLjc2LCAwLjc2KTtcbiAgICB0aGlzLnlvbGtWeCA9IChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIChjYXVzZSA9PT0gJ3BhbicgPyAwLjg1IDogMC40NSk7XG4gICAgdGhpcy55b2xrVnkgPSBjYXVzZSA9PT0gJ2ZpcmUnID8gMi44NSA6IGNhdXNlID09PSAnc3RlYW0nID8gMi40IDogY2F1c2UgPT09ICdrbmlmZScgPyAxLjU1IDogY2F1c2UgPT09ICdwYW4nID8gMC45MiA6IDEuMTU7XG4gICAgdGhpcy55b2xrVnogPSAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAoY2F1c2UgPT09ICdwYW4nID8gMC44NSA6IDAuNDUpO1xuXG4gICAgdGhpcy55b2xrSGlnaGxpZ2h0LnZpc2libGUgPSB0cnVlO1xuICAgIHRoaXMueW9sa0hpZ2hsaWdodC5wb3NpdGlvbi5zZXQoeCAtIDAuMDgsIGltcGFjdFkgKyAwLjEyLCB6ICsgMC4wNik7XG4gICAgdGhpcy55b2xrSGlnaGxpZ2h0LnNjYWxlLnNldCgwLjY1LCAwLjQ1LCAwLjU1KTtcblxuICAgIC8vIE11bHRpLWxvYmUgb3JnYW5pYyB0cmFuc2x1Y2VudCBhbGJ1bWVuIHB1ZGRsZSAoc3RhcnRzIHRpbnksIHNwcmVhZHMgZ3JhY2VmdWxseSB3aGVuIHlvbGsgbGFuZHMpXG4gICAgY29uc3QgYmFzZVJvdCA9IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMjtcbiAgICBjb25zdCBjb3NSID0gTWF0aC5jb3MoYmFzZVJvdCk7XG4gICAgY29uc3Qgc2luUiA9IE1hdGguc2luKGJhc2VSb3QpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgdGhpcy5hbGJ1bWVuTG9iZXMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IGxvYmUgPSB0aGlzLmFsYnVtZW5Mb2Jlc1tpXTtcbiAgICAgIGNvbnN0IHJ4ID0gbG9iZS5vZmZzZXRYICogY29zUiAtIGxvYmUub2Zmc2V0WiAqIHNpblI7XG4gICAgICBjb25zdCByeiA9IGxvYmUub2Zmc2V0WCAqIHNpblIgKyBsb2JlLm9mZnNldFogKiBjb3NSO1xuICAgICAgbG9iZS5tZXNoLnZpc2libGUgPSB0cnVlO1xuICAgICAgbG9iZS5tZXNoLnBvc2l0aW9uLnNldCh4ICsgcngsIDAuMDE0ICsgaSAqIDAuMDAxLCB6ICsgcnopO1xuICAgICAgbG9iZS5tZXNoLnJvdGF0aW9uLnogPSBiYXNlUm90ICsgaSAqIDAuOTtcbiAgICAgIGxvYmUubWVzaC5zY2FsZS5zZXQoMC4wNSwgMC4wNSwgMSk7XG4gICAgfVxuXG4gICAgLy8gM0QgbGlxdWlkIHNwbGFzaCBjcm93biBibG9vbXMgdXB3YXJkIGZyb20gaW1wYWN0IGluIHNsb3cgbW90aW9uXG4gICAgdGhpcy5zcGxhc2hDcm93bi52aXNpYmxlID0gdHJ1ZTtcbiAgICB0aGlzLnNwbGFzaENyb3duLnBvc2l0aW9uLnNldCh4LCBpbXBhY3RZICogMC42LCB6KTtcbiAgICB0aGlzLnNwbGFzaENyb3duLnNjYWxlLnNldCgwLjMyLCAwLjI0LCAwLjMyKTtcbiAgICB0aGlzLnNwbGFzaENyb3duTWF0LmNvbG9yLnNldEhleChjYXVzZSA9PT0gJ2ZpcmUnID8gMHhmZjdiMjggOiAweGZmZDA1OCk7XG4gICAgdGhpcy5zcGxhc2hDcm93bk1hdC5lbWlzc2l2ZS5zZXRIZXgoY2F1c2UgPT09ICdmaXJlJyA/IDB4Y2MyYjAwIDogMHg5OTRhMDApO1xuICAgIHRoaXMuc3BsYXNoQ3Jvd25NYXQub3BhY2l0eSA9IDAuODg7XG5cbiAgICAvLyBEdWFsIGNvdW50ZXIgaW1wYWN0IHNob2Nrd2F2ZSByaW5nc1xuICAgIHRoaXMuY3JhY2tSaW5nSW5uZXIudmlzaWJsZSA9IHRydWU7XG4gICAgdGhpcy5jcmFja1JpbmdJbm5lci5wb3NpdGlvbi5zZXQoeCwgMC4wMzIsIHopO1xuICAgIHRoaXMuY3JhY2tSaW5nSW5uZXIuc2NhbGUuc2V0U2NhbGFyKDAuMzUpO1xuICAgIHRoaXMuY3JhY2tSaW5nSW5uZXJNYXQuY29sb3Iuc2V0SGV4KGNhdXNlID09PSAnZmlyZScgPyAweGZmNDIwZSA6IGNhdXNlID09PSAncGFuJyA/IDB4ZmZjZjcwIDogMHhmZmE2MzgpO1xuICAgIHRoaXMuY3JhY2tSaW5nSW5uZXJNYXQub3BhY2l0eSA9IDAuOTY7XG5cbiAgICB0aGlzLmNyYWNrUmluZ091dGVyLnZpc2libGUgPSB0cnVlO1xuICAgIHRoaXMuY3JhY2tSaW5nT3V0ZXIucG9zaXRpb24uc2V0KHgsIDAuMDI4LCB6KTtcbiAgICB0aGlzLmNyYWNrUmluZ091dGVyLnNjYWxlLnNldFNjYWxhcigwLjQ1KTtcbiAgICB0aGlzLmNyYWNrUmluZ091dGVyTWF0LmNvbG9yLnNldEhleChjYXVzZSA9PT0gJ2ZpcmUnID8gMHhmZmFlMzQgOiAweGZmZjBjNCk7XG4gICAgdGhpcy5jcmFja1JpbmdPdXRlck1hdC5vcGFjaXR5ID0gMC45MjtcblxuICAgIC8vIDIgSGVybyBlZ2ctc2hlbGwgaGFsdmVzIHRoYXQgc3RhcnQgZnVzZWQgYXQgdGhlIGVnZydzIGNlbnRlciBhbmQgcGVlbCBhcGFydCBkcmFtYXRpY2FsbHkgaW4gc2xvdyBtb3Rpb24hXG4gICAgZm9yIChsZXQgaCA9IDA7IGggPCAyOyBoKyspIHtcbiAgICAgIGNvbnN0IHMgPSB0aGlzLnNoYXJkc1toXTtcbiAgICAgIGNvbnN0IGRpciA9IGggPT09IDAgPyAxIDogLTE7XG4gICAgICBzLmFjdGl2ZSA9IHRydWU7XG4gICAgICBzLmJvdW5jZXMgPSAwO1xuICAgICAgcy5tZXNoLnZpc2libGUgPSB0cnVlO1xuICAgICAgcy5tZXNoLnNjYWxlLnNldFNjYWxhcigxLjApO1xuICAgICAgcy5tZXNoLnBvc2l0aW9uLnNldCh4ICsgZGlyICogMC4wNCwgaW1wYWN0WSArIChoID09PSAwID8gMC4wMyA6IC0wLjAzKSwgeik7XG4gICAgICBzLm1lc2gucm90YXRpb24uc2V0KGggPT09IDAgPyAwLjEyIDogTWF0aC5QSSAtIDAuMTIsIDAsIGNhdXNlID09PSAna25pZmUnID8gZGlyICogMC4zOCA6IGRpciAqIDAuMTgpO1xuICAgICAgaWYgKGNhdXNlID09PSAna25pZmUnKSB7XG4gICAgICAgIHMudnggPSBkaXIgKiAyLjE1O1xuICAgICAgICBzLnZ5ID0gaCA9PT0gMCA/IDIuODUgOiAxLjc1O1xuICAgICAgICBzLnZ6ID0gZGlyICogLTAuNDU7XG4gICAgICAgIHMucnggPSBkaXIgKiAzLjY7XG4gICAgICAgIHMucnkgPSBkaXIgKiAyLjQ7XG4gICAgICAgIHMucnogPSAtZGlyICogNS4yO1xuICAgICAgfSBlbHNlIGlmIChjYXVzZSA9PT0gJ3N0ZWFtJyB8fCBjYXVzZSA9PT0gJ2ZpcmUnKSB7XG4gICAgICAgIGNvbnN0IGZpcmVCb29zdCA9IGNhdXNlID09PSAnZmlyZScgPyAxLjIyIDogMS4wO1xuICAgICAgICBzLnZ4ID0gZGlyICogMS45NSAqIGZpcmVCb29zdDtcbiAgICAgICAgcy52eSA9ICgzLjYgKyBoICogMC43NSkgKiBmaXJlQm9vc3Q7XG4gICAgICAgIHMudnogPSAoaCA9PT0gMCA/IC0wLjc1IDogMC43NSkgKiBmaXJlQm9vc3Q7XG4gICAgICAgIHMucnggPSBkaXIgKiA1LjggKiBmaXJlQm9vc3Q7XG4gICAgICAgIHMucnkgPSBkaXIgKiA0LjIgKiBmaXJlQm9vc3Q7XG4gICAgICAgIHMucnogPSAtZGlyICogNC44ICogZmlyZUJvb3N0O1xuICAgICAgfSBlbHNlIGlmIChjYXVzZSA9PT0gJ3BhbicpIHtcbiAgICAgICAgcy52eCA9IGRpciAqIDMuMTU7XG4gICAgICAgIHMudnkgPSAxLjk1ICsgKGggPT09IDAgPyAwLjQ1IDogMCk7XG4gICAgICAgIHMudnogPSAoaCA9PT0gMCA/IDAuOTUgOiAtMC45NSk7XG4gICAgICAgIHMucnggPSBkaXIgKiA2LjI7XG4gICAgICAgIHMucnkgPSBkaXIgKiA0LjQ7XG4gICAgICAgIHMucnogPSAtZGlyICogNi40O1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgcy52eCA9IGRpciAqIDIuMzU7XG4gICAgICAgIHMudnkgPSAyLjQ1ICsgKGggPT09IDAgPyAwLjU1IDogMCk7XG4gICAgICAgIHMudnogPSAoaCA9PT0gMCA/IDAuNTUgOiAtMC42NSk7XG4gICAgICAgIHMucnggPSBkaXIgKiA0LjU7XG4gICAgICAgIHMucnkgPSBkaXIgKiAzLjA7XG4gICAgICAgIHMucnogPSAtZGlyICogNC42O1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIDI4IHZhcmllZCBlZ2dzaGVsbCBzaGFyZHMgKGN1cnZlZCBjYXBzLCB3ZWRnZXMsIGFuZCBjcmlzcCBjaGlwcykgdHVuZWQgZm9yIGx1c2ggc2xvdy1tb3Rpb24gZHJpZnRcbiAgICBmb3IgKGxldCBpID0gMjsgaSA8IHRoaXMuc2hhcmRzLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCBzID0gdGhpcy5zaGFyZHNbaV07XG4gICAgICBjb25zdCBpc0xhcmdlID0gaSA8IDg7XG4gICAgICBjb25zdCBpc01lZCA9IGkgPj0gOCAmJiBpIDwgMjA7XG4gICAgICBjb25zdCBhbmcgPSAoKGkgLSAyKSAvICh0aGlzLnNoYXJkcy5sZW5ndGggLSAyKSkgKiBNYXRoLlBJICogMiArIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDAuNTU7XG4gICAgICBjb25zdCBsYXRlcmFsQm9vc3QgPSBjYXVzZSA9PT0gJ3BhbicgPyAxLjMyIDogMS4wO1xuICAgICAgY29uc3Qgc3BkID0gKGlzTGFyZ2VcbiAgICAgICAgPyAxLjggKyBNYXRoLnJhbmRvbSgpICogMi4xXG4gICAgICAgIDogaXNNZWRcbiAgICAgICAgICA/IDIuNCArIE1hdGgucmFuZG9tKCkgKiAzLjFcbiAgICAgICAgICA6IDMuMSArIE1hdGgucmFuZG9tKCkgKiA0LjIpICogbGF0ZXJhbEJvb3N0O1xuXG4gICAgICBzLmFjdGl2ZSA9IHRydWU7XG4gICAgICBzLmJvdW5jZXMgPSAwO1xuICAgICAgcy5tZXNoLnZpc2libGUgPSB0cnVlO1xuICAgICAgcy5tZXNoLnBvc2l0aW9uLnNldChcbiAgICAgICAgeCArIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDAuMjIsXG4gICAgICAgIGltcGFjdFkgKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAwLjI0LFxuICAgICAgICB6ICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMC4yMixcbiAgICAgICk7XG4gICAgICBzLm1lc2gucm90YXRpb24uc2V0KE1hdGgucmFuZG9tKCkgKiA2LjI4LCBNYXRoLnJhbmRvbSgpICogNi4yOCwgTWF0aC5yYW5kb20oKSAqIDYuMjgpO1xuICAgICAgY29uc3Qgc2MgPSBpc0xhcmdlXG4gICAgICAgID8gMC45MCArIE1hdGgucmFuZG9tKCkgKiAwLjQwXG4gICAgICAgIDogaXNNZWRcbiAgICAgICAgICA/IDAuNzggKyBNYXRoLnJhbmRvbSgpICogMC40NlxuICAgICAgICAgIDogMC43MiArIE1hdGgucmFuZG9tKCkgKiAwLjY0O1xuICAgICAgcy5tZXNoLnNjYWxlLnNldFNjYWxhcihzYyk7XG5cbiAgICAgIGNvbnN0IHVwd2FyZEJvb3N0ID0gY2F1c2UgPT09ICdmaXJlJyA/IDEuNjUgOiBjYXVzZSA9PT0gJ3N0ZWFtJyA/IDEuNDUgOiBjYXVzZSA9PT0gJ3BhbicgPyAwLjg4IDogMS4wO1xuICAgICAgcy52eCA9IE1hdGguY29zKGFuZykgKiBzcGQ7XG4gICAgICBzLnZ5ID0gKGlzTGFyZ2VcbiAgICAgICAgPyAyLjggKyBNYXRoLnJhbmRvbSgpICogMi44XG4gICAgICAgIDogaXNNZWRcbiAgICAgICAgICA/IDMuMiArIE1hdGgucmFuZG9tKCkgKiAzLjRcbiAgICAgICAgICA6IDIuNSArIE1hdGgucmFuZG9tKCkgKiA0LjYpICogdXB3YXJkQm9vc3Q7XG4gICAgICBzLnZ6ID0gTWF0aC5zaW4oYW5nKSAqIHNwZDtcblxuICAgICAgY29uc3Qgc3BpbiA9IGlzTGFyZ2UgPyA5IDogaXNNZWQgPyAxNCA6IDIwO1xuICAgICAgcy5yeCA9IChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIHNwaW47XG4gICAgICBzLnJ5ID0gKE1hdGgucmFuZG9tKCkgLSAwLjUpICogc3BpbjtcbiAgICAgIHMucnogPSAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiBzcGluO1xuICAgIH1cblxuICAgIC8vIDI4IGdsb3NzeSAzRCB5b2xrICYgYWxidW1lbiBkcm9wbGV0cyBhcmNoaW5nIG91dHdhcmQgaW4gc2xvdyBtb3Rpb24gJiBzcGxhdHRpbmcgb250byB0aGUgY291bnRlclxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgdGhpcy5kcm9wbGV0cy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgZCA9IHRoaXMuZHJvcGxldHNbaV07XG4gICAgICBjb25zdCBhbmcgPSAoaSAvIHRoaXMuZHJvcGxldHMubGVuZ3RoKSAqIE1hdGguUEkgKiAyICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMC40ODtcbiAgICAgIGNvbnN0IHNwZCA9ICgxLjQgKyBNYXRoLnJhbmRvbSgpICogMy44KSAqIChjYXVzZSA9PT0gJ3BhbicgPyAxLjI1IDogMS4wKTtcbiAgICAgIGQuYWN0aXZlID0gdHJ1ZTtcbiAgICAgIGQuc3BsYXR0ZWQgPSBmYWxzZTtcbiAgICAgIGQubWVzaC52aXNpYmxlID0gdHJ1ZTtcbiAgICAgIGQubWVzaC5wb3NpdGlvbi5zZXQoXG4gICAgICAgIHggKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAwLjE2LFxuICAgICAgICBpbXBhY3RZICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMC4xNixcbiAgICAgICAgeiArIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDAuMTYsXG4gICAgICApO1xuICAgICAgZC52eCA9IE1hdGguY29zKGFuZykgKiBzcGQ7XG4gICAgICBkLnZ5ID0gKDIuNiArIE1hdGgucmFuZG9tKCkgKiAzLjkpICogKGNhdXNlID09PSAnZmlyZScgPyAxLjM1IDogMS4wKTtcbiAgICAgIGQudnogPSBNYXRoLnNpbihhbmcpICogc3BkO1xuICAgICAgZC5tZXNoLnNjYWxlLnNldFNjYWxhcihkLmJhc2VTY2FsZSk7XG4gICAgfVxuXG4gICAgLy8gUmFkaWFsIGdvbGRlbi12ZXJtaWxpb24gc3RhcmJ1cnN0IGltcGFjdCBzdHJlYWtzIChmaWVyeSBlbWJlcnMgb24gZmlyZSwgYnJpZ2h0IG1ldGFsbGljIHNwYXJrcyBvbiBwYW4pXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLnNwYXJrcy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3Qgc3AgPSB0aGlzLnNwYXJrc1tpXTtcbiAgICAgIGNvbnN0IGFuZyA9IChpIC8gdGhpcy5zcGFya3MubGVuZ3RoKSAqIE1hdGguUEkgKiAyICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMC4yNTtcbiAgICAgIGNvbnN0IHNwZCA9IChjYXVzZSA9PT0gJ2ZpcmUnID8gNi4yIDogNS40KSArIE1hdGgucmFuZG9tKCkgKiAzLjQ7XG4gICAgICBzcC5saWZlID0gKGNhdXNlID09PSAnZmlyZScgPyAwLjYyIDogMC40OCkgKiAoMC43NSArIE1hdGgucmFuZG9tKCkgKiAwLjM1KTtcbiAgICAgIHNwLm1lc2gudmlzaWJsZSA9IHRydWU7XG4gICAgICBzcC5tZXNoLnBvc2l0aW9uLnNldCh4LCBpbXBhY3RZICsgMC4wNiwgeik7XG4gICAgICBzcC52eCA9IE1hdGguY29zKGFuZykgKiBzcGQ7XG4gICAgICBzcC52eSA9IChjYXVzZSA9PT0gJ2ZpcmUnID8gMy40IDogMS44KSArIE1hdGgucmFuZG9tKCkgKiAzLjY7XG4gICAgICBzcC52eiA9IE1hdGguc2luKGFuZykgKiBzcGQ7XG4gICAgICBzcC5tZXNoLmxvb2tBdCh4ICsgc3AudngsIGltcGFjdFkgKyAwLjA2ICsgc3AudnksIHogKyBzcC52eik7XG4gICAgICBpZiAoY2F1c2UgPT09ICdmaXJlJykge1xuICAgICAgICBzcC5tYXQuY29sb3Iuc2V0SGV4KGkgJSAzID09PSAwID8gMHhmZjNiMGEgOiBpICUgMyA9PT0gMSA/IDB4ZmY5YTFlIDogMHhmZmUyNjYpO1xuICAgICAgfSBlbHNlIGlmIChjYXVzZSA9PT0gJ3BhbicpIHtcbiAgICAgICAgc3AubWF0LmNvbG9yLnNldEhleChpICUgMyA9PT0gMCA/IDB4ZmZmZmZmIDogaSAlIDMgPT09IDEgPyAweGZmZTg5YyA6IDB4YzhkZGYwKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHNwLm1hdC5jb2xvci5zZXRIZXgoaSAlIDMgPT09IDAgPyAweGZmNWEyMiA6IGkgJSAzID09PSAxID8gMHhmZmRjNjIgOiAweGZmZmZmZik7XG4gICAgICB9XG4gICAgICBzcC5tYXQub3BhY2l0eSA9IDEuMDtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgc3Bhd25EYXNoUHVmZih4OiBudW1iZXIsIHk6IG51bWJlciwgejogbnVtYmVyKTogdm9pZCB7XG4gICAgY29uc3QgcCA9IHRoaXMuZGFzaFB1ZmZzW3RoaXMuZGFzaEN1cnNvcl07XG4gICAgdGhpcy5kYXNoQ3Vyc29yID0gKHRoaXMuZGFzaEN1cnNvciArIDEpICUgdGhpcy5kYXNoUHVmZnMubGVuZ3RoO1xuICAgIHAubGlmZSA9IHAubWF4TGlmZTtcbiAgICBwLm1lc2gudmlzaWJsZSA9IHRydWU7XG4gICAgcC5tZXNoLnBvc2l0aW9uLnNldChcbiAgICAgIHggKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAwLjI2LFxuICAgICAgeSArIDAuMjYgKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAwLjE0LFxuICAgICAgeiArIDAuMjgsXG4gICAgKTtcbiAgICBwLm1lc2guc2NhbGUuc2V0U2NhbGFyKDAuOTUpO1xuICAgIHAubWF0Lm9wYWNpdHkgPSAwLjYyO1xuICB9XG5cbiAgcHVibGljIHNwYXduRGFzaEFmdGVyaW1hZ2UoeDogbnVtYmVyLCB5OiBudW1iZXIsIHo6IG51bWJlciwgcXVhdDogVEhSRUUuUXVhdGVybmlvbik6IHZvaWQge1xuICAgIGNvbnN0IGEgPSB0aGlzLmFmdGVyaW1hZ2VzW3RoaXMuYWZ0ZXJpbWFnZUN1cnNvcl07XG4gICAgdGhpcy5hZnRlcmltYWdlQ3Vyc29yID0gKHRoaXMuYWZ0ZXJpbWFnZUN1cnNvciArIDEpICUgdGhpcy5hZnRlcmltYWdlcy5sZW5ndGg7XG4gICAgYS5saWZlID0gYS5tYXhMaWZlO1xuICAgIGEubWVzaC52aXNpYmxlID0gdHJ1ZTtcbiAgICBhLm1lc2gucG9zaXRpb24uc2V0KHgsIHksIHopO1xuICAgIGEubWVzaC5xdWF0ZXJuaW9uLmNvcHkocXVhdCk7XG4gICAgYS5tZXNoLnNjYWxlLnNldCgxLjA0LCAxLjA0LCAxLjA0KTtcbiAgICBhLm1hdC5vcGFjaXR5ID0gMC40ODtcbiAgfVxuXG4gIHB1YmxpYyB0cmlnZ2VyTmVhck1pc3NCdXJzdCh4OiBudW1iZXIsIHk6IG51bWJlciwgejogbnVtYmVyLCBoaWdoSW1wYWN0OiBib29sZWFuKTogdm9pZCB7XG4gICAgdGhpcy5zaG9ja0xpZmUgPSB0aGlzLnNob2NrTWF4TGlmZTtcbiAgICB0aGlzLnNob2NrUmluZy52aXNpYmxlID0gdHJ1ZTtcbiAgICB0aGlzLnNob2NrUmluZy5wb3NpdGlvbi5zZXQoeCwgTWF0aC5tYXgoMC4wNiwgeSAtIDAuMTUpLCB6KTtcbiAgICB0aGlzLnNob2NrUmluZy5zY2FsZS5zZXRTY2FsYXIoMC41KTtcbiAgICB0aGlzLnNob2NrUmluZ01hdC5jb2xvci5zZXRIZXgoaGlnaEltcGFjdCA/IDB4ZmZlNDc4IDogMHhmZmYyYzApO1xuICAgIHRoaXMuc2hvY2tSaW5nTWF0Lm9wYWNpdHkgPSAwLjk7XG5cbiAgICBjb25zdCBjb3VudCA9IGhpZ2hJbXBhY3QgPyB0aGlzLnNwYXJrcy5sZW5ndGggOiBNYXRoLm1pbig3LCB0aGlzLnNwYXJrcy5sZW5ndGgpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgY291bnQ7IGkrKykge1xuICAgICAgY29uc3Qgc3AgPSB0aGlzLnNwYXJrc1tpXTtcbiAgICAgIGNvbnN0IGFuZyA9IChpIC8gY291bnQpICogTWF0aC5QSSAqIDIgKyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAwLjM1O1xuICAgICAgY29uc3Qgc3BkID0gKGhpZ2hJbXBhY3QgPyA1LjIgOiAzLjYpICsgTWF0aC5yYW5kb20oKSAqIDIuNDtcbiAgICAgIHNwLmxpZmUgPSBzcC5tYXhMaWZlICogKDAuNzUgKyBNYXRoLnJhbmRvbSgpICogMC4zNSk7XG4gICAgICBzcC5tZXNoLnZpc2libGUgPSB0cnVlO1xuICAgICAgc3AubWVzaC5wb3NpdGlvbi5zZXQoeCwgeSArIDAuMTUsIHopO1xuICAgICAgc3AudnggPSBNYXRoLmNvcyhhbmcpICogc3BkO1xuICAgICAgc3AudnkgPSAxLjYgKyBNYXRoLnJhbmRvbSgpICogMi42O1xuICAgICAgc3AudnogPSBNYXRoLnNpbihhbmcpICogc3BkO1xuICAgICAgc3AubWVzaC5sb29rQXQoeCArIHNwLnZ4LCB5ICsgMC4xNSArIHNwLnZ5LCB6ICsgc3AudnopO1xuICAgICAgc3AubWF0Lm9wYWNpdHkgPSAwLjk1O1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyB1cGRhdGVQbGF5ZXJBdXJhKFxuICAgIGR0OiBudW1iZXIsXG4gICAgdGltZTogbnVtYmVyLFxuICAgIHB4OiBudW1iZXIsXG4gICAgcHk6IG51bWJlcixcbiAgICBwejogbnVtYmVyLFxuICAgIGRhbmdlckludGVuc2l0eTogbnVtYmVyLFxuICAgIGludmluY2libGU6IGJvb2xlYW4sXG4gICAgdmlzaWJsZTogYm9vbGVhbixcbiAgICBlZ2dRdWF0PzogVEhSRUUuUXVhdGVybmlvbixcbiAgICBjZW50ZXJZID0gcHksXG4gICk6IHZvaWQge1xuICAgIGlmICghdmlzaWJsZSkge1xuICAgICAgdGhpcy5lZ2dBdXJhLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIHRoaXMuZWdnU2hlbGxHbG93LnZpc2libGUgPSBmYWxzZTtcbiAgICAgIHRoaXMuZWdnU2hhZG93LnZpc2libGUgPSBmYWxzZTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICAvLyBTb2Z0IGRpcmVjdC1vdmVyaGVhZCBjb250YWN0IHNoYWRvdyByaWdodCB1bmRlciB0aGUgZWdnIGZvciBjbGVhciBkZXB0aC9qdW1wIGxhbmRpbmdcbiAgICBjb25zdCBoZWlnaHRBYm92ZUNvdW50ZXIgPSBNYXRoLm1heCgwLCBweSAtIDAuMzEpO1xuICAgIGNvbnN0IHNoYWRvd1NjYWxlID0gTWF0aC5tYXgoMC40NSwgMC45MiAtIGhlaWdodEFib3ZlQ291bnRlciAqIDAuMTgpO1xuICAgIHRoaXMuZWdnU2hhZG93LnZpc2libGUgPSB0cnVlO1xuICAgIHRoaXMuZWdnU2hhZG93LnBvc2l0aW9uLnNldChweCwgMC4wMTUsIHB6KTtcbiAgICB0aGlzLmVnZ1NoYWRvdy5zY2FsZS5zZXRTY2FsYXIoc2hhZG93U2NhbGUpO1xuICAgIHRoaXMuZWdnU2hhZG93TWF0Lm9wYWNpdHkgPSBNYXRoLm1heCgwLjE0LCAwLjQ4IC0gaGVpZ2h0QWJvdmVDb3VudGVyICogMC4xNCk7XG5cbiAgICBpZiAoaW52aW5jaWJsZSkge1xuICAgICAgdGhpcy5lZ2dBdXJhLnZpc2libGUgPSB0cnVlO1xuICAgICAgdGhpcy5lZ2dBdXJhLnBvc2l0aW9uLnNldChweCwgMC4wMywgcHopO1xuICAgICAgY29uc3QgcHVsc2UgPSAxLjA1ICsgTWF0aC5zaW4odGltZSAqIDI4KSAqIDAuMTI7XG4gICAgICB0aGlzLmVnZ0F1cmEuc2NhbGUuc2V0U2NhbGFyKHB1bHNlKTtcbiAgICAgIHRoaXMuZWdnQXVyYU1hdC5jb2xvci5zZXRIZXgoMHhmZmU2N2EpO1xuICAgICAgdGhpcy5lZ2dBdXJhTWF0Lm9wYWNpdHkgPSAwLjcyO1xuXG4gICAgICB0aGlzLmVnZ1NoZWxsR2xvdy52aXNpYmxlID0gdHJ1ZTtcbiAgICAgIHRoaXMuZWdnU2hlbGxHbG93LnBvc2l0aW9uLnNldChweCwgY2VudGVyWSwgcHopO1xuICAgICAgaWYgKGVnZ1F1YXQpIHRoaXMuZWdnU2hlbGxHbG93LnF1YXRlcm5pb24uY29weShlZ2dRdWF0KTtcbiAgICAgIHRoaXMuZWdnU2hlbGxHbG93TWF0LmNvbG9yLnNldEhleCgweGZmZjBhYSk7XG4gICAgICB0aGlzLmVnZ1NoZWxsR2xvd01hdC5vcGFjaXR5ID0gMC4yNCArIE1hdGguc2luKHRpbWUgKiAzMikgKiAwLjA4O1xuICAgIH0gZWxzZSBpZiAoZGFuZ2VySW50ZW5zaXR5ID4gMC4zNSkge1xuICAgICAgY29uc3QgayA9IChkYW5nZXJJbnRlbnNpdHkgLSAwLjM1KSAvIDAuNjU7XG4gICAgICB0aGlzLmVnZ0F1cmEudmlzaWJsZSA9IHRydWU7XG4gICAgICB0aGlzLmVnZ0F1cmEucG9zaXRpb24uc2V0KHB4LCAwLjAzLCBweik7XG4gICAgICBjb25zdCBwdWxzZSA9IDAuOTUgKyBNYXRoLnNpbih0aW1lICogKDE0ICsgayAqIDE0KSkgKiAwLjE2O1xuICAgICAgdGhpcy5lZ2dBdXJhLnNjYWxlLnNldFNjYWxhcihwdWxzZSk7XG4gICAgICB0aGlzLmVnZ0F1cmFNYXQuY29sb3Iuc2V0SGV4KDB4ZmY0MjI4KTtcbiAgICAgIHRoaXMuZWdnQXVyYU1hdC5vcGFjaXR5ID0gayAqIDAuNDg7XG4gICAgICB0aGlzLmVnZ1NoZWxsR2xvdy52aXNpYmxlID0gZmFsc2U7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuZWdnQXVyYS52aXNpYmxlID0gZmFsc2U7XG4gICAgICB0aGlzLmVnZ1NoZWxsR2xvdy52aXNpYmxlID0gZmFsc2U7XG4gICAgfVxuXG4gICAgLy8gU3Bhd24gZnJhbnRpYyBzd2VhdCBkcm9wcyB3aGVuIGRhbmdlciBpcyBlbGV2YXRlZFxuICAgIGlmIChkYW5nZXJJbnRlbnNpdHkgPiAwLjQ0ICYmICFpbnZpbmNpYmxlKSB7XG4gICAgICB0aGlzLnN3ZWF0Q29vbGRvd24gLT0gZHQ7XG4gICAgICBpZiAodGhpcy5zd2VhdENvb2xkb3duIDw9IDApIHtcbiAgICAgICAgdGhpcy5zd2VhdENvb2xkb3duID0gVEhSRUUuTWF0aFV0aWxzLmxlcnAoMC4zMiwgMC4xMSwgTWF0aC5taW4oMSwgKGRhbmdlckludGVuc2l0eSAtIDAuNDQpIC8gMC41NikpO1xuICAgICAgICBjb25zdCBzdyA9IHRoaXMuc3dlYXREcm9wc1t0aGlzLnN3ZWF0Q3Vyc29yXTtcbiAgICAgICAgdGhpcy5zd2VhdEN1cnNvciA9ICh0aGlzLnN3ZWF0Q3Vyc29yICsgMSkgJSB0aGlzLnN3ZWF0RHJvcHMubGVuZ3RoO1xuICAgICAgICBjb25zdCBzaWRlID0gTWF0aC5yYW5kb20oKSA8IDAuNSA/IC0xIDogMTtcbiAgICAgICAgc3cubGlmZSA9IHN3Lm1heExpZmU7XG4gICAgICAgIHN3Lm1lc2gudmlzaWJsZSA9IHRydWU7XG4gICAgICAgIHN3Lm1lc2gucG9zaXRpb24uc2V0KHB4ICsgc2lkZSAqIDAuMjQsIGNlbnRlclkgKyAwLjMyLCBweiArIChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDAuMTUpO1xuICAgICAgICBzdy52eCA9IHNpZGUgKiAoMS4yICsgTWF0aC5yYW5kb20oKSAqIDAuOCk7XG4gICAgICAgIHN3LnZ5ID0gMi4yICsgTWF0aC5yYW5kb20oKSAqIDEuMTtcbiAgICAgICAgc3cudnogPSAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiAwLjg7XG4gICAgICAgIHN3Lm1hdC5vcGFjaXR5ID0gMC45MjtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwdWJsaWMgdXBkYXRlKGR0OiBudW1iZXIsIHRpbWU6IG51bWJlciwgcGxheWVyWjogbnVtYmVyKTogdm9pZCB7XG4gICAgLy8gQW5pbWF0ZSByaXNpbmcga2l0Y2hlbiBzdGVhbSBhaGVhZCBuZWFyIHRoZSBzdG92ZSAoc2luZ2xlIEluc3RhbmNlZE1lc2gpXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLnN0ZWFtUHVmZnMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHNwID0gdGhpcy5zdGVhbVB1ZmZzW2ldO1xuICAgICAgY29uc3QgY3ljbGUgPSAodGltZSAqIHNwLnNwZWVkICsgc3AucGhhc2UpICUgNS41O1xuICAgICAgdGhpcy50bXBQb3Muc2V0KFxuICAgICAgICBzcC5iYXNlWCArIE1hdGguc2luKHRpbWUgKiAwLjkgKyBzcC5waGFzZSkgKiAwLjU1LFxuICAgICAgICAxLjEgKyBjeWNsZSAqIDEuMTUsXG4gICAgICAgIHBsYXllclogLSAzNS41ICsgc3Auek9mZnNldCxcbiAgICAgICk7XG4gICAgICBjb25zdCBzID0gMC43NSArIGN5Y2xlICogMC4yMjtcbiAgICAgIHRoaXMudG1wU2NhbGUuc2V0U2NhbGFyKHMpO1xuICAgICAgdGhpcy50bXBNYXQ0LmNvbXBvc2UodGhpcy50bXBQb3MsIHRoaXMudG1wUXVhdCwgdGhpcy50bXBTY2FsZSk7XG4gICAgICB0aGlzLnN0ZWFtSW5zdGFuY2VkLnNldE1hdHJpeEF0KGksIHRoaXMudG1wTWF0NCk7XG4gICAgfVxuICAgIHRoaXMuc3RlYW1JbnN0YW5jZWQuaW5zdGFuY2VNYXRyaXgubmVlZHNVcGRhdGUgPSB0cnVlO1xuXG4gICAgLy8gVXBkYXRlIGRhc2ggdHJhaWwgcHVmZnNcbiAgICBmb3IgKGNvbnN0IHAgb2YgdGhpcy5kYXNoUHVmZnMpIHtcbiAgICAgIGlmIChwLmxpZmUgPD0gMCkgY29udGludWU7XG4gICAgICBwLmxpZmUgLT0gZHQ7XG4gICAgICBpZiAocC5saWZlIDw9IDApIHtcbiAgICAgICAgcC5tZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGNvbnN0IGsgPSBwLmxpZmUgLyBwLm1heExpZmU7XG4gICAgICAgIHAubWVzaC5zY2FsZS5zZXRTY2FsYXIoMC40MiArIGsgKiAwLjc1KTtcbiAgICAgICAgcC5tZXNoLnBvc2l0aW9uLnkgKz0gZHQgKiAwLjU1O1xuICAgICAgICBwLm1hdC5vcGFjaXR5ID0gayAqIDAuNTY7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gVXBkYXRlIGRhc2ggYWZ0ZXJpbWFnZXNcbiAgICBmb3IgKGNvbnN0IGEgb2YgdGhpcy5hZnRlcmltYWdlcykge1xuICAgICAgaWYgKGEubGlmZSA8PSAwKSBjb250aW51ZTtcbiAgICAgIGEubGlmZSAtPSBkdDtcbiAgICAgIGlmIChhLmxpZmUgPD0gMCkge1xuICAgICAgICBhLm1lc2gudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgY29uc3QgayA9IGEubGlmZSAvIGEubWF4TGlmZTtcbiAgICAgICAgYS5tYXQub3BhY2l0eSA9IGsgKiAwLjQ0O1xuICAgICAgICBhLm1lc2guc2NhbGUuc2V0KDAuODUgKyBrICogMC4yMiwgMC43OCArIGsgKiAwLjEyLCAwLjg1ICsgayAqIDAuMjIpO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIFVwZGF0ZSBuZWFyLW1pc3Mgc2hvY2t3YXZlIHJpbmdcbiAgICBpZiAodGhpcy5zaG9ja0xpZmUgPiAwKSB7XG4gICAgICB0aGlzLnNob2NrTGlmZSAtPSBkdDtcbiAgICAgIGlmICh0aGlzLnNob2NrTGlmZSA8PSAwKSB7XG4gICAgICAgIHRoaXMuc2hvY2tSaW5nLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGNvbnN0IHQgPSAxIC0gdGhpcy5zaG9ja0xpZmUgLyB0aGlzLnNob2NrTWF4TGlmZTtcbiAgICAgICAgY29uc3Qgc2NhbGUgPSAwLjYgKyB0ICogMy44O1xuICAgICAgICB0aGlzLnNob2NrUmluZy5zY2FsZS5zZXRTY2FsYXIoc2NhbGUpO1xuICAgICAgICB0aGlzLnNob2NrUmluZ01hdC5vcGFjaXR5ID0gKDEgLSB0KSAqIDAuODU7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gVXBkYXRlIG5lYXItbWlzcyByYWRpYWwgc3BhcmtzXG4gICAgZm9yIChjb25zdCBzcCBvZiB0aGlzLnNwYXJrcykge1xuICAgICAgaWYgKHNwLmxpZmUgPD0gMCkgY29udGludWU7XG4gICAgICBzcC5saWZlIC09IGR0O1xuICAgICAgaWYgKHNwLmxpZmUgPD0gMCkge1xuICAgICAgICBzcC5tZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGNvbnN0IGsgPSBzcC5saWZlIC8gc3AubWF4TGlmZTtcbiAgICAgICAgc3AudnkgLT0gOC41ICogZHQ7XG4gICAgICAgIHNwLm1lc2gucG9zaXRpb24ueCArPSBzcC52eCAqIGR0O1xuICAgICAgICBzcC5tZXNoLnBvc2l0aW9uLnkgKz0gc3AudnkgKiBkdDtcbiAgICAgICAgc3AubWVzaC5wb3NpdGlvbi56ICs9IHNwLnZ6ICogZHQ7XG4gICAgICAgIHNwLm1hdC5vcGFjaXR5ID0gaztcbiAgICAgICAgc3AubWVzaC5zY2FsZS5zZXQoMSwgMSwgMC41ICsgayAqIDAuOSk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gVXBkYXRlIHN3ZWF0IGRyb3BzXG4gICAgZm9yIChjb25zdCBzdyBvZiB0aGlzLnN3ZWF0RHJvcHMpIHtcbiAgICAgIGlmIChzdy5saWZlIDw9IDApIGNvbnRpbnVlO1xuICAgICAgc3cubGlmZSAtPSBkdDtcbiAgICAgIGlmIChzdy5saWZlIDw9IDApIHtcbiAgICAgICAgc3cubWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBjb25zdCBrID0gc3cubGlmZSAvIHN3Lm1heExpZmU7XG4gICAgICAgIHN3LnZ5IC09IDExLjUgKiBkdDtcbiAgICAgICAgc3cubWVzaC5wb3NpdGlvbi54ICs9IHN3LnZ4ICogZHQ7XG4gICAgICAgIHN3Lm1lc2gucG9zaXRpb24ueSArPSBzdy52eSAqIGR0O1xuICAgICAgICBzdy5tZXNoLnBvc2l0aW9uLnogKz0gc3cudnogKiBkdDtcbiAgICAgICAgc3cubWF0Lm9wYWNpdHkgPSBrICogMC45O1xuICAgICAgICBzdy5tZXNoLnNjYWxlLnNldFNjYWxhcigwLjU1ICsgayAqIDAuNTUpO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIFVwZGF0ZSBlZ2cgY3JhY2sgc2hhdHRlciAoZHJpdmVuIGJ5IHNsb3ctbW90aW9uIGR0IGR1cmluZyBwZW5kaW5nR2FtZU92ZXIpXG4gICAgaWYgKHRoaXMuc3BsYXRBY3RpdmUpIHtcbiAgICAgIHRoaXMuc3BsYXRUaW1lciArPSBkdDtcbiAgICAgIGNvbnN0IHQgPSB0aGlzLnNwbGF0VGltZXI7XG5cbiAgICAgIC8vIDNEIGx1bWlub3VzIGltcGFjdCBzbGFzaCBwbGFuZSBzbGljZXMgYWNyb3NzIHRoZSBlZ2cgYW5kIGRpc3NvbHZlc1xuICAgICAgaWYgKHRoaXMuY3JhY2tTbGFzaFBsYW5lLnZpc2libGUpIHtcbiAgICAgICAgY29uc3Qgc3QgPSB0IC8gMC4xNDtcbiAgICAgICAgaWYgKHN0ID49IDEpIHtcbiAgICAgICAgICB0aGlzLmNyYWNrU2xhc2hQbGFuZS52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgY29uc3Qgc2UgPSAxIC0gTWF0aC5wb3coMSAtIHN0LCAzKTtcbiAgICAgICAgICB0aGlzLmNyYWNrU2xhc2hQbGFuZS5zY2FsZS5zZXQoMC4zNSArIHNlICogMS40NSwgTWF0aC5tYXgoMC4wOCwgMS4zNSAqICgxIC0gc3QgKiAwLjgyKSksIDEpO1xuICAgICAgICAgIHRoaXMuY3JhY2tTbGFzaE1hdC5vcGFjaXR5ID0gKDEgLSBzdCkgKiAoMSAtIHN0KTtcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICAvLyBHbG9zc3kgM0QgZ29sZGVuIHlvbGs6IGFyY3MgdGhyb3VnaCB0aGUgYWlyIGluIHNsb3cgbW90aW9uLCB0aGVuIHNwbGF0cyB3aXRoIGVsYXN0aWMgd29iYmxlIG9uIGNvdW50ZXJcbiAgICAgIGlmICghdGhpcy55b2xrTGFuZGVkKSB7XG4gICAgICAgIHRoaXMueW9sa1Z5IC09IDEzLjUgKiBkdDtcbiAgICAgICAgdGhpcy55b2xrTWVzaC5wb3NpdGlvbi54ICs9IHRoaXMueW9sa1Z4ICogZHQ7XG4gICAgICAgIHRoaXMueW9sa01lc2gucG9zaXRpb24ueSArPSB0aGlzLnlvbGtWeSAqIGR0O1xuICAgICAgICB0aGlzLnlvbGtNZXNoLnBvc2l0aW9uLnogKz0gdGhpcy55b2xrVnogKiBkdDtcblxuICAgICAgICBjb25zdCBzdHJldGNoID0gTWF0aC5taW4oMS4yOCwgMC45MiArIE1hdGguYWJzKHRoaXMueW9sa1Z5KSAqIDAuMDgpO1xuICAgICAgICBjb25zdCBpbnYgPSAxIC8gTWF0aC5zcXJ0KHN0cmV0Y2gpO1xuICAgICAgICB0aGlzLnlvbGtNZXNoLnNjYWxlLnNldCgwLjg0ICogaW52LCAwLjg0ICogc3RyZXRjaCwgMC44NCAqIGludik7XG4gICAgICAgIHRoaXMueW9sa0hpZ2hsaWdodC5wb3NpdGlvbi5zZXQoXG4gICAgICAgICAgdGhpcy55b2xrTWVzaC5wb3NpdGlvbi54IC0gMC4wOCxcbiAgICAgICAgICB0aGlzLnlvbGtNZXNoLnBvc2l0aW9uLnkgKyAwLjExLFxuICAgICAgICAgIHRoaXMueW9sa01lc2gucG9zaXRpb24ueiArIDAuMDYsXG4gICAgICAgICk7XG4gICAgICAgIHRoaXMueW9sa0hpZ2hsaWdodC5zY2FsZS5zZXQoMC42OCwgMC40NCwgMC41NCk7XG5cbiAgICAgICAgaWYgKHRoaXMueW9sa01lc2gucG9zaXRpb24ueSA8PSAwLjEwKSB7XG4gICAgICAgICAgdGhpcy55b2xrTWVzaC5wb3NpdGlvbi55ID0gMC4wODtcbiAgICAgICAgICB0aGlzLnlvbGtMYW5kZWQgPSB0cnVlO1xuICAgICAgICAgIHRoaXMueW9sa0xhbmRUaW1lciA9IDA7XG4gICAgICAgICAgY29uc3QgZHggPSB0aGlzLnlvbGtNZXNoLnBvc2l0aW9uLnggLSB0aGlzLnlvbGtCYXNlWDtcbiAgICAgICAgICBjb25zdCBkeiA9IHRoaXMueW9sa01lc2gucG9zaXRpb24ueiAtIHRoaXMueW9sa0Jhc2VaO1xuICAgICAgICAgIGZvciAoY29uc3QgbG9iZSBvZiB0aGlzLmFsYnVtZW5Mb2Jlcykge1xuICAgICAgICAgICAgbG9iZS5tZXNoLnBvc2l0aW9uLnggKz0gZHg7XG4gICAgICAgICAgICBsb2JlLm1lc2gucG9zaXRpb24ueiArPSBkejtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHRoaXMueW9sa0xhbmRUaW1lciArPSBkdDtcbiAgICAgICAgY29uc3QgbHQgPSB0aGlzLnlvbGtMYW5kVGltZXI7XG4gICAgICAgIGNvbnN0IHlvbGtHcm93ID0gTWF0aC5taW4oMSwgbHQgLyAwLjE2KTtcbiAgICAgICAgY29uc3QgeW9sa0Vhc2UgPSAxIC0gKDEgLSB5b2xrR3JvdykgKiAoMSAtIHlvbGtHcm93KTtcbiAgICAgICAgY29uc3Qgd29iYmxlID0gTWF0aC5zaW4obHQgKiAyMikgKiBNYXRoLmV4cCgtbHQgKiA0LjUpICogMC4yODtcbiAgICAgICAgY29uc3QgeW9sa1haID0gMC44NCArICgwLjQ2ICsgd29iYmxlKSAqIHlvbGtFYXNlO1xuICAgICAgICBjb25zdCB5b2xrWSA9IE1hdGgubWF4KDAuMjAsIDAuNzggLSAoMC4zNCArIHdvYmJsZSAqIDAuNDUpICogeW9sa0Vhc2UpO1xuICAgICAgICB0aGlzLnlvbGtNZXNoLnNjYWxlLnNldCh5b2xrWFosIHlvbGtZLCB5b2xrWFopO1xuXG4gICAgICAgIHRoaXMueW9sa0hpZ2hsaWdodC5wb3NpdGlvbi5zZXQoXG4gICAgICAgICAgdGhpcy55b2xrTWVzaC5wb3NpdGlvbi54IC0gMC4xMCxcbiAgICAgICAgICAwLjA4ICsgeW9sa1kgKiAwLjI0LFxuICAgICAgICAgIHRoaXMueW9sa01lc2gucG9zaXRpb24ueiArIDAuMDYsXG4gICAgICAgICk7XG4gICAgICAgIHRoaXMueW9sa0hpZ2hsaWdodC5zY2FsZS5zZXQoMS4wOCAqIHlvbGtFYXNlICsgMC4yNSwgMC4zNiwgMC43Mik7XG4gICAgICB9XG5cbiAgICAgIC8vIE11bHRpLWxvYmUgb3JnYW5pYyB0cmFuc2x1Y2VudCBhbGJ1bWVuIHB1ZGRsZSBzcHJlYWRzIGdyYWNlZnVsbHkgb25jZSB5b2xrL3doaXRlIHNwbGFzaGVzIGRvd25cbiAgICAgIGNvbnN0IHB1ZGRsZVQgPSB0aGlzLnlvbGtMYW5kZWQgPyB0aGlzLnlvbGtMYW5kVGltZXIgOiB0ICogMC4yODtcbiAgICAgIGZvciAoY29uc3QgbG9iZSBvZiB0aGlzLmFsYnVtZW5Mb2Jlcykge1xuICAgICAgICBjb25zdCBsdCA9IE1hdGgubWF4KDAsIHB1ZGRsZVQgLSBsb2JlLmRlbGF5KTtcbiAgICAgICAgY29uc3QgcyA9IE1hdGgubWluKDEsIGx0IC8gMC4zMik7XG4gICAgICAgIGNvbnN0IGVhc2UgPSAxIC0gTWF0aC5wb3coMSAtIHMsIDMpO1xuICAgICAgICBsb2JlLm1lc2guc2NhbGUuc2V0KFxuICAgICAgICAgIDAuMDggKyBlYXNlICogbG9iZS50YXJnZXRTY2FsZVgsXG4gICAgICAgICAgMC4wOCArIGVhc2UgKiBsb2JlLnRhcmdldFNjYWxlWixcbiAgICAgICAgICAxLFxuICAgICAgICApO1xuICAgICAgfVxuXG4gICAgICAvLyAzRCBsaXF1aWQgc3BsYXNoIGNyb3duIGJsb29tcyB1cHdhcmQgJiBkaXNzb2x2ZXMgZ3JhY2VmdWxseSBpbiBzbG93IG1vdGlvblxuICAgICAgaWYgKHRoaXMuc3BsYXNoQ3Jvd24udmlzaWJsZSkge1xuICAgICAgICBjb25zdCBjdCA9IHQgLyAwLjM0O1xuICAgICAgICBpZiAoY3QgPj0gMSkge1xuICAgICAgICAgIHRoaXMuc3BsYXNoQ3Jvd24udmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgIGNvbnN0IGNlID0gMSAtIE1hdGgucG93KDEgLSBjdCwgMik7XG4gICAgICAgICAgdGhpcy5zcGxhc2hDcm93bi5zY2FsZS5zZXQoMC40MiArIGNlICogMS45NSwgMC4yOCArIE1hdGguc2luKGN0ICogTWF0aC5QSSkgKiAwLjkyLCAwLjQyICsgY2UgKiAxLjk1KTtcbiAgICAgICAgICB0aGlzLnNwbGFzaENyb3duLnBvc2l0aW9uLnkgPSAwLjE0ICsgTWF0aC5zaW4oY3QgKiBNYXRoLlBJKSAqIDAuMjI7XG4gICAgICAgICAgdGhpcy5zcGxhc2hDcm93bk1hdC5vcGFjaXR5ID0gKDEgLSBjdCkgKiAwLjU2O1xuICAgICAgICB9XG4gICAgICB9XG5cbiAgICAgIC8vIER1YWwgY291bnRlciBpbXBhY3Qgc2hvY2t3YXZlIHJpbmdzXG4gICAgICBpZiAodGhpcy5jcmFja1JpbmdJbm5lci52aXNpYmxlKSB7XG4gICAgICAgIGNvbnN0IHJ0ID0gdCAvIDAuMzg7XG4gICAgICAgIGlmIChydCA+PSAxKSB7XG4gICAgICAgICAgdGhpcy5jcmFja1JpbmdJbm5lci52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgY29uc3QgcmUgPSAxIC0gTWF0aC5wb3coMSAtIHJ0LCAzKTtcbiAgICAgICAgICB0aGlzLmNyYWNrUmluZ0lubmVyLnNjYWxlLnNldFNjYWxhcigwLjM1ICsgcmUgKiA0LjQpO1xuICAgICAgICAgIHRoaXMuY3JhY2tSaW5nSW5uZXJNYXQub3BhY2l0eSA9ICgxIC0gcnQpICogMC41ODtcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICBpZiAodGhpcy5jcmFja1JpbmdPdXRlci52aXNpYmxlKSB7XG4gICAgICAgIGNvbnN0IHJ0MiA9IHQgLyAwLjU2O1xuICAgICAgICBpZiAocnQyID49IDEpIHtcbiAgICAgICAgICB0aGlzLmNyYWNrUmluZ091dGVyLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICBjb25zdCByZTIgPSAxIC0gTWF0aC5wb3coMSAtIHJ0MiwgMyk7XG4gICAgICAgICAgdGhpcy5jcmFja1JpbmdPdXRlci5zY2FsZS5zZXRTY2FsYXIoMC40NSArIHJlMiAqIDYuNCk7XG4gICAgICAgICAgdGhpcy5jcmFja1JpbmdPdXRlck1hdC5vcGFjaXR5ID0gKDEgLSBydDIpICogMC40NjtcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICAvLyAyIGhlcm8gc2hlbGwgaGFsdmVzICsgNDIgdmFyaWVkIDNEIGVnZ3NoZWxsIHNoYXJkcyB3aXRoIGdyYWNlZnVsIHNwaW4sIGdyYXZpdHksIGFuZCBtdWx0aS1ib3VuY2Ugc2V0dGxpbmdcbiAgICAgIGZvciAoY29uc3QgcyBvZiB0aGlzLnNoYXJkcykge1xuICAgICAgICBpZiAoIXMuYWN0aXZlKSBjb250aW51ZTtcbiAgICAgICAgcy52eSAtPSAxMy44ICogZHQ7XG4gICAgICAgIHMubWVzaC5wb3NpdGlvbi54ICs9IHMudnggKiBkdDtcbiAgICAgICAgcy5tZXNoLnBvc2l0aW9uLnkgKz0gcy52eSAqIGR0O1xuICAgICAgICBzLm1lc2gucG9zaXRpb24ueiArPSBzLnZ6ICogZHQ7XG4gICAgICAgIHMubWVzaC5yb3RhdGlvbi54ICs9IHMucnggKiBkdDtcbiAgICAgICAgcy5tZXNoLnJvdGF0aW9uLnkgKz0gcy5yeSAqIGR0O1xuICAgICAgICBzLm1lc2gucm90YXRpb24ueiArPSBzLnJ6ICogZHQ7XG5cbiAgICAgICAgaWYgKHMubWVzaC5wb3NpdGlvbi55IDwgcy5yZXN0WSkge1xuICAgICAgICAgIHMubWVzaC5wb3NpdGlvbi55ID0gcy5yZXN0WTtcbiAgICAgICAgICBzLmJvdW5jZXMgKz0gMTtcbiAgICAgICAgICBpZiAoTWF0aC5hYnMocy52eSkgPiAwLjcyICYmIHMuYm91bmNlcyA8PSAzKSB7XG4gICAgICAgICAgICBzLnZ5ICo9IC0wLjM4O1xuICAgICAgICAgICAgcy52eCAqPSAwLjcwO1xuICAgICAgICAgICAgcy52eiAqPSAwLjcwO1xuICAgICAgICAgICAgcy5yeCAqPSAwLjU4O1xuICAgICAgICAgICAgcy5yeSAqPSAwLjU4O1xuICAgICAgICAgICAgcy5yeiAqPSAwLjU4O1xuICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICBzLnZ5ID0gMDtcbiAgICAgICAgICAgIHMudnggKj0gTWF0aC5tYXgoMCwgMSAtIGR0ICogOC41KTtcbiAgICAgICAgICAgIHMudnogKj0gTWF0aC5tYXgoMCwgMSAtIGR0ICogOC41KTtcbiAgICAgICAgICAgIHMucnggKj0gTWF0aC5tYXgoMCwgMSAtIGR0ICogOS41KTtcbiAgICAgICAgICAgIHMucnkgKj0gTWF0aC5tYXgoMCwgMSAtIGR0ICogOS41KTtcbiAgICAgICAgICAgIHMucnogKj0gTWF0aC5tYXgoMCwgMSAtIGR0ICogOS41KTtcbiAgICAgICAgICAgIGlmIChNYXRoLmh5cG90KHMudngsIHMudnopIDwgMC4wNCkge1xuICAgICAgICAgICAgICBzLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICAvLyAyOCBnbG9zc3kgM0QgeW9sayAmIGFsYnVtZW4gZHJvcGxldHMgYXJjaGluZyBvdXQgaW4gc2xvdyBtb3Rpb24gJiBzcGxhdHRpbmcgZmxhdCBvbnRvIHRoZSB3b29kZW4gY291bnRlclxuICAgICAgZm9yIChjb25zdCBkIG9mIHRoaXMuZHJvcGxldHMpIHtcbiAgICAgICAgaWYgKCFkLmFjdGl2ZSB8fCBkLnNwbGF0dGVkKSBjb250aW51ZTtcbiAgICAgICAgZC52eSAtPSAxNC41ICogZHQ7XG4gICAgICAgIGQubWVzaC5wb3NpdGlvbi54ICs9IGQudnggKiBkdDtcbiAgICAgICAgZC5tZXNoLnBvc2l0aW9uLnkgKz0gZC52eSAqIGR0O1xuICAgICAgICBkLm1lc2gucG9zaXRpb24ueiArPSBkLnZ6ICogZHQ7XG5cbiAgICAgICAgaWYgKGQubWVzaC5wb3NpdGlvbi55IDw9IDAuMDE4KSB7XG4gICAgICAgICAgZC5tZXNoLnBvc2l0aW9uLnkgPSAwLjAxODtcbiAgICAgICAgICBkLnNwbGF0dGVkID0gdHJ1ZTtcbiAgICAgICAgICBkLmFjdGl2ZSA9IGZhbHNlO1xuICAgICAgICAgIGQubWVzaC5yb3RhdGlvbi5zZXQoMCwgTWF0aC5yYW5kb20oKSAqIDYuMjgsIDApO1xuICAgICAgICAgIGNvbnN0IHNwbGF0UiA9IGQuYmFzZVNjYWxlICogKDEuNDUgKyBNYXRoLnJhbmRvbSgpICogMC41NSk7XG4gICAgICAgICAgZC5tZXNoLnNjYWxlLnNldChzcGxhdFIsIGQuYmFzZVNjYWxlICogMC4xNiwgc3BsYXRSICogKDAuODUgKyBNYXRoLnJhbmRvbSgpICogMC4zKSk7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgLy8gU3VidGxlIHN0cmV0Y2ggYWxvbmcgdmVsb2NpdHkgd2hpbGUgYWlyYm9ybmVcbiAgICAgICAgICBjb25zdCBzdHJldGNoID0gTWF0aC5taW4oMS44NSwgMS4wICsgTWF0aC5oeXBvdChkLnZ4LCBkLnZ5LCBkLnZ6KSAqIDAuMDkpO1xuICAgICAgICAgIGNvbnN0IGludiA9IDEgLyBNYXRoLnNxcnQoc3RyZXRjaCk7XG4gICAgICAgICAgZC5tZXNoLnNjYWxlLnNldChkLmJhc2VTY2FsZSAqIGludiwgZC5iYXNlU2NhbGUgKiBzdHJldGNoLCBkLmJhc2VTY2FsZSAqIGludik7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gIH1cbn1cbiIsICIvLyBBdXRoZW50aWMgSmFwYW5lc2Ugc2hvZG8gKFx1N0ZEMlx1NUI1N1x1MzA2RVx1N0I0NikgYnJ1c2gtY2FsbGlncmFwaHkgU1ZHIGdseXBocy5cbi8vIEVhY2ggZ2x5cGggaXMgYSBmaWxsZWQgdmFyaWFibGUtd2lkdGggY2FsbGlncmFwaGljIHNpbGhvdWV0dGUgKGhlaWdodCA4MClcbi8vIHdpdGggYW5nbGVkIGJydXNoIGVudHJ5IChueXVoaXRzdSksIHRoaWNrLXRvLXRoaW4gc3Ryb2tlIHByZXNzdXJlLCBhbmQgdGFwZXJlZCBzd2VlcHMgKGhhcmFpKS5cblxuaW50ZXJmYWNlIEJydXNoR2x5cGgge1xuICBkOiBzdHJpbmc7XG4gIGFkdmFuY2U6IG51bWJlcjtcbn1cblxuY29uc3QgQlJVU0hfR0xZUEhTOiBSZWNvcmQ8c3RyaW5nLCBCcnVzaEdseXBoPiA9IHtcbiAgJzAnOiB7XG4gICAgYWR2YW5jZTogNTQsXG4gICAgZDpcbiAgICAgICdNMzYgOSBDMjIgMTAgMTEgMjIgOSA0MCBDNyA1OCAxNiA3MSAzMSA3MiBDNDYgNzMgNTYgNTkgNTYgNDEgQzU2IDIzIDQ3IDEwIDM2IDkgWiAnICtcbiAgICAgICdNMzQgMTggQzQyIDE5IDQ2IDI4IDQ1IDQxIEM0NCA1NCAzOCA2MyAzMCA2MyBDMjIgNjIgMTggNTMgMTkgNDAgQzIwIDI3IDI2IDE3IDM0IDE4IFonLFxuICB9LFxuICAnMSc6IHtcbiAgICBhZHZhbmNlOiA0OCxcbiAgICBkOlxuICAgICAgJ00yMCAyMyBDMjYgMTkgMzIgMTQgMzcgOCBDNDAgNyA0NCAxMCA0MyAxNSBDNDAgMzEgMzkgNDkgNDEgNjQgQzQyIDY4IDQ1IDcwIDQzIDcyICcgK1xuICAgICAgJ0MzOSA3NCAzMSA3MyAyOSA2OSBDMjggNjUgMzAgNTYgMzAgNDQgQzMwIDMzIDMwIDI1IDI5IDIyIEMyNiAyNCAyMiAyNyAxOSAyNiBDMTcgMjUgMTggMjQgMjAgMjMgWicsXG4gIH0sXG4gICcyJzoge1xuICAgIGFkdmFuY2U6IDU0LFxuICAgIGQ6XG4gICAgICAnTTE2IDI1IEMxNyAxNiAyNiA5IDM3IDkgQzQ4IDkgNTUgMTYgNTQgMjYgQzUzIDM2IDQ1IDQ0IDMzIDU0IEMyOCA1OCAyNCA2MSAyMyA2MiAnICtcbiAgICAgICdDMzIgNjEgNDMgNjAgNTEgNTkgQzU1IDU5IDU3IDYzIDU1IDY3IEM1MyA3MCA0NyA3MSAzNiA3MSBDMjQgNzEgMTUgNzIgMTIgNjkgJyArXG4gICAgICAnQzkgNjYgMTEgNjEgMTYgNTYgQzI3IDQ2IDQxIDM1IDQyIDI1IEM0MyAxOSAzOSAxNiAzMyAxNyBDMjcgMTcgMjIgMjEgMTkgMjcgQzE3IDI5IDE1IDI4IDE2IDI1IFonLFxuICB9LFxuICAnMyc6IHtcbiAgICBhZHZhbmNlOiA1NCxcbiAgICBkOlxuICAgICAgJ00xOCAyMCBDMjEgMTMgMjkgOSAzOSA5IEM0OSA5IDU1IDE1IDU0IDIzIEM1MyAzMCA0NyAzNSA0MCAzOCBDNDkgNDAgNTYgNDYgNTUgNTYgJyArXG4gICAgICAnQzU0IDY2IDQ0IDczIDMwIDczIEMyMSA3MyAxNCA2OSAxMiA2NCBDMTEgNjAgMTUgNTggMTkgNjAgQzIzIDYzIDI3IDY1IDMzIDY0ICcgK1xuICAgICAgJ0M0MCA2MyA0NCA1OSA0NCA1MyBDNDQgNDcgMzggNDMgMjkgNDMgQzI2IDQzIDI0IDQxIDI1IDM4IEMyNiAzNiAyOSAzNSAzMyAzNCAnICtcbiAgICAgICdDMzkgMzIgNDMgMjggNDMgMjMgQzQzIDE4IDM5IDE2IDM0IDE2IEMyOCAxNiAyNCAxOSAyMSAyMyBDMTkgMjUgMTYgMjMgMTggMjAgWicsXG4gIH0sXG4gICc0Jzoge1xuICAgIGFkdmFuY2U6IDU0LFxuICAgIGQ6XG4gICAgICAnTTM5IDkgQzQyIDggNDYgMTEgNDUgMTYgQzQ0IDI2IDQ0IDM3IDQ0IDQ1IEM0OCA0NSA1MiA0NCA1NSA0NCBDNTggNDQgNTkgNDkgNTYgNTIgJyArXG4gICAgICAnQzUzIDU0IDQ4IDU0IDQ0IDU0IEM0NCA2MCA0NCA2NSA0NSA2OSBDNDUgNzIgNDEgNzQgMzcgNzMgQzMzIDcyIDMzIDY4IDM0IDYyICcgK1xuICAgICAgJ0MzNCA1OSAzNCA1NiAzNCA1NCBDMjQgNTQgMTUgNTUgMTAgNTQgQzcgNTMgNiA0OCA5IDQ0IEMxNyAzMyAyOCAxOSAzNiAxMCBaICcgK1xuICAgICAgJ00zNCA0NSBDMzQgMzggMzQgMjkgMzUgMjMgQzI5IDMwIDIyIDM4IDE3IDQ1IFonLFxuICB9LFxuICAnNSc6IHtcbiAgICBhZHZhbmNlOiA1NCxcbiAgICBkOlxuICAgICAgJ00yMCAxMiBDMjggMTEgNDEgMTAgNDkgOSBDNTMgOSA1NSAxMyA1MyAxNiBDNTEgMTkgNDUgMTkgMzcgMjAgQzMxIDIwIDI3IDIwIDI1IDIxICcgK1xuICAgICAgJ0MyNCAyNSAyMyAzMCAyMiAzNCBDMjYgMzIgMzEgMzEgMzYgMzEgQzQ4IDMxIDU2IDM5IDU1IDUxIEM1NCA2NCA0NCA3MyAyOSA3MyAnICtcbiAgICAgICdDMjAgNzMgMTMgNjkgMTEgNjMgQzEwIDU5IDE0IDU3IDE4IDU5IEMyMiA2MiAyNiA2NCAzMiA2MyBDNDAgNjIgNDQgNTcgNDQgNTAgJyArXG4gICAgICAnQzQ0IDQyIDM5IDM4IDMxIDM5IEMyNiAzOSAyMiA0MSAxOSA0NCBDMTYgNDYgMTMgNDQgMTMgNDAgQzE0IDMxIDE2IDIxIDE3IDE1IEMxNyAxMyAxOCAxMiAyMCAxMiBaJyxcbiAgfSxcbiAgJzYnOiB7XG4gICAgYWR2YW5jZTogNTQsXG4gICAgZDpcbiAgICAgICdNNDMgOSBDNDcgOSA0OSAxMyA0NiAxNiBDMzcgMjEgMjggMjkgMjQgMzkgQzI4IDM2IDMzIDM1IDM4IDM1IEM0OSAzNiA1NiA0NCA1NSA1NSAnICtcbiAgICAgICdDNTQgNjYgNDUgNzMgMzMgNzMgQzE5IDczIDExIDYzIDExIDQ3IEMxMSAyOSAyNCAxNCA0MyA5IFogJyArXG4gICAgICAnTTMzIDQzIEMyNiA0MyAyMSA0OCAyMSA1NSBDMjEgNjEgMjYgNjUgMzMgNjUgQzQwIDY1IDQ1IDYwIDQ1IDU0IEM0NSA0NyA0MCA0MyAzMyA0MyBaJyxcbiAgfSxcbiAgJzcnOiB7XG4gICAgYWR2YW5jZTogNTQsXG4gICAgZDpcbiAgICAgICdNMTMgMTUgQzE0IDExIDE4IDEwIDI1IDEwIEMzNSAxMCA0NiA5IDUyIDkgQzU2IDkgNTggMTMgNTUgMTggQzQ2IDMxIDM2IDUwIDMyIDY4ICcgK1xuICAgICAgJ0MzMSA3MiAyNyA3NCAyMyA3MiBDMjAgNzEgMjAgNjcgMjIgNjEgQzI2IDQ2IDM0IDMxIDQzIDE5IEMzNCAxOSAyNCAyMCAxOCAyMSBDMTQgMjEgMTIgMTggMTMgMTUgWicsXG4gIH0sXG4gICc4Jzoge1xuICAgIGFkdmFuY2U6IDU0LFxuICAgIGQ6XG4gICAgICAnTTMzIDkgQzQ1IDkgNTIgMTUgNTEgMjQgQzUxIDMwIDQ2IDM1IDQxIDM4IEM0OSA0MiA1NSA0OCA1NCA1NyBDNTMgNjcgNDQgNzMgMzIgNzMgJyArXG4gICAgICAnQzE5IDczIDExIDY2IDExIDU2IEMxMSA0OCAxNiA0MiAyMyAzOSBDMTcgMzUgMTQgMzAgMTQgMjMgQzE1IDE1IDIyIDkgMzMgOSBaICcgK1xuICAgICAgJ00zMyAxNyBDMjcgMTcgMjQgMjAgMjQgMjUgQzI0IDI5IDI4IDMzIDMzIDM0IEMzOCAzMiA0MSAyOSA0MSAyNCBDNDEgMjAgMzggMTcgMzMgMTcgWiAnICtcbiAgICAgICdNMzIgNDMgQzI1IDQ1IDIxIDQ5IDIxIDU1IEMyMSA2MSAyNiA2NSAzMiA2NSBDMzkgNjUgNDQgNjEgNDQgNTUgQzQ0IDQ5IDM5IDQ1IDMyIDQzIFonLFxuICB9LFxuICAnOSc6IHtcbiAgICBhZHZhbmNlOiA1NCxcbiAgICBkOlxuICAgICAgJ00zMyA5IEM0NiA5IDU1IDE5IDU1IDM2IEM1NSA1NSA0MiA2OSAyNCA3MyBDMjAgNzQgMTcgNzAgMjAgNjcgQzI5IDYyIDM3IDU0IDQxIDQ0ICcgK1xuICAgICAgJ0MzNyA0NyAzMiA0OCAyNyA0OCBDMTcgNDcgMTAgMzkgMTEgMjggQzEyIDE3IDIxIDkgMzMgOSBaICcgK1xuICAgICAgJ00zMiAxNyBDMjUgMTcgMjEgMjIgMjEgMjggQzIxIDM1IDI1IDM5IDMyIDM5IEMzOSAzOSA0MyAzNCA0MyAyOCBDNDMgMjEgMzkgMTcgMzIgMTcgWicsXG4gIH0sXG4gICdMJzoge1xuICAgIGFkdmFuY2U6IDQ4LFxuICAgIGQ6XG4gICAgICAnTTE2IDEyIEMyMCAxMCAyNiAxMSAyNiAxNiBDMjUgMzEgMjQgNDcgMjUgNjAgQzMyIDYwIDQyIDU5IDUwIDU4IEM1NCA1OCA1NiA2MiA1NCA2NiAnICtcbiAgICAgICdDNTIgNjkgNDQgNzAgMzMgNzAgQzIyIDcwIDE1IDcxIDEzIDY4IEMxMSA2NSAxMyA1NSAxNCAzOSBDMTQgMjcgMTQgMTggMTQgMTQgQzE0IDEzIDE1IDEyIDE2IDEyIFonLFxuICB9LFxuICAndic6IHtcbiAgICBhZHZhbmNlOiA0NCxcbiAgICBkOlxuICAgICAgJ004IDMxIEMxMSAyOSAxNyAzMSAxOSAzNyBDMjIgNDYgMjUgNTQgMjcgNTkgQzMwIDUyIDM0IDQzIDM3IDMzIEMzOSAyOSA0NCAyOSA0NiAzMyAnICtcbiAgICAgICdDNDcgMzcgNDMgNDYgMzcgNTcgQzMzIDY1IDI5IDcyIDI1IDcyIEMyMSA3MiAxNyA2NSAxMyA1NCBDOSA0NCA2IDM2IDYgMzMgQzYgMzIgNyAzMSA4IDMxIFonLFxuICB9LFxuICAnbSc6IHtcbiAgICBhZHZhbmNlOiA2NCxcbiAgICBkOlxuICAgICAgJ004IDMzIEMxMSAzMSAxNiAzMiAxNiAzNyBDMTcgMzggMTcgNDAgMTcgNDEgQzIwIDM1IDI1IDMxIDMxIDMxIEMzNiAzMSA0MCAzNCA0MSAzOSAnICtcbiAgICAgICdDNDUgMzQgNTAgMzEgNTUgMzEgQzYyIDMxIDY2IDM3IDY2IDQ3IEM2NiA1NSA2NSA2MiA2NSA2NyBDNjUgNzEgNjAgNzMgNTcgNzEgJyArXG4gICAgICAnQzU1IDY5IDU2IDYxIDU2IDUwIEM1NiA0MyA1NCA0MCA1MCA0MCBDNDYgNDAgNDMgNDQgNDIgNTEgQzQyIDU4IDQyIDYzIDQyIDY3ICcgK1xuICAgICAgJ0M0MiA3MSAzNyA3MyAzNCA3MSBDMzIgNjkgMzMgNjEgMzMgNTAgQzMzIDQzIDMxIDQwIDI3IDQwIEMyMyA0MCAxOSA0NSAxOCA1MiAnICtcbiAgICAgICdDMTggNTkgMTggNjQgMTggNjggQzE4IDcxIDEzIDczIDEwIDcxIEM4IDY5IDkgNTkgOSA0NyBDOSA0MCA3IDM1IDggMzMgWicsXG4gIH0sXG4gICdzJzoge1xuICAgIGFkdmFuY2U6IDQ0LFxuICAgIGQ6XG4gICAgICAnTTM5IDMyIEM0MyAzNCA0MyAzOSAzOSA0MCBDMzQgMzkgMjkgMzggMjQgMzkgQzIwIDQwIDE4IDQyIDE5IDQ0IEMyMCA0NiAyNSA0NyAzMSA0OCAnICtcbiAgICAgICdDNDAgNTAgNDUgNTQgNDUgNjAgQzQ0IDY4IDM3IDczIDI1IDczIEMxOCA3MyAxMiA3MCAxMCA2NiBDOSA2MiAxMyA2MCAxNyA2MiAnICtcbiAgICAgICdDMjAgNjQgMjQgNjUgMjggNjUgQzMzIDY0IDM2IDYyIDM1IDU5IEMzNSA1NiAzMCA1NSAyNCA1NCBDMTUgNTIgMTAgNDggMTAgNDIgJyArXG4gICAgICAnQzExIDM1IDE4IDMwIDI4IDMwIEMzMyAzMCAzNyAzMSAzOSAzMiBaJyxcbiAgfSxcbiAgJy4nOiB7XG4gICAgYWR2YW5jZTogMjIsXG4gICAgZDogJ00xMiA1OCBDMTcgNTggMjAgNjEgMTkgNjYgQzE5IDcxIDE1IDczIDExIDcyIEM3IDcxIDUgNjcgNiA2MyBDNyA2MCA5IDU4IDEyIDU4IFonLFxuICB9LFxuICAnKyc6IHtcbiAgICBhZHZhbmNlOiA0NixcbiAgICBkOlxuICAgICAgJ00yNCAyMiBDMjggMjEgMzEgMjQgMzEgMjkgQzMwIDM0IDMwIDM4IDMwIDQxIEMzNSA0MSA0MCA0MCA0NCA0MCBDNDggNDAgNDkgNDUgNDYgNDggJyArXG4gICAgICAnQzQzIDUwIDM3IDQ5IDMwIDQ5IEMzMCA1NSAzMCA2MCAzMSA2NCBDMzEgNjggMjcgNzAgMjMgNjggQzIwIDY3IDIxIDYxIDIxIDUwICcgK1xuICAgICAgJ0MxNiA1MCAxMCA1MSA3IDQ5IEM0IDQ3IDUgNDIgOSA0MSBDMTMgNDEgMTcgNDEgMjEgNDEgQzIxIDM1IDIxIDI5IDIxIDI2IEMyMSAyNCAyMiAyMiAyNCAyMiBaJyxcbiAgfSxcbn07XG5cbi8qKlxuICogUmVuZGVycyBudW1lcmljL3Nob3J0IEhVRCB2YWx1ZXMgYXMgY3Jpc3AgSmFwYW5lc2UgY2FsbGlncmFwaHkgYnJ1c2gtc3Ryb2tlIFNWRyBnbHlwaHNcbiAqIHdpdGggemVybyBleHRlcm5hbCBmb250IGRlcGVuZGVuY3kuIFJlZmVyZW5jZXMgdGhlIHNoYXJlZCAjc2hvZG8taW5rIGZpbHRlciBpbiBpbmRleC5odG1sLlxuICovXG5leHBvcnQgZnVuY3Rpb24gcmVuZGVyQnJ1c2hUZXh0KFxuICBjb250YWluZXI6IEhUTUxFbGVtZW50LFxuICB0ZXh0OiBzdHJpbmcsXG4gIHN2Z0NsYXNzID0gJ2JydXNoLXNjb3JlLXN2ZycsXG4pOiB2b2lkIHtcbiAgaWYgKGNvbnRhaW5lci5kYXRhc2V0LmJydXNoU3RyID09PSB0ZXh0KSByZXR1cm47XG4gIGNvbnRhaW5lci5kYXRhc2V0LmJydXNoU3RyID0gdGV4dDtcbiAgY29udGFpbmVyLnNldEF0dHJpYnV0ZSgnYXJpYS1sYWJlbCcsIHRleHQpO1xuXG4gIGxldCB4T2ZmID0gNDtcbiAgbGV0IHBhdGhzID0gJyc7XG4gIGZvciAobGV0IGkgPSAwOyBpIDwgdGV4dC5sZW5ndGg7IGkrKykge1xuICAgIGNvbnN0IGNoID0gdGV4dFtpXTtcbiAgICBjb25zdCBnbHlwaCA9IEJSVVNIX0dMWVBIU1tjaF07XG4gICAgaWYgKCFnbHlwaCkgY29udGludWU7XG4gICAgY29uc3QgdGlsdCA9ICgoaSAlIDIgPT09IDAgPyAtMSA6IDEpICogMS4zKS50b0ZpeGVkKDEpO1xuICAgIGNvbnN0IGN4ID0gKGdseXBoLmFkdmFuY2UgKiAwLjU1KS50b0ZpeGVkKDEpO1xuICAgIHBhdGhzICs9IGA8ZyB0cmFuc2Zvcm09XCJ0cmFuc2xhdGUoJHt4T2ZmfSwgMCkgcm90YXRlKCR7dGlsdH0gJHtjeH0gNDApXCI+PHBhdGggZD1cIiR7Z2x5cGguZH1cIiBmaWxsPVwiY3VycmVudENvbG9yXCIgZmlsbC1ydWxlPVwiZXZlbm9kZFwiLz48L2c+YDtcbiAgICB4T2ZmICs9IGdseXBoLmFkdmFuY2U7XG4gIH1cblxuICBjb25zdCB0b3RhbFcgPSBNYXRoLm1heCg0OCwgeE9mZiArIDgpO1xuICBjb250YWluZXIuaW5uZXJIVE1MID1cbiAgICBgPHN2ZyBjbGFzcz1cIiR7c3ZnQ2xhc3N9XCIgdmlld0JveD1cIjAgMCAke3RvdGFsV30gODBcIiBwcmVzZXJ2ZUFzcGVjdFJhdGlvPVwieE1pZFlNaWQgbWVldFwiIGFyaWEtaGlkZGVuPVwidHJ1ZVwiPmAgK1xuICAgIGA8Zz4ke3BhdGhzfTwvZz48L3N2Zz5gO1xufVxuXG4vKipcbiAqIFJlbmRlcnMgYW4gaW50ZWdlciBzY29yZSBhcyBjcmlzcCBKYXBhbmVzZSBjYWxsaWdyYXBoeSBicnVzaC1zdHJva2UgU1ZHIGdseXBocy5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHJlbmRlckJydXNoU2NvcmUoY29udGFpbmVyOiBIVE1MRWxlbWVudCwgdmFsdWU6IG51bWJlcik6IHZvaWQge1xuICByZW5kZXJCcnVzaFRleHQoY29udGFpbmVyLCBTdHJpbmcoTWF0aC5tYXgoMCwgTWF0aC5mbG9vcih2YWx1ZSkpKSwgJ2JydXNoLXNjb3JlLXN2ZycpO1xufVxuIiwgImltcG9ydCB7IGxvYWRTdGF0ZSwgc2F2ZVN0YXRlIH0gZnJvbSAnQHBpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybSc7XG5pbXBvcnQgdHlwZSB7IFJhbmtpbmdFbnRyeSB9IGZyb20gJy4vdHlwZXMuanMnO1xuXG5leHBvcnQgY29uc3QgREVGQVVMVF9QTEFZRVJfTkFNRSA9ICdcdTMwNkFcdTMwNkFcdTMwNTdcdTMwNkVcdTUzNzUnO1xuZXhwb3J0IGNvbnN0IE1BWF9QTEFZRVJfTkFNRV9MRU5HVEggPSAxMjtcbmV4cG9ydCBjb25zdCBNQVhfUkFOS0lOR19FTlRSSUVTID0gMTA7XG5cbmNvbnN0IFBMQVlFUl9OQU1FX0tFWSA9ICdwbGF5ZXJfbmFtZSc7XG5jb25zdCBSQU5LSU5HX1NUT1JBR0VfS0VZID0gJ3Njb3JlX3JhbmtpbmcnO1xuXG4vKiogU3RyaXAgY29udHJvbCBjaGFyYWN0ZXJzLCB0cmltIHdoaXRlc3BhY2UsIGFuZCBjbGFtcCB0byBNQVhfUExBWUVSX05BTUVfTEVOR1RIIGNvZGUgcG9pbnRzLiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHNhbml0aXplUGxheWVyTmFtZShyYXc6IHVua25vd24pOiBzdHJpbmcge1xuICBpZiAodHlwZW9mIHJhdyAhPT0gJ3N0cmluZycpIHJldHVybiAnJztcbiAgY29uc3QgY2xlYW5lZCA9IHJhdy5yZXBsYWNlKC9bXFxyXFxuXFx0XFx1MDAwMC1cXHUwMDFGXFx1MDA3Rl0vZywgJycpLnRyaW0oKTtcbiAgaWYgKCFjbGVhbmVkKSByZXR1cm4gJyc7XG4gIHJldHVybiBBcnJheS5mcm9tKGNsZWFuZWQpLnNsaWNlKDAsIE1BWF9QTEFZRVJfTkFNRV9MRU5HVEgpLmpvaW4oJycpO1xufVxuXG4vKiogUmVzb2x2ZSBkaXNwbGF5IG5hbWUsIGZhbGxpbmcgYmFjayB0byBERUZBVUxUX1BMQVlFUl9OQU1FIHdoZW4gYmxhbmsuICovXG5leHBvcnQgZnVuY3Rpb24gcmVzb2x2ZURpc3BsYXlOYW1lKHJhdzogc3RyaW5nKTogc3RyaW5nIHtcbiAgcmV0dXJuIHNhbml0aXplUGxheWVyTmFtZShyYXcpIHx8IERFRkFVTFRfUExBWUVSX05BTUU7XG59XG5cbmZ1bmN0aW9uIHNvcnRSYW5raW5nKGVudHJpZXM6IFJhbmtpbmdFbnRyeVtdKTogUmFua2luZ0VudHJ5W10ge1xuICByZXR1cm4gWy4uLmVudHJpZXNdLnNvcnQoKGEsIGIpID0+IHtcbiAgICBpZiAoYi5zY29yZSAhPT0gYS5zY29yZSkgcmV0dXJuIGIuc2NvcmUgLSBhLnNjb3JlO1xuICAgIGlmIChiLmRpc3RhbmNlTWV0ZXJzICE9PSBhLmRpc3RhbmNlTWV0ZXJzKSByZXR1cm4gYi5kaXN0YW5jZU1ldGVycyAtIGEuZGlzdGFuY2VNZXRlcnM7XG4gICAgcmV0dXJuIGEuY3JlYXRlZEF0IC0gYi5jcmVhdGVkQXQ7XG4gIH0pO1xufVxuXG4vKiogRGVmZW5zaXZlbHkgaHlkcmF0ZSBwZXJzaXN0ZWQgcmFua2luZyBkYXRhIGludG8gYSB2YWxpZGF0ZWQsIHNvcnRlZCB0b3AtTiBhcnJheS4gKi9cbmV4cG9ydCBmdW5jdGlvbiBoeWRyYXRlUmFua2luZyhyYXc6IHVua25vd24pOiBSYW5raW5nRW50cnlbXSB7XG4gIGlmICghQXJyYXkuaXNBcnJheShyYXcpKSByZXR1cm4gW107XG4gIGNvbnN0IHZhbGlkOiBSYW5raW5nRW50cnlbXSA9IFtdO1xuICBmb3IgKGxldCBpID0gMDsgaSA8IHJhdy5sZW5ndGg7IGkrKykge1xuICAgIGNvbnN0IGl0ZW0gPSByYXdbaV07XG4gICAgaWYgKCFpdGVtIHx8IHR5cGVvZiBpdGVtICE9PSAnb2JqZWN0JykgY29udGludWU7XG4gICAgY29uc3QgcmVjID0gaXRlbSBhcyBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPjtcbiAgICBjb25zdCBzY29yZSA9IE51bWJlcihyZWMuc2NvcmUpO1xuICAgIGNvbnN0IGRpc3RhbmNlTWV0ZXJzID0gTnVtYmVyKHJlYy5kaXN0YW5jZU1ldGVycyk7XG4gICAgaWYgKCFOdW1iZXIuaXNGaW5pdGUoc2NvcmUpIHx8IHNjb3JlIDwgMCkgY29udGludWU7XG4gICAgY29uc3Qgc2FmZURpc3QgPSBOdW1iZXIuaXNGaW5pdGUoZGlzdGFuY2VNZXRlcnMpICYmIGRpc3RhbmNlTWV0ZXJzID49IDAgPyBNYXRoLmZsb29yKGRpc3RhbmNlTWV0ZXJzKSA6IDA7XG4gICAgY29uc3QgY3JlYXRlZEF0ID0gTnVtYmVyKHJlYy5jcmVhdGVkQXQpO1xuICAgIGNvbnN0IHNhZmVDcmVhdGVkQXQgPSBOdW1iZXIuaXNGaW5pdGUoY3JlYXRlZEF0KSA/IGNyZWF0ZWRBdCA6IGk7XG4gICAgY29uc3QgaWQgPSB0eXBlb2YgcmVjLmlkID09PSAnc3RyaW5nJyAmJiByZWMuaWQgPyByZWMuaWQgOiBgcl8ke3NhZmVDcmVhdGVkQXR9XyR7aX1gO1xuICAgIHZhbGlkLnB1c2goe1xuICAgICAgaWQsXG4gICAgICBuYW1lOiByZXNvbHZlRGlzcGxheU5hbWUodHlwZW9mIHJlYy5uYW1lID09PSAnc3RyaW5nJyA/IHJlYy5uYW1lIDogJycpLFxuICAgICAgc2NvcmU6IE1hdGguZmxvb3Ioc2NvcmUpLFxuICAgICAgZGlzdGFuY2VNZXRlcnM6IHNhZmVEaXN0LFxuICAgICAgY3JlYXRlZEF0OiBzYWZlQ3JlYXRlZEF0LFxuICAgIH0pO1xuICB9XG4gIHJldHVybiBzb3J0UmFua2luZyh2YWxpZCkuc2xpY2UoMCwgTUFYX1JBTktJTkdfRU5UUklFUyk7XG59XG5cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBsb2FkUmFua2luZ0RhdGEoKTogUHJvbWlzZTx7IHBsYXllck5hbWU6IHN0cmluZzsgcmFua2luZzogUmFua2luZ0VudHJ5W10gfT4ge1xuICBjb25zdCBbcmF3TmFtZSwgcmF3UmFua2luZ10gPSBhd2FpdCBQcm9taXNlLmFsbChbXG4gICAgbG9hZFN0YXRlPHN0cmluZz4oUExBWUVSX05BTUVfS0VZLCAnJyksXG4gICAgbG9hZFN0YXRlPHVua25vd24+KFJBTktJTkdfU1RPUkFHRV9LRVksIFtdKSxcbiAgXSk7XG4gIHJldHVybiB7XG4gICAgcGxheWVyTmFtZTogc2FuaXRpemVQbGF5ZXJOYW1lKHJhd05hbWUpLFxuICAgIHJhbmtpbmc6IGh5ZHJhdGVSYW5raW5nKHJhd1JhbmtpbmcpLFxuICB9O1xufVxuXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gc2F2ZVBsYXllck5hbWUocmF3TmFtZTogc3RyaW5nKTogUHJvbWlzZTxzdHJpbmc+IHtcbiAgY29uc3Qgc2FuaXRpemVkID0gc2FuaXRpemVQbGF5ZXJOYW1lKHJhd05hbWUpO1xuICBhd2FpdCBzYXZlU3RhdGUoUExBWUVSX05BTUVfS0VZLCBzYW5pdGl6ZWQpO1xuICByZXR1cm4gc2FuaXRpemVkO1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIFJlY29yZFNjb3JlUmVzdWx0IHtcbiAgZW50cmllczogUmFua2luZ0VudHJ5W107XG4gIHJlY29yZGVkRW50cnk6IFJhbmtpbmdFbnRyeTtcbiAgLyoqIDAtYmFzZWQgcmFuayBpbmRleCBpbiB0aGUgbGVhZGVyYm9hcmQsIG9yIC0xIGlmIG91dHNpZGUgTUFYX1JBTktJTkdfRU5UUklFUy4gKi9cbiAgcmFua0luZGV4OiBudW1iZXI7XG59XG5cbmV4cG9ydCBmdW5jdGlvbiByZWNvcmRSYW5raW5nU2NvcmUoXG4gIGN1cnJlbnRFbnRyaWVzOiBSYW5raW5nRW50cnlbXSxcbiAgcGxheWVyTmFtZTogc3RyaW5nLFxuICBzY29yZTogbnVtYmVyLFxuICBkaXN0YW5jZU1ldGVyczogbnVtYmVyLFxuKTogUmVjb3JkU2NvcmVSZXN1bHQge1xuICBjb25zdCBub3cgPSBEYXRlLm5vdygpO1xuICBjb25zdCByZWNvcmRlZEVudHJ5OiBSYW5raW5nRW50cnkgPSB7XG4gICAgaWQ6IGBydW5fJHtub3d9XyR7TWF0aC5yYW5kb20oKS50b1N0cmluZygzNikuc2xpY2UoMiwgNyl9YCxcbiAgICBuYW1lOiByZXNvbHZlRGlzcGxheU5hbWUocGxheWVyTmFtZSksXG4gICAgc2NvcmU6IE1hdGgubWF4KDAsIE1hdGguZmxvb3Ioc2NvcmUpKSxcbiAgICBkaXN0YW5jZU1ldGVyczogTWF0aC5tYXgoMCwgTWF0aC5mbG9vcihkaXN0YW5jZU1ldGVycykpLFxuICAgIGNyZWF0ZWRBdDogbm93LFxuICB9O1xuICBjb25zdCB1cGRhdGVkID0gc29ydFJhbmtpbmcoWy4uLmN1cnJlbnRFbnRyaWVzLCByZWNvcmRlZEVudHJ5XSkuc2xpY2UoMCwgTUFYX1JBTktJTkdfRU5UUklFUyk7XG4gIGNvbnN0IHJhbmtJbmRleCA9IHVwZGF0ZWQuZmluZEluZGV4KChlbnRyeSkgPT4gZW50cnkuaWQgPT09IHJlY29yZGVkRW50cnkuaWQpO1xuICB2b2lkIHNhdmVTdGF0ZShSQU5LSU5HX1NUT1JBR0VfS0VZLCB1cGRhdGVkKTtcbiAgcmV0dXJuIHtcbiAgICBlbnRyaWVzOiB1cGRhdGVkLFxuICAgIHJlY29yZGVkRW50cnksXG4gICAgcmFua0luZGV4LFxuICB9O1xufVxuXG5leHBvcnQgZnVuY3Rpb24gdXBkYXRlUmFua2luZ0VudHJ5TmFtZShcbiAgY3VycmVudEVudHJpZXM6IFJhbmtpbmdFbnRyeVtdLFxuICBlbnRyeUlkOiBzdHJpbmcsXG4gIG5ld05hbWU6IHN0cmluZyxcbik6IFJhbmtpbmdFbnRyeVtdIHtcbiAgY29uc3QgcmVzb2x2ZWQgPSByZXNvbHZlRGlzcGxheU5hbWUobmV3TmFtZSk7XG4gIGxldCBjaGFuZ2VkID0gZmFsc2U7XG4gIGNvbnN0IHVwZGF0ZWQgPSBjdXJyZW50RW50cmllcy5tYXAoKGVudHJ5KSA9PiB7XG4gICAgaWYgKGVudHJ5LmlkICE9PSBlbnRyeUlkKSByZXR1cm4gZW50cnk7XG4gICAgaWYgKGVudHJ5Lm5hbWUgPT09IHJlc29sdmVkKSByZXR1cm4gZW50cnk7XG4gICAgY2hhbmdlZCA9IHRydWU7XG4gICAgcmV0dXJuIHsgLi4uZW50cnksIG5hbWU6IHJlc29sdmVkIH07XG4gIH0pO1xuICBpZiAoY2hhbmdlZCkge1xuICAgIHZvaWQgc2F2ZVN0YXRlKFJBTktJTkdfU1RPUkFHRV9LRVksIHVwZGF0ZWQpO1xuICB9XG4gIHJldHVybiB1cGRhdGVkO1xufVxuIiwgImltcG9ydCB0eXBlIHsgRGVhdGhDYXVzZSwgR2FtZVNjcmVlbiwgUmFua2luZ0VudHJ5IH0gZnJvbSAnLi90eXBlcy5qcyc7XG5pbXBvcnQgeyByZW5kZXJCcnVzaFNjb3JlLCByZW5kZXJCcnVzaFRleHQgfSBmcm9tICcuL2JydXNoU2NvcmUuanMnO1xuaW1wb3J0IHsgTUFYX1BMQVlFUl9OQU1FX0xFTkdUSCwgc2FuaXRpemVQbGF5ZXJOYW1lIH0gZnJvbSAnLi9yYW5raW5nLmpzJztcblxuZXhwb3J0IGludGVyZmFjZSBIdWRVcGRhdGVEYXRhIHtcbiAgc2NvcmU6IG51bWJlcjtcbiAgZGlzdGFuY2VNZXRlcnM6IG51bWJlcjtcbiAgaGlnaFNjb3JlOiBudW1iZXI7XG4gIHNwZWVkTGV2ZWw6IG51bWJlcjtcbiAgZGFzaFJhdGlvOiBudW1iZXI7IC8vIDAuLjEgd2hlcmUgMSA9IHJlYWR5XG4gIGRhc2hDb29sZG93blJlbWFpbmluZzogbnVtYmVyO1xuICBpbnZpbmNpYmxlOiBib29sZWFuO1xuICBkYXNoaW5nOiBib29sZWFuO1xuICB3YXJuaW5nVGV4dDogc3RyaW5nIHwgbnVsbDtcbiAgZGFuZ2VySW50ZW5zaXR5OiBudW1iZXI7IC8vIDAuLjFcbiAgdGltZTogbnVtYmVyO1xufVxuXG5leHBvcnQgY2xhc3MgR2FtZVVJIHtcbiAgcHJpdmF0ZSByZWFkb25seSBodWRFbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdodWQnKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSB0aXRsZU92ZXJsYXkgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgndGl0bGUtb3ZlcmxheScpIGFzIEhUTUxEaXZFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IHJhbmtpbmdPdmVybGF5ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3Jhbmtpbmctb3ZlcmxheScpIGFzIEhUTUxEaXZFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGdhbWVvdmVyT3ZlcmxheSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnYW1lb3Zlci1vdmVybGF5JykgYXMgSFRNTERpdkVsZW1lbnQ7XG5cbiAgcHJpdmF0ZSByZWFkb25seSBzdGFydEJ0biA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdzdGFydC1idG4nKSBhcyBIVE1MQnV0dG9uRWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSByZXRyeUJ0biA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdyZXRyeS1idG4nKSBhcyBIVE1MQnV0dG9uRWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSByYW5raW5nT3BlbkJ0biA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdyYW5raW5nLW9wZW4tYnRuJykgYXMgSFRNTEJ1dHRvbkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgcmFua2luZ0Nsb3NlQnRuID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3JhbmtpbmctY2xvc2UtYnRuJykgYXMgSFRNTEJ1dHRvbkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgbXV0ZUJ0biA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdtdXRlLWJ0bicpIGFzIEhUTUxCdXR0b25FbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IG1vYmlsZURhc2hCdG4gPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnbW9iaWxlLWRhc2gtYnRuJykgYXMgSFRNTEJ1dHRvbkVsZW1lbnQgfCBudWxsO1xuXG4gIHByaXZhdGUgcmVhZG9ubHkgdGl0bGVOYW1lSW5wdXQgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgndGl0bGUtbmFtZS1pbnB1dCcpIGFzIEhUTUxJbnB1dEVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgZ2FtZW92ZXJOYW1lSW5wdXQgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ2FtZW92ZXItbmFtZS1pbnB1dCcpIGFzIEhUTUxJbnB1dEVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgdGl0bGVSYW5raW5nTGlzdCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd0aXRsZS1yYW5raW5nLWxpc3QnKSBhcyBIVE1MT0xpc3RFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGdvUmFua2luZ0xpc3QgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ28tcmFua2luZy1saXN0JykgYXMgSFRNTE9MaXN0RWxlbWVudDtcblxuICBwcml2YXRlIHJlYWRvbmx5IGh1ZFNjb3JlID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2h1ZC1zY29yZScpIGFzIEhUTUxEaXZFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGh1ZERpc3QgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLWRpc3QnKSBhcyBIVE1MU3BhbkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgaHVkQmVzdCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdodWQtYmVzdCcpIGFzIEhUTUxTcGFuRWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBodWRTcGVlZCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdodWQtc3BlZWQnKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSB0aHJlYXREb3QgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgndGhyZWF0LWRvdCcpIGFzIEhUTUxTcGFuRWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSB3YXJuaW5nQmFubmVyID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3dhcm5pbmctYmFubmVyJykgYXMgSFRNTERpdkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgdG9hc3RCYW5uZXIgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgndG9hc3QtYmFubmVyJykgYXMgSFRNTERpdkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgZGFzaFBsYXRlID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2Rhc2gtcGxhdGUnKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBkYXNoRmlsbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdkYXNoLWZpbGwnKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBkYXNoU3RhdHVzID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2Rhc2gtc3RhdHVzJykgYXMgSFRNTFNwYW5FbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGRhc2hMYWJlbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdkYXNoLWxhYmVsJykgYXMgSFRNTFNwYW5FbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGNvbnRyb2xzSGludCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdjb250cm9scy1oaW50JykgYXMgSFRNTERpdkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgcmV0cnlIaW50ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3JldHJ5LWhpbnQnKSBhcyBIVE1MRGl2RWxlbWVudDtcblxuICBwcml2YXRlIHJlYWRvbmx5IGRhbmdlclZpZ25ldHRlID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2Rhbmdlci12aWduZXR0ZScpIGFzIEhUTUxEaXZFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IG5lYXJNaXNzRmxhc2ggPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnbmVhcm1pc3MtZmxhc2gnKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBzcGVlZExpbmVzID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3NwZWVkLWxpbmVzJykgYXMgdW5rbm93biBhcyBTVkdTVkdFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGNyYWNrRmxhc2ggPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnY3JhY2stZmxhc2gnKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBjcmFja1Nsb3dNb1ZpZ25ldHRlID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2NyYWNrLXNsb3dtby12aWduZXR0ZScpIGFzIEhUTUxEaXZFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGNyYWNrQmFyVG9wID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2NyYWNrLWJhci10b3AnKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBjcmFja0JhckJvdHRvbSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdjcmFjay1iYXItYm90dG9tJykgYXMgSFRNTERpdkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgY3JhY2tCdXJzdExpbmVzID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2NyYWNrLWJ1cnN0LWxpbmVzJykgYXMgdW5rbm93biBhcyBTVkdTVkdFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGNyYWNrU2xhc2hGeCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdjcmFjay1zbGFzaC1meCcpIGFzIHVua25vd24gYXMgU1ZHU1ZHRWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBjcmFja1NwbGF0dGVyR3JvdXAgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnY3JhY2stc3BsYXR0ZXItZ3JvdXAnKSBhcyB1bmtub3duIGFzIFNWR0dFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGNyYWNrQ2FsbG91dCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdjcmFjay1jYWxsb3V0JykgYXMgSFRNTERpdkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgY3JhY2tDYWxsb3V0VGV4dCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdjcmFjay1jYWxsb3V0LXRleHQnKSBhcyBIVE1MU3BhbkVsZW1lbnQ7XG5cbiAgcHJpdmF0ZSByZWFkb25seSB0aXRsZUJlc3RWYWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgndGl0bGUtYmVzdC12YWwnKSBhcyBIVE1MU3BhbkVsZW1lbnQ7XG4gIHByaXZhdGUgcmVhZG9ubHkgZ29DYXVzZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnby1jYXVzZScpIGFzIEhUTUxEaXZFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGdvU2NvcmUgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ28tc2NvcmUnKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBnb0Rpc3QgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ28tZGlzdCcpIGFzIEhUTUxEaXZFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGdvQm9udXMgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ28tYm9udXMnKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBnb0Jlc3QgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ28tYmVzdCcpIGFzIEhUTUxEaXZFbGVtZW50O1xuICBwcml2YXRlIHJlYWRvbmx5IGdvTmV3UmVjb3JkID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2dvLW5ldy1yZWNvcmQnKSBhcyBIVE1MRGl2RWxlbWVudDtcbiAgcHJpdmF0ZSByZWFkb25seSBnYW1lb3ZlclBhbmVsID0gdGhpcy5nYW1lb3Zlck92ZXJsYXkucXVlcnlTZWxlY3RvcignLnBhbmVsJykgYXMgSFRNTERpdkVsZW1lbnQgfCBudWxsO1xuXG4gIHByaXZhdGUgdG9hc3RUaW1lciA9IDA7XG4gIHByaXZhdGUgZmxhc2hUaW1lciA9IDA7XG4gIHByaXZhdGUgc3BlZWRMaW5lc0Jvb3N0VGltZXIgPSAwO1xuICBwcml2YXRlIGNyYWNrRnhFbGFwc2VkID0gMDtcbiAgcHJpdmF0ZSBjcmFja0Z4QWN0aXZlID0gZmFsc2U7XG4gIHByaXZhdGUgY3JhY2tDYXVzZTogRGVhdGhDYXVzZSA9IG51bGw7XG4gIHByaXZhdGUgZ2FtZW92ZXJSZXZlYWxFbGFwc2VkID0gMTtcbiAgcHJpdmF0ZSB0b3VjaE1vZGVFbmFibGVkID0gZmFsc2U7XG4gIHByaXZhdGUgcmFua2luZ01vZGFsT3BlbiA9IGZhbHNlO1xuXG4gIC8vIENhY2hlZCBET00gc3RhdGUgdG8gYXZvaWQgcmVkdW5kYW50IHBlci1mcmFtZSBzdHlsZS90ZXh0IG11dGF0aW9uc1xuICBwcml2YXRlIHNjb3JlUmVuZGVyQWNjdW0gPSAwO1xuICBwcml2YXRlIGxhc3RSZW5kZXJlZFNjb3JlID0gLTE7XG4gIHByaXZhdGUgbGFzdERhc2hTY2FsZSA9ICcnO1xuICBwcml2YXRlIGxhc3REYXNoU3RhdHVzID0gJyc7XG4gIHByaXZhdGUgbGFzdERhc2hSZWFkeSA9IHRydWU7XG4gIHByaXZhdGUgbGFzdEludmluY2libGUgPSBmYWxzZTtcbiAgcHJpdmF0ZSBsYXN0SXNIb3QgPSBmYWxzZTtcbiAgcHJpdmF0ZSBsYXN0V2FybmluZ1RleHQ6IHN0cmluZyB8IG51bGwgPSBudWxsO1xuICBwcml2YXRlIGxhc3REYW5nZXJPcGFjaXR5ID0gJzAnO1xuICBwcml2YXRlIGxhc3RGbGFzaE9wYWNpdHkgPSAnMCc7XG4gIHByaXZhdGUgbGFzdFNwZWVkTGluZU9wYWNpdHkgPSAnMCc7XG4gIHByaXZhdGUgbGFzdFNwZWVkTGluZUFjdGl2ZSA9IGZhbHNlO1xuXG4gIGNvbnN0cnVjdG9yKGNhbGxiYWNrczoge1xuICAgIG9uU3RhcnQ6ICgpID0+IHZvaWQ7XG4gICAgb25SZXRyeTogKCkgPT4gdm9pZDtcbiAgICBvblRvZ2dsZU11dGU6ICgpID0+IHZvaWQ7XG4gICAgb25EYXNoPzogKCkgPT4gdm9pZDtcbiAgICBvbk5hbWVDaGFuZ2U/OiAobmFtZTogc3RyaW5nLCBjb21taXQ6IGJvb2xlYW4pID0+IHZvaWQ7XG4gICAgb25PcGVuUmFua2luZz86ICgpID0+IHZvaWQ7XG4gICAgb25DbG9zZVJhbmtpbmc/OiAoKSA9PiB2b2lkO1xuICB9KSB7XG4gICAgdGhpcy5zdGFydEJ0bi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIGlmICh0aGlzLnN0YXJ0QnRuLmRpc2FibGVkKSByZXR1cm47XG4gICAgICBjYWxsYmFja3Mub25TdGFydCgpO1xuICAgIH0pO1xuICAgIHRoaXMucmV0cnlCdG4uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiBjYWxsYmFja3Mub25SZXRyeSgpKTtcbiAgICB0aGlzLm11dGVCdG4uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiBjYWxsYmFja3Mub25Ub2dnbGVNdXRlKCkpO1xuXG4gICAgdGhpcy5yYW5raW5nT3BlbkJ0bi5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMub3BlblJhbmtpbmdNb2RhbCgpO1xuICAgICAgY2FsbGJhY2tzLm9uT3BlblJhbmtpbmc/LigpO1xuICAgIH0pO1xuICAgIHRoaXMucmFua2luZ0Nsb3NlQnRuLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5jbG9zZVJhbmtpbmdNb2RhbCgpO1xuICAgICAgY2FsbGJhY2tzLm9uQ2xvc2VSYW5raW5nPy4oKTtcbiAgICB9KTtcbiAgICB0aGlzLnJhbmtpbmdPdmVybGF5LmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKGUpID0+IHtcbiAgICAgIGlmIChlLnRhcmdldCA9PT0gdGhpcy5yYW5raW5nT3ZlcmxheSkge1xuICAgICAgICB0aGlzLmNsb3NlUmFua2luZ01vZGFsKCk7XG4gICAgICAgIGNhbGxiYWNrcy5vbkNsb3NlUmFua2luZz8uKCk7XG4gICAgICB9XG4gICAgfSk7XG5cbiAgICBjb25zdCB3aXJlTmlja25hbWVJbnB1dCA9IChpbnB1dDogSFRNTElucHV0RWxlbWVudCwgcGVlcjogSFRNTElucHV0RWxlbWVudCkgPT4ge1xuICAgICAgbGV0IGNvbXBvc2luZyA9IGZhbHNlO1xuICAgICAgY29uc3Qgc3luY1ZhbHVlID0gKGNvbW1pdDogYm9vbGVhbikgPT4ge1xuICAgICAgICBjb25zdCBjbGFtcGVkID0gQXJyYXkuZnJvbShpbnB1dC52YWx1ZSkuc2xpY2UoMCwgTUFYX1BMQVlFUl9OQU1FX0xFTkdUSCkuam9pbignJyk7XG4gICAgICAgIGlmIChjb21taXQpIHtcbiAgICAgICAgICBjb25zdCBjbGVhbmVkID0gc2FuaXRpemVQbGF5ZXJOYW1lKGNsYW1wZWQpO1xuICAgICAgICAgIGlmIChpbnB1dC52YWx1ZSAhPT0gY2xlYW5lZCkgaW5wdXQudmFsdWUgPSBjbGVhbmVkO1xuICAgICAgICAgIGlmIChwZWVyLnZhbHVlICE9PSBjbGVhbmVkKSBwZWVyLnZhbHVlID0gY2xlYW5lZDtcbiAgICAgICAgICBjYWxsYmFja3Mub25OYW1lQ2hhbmdlPy4oY2xlYW5lZCwgdHJ1ZSk7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgaWYgKGlucHV0LnZhbHVlICE9PSBjbGFtcGVkKSBpbnB1dC52YWx1ZSA9IGNsYW1wZWQ7XG4gICAgICAgICAgaWYgKHBlZXIudmFsdWUgIT09IGNsYW1wZWQpIHBlZXIudmFsdWUgPSBjbGFtcGVkO1xuICAgICAgICAgIGNhbGxiYWNrcy5vbk5hbWVDaGFuZ2U/LihjbGFtcGVkLCBmYWxzZSk7XG4gICAgICAgIH1cbiAgICAgIH07XG4gICAgICBpbnB1dC5hZGRFdmVudExpc3RlbmVyKCdjb21wb3NpdGlvbnN0YXJ0JywgKCkgPT4ge1xuICAgICAgICBjb21wb3NpbmcgPSB0cnVlO1xuICAgICAgfSk7XG4gICAgICBpbnB1dC5hZGRFdmVudExpc3RlbmVyKCdjb21wb3NpdGlvbmVuZCcsICgpID0+IHtcbiAgICAgICAgY29tcG9zaW5nID0gZmFsc2U7XG4gICAgICAgIHN5bmNWYWx1ZShmYWxzZSk7XG4gICAgICB9KTtcbiAgICAgIGlucHV0LmFkZEV2ZW50TGlzdGVuZXIoJ2lucHV0JywgKCkgPT4ge1xuICAgICAgICBpZiAoY29tcG9zaW5nKSByZXR1cm47XG4gICAgICAgIHN5bmNWYWx1ZShmYWxzZSk7XG4gICAgICB9KTtcbiAgICAgIGlucHV0LmFkZEV2ZW50TGlzdGVuZXIoJ2JsdXInLCAoKSA9PiB7XG4gICAgICAgIGNvbXBvc2luZyA9IGZhbHNlO1xuICAgICAgICBzeW5jVmFsdWUodHJ1ZSk7XG4gICAgICB9KTtcbiAgICAgIGlucHV0LmFkZEV2ZW50TGlzdGVuZXIoJ2tleWRvd24nLCAoZSkgPT4ge1xuICAgICAgICBpZiAoZS5rZXkgPT09ICdFbnRlcicgJiYgIWNvbXBvc2luZyAmJiAhZS5pc0NvbXBvc2luZyAmJiBlLmtleUNvZGUgIT09IDIyOSkge1xuICAgICAgICAgIGUucHJldmVudERlZmF1bHQoKTtcbiAgICAgICAgICBlLnN0b3BQcm9wYWdhdGlvbigpO1xuICAgICAgICAgIGlucHV0LmJsdXIoKTtcbiAgICAgICAgfSBlbHNlIGlmIChlLmtleSA9PT0gJ0VzY2FwZScpIHtcbiAgICAgICAgICBlLnByZXZlbnREZWZhdWx0KCk7XG4gICAgICAgICAgZS5zdG9wUHJvcGFnYXRpb24oKTtcbiAgICAgICAgICBpbnB1dC5ibHVyKCk7XG4gICAgICAgIH1cbiAgICAgIH0pO1xuICAgIH07XG4gICAgd2lyZU5pY2tuYW1lSW5wdXQodGhpcy50aXRsZU5hbWVJbnB1dCwgdGhpcy5nYW1lb3Zlck5hbWVJbnB1dCk7XG4gICAgd2lyZU5pY2tuYW1lSW5wdXQodGhpcy5nYW1lb3Zlck5hbWVJbnB1dCwgdGhpcy50aXRsZU5hbWVJbnB1dCk7XG5cbiAgICBpZiAodGhpcy5tb2JpbGVEYXNoQnRuICYmIGNhbGxiYWNrcy5vbkRhc2gpIHtcbiAgICAgIGNvbnN0IGZpcmVEYXNoID0gKGU6IEV2ZW50KSA9PiB7XG4gICAgICAgIGUucHJldmVudERlZmF1bHQoKTtcbiAgICAgICAgZS5zdG9wUHJvcGFnYXRpb24oKTtcbiAgICAgICAgY2FsbGJhY2tzLm9uRGFzaD8uKCk7XG4gICAgICB9O1xuICAgICAgdGhpcy5tb2JpbGVEYXNoQnRuLmFkZEV2ZW50TGlzdGVuZXIoJ3RvdWNoc3RhcnQnLCBmaXJlRGFzaCwgeyBwYXNzaXZlOiBmYWxzZSB9KTtcbiAgICAgIHRoaXMubW9iaWxlRGFzaEJ0bi5hZGRFdmVudExpc3RlbmVyKCdwb2ludGVyZG93bicsIChlKSA9PiB7XG4gICAgICAgIGlmIChlLnBvaW50ZXJUeXBlICE9PSAndG91Y2gnKSBmaXJlRGFzaChlKTtcbiAgICAgIH0pO1xuICAgIH1cblxuICAgIC8vIERldmljZS1hd2FyZSBKYXBhbmVzZSBjb250cm9sIGNvcHlcbiAgICBjb25zdCBpc1RvdWNoID0gd2luZG93Lm1hdGNoTWVkaWEoJyhwb2ludGVyOiBjb2Fyc2UpJykubWF0Y2hlcyB8fCBuYXZpZ2F0b3IubWF4VG91Y2hQb2ludHMgPiAwO1xuICAgIGlmIChpc1RvdWNoKSB7XG4gICAgICB0aGlzLmVuYWJsZVRvdWNoTW9kZSgpO1xuICAgIH1cblxuICAgIHJlbmRlckJydXNoU2NvcmUodGhpcy5odWRTY29yZSwgMCk7XG4gICAgcmVuZGVyQnJ1c2hUZXh0KHRoaXMuaHVkRGlzdCwgJzBtJywgJ2JydXNoLXN0YXQtc3ZnJyk7XG4gICAgcmVuZGVyQnJ1c2hUZXh0KHRoaXMuaHVkQmVzdCwgJzAnLCAnYnJ1c2gtc3RhdC1zdmcnKTtcbiAgICByZW5kZXJCcnVzaFRleHQodGhpcy5odWRTcGVlZCwgJ0x2LjEnLCAnYnJ1c2gtc3RhdC1zdmcnKTtcbiAgICByZW5kZXJCcnVzaFRleHQodGhpcy50aXRsZUJlc3RWYWwsICcwJywgJ2JydXNoLXRpdGxlLWJlc3Qtc3ZnJyk7XG4gIH1cblxuICBwdWJsaWMgc2V0UGxheWVyTmFtZShuYW1lOiBzdHJpbmcpOiB2b2lkIHtcbiAgICBjb25zdCBjbGVhbmVkID0gc2FuaXRpemVQbGF5ZXJOYW1lKG5hbWUpO1xuICAgIGlmICh0aGlzLnRpdGxlTmFtZUlucHV0LnZhbHVlICE9PSBjbGVhbmVkKSB0aGlzLnRpdGxlTmFtZUlucHV0LnZhbHVlID0gY2xlYW5lZDtcbiAgICBpZiAodGhpcy5nYW1lb3Zlck5hbWVJbnB1dC52YWx1ZSAhPT0gY2xlYW5lZCkgdGhpcy5nYW1lb3Zlck5hbWVJbnB1dC52YWx1ZSA9IGNsZWFuZWQ7XG4gIH1cblxuICBwdWJsaWMgaXNSYW5raW5nTW9kYWxPcGVuKCk6IGJvb2xlYW4ge1xuICAgIHJldHVybiB0aGlzLnJhbmtpbmdNb2RhbE9wZW47XG4gIH1cblxuICBwdWJsaWMgb3BlblJhbmtpbmdNb2RhbCgpOiB2b2lkIHtcbiAgICB0aGlzLnJhbmtpbmdNb2RhbE9wZW4gPSB0cnVlO1xuICAgIHRoaXMudGl0bGVPdmVybGF5LmNsYXNzTGlzdC5hZGQoJ3Jhbmtpbmctb3BlbicpO1xuICAgIHRoaXMucmFua2luZ092ZXJsYXkuY2xhc3NMaXN0LmFkZCgndmlzaWJsZScpO1xuICB9XG5cbiAgcHVibGljIGNsb3NlUmFua2luZ01vZGFsKCk6IHZvaWQge1xuICAgIHRoaXMucmFua2luZ01vZGFsT3BlbiA9IGZhbHNlO1xuICAgIHRoaXMudGl0bGVPdmVybGF5LmNsYXNzTGlzdC5yZW1vdmUoJ3Jhbmtpbmctb3BlbicpO1xuICAgIHRoaXMucmFua2luZ092ZXJsYXkuY2xhc3NMaXN0LnJlbW92ZSgndmlzaWJsZScpO1xuICB9XG5cbiAgcHJpdmF0ZSByZW5kZXJSYW5raW5nTGlzdEludG8oXG4gICAgbGlzdEVsOiBIVE1MT0xpc3RFbGVtZW50LFxuICAgIGVudHJpZXM6IFJhbmtpbmdFbnRyeVtdLFxuICAgIGhpZ2hsaWdodEVudHJ5SWQ6IHN0cmluZyB8IG51bGwsXG4gICk6IHZvaWQge1xuICAgIGxpc3RFbC50ZXh0Q29udGVudCA9ICcnO1xuICAgIGlmIChlbnRyaWVzLmxlbmd0aCA9PT0gMCkge1xuICAgICAgY29uc3QgZW1wdHlMaSA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2xpJyk7XG4gICAgICBlbXB0eUxpLmNsYXNzTmFtZSA9ICdyYW5raW5nLWVtcHR5JztcbiAgICAgIGVtcHR5TGkudGV4dENvbnRlbnQgPSAnXHUzMDdFXHUzMDYwXHU4QTE4XHU5MzMyXHUzMDRDXHUzMDQyXHUzMDhBXHUzMDdFXHUzMDVCXHUzMDkzXFxuXHU1M0E4XHU2MjNGXHUzMDRCXHUzMDg5XHU5MDAzXHUzMDUyXHU1MUZBXHUzMDU3XHUzMDY2XHU2NzAwXHU1MjFEXHUzMDZFXHU4QTE4XHU5MzMyXHUzMDkyXHU2QjhCXHUzMDVEXHUzMDQ2XHVGRjAxJztcbiAgICAgIGxpc3RFbC5hcHBlbmRDaGlsZChlbXB0eUxpKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBsZXQgaGlnaGxpZ2h0ZWRFbDogSFRNTExJRWxlbWVudCB8IG51bGwgPSBudWxsO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgZW50cmllcy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgZW50cnkgPSBlbnRyaWVzW2ldO1xuICAgICAgY29uc3QgcmFuayA9IGkgKyAxO1xuICAgICAgY29uc3QgbGkgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdsaScpO1xuICAgICAgY29uc3QgaXNDdXJyZW50ID0gQm9vbGVhbihoaWdobGlnaHRFbnRyeUlkICYmIGVudHJ5LmlkID09PSBoaWdobGlnaHRFbnRyeUlkKTtcbiAgICAgIGxpLmNsYXNzTmFtZSA9IGlzQ3VycmVudCA/ICdyYW5raW5nLXJvdyBpcy1jdXJyZW50JyA6ICdyYW5raW5nLXJvdyc7XG5cbiAgICAgIGNvbnN0IHJhbmtTcGFuID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnc3BhbicpO1xuICAgICAgcmFua1NwYW4uY2xhc3NOYW1lID1cbiAgICAgICAgcmFuayA9PT0gMVxuICAgICAgICAgID8gJ3JhbmtpbmctcmFuayByYW5rLTEnXG4gICAgICAgICAgOiByYW5rID09PSAyXG4gICAgICAgICAgICA/ICdyYW5raW5nLXJhbmsgcmFuay0yJ1xuICAgICAgICAgICAgOiByYW5rID09PSAzXG4gICAgICAgICAgICAgID8gJ3JhbmtpbmctcmFuayByYW5rLTMnXG4gICAgICAgICAgICAgIDogJ3JhbmtpbmctcmFuayc7XG4gICAgICByYW5rU3Bhbi50ZXh0Q29udGVudCA9IGAke3Jhbmt9XHU0RjREYDtcblxuICAgICAgY29uc3QgbmFtZUNlbGwgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdzcGFuJyk7XG4gICAgICBuYW1lQ2VsbC5jbGFzc05hbWUgPSAncmFua2luZy1uYW1lLWNlbGwnO1xuICAgICAgY29uc3QgbmFtZVNwYW4gPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdzcGFuJyk7XG4gICAgICBuYW1lU3Bhbi5jbGFzc05hbWUgPSAncmFua2luZy1uYW1lJztcbiAgICAgIG5hbWVTcGFuLnRleHRDb250ZW50ID0gZW50cnkubmFtZTtcbiAgICAgIG5hbWVDZWxsLmFwcGVuZENoaWxkKG5hbWVTcGFuKTtcblxuICAgICAgaWYgKGlzQ3VycmVudCkge1xuICAgICAgICBjb25zdCB0YWcgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdzcGFuJyk7XG4gICAgICAgIHRhZy5jbGFzc05hbWUgPSAncmFua2luZy1uZXctdGFnJztcbiAgICAgICAgdGFnLnRleHRDb250ZW50ID0gJ1x1NEVDQVx1NTZERSc7XG4gICAgICAgIG5hbWVDZWxsLmFwcGVuZENoaWxkKHRhZyk7XG4gICAgICAgIGhpZ2hsaWdodGVkRWwgPSBsaTtcbiAgICAgIH1cblxuICAgICAgY29uc3Qgc2NvcmVTcGFuID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnc3BhbicpO1xuICAgICAgc2NvcmVTcGFuLmNsYXNzTmFtZSA9ICdyYW5raW5nLXNjb3JlJztcbiAgICAgIHNjb3JlU3Bhbi50ZXh0Q29udGVudCA9IGAke2VudHJ5LnNjb3JlLnRvTG9jYWxlU3RyaW5nKCdqYS1KUCcpfVx1NzBCOWA7XG5cbiAgICAgIGNvbnN0IGRpc3RTcGFuID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnc3BhbicpO1xuICAgICAgZGlzdFNwYW4uY2xhc3NOYW1lID0gJ3JhbmtpbmctZGlzdCc7XG4gICAgICBkaXN0U3Bhbi50ZXh0Q29udGVudCA9IGAke2VudHJ5LmRpc3RhbmNlTWV0ZXJzfW1gO1xuXG4gICAgICBsaS5hcHBlbmQocmFua1NwYW4sIG5hbWVDZWxsLCBzY29yZVNwYW4sIGRpc3RTcGFuKTtcbiAgICAgIGxpc3RFbC5hcHBlbmRDaGlsZChsaSk7XG4gICAgfVxuXG4gICAgaWYgKGhpZ2hsaWdodGVkRWwpIHtcbiAgICAgIGhpZ2hsaWdodGVkRWwuc2Nyb2xsSW50b1ZpZXcoeyBibG9jazogJ25lYXJlc3QnIH0pO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyByZW5kZXJSYW5raW5nKGVudHJpZXM6IFJhbmtpbmdFbnRyeVtdLCBoaWdobGlnaHRFbnRyeUlkOiBzdHJpbmcgfCBudWxsID0gbnVsbCk6IHZvaWQge1xuICAgIHRoaXMucmVuZGVyUmFua2luZ0xpc3RJbnRvKHRoaXMudGl0bGVSYW5raW5nTGlzdCwgZW50cmllcywgaGlnaGxpZ2h0RW50cnlJZCk7XG4gICAgdGhpcy5yZW5kZXJSYW5raW5nTGlzdEludG8odGhpcy5nb1JhbmtpbmdMaXN0LCBlbnRyaWVzLCBoaWdobGlnaHRFbnRyeUlkKTtcbiAgfVxuXG4gIHB1YmxpYyBlbmFibGVUb3VjaE1vZGUoKTogdm9pZCB7XG4gICAgaWYgKHRoaXMudG91Y2hNb2RlRW5hYmxlZCkgcmV0dXJuO1xuICAgIHRoaXMudG91Y2hNb2RlRW5hYmxlZCA9IHRydWU7XG4gICAgZG9jdW1lbnQuYm9keS5jbGFzc0xpc3QuYWRkKCd0b3VjaC1kZXZpY2UnKTtcbiAgICB0aGlzLmNvbnRyb2xzSGludC5pbm5lckhUTUwgPVxuICAgICAgJzxzdHJvbmc+XHU3OUZCXHU1MkQ1PC9zdHJvbmc+IFx1NURFNlx1NTNGM1x1MzBDOVx1MzBFOVx1MzBDM1x1MzBCMFx1MzAwMDxzdHJvbmc+XHUzMEI4XHUzMEUzXHUzMEYzXHUzMEQ3PC9zdHJvbmc+IFx1MzBCRlx1MzBDM1x1MzBENyAvIFx1NEUwQVx1MzBCOVx1MzBFRlx1MzBBNFx1MzBENzxicj48c3Ryb25nPlx1NzEyMVx1NjU3NVx1MzBDMFx1MzBDM1x1MzBCN1x1MzBFNTwvc3Ryb25nPiBcdTRFMEJcdTMwQjlcdTMwRUZcdTMwQTRcdTMwRDcgLyBcdTMwQzBcdTMwRDZcdTMwRUJcdTMwQkZcdTMwQzNcdTMwRDcgLyBcdTU2REVcdTkwN0ZcdTMwRENcdTMwQkZcdTMwRjMnO1xuICAgIHRoaXMuZGFzaExhYmVsLmlubmVySFRNTCA9ICdcdTcxMjFcdTY1NzVcdTMwQzBcdTMwQzNcdTMwQjdcdTMwRTUgPHNwYW4gY2xhc3M9XCJrZXljYXBcIj5cdTRFMEJcdTMwQjlcdTMwRUZcdTMwQTRcdTMwRDc8L3NwYW4+JztcbiAgICB0aGlzLnJldHJ5SGludC5zdHlsZS5kaXNwbGF5ID0gJ25vbmUnO1xuICB9XG5cbiAgcHVibGljIHNldFJlYWR5KGhpZ2hTY29yZTogbnVtYmVyKTogdm9pZCB7XG4gICAgdGhpcy5zdGFydEJ0bi5kaXNhYmxlZCA9IGZhbHNlO1xuICAgIHRoaXMuc3RhcnRCdG4uZGF0YXNldC5nYXRlID0gJ3JlYWR5JztcbiAgICBjb25zdCBsYWJlbCA9IHRoaXMuc3RhcnRCdG4ucXVlcnlTZWxlY3RvcignLmJ0bi1sYWJlbCcpO1xuICAgIGlmIChsYWJlbCkge1xuICAgICAgbGFiZWwudGV4dENvbnRlbnQgPSAnXHU5MDAzXHUzMDUyXHU1MUZBXHUzMDU5XHVGRjAxJztcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5zdGFydEJ0bi50ZXh0Q29udGVudCA9ICdcdTkwMDNcdTMwNTJcdTUxRkFcdTMwNTlcdUZGMDEnO1xuICAgIH1cbiAgICB0aGlzLnVwZGF0ZVRpdGxlQmVzdChoaWdoU2NvcmUpO1xuICB9XG5cbiAgcHVibGljIHVwZGF0ZVRpdGxlQmVzdChoaWdoU2NvcmU6IG51bWJlcik6IHZvaWQge1xuICAgIHJlbmRlckJydXNoVGV4dCh0aGlzLnRpdGxlQmVzdFZhbCwgU3RyaW5nKE1hdGguZmxvb3IoaGlnaFNjb3JlKSksICdicnVzaC10aXRsZS1iZXN0LXN2ZycpO1xuICB9XG5cbiAgcHVibGljIHNldE11dGVkKG11dGVkOiBib29sZWFuKTogdm9pZCB7XG4gICAgdGhpcy5tdXRlQnRuLnRleHRDb250ZW50ID0gbXV0ZWQgPyAnXHVEODNEXHVERDA3JyA6ICdcdUQ4M0RcdUREMEEnO1xuICB9XG5cbiAgcHVibGljIGNsZWFyQ3JhY2tGeCgpOiB2b2lkIHtcbiAgICB0aGlzLmNyYWNrRnhBY3RpdmUgPSBmYWxzZTtcbiAgICB0aGlzLmNyYWNrRnhFbGFwc2VkID0gMDtcbiAgICB0aGlzLmNyYWNrQ2F1c2UgPSBudWxsO1xuICAgIHRoaXMuY3JhY2tGbGFzaC5zdHlsZS5vcGFjaXR5ID0gJzAnO1xuICAgIHRoaXMuY3JhY2tTbG93TW9WaWduZXR0ZS5zdHlsZS5vcGFjaXR5ID0gJzAnO1xuICAgIHRoaXMuY3JhY2tCYXJUb3Auc3R5bGUub3BhY2l0eSA9ICcwJztcbiAgICB0aGlzLmNyYWNrQmFyVG9wLnN0eWxlLnRyYW5zZm9ybSA9ICd0cmFuc2xhdGVZKC0xMDAlKSc7XG4gICAgdGhpcy5jcmFja0JhckJvdHRvbS5zdHlsZS5vcGFjaXR5ID0gJzAnO1xuICAgIHRoaXMuY3JhY2tCYXJCb3R0b20uc3R5bGUudHJhbnNmb3JtID0gJ3RyYW5zbGF0ZVkoMTAwJSknO1xuICAgIHRoaXMuY3JhY2tCdXJzdExpbmVzLnN0eWxlLm9wYWNpdHkgPSAnMCc7XG4gICAgdGhpcy5jcmFja0J1cnN0TGluZXMuc3R5bGUudHJhbnNmb3JtID0gJ3NjYWxlKDEuMjIpJztcbiAgICB0aGlzLmNyYWNrU2xhc2hGeC5zdHlsZS5vcGFjaXR5ID0gJzAnO1xuICAgIHRoaXMuY3JhY2tTbGFzaEZ4LnN0eWxlLnRyYW5zZm9ybSA9ICdzY2FsZSgwLjg1KSB0cmFuc2xhdGVYKC04JSknO1xuICAgIHRoaXMuY3JhY2tTcGxhdHRlckdyb3VwLnN0eWxlLnRyYW5zZm9ybSA9ICdzY2FsZSgwLjY1KSc7XG4gICAgdGhpcy5jcmFja1NwbGF0dGVyR3JvdXAuc3R5bGUub3BhY2l0eSA9ICcwJztcbiAgICB0aGlzLmNyYWNrQ2FsbG91dC5zdHlsZS5vcGFjaXR5ID0gJzAnO1xuICAgIHRoaXMuY3JhY2tDYWxsb3V0LnN0eWxlLnRyYW5zZm9ybSA9ICd0cmFuc2xhdGUoLTUwJSwgLTUwJSkgc2NhbGUoMi4yKSByb3RhdGUoLTEwZGVnKSc7XG4gICAgdGhpcy5odWRFbC5zdHlsZS5vcGFjaXR5ID0gJzEnO1xuICB9XG5cbiAgcHJpdmF0ZSByZW5kZXJPbm9tYXRvcG9laWFDaGFycyh3b3JkOiBzdHJpbmcpOiB2b2lkIHtcbiAgICBsZXQgaHRtbCA9ICcnO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgd29yZC5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgY2ggPSB3b3JkW2ldO1xuICAgICAgY29uc3QgY2xzID1cbiAgICAgICAgY2ggPT09ICdcdTMwQzMnXG4gICAgICAgICAgPyAnb25vLWNoIG9uby1zbWFsbCdcbiAgICAgICAgICA6IGNoID09PSAnXHVGRjAxJ1xuICAgICAgICAgICAgPyAnb25vLWNoIG9uby1iYW5nJ1xuICAgICAgICAgICAgOiAnb25vLWNoJztcbiAgICAgIGNvbnN0IHRpbHQgPSAoKGkgJSAyID09PSAwID8gLTEgOiAxKSAqICgyLjYgKyAoaSAlIDMpICogMS4xKSkudG9GaXhlZCgxKTtcbiAgICAgIGNvbnN0IGR5ID0gKGkgJSAyID09PSAwID8gLTIgOiAyKS50b0ZpeGVkKDApO1xuICAgICAgaHRtbCArPSBgPHNwYW4gY2xhc3M9XCIke2Nsc31cIiBzdHlsZT1cInRyYW5zZm9ybTp0cmFuc2xhdGVZKCR7ZHl9cHgpIHJvdGF0ZSgke3RpbHR9ZGVnKVwiPiR7Y2h9PC9zcGFuPmA7XG4gICAgfVxuICAgIHRoaXMuY3JhY2tDYWxsb3V0VGV4dC5pbm5lckhUTUwgPSBodG1sO1xuICB9XG5cbiAgcHVibGljIHRyaWdnZXJDcmFja0Z4KGNhdXNlOiBEZWF0aENhdXNlKTogdm9pZCB7XG4gICAgdGhpcy5jcmFja0Z4QWN0aXZlID0gdHJ1ZTtcbiAgICB0aGlzLmNyYWNrRnhFbGFwc2VkID0gMDtcbiAgICB0aGlzLmNyYWNrQ2F1c2UgPSBjYXVzZTtcblxuICAgIC8vIEhpZGUgZ2FtZXBsYXkgSFVELCB3YXJuaW5nLCAmIHRvYXN0IHNvIHRoZSBjaW5lbWF0aWMgc2xvdy1tb3Rpb24gc2hhdHRlciAmIGNhbGxpZ3JhcGh5IGNvbW1hbmQgdGhlIHNjcmVlblxuICAgIHRoaXMuaHVkRWwuc3R5bGUub3BhY2l0eSA9ICcwJztcbiAgICB0aGlzLndhcm5pbmdCYW5uZXIuY2xhc3NMaXN0LnJlbW92ZSgnYWN0aXZlJyk7XG4gICAgdGhpcy50b2FzdEJhbm5lci5jbGFzc0xpc3QucmVtb3ZlKCdhY3RpdmUnKTtcbiAgICB0aGlzLnNwZWVkTGluZXMuc3R5bGUub3BhY2l0eSA9ICcwJztcbiAgICB0aGlzLnNwZWVkTGluZXMuY2xhc3NMaXN0LnJlbW92ZSgnYWN0aXZlJyk7XG4gICAgdGhpcy5uZWFyTWlzc0ZsYXNoLnN0eWxlLm9wYWNpdHkgPSAnMCc7XG5cbiAgICBpZiAoY2F1c2UgPT09ICdrbmlmZScpIHtcbiAgICAgIHRoaXMucmVuZGVyT25vbWF0b3BvZWlhQ2hhcnMoJ1x1MzBCQVx1MzBEMFx1MzBDM1x1RkYwMScpO1xuICAgIH0gZWxzZSBpZiAoY2F1c2UgPT09ICdzdGVhbScpIHtcbiAgICAgIHRoaXMucmVuZGVyT25vbWF0b3BvZWlhQ2hhcnMoJ1x1MzBENlx1MzBFRlx1MzBDM1x1RkYwMScpO1xuICAgIH0gZWxzZSBpZiAoY2F1c2UgPT09ICdmaXJlJykge1xuICAgICAgdGhpcy5yZW5kZXJPbm9tYXRvcG9laWFDaGFycygnXHUzMERDXHUzMEVGXHUzMEMzXHVGRjAxJyk7XG4gICAgfSBlbHNlIGlmIChjYXVzZSA9PT0gJ3BhbicpIHtcbiAgICAgIHRoaXMucmVuZGVyT25vbWF0b3BvZWlhQ2hhcnMoJ1x1MzBBQ1x1MzBCN1x1MzBFM1x1MzBGM1x1RkYwMScpO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLnJlbmRlck9ub21hdG9wb2VpYUNoYXJzKCdcdTMwQjBcdTMwQjdcdTMwRTNcdTMwQzNcdUZGMDEnKTtcbiAgICB9XG5cbiAgICB0aGlzLmNyYWNrRmxhc2guc3R5bGUub3BhY2l0eSA9ICcwLjk2JztcbiAgICB0aGlzLmNyYWNrU2xvd01vVmlnbmV0dGUuc3R5bGUub3BhY2l0eSA9ICcwLjk1JztcbiAgICB0aGlzLmNyYWNrQnVyc3RMaW5lcy5zdHlsZS5vcGFjaXR5ID0gJzAuOTInO1xuICAgIHRoaXMuY3JhY2tCdXJzdExpbmVzLnN0eWxlLnRyYW5zZm9ybSA9ICdzY2FsZSgxLjE2KSc7XG4gICAgdGhpcy5jcmFja1NsYXNoRnguc3R5bGUub3BhY2l0eSA9ICcxJztcbiAgICB0aGlzLmNyYWNrU2xhc2hGeC5zdHlsZS50cmFuc2Zvcm0gPVxuICAgICAgY2F1c2UgPT09ICdrbmlmZSdcbiAgICAgICAgPyAnc2NhbGUoMS4wMikgcm90YXRlKDBkZWcpJ1xuICAgICAgICA6IGNhdXNlID09PSAnc3RlYW0nXG4gICAgICAgICAgPyAnc2NhbGUoMS4wNikgcm90YXRlKC0xOGRlZyknXG4gICAgICAgICAgOiBjYXVzZSA9PT0gJ2ZpcmUnXG4gICAgICAgICAgICA/ICdzY2FsZSgxLjEyKSByb3RhdGUoLTI2ZGVnKSdcbiAgICAgICAgICAgIDogY2F1c2UgPT09ICdwYW4nXG4gICAgICAgICAgICAgID8gJ3NjYWxlKDEuMDgpIHJvdGF0ZSgyNGRlZyknXG4gICAgICAgICAgICAgIDogJ3NjYWxlKDEuMDQpIHJvdGF0ZSgxMmRlZyknO1xuICAgIHRoaXMuY3JhY2tTcGxhdHRlckdyb3VwLnN0eWxlLnRyYW5zZm9ybSA9ICdzY2FsZSgwLjY1KSc7XG4gICAgdGhpcy5jcmFja1NwbGF0dGVyR3JvdXAuc3R5bGUub3BhY2l0eSA9ICcxJztcbiAgICB0aGlzLmNyYWNrQ2FsbG91dC5zdHlsZS5vcGFjaXR5ID0gJzEnO1xuICAgIHRoaXMuY3JhY2tDYWxsb3V0LnN0eWxlLnRyYW5zZm9ybSA9ICd0cmFuc2xhdGUoLTUwJSwgLTUwJSkgc2NhbGUoMi4xKSByb3RhdGUoLTEwZGVnKSc7XG4gIH1cblxuICBwdWJsaWMgdXBkYXRlQ3JhY2tGeChkdDogbnVtYmVyKTogdm9pZCB7XG4gICAgaWYgKCF0aGlzLmNyYWNrRnhBY3RpdmUpIHJldHVybjtcbiAgICB0aGlzLmNyYWNrRnhFbGFwc2VkICs9IGR0O1xuICAgIGNvbnN0IHQgPSB0aGlzLmNyYWNrRnhFbGFwc2VkO1xuXG4gICAgLy8gMS4gQ3Jpc3AgdHdvLXN0YWdlIGltcGFjdCBmbGFzaDogd2hpdGUtZ29sZCBoaXQtc3RvcCBwdW5jaCB0aGF0IGNsZWFycyByYXBpZGx5IHNvIHRoZSAzRCBzbG93LW1vIHNoYXR0ZXIgc2hpbmVzXG4gICAgaWYgKHQgPCAwLjA4KSB7XG4gICAgICB0aGlzLmNyYWNrRmxhc2guc3R5bGUub3BhY2l0eSA9ICcwLjk0JztcbiAgICB9IGVsc2UgaWYgKHQgPCAwLjM0KSB7XG4gICAgICBjb25zdCBrID0gMSAtICh0IC0gMC4wOCkgLyAwLjI2O1xuICAgICAgdGhpcy5jcmFja0ZsYXNoLnN0eWxlLm9wYWNpdHkgPSAoayAqIGsgKiAwLjcyKS50b0ZpeGVkKDMpO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLmNyYWNrRmxhc2guc3R5bGUub3BhY2l0eSA9ICcwJztcbiAgICB9XG5cbiAgICAvLyAyLiBEZWVwIGNpbmVtYXRpYyBzbG93LW1vIHZpZ25ldHRlICYgbGV0dGVyYm94IGJhcnMgZnJhbWluZyB0aGUgc2hhdHRlcmluZyBlZ2dcbiAgICBsZXQgdmlnQWxwaGEgPSAwLjg4O1xuICAgIGlmICh0IDwgMC4xNCkge1xuICAgICAgdmlnQWxwaGEgPSAwLjU1ICsgKHQgLyAwLjE0KSAqIDAuMzU7XG4gICAgfSBlbHNlIGlmICh0IDwgMS42NSkge1xuICAgICAgdmlnQWxwaGEgPSAwLjkwO1xuICAgIH0gZWxzZSB7XG4gICAgICBjb25zdCBrID0gTWF0aC5taW4oMSwgKHQgLSAxLjY1KSAvIDAuNTIpO1xuICAgICAgdmlnQWxwaGEgPSAwLjkwICogKDEgLSBrICogMC41NSk7XG4gICAgfVxuICAgIHRoaXMuY3JhY2tTbG93TW9WaWduZXR0ZS5zdHlsZS5vcGFjaXR5ID0gdmlnQWxwaGEudG9GaXhlZCgzKTtcblxuICAgIGNvbnN0IGJhckluID0gTWF0aC5taW4oMSwgdCAvIDAuMTgpO1xuICAgIGNvbnN0IGJhck91dCA9IHQgPiAxLjcyID8gTWF0aC5tYXgoMCwgMSAtICh0IC0gMS43MikgLyAwLjQ1KSA6IDE7XG4gICAgY29uc3QgYmFyRWFzZSA9ICgxIC0gTWF0aC5wb3coMSAtIGJhckluLCAzKSkgKiBiYXJPdXQ7XG4gICAgY29uc3QgYmFyT2Zmc2V0ID0gKDEgLSBiYXJFYXNlKSAqIDEwMDtcbiAgICB0aGlzLmNyYWNrQmFyVG9wLnN0eWxlLm9wYWNpdHkgPSBiYXJFYXNlLnRvRml4ZWQoMyk7XG4gICAgdGhpcy5jcmFja0JhclRvcC5zdHlsZS50cmFuc2Zvcm0gPSBgdHJhbnNsYXRlWSgkeygtYmFyT2Zmc2V0KS50b0ZpeGVkKDEpfSUpYDtcbiAgICB0aGlzLmNyYWNrQmFyQm90dG9tLnN0eWxlLm9wYWNpdHkgPSBiYXJFYXNlLnRvRml4ZWQoMyk7XG4gICAgdGhpcy5jcmFja0JhckJvdHRvbS5zdHlsZS50cmFuc2Zvcm0gPSBgdHJhbnNsYXRlWSgke2Jhck9mZnNldC50b0ZpeGVkKDEpfSUpYDtcblxuICAgIC8vIDMuIFNoYXJwIGRpYWdvbmFsIGJydXNoIHNsYXNoIHN3ZWVwIChtb3N0IGRyYW1hdGljIG9uIGtuaWZlLCBhbmdsZWQgc3RyaWtlIG9uIGhhbmQvc3RlYW0vZmlyZS9wYW4pXG4gICAgY29uc3QgYmFzZVNsYXNoUm90ID1cbiAgICAgIHRoaXMuY3JhY2tDYXVzZSA9PT0gJ2tuaWZlJ1xuICAgICAgICA/IDBcbiAgICAgICAgOiB0aGlzLmNyYWNrQ2F1c2UgPT09ICdzdGVhbSdcbiAgICAgICAgICA/IC0xOFxuICAgICAgICAgIDogdGhpcy5jcmFja0NhdXNlID09PSAnZmlyZSdcbiAgICAgICAgICAgID8gLTI2XG4gICAgICAgICAgICA6IHRoaXMuY3JhY2tDYXVzZSA9PT0gJ3BhbidcbiAgICAgICAgICAgICAgPyAyNFxuICAgICAgICAgICAgICA6IDEyO1xuICAgIGlmICh0IDwgMC41NSkge1xuICAgICAgY29uc3Qgc2sgPSB0IC8gMC41NTtcbiAgICAgIGNvbnN0IHN3ZWVwRWFzZSA9IDEgLSBNYXRoLnBvdygxIC0gTWF0aC5taW4oMSwgdCAvIDAuMTYpLCAzKTtcbiAgICAgIGNvbnN0IHNsYXNoQWxwaGEgPSB0IDwgMC4xNCA/IDEuMCA6IE1hdGgubWF4KDAsIDEgLSAodCAtIDAuMTQpIC8gMC40MSk7XG4gICAgICBjb25zdCB0eCA9IC0xMiArIHN3ZWVwRWFzZSAqIDE0ICsgc2sgKiA0O1xuICAgICAgY29uc3Qgc3kgPSAxLjEyIC0gc2sgKiAwLjQyO1xuICAgICAgdGhpcy5jcmFja1NsYXNoRnguc3R5bGUub3BhY2l0eSA9IChzbGFzaEFscGhhICogc2xhc2hBbHBoYSkudG9GaXhlZCgzKTtcbiAgICAgIHRoaXMuY3JhY2tTbGFzaEZ4LnN0eWxlLnRyYW5zZm9ybSA9IGB0cmFuc2xhdGVYKCR7dHgudG9GaXhlZCgxKX0lKSBzY2FsZSgxLjA0LCAke3N5LnRvRml4ZWQoMyl9KSByb3RhdGUoJHtiYXNlU2xhc2hSb3R9ZGVnKWA7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuY3JhY2tTbGFzaEZ4LnN0eWxlLm9wYWNpdHkgPSAnMCc7XG4gICAgfVxuXG4gICAgLy8gNC4gU3VtaS1lIGNvbmNlbnRyYXRpb24gbGluZXMgcHVsc2UgdGlnaHRseSBvbiBoaXQtc3RvcCwgaG9sZCBzb2Z0bHkgZHVyaW5nIHNsb3ctbW90aW9uLCB0aGVuIGRpc3NvbHZlXG4gICAgaWYgKHQgPCAwLjE2KSB7XG4gICAgICBjb25zdCBsayA9IHQgLyAwLjE2O1xuICAgICAgY29uc3Qgc2MgPSAxLjIyIC0gKDEgLSBNYXRoLnBvdygxIC0gbGssIDMpKSAqIDAuMjI7XG4gICAgICB0aGlzLmNyYWNrQnVyc3RMaW5lcy5zdHlsZS5vcGFjaXR5ID0gJzAuOTInO1xuICAgICAgdGhpcy5jcmFja0J1cnN0TGluZXMuc3R5bGUudHJhbnNmb3JtID0gYHNjYWxlKCR7c2MudG9GaXhlZCgzKX0pYDtcbiAgICB9IGVsc2UgaWYgKHQgPCAxLjUwKSB7XG4gICAgICBjb25zdCBsayA9ICh0IC0gMC4xNikgLyAxLjM0O1xuICAgICAgY29uc3QgYWxwaGEgPSAwLjg4IC0gbGsgKiAwLjM2O1xuICAgICAgY29uc3Qgc2MgPSAxLjAgKyBsayAqIDAuMDY7XG4gICAgICB0aGlzLmNyYWNrQnVyc3RMaW5lcy5zdHlsZS5vcGFjaXR5ID0gYWxwaGEudG9GaXhlZCgzKTtcbiAgICAgIHRoaXMuY3JhY2tCdXJzdExpbmVzLnN0eWxlLnRyYW5zZm9ybSA9IGBzY2FsZSgke3NjLnRvRml4ZWQoMyl9KWA7XG4gICAgfSBlbHNlIGlmICh0IDwgMi4wNSkge1xuICAgICAgY29uc3QgbGsgPSAodCAtIDEuNTApIC8gMC41NTtcbiAgICAgIHRoaXMuY3JhY2tCdXJzdExpbmVzLnN0eWxlLm9wYWNpdHkgPSBNYXRoLm1heCgwLCAwLjUyICogKDEgLSBsaykpLnRvRml4ZWQoMyk7XG4gICAgICB0aGlzLmNyYWNrQnVyc3RMaW5lcy5zdHlsZS50cmFuc2Zvcm0gPSBgc2NhbGUoJHsoMS4wNiArIGxrICogMC4wOCkudG9GaXhlZCgzKX0pYDtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5jcmFja0J1cnN0TGluZXMuc3R5bGUub3BhY2l0eSA9ICcwJztcbiAgICB9XG5cbiAgICAvLyA1LiBJbmsgc3BsYXR0ZXIgYnVyc3QgZXhwYW5kaW5nIG91dHdhcmQgaW4gc2xvdyBtb3Rpb25cbiAgICBjb25zdCBzcGxhdEsgPSBNYXRoLm1pbigxLCB0IC8gMS4zNSk7XG4gICAgY29uc3Qgc3BsYXRTY2FsZSA9IDAuNjggKyAoMSAtIE1hdGgucG93KDEgLSBNYXRoLm1pbigxLCB0IC8gMC4yMiksIDMpKSAqIDAuMzYgKyBzcGxhdEsgKiAwLjE2O1xuICAgIGNvbnN0IHNwbGF0QWxwaGEgPSB0IDwgMS40OCA/IDEgOiBNYXRoLm1heCgwLCAxIC0gKHQgLSAxLjQ4KSAvIDAuNDQpO1xuICAgIHRoaXMuY3JhY2tTcGxhdHRlckdyb3VwLnN0eWxlLnRyYW5zZm9ybSA9IGBzY2FsZSgke3NwbGF0U2NhbGUudG9GaXhlZCgzKX0pYDtcbiAgICB0aGlzLmNyYWNrU3BsYXR0ZXJHcm91cC5zdHlsZS5vcGFjaXR5ID0gc3BsYXRBbHBoYS50b0ZpeGVkKDMpO1xuXG4gICAgLy8gNi4gV2EtbW9kZXJuIGJydXNoIGNhbGxpZ3JhcGh5IG9ub21hdG9wb2VpYTogZXhwbG9zaXZlIGhpdC1zdG9wIHNsYW0gLT4gc2hhcnAgcmVjb2lsIC0+IHNsb3ctbW90aW9uIGhhbmcgLT4gaW5rIGRpc3NvbHZlXG4gICAgbGV0IGNhbGxvdXRBbHBoYSA9IDE7XG4gICAgbGV0IHNjYWxlID0gMTtcbiAgICBsZXQgcm90ID0gLTQuNTtcbiAgICBsZXQgc2hpZnRYID0gMDtcbiAgICBsZXQgbGlmdFkgPSAwO1xuICAgIGlmICh0IDwgMC4xMCkge1xuICAgICAgY29uc3QgayA9IHQgLyAwLjEwO1xuICAgICAgY29uc3QgZWFzZSA9IDEgLSBNYXRoLnBvdygxIC0gaywgMyk7XG4gICAgICBzY2FsZSA9IDIuMjUgLSBlYXNlICogMS4zMTtcbiAgICAgIHJvdCA9IC0xMSArIGVhc2UgKiA3LjI7XG4gICAgICBzaGlmdFggPSAoTWF0aC5zaW4odCAqIDE0MCkgKiAoMSAtIGspKSAqIDEwO1xuICAgICAgbGlmdFkgPSAoTWF0aC5jb3ModCAqIDEyMCkgKiAoMSAtIGspKSAqIDg7XG4gICAgfSBlbHNlIGlmICh0IDwgMC4yNikge1xuICAgICAgY29uc3QgayA9ICh0IC0gMC4xMCkgLyAwLjE2O1xuICAgICAgc2NhbGUgPSAwLjk0ICsgTWF0aC5zaW4oayAqIE1hdGguUEkpICogMC4xNSArIGsgKiAwLjA2O1xuICAgICAgcm90ID0gLTMuOCArIE1hdGguc2luKGsgKiBNYXRoLlBJICogNCkgKiAoMSAtIGspICogMi4yO1xuICAgICAgc2hpZnRYID0gTWF0aC5zaW4odCAqIDg1KSAqICgxIC0gaykgKiA2O1xuICAgICAgbGlmdFkgPSBNYXRoLmNvcyh0ICogOTUpICogKDEgLSBrKSAqIDQ7XG4gICAgfSBlbHNlIGlmICh0IDwgMS41Mikge1xuICAgICAgLy8gU2lsa3kgc2xvdy1tb3Rpb24gZmxvYXQgc28gcGxheWVyIHJlYWRzIHRoZSBjYWxsaWdyYXBoeSB3aGlsZSB3YXRjaGluZyB0aGUgM0QgZWdnIHNoYXR0ZXIgYmVsb3dcbiAgICAgIGNvbnN0IGsgPSAodCAtIDAuMjYpIC8gMS4yNjtcbiAgICAgIHNjYWxlID0gMS4wICsgayAqIDAuMDg1O1xuICAgICAgcm90ID0gLTQuMiArIGsgKiAxLjE7XG4gICAgICBsaWZ0WSA9IC1rICogMTA7XG4gICAgfSBlbHNlIHtcbiAgICAgIGNvbnN0IGsgPSBNYXRoLm1pbigxLCAodCAtIDEuNTIpIC8gMC40NCk7XG4gICAgICBjYWxsb3V0QWxwaGEgPSAxIC0gayAqIGs7XG4gICAgICBzY2FsZSA9IDEuMDg1ICsgayAqIDAuMDY7XG4gICAgICByb3QgPSAtMy4xICsgayAqIDEuODtcbiAgICAgIGxpZnRZID0gLTEwIC0gayAqIDI4O1xuICAgIH1cbiAgICB0aGlzLmNyYWNrQ2FsbG91dC5zdHlsZS5vcGFjaXR5ID0gY2FsbG91dEFscGhhLnRvRml4ZWQoMyk7XG4gICAgdGhpcy5jcmFja0NhbGxvdXQuc3R5bGUudHJhbnNmb3JtID0gYHRyYW5zbGF0ZShjYWxjKC01MCUgKyAke3NoaWZ0WC50b0ZpeGVkKDEpfXB4KSwgY2FsYygtNTAlICsgJHtsaWZ0WS50b0ZpeGVkKDEpfXB4KSkgc2NhbGUoJHtzY2FsZS50b0ZpeGVkKDMpfSkgcm90YXRlKCR7cm90LnRvRml4ZWQoMil9ZGVnKWA7XG5cbiAgICAvLyBEZWNheSBnYW1lcGxheSBkYW5nZXIgdmlnbmV0dGUgc21vb3RobHlcbiAgICBjb25zdCB2aWcgPSBNYXRoLm1heCgwLCAwLjQ4ICogKDEgLSB0IC8gMC43NSkpO1xuICAgIHRoaXMuZGFuZ2VyVmlnbmV0dGUuc3R5bGUub3BhY2l0eSA9IHZpZy50b0ZpeGVkKDMpO1xuICB9XG5cbiAgcHVibGljIHNldFNjcmVlbihzY3JlZW46IEdhbWVTY3JlZW4pOiB2b2lkIHtcbiAgICB0aGlzLnRpdGxlT3ZlcmxheS5jbGFzc0xpc3QudG9nZ2xlKCd2aXNpYmxlJywgc2NyZWVuID09PSAndGl0bGUnKTtcbiAgICB0aGlzLmh1ZEVsLmNsYXNzTGlzdC50b2dnbGUoJ3Zpc2libGUnLCBzY3JlZW4gPT09ICdwbGF5aW5nJyk7XG4gICAgdGhpcy5nYW1lb3Zlck92ZXJsYXkuY2xhc3NMaXN0LnRvZ2dsZSgndmlzaWJsZScsIHNjcmVlbiA9PT0gJ2dhbWVvdmVyJyk7XG4gICAgaWYgKHNjcmVlbiAhPT0gJ3RpdGxlJykge1xuICAgICAgdGhpcy5jbG9zZVJhbmtpbmdNb2RhbCgpO1xuICAgIH1cbiAgICBpZiAoc2NyZWVuID09PSAncGxheWluZycpIHtcbiAgICAgIGNvbnN0IGFjdGl2ZUVsID0gZG9jdW1lbnQuYWN0aXZlRWxlbWVudDtcbiAgICAgIGlmIChhY3RpdmVFbCBpbnN0YW5jZW9mIEhUTUxFbGVtZW50ICYmIGFjdGl2ZUVsLnRhZ05hbWUgPT09ICdJTlBVVCcpIHtcbiAgICAgICAgYWN0aXZlRWwuYmx1cigpO1xuICAgICAgfVxuICAgIH1cbiAgICBpZiAoc2NyZWVuICE9PSAncGxheWluZycpIHtcbiAgICAgIHRoaXMud2FybmluZ0Jhbm5lci5jbGFzc0xpc3QucmVtb3ZlKCdhY3RpdmUnKTtcbiAgICAgIHRoaXMudG9hc3RCYW5uZXIuY2xhc3NMaXN0LnJlbW92ZSgnYWN0aXZlJyk7XG4gICAgICB0aGlzLmRhbmdlclZpZ25ldHRlLnN0eWxlLm9wYWNpdHkgPSAnMCc7XG4gICAgICB0aGlzLm5lYXJNaXNzRmxhc2guc3R5bGUub3BhY2l0eSA9ICcwJztcbiAgICAgIHRoaXMuc3BlZWRMaW5lcy5zdHlsZS5vcGFjaXR5ID0gJzAnO1xuICAgICAgdGhpcy5zcGVlZExpbmVzLmNsYXNzTGlzdC5yZW1vdmUoJ2FjdGl2ZScpO1xuICAgICAgdGhpcy5sYXN0V2FybmluZ1RleHQgPSBudWxsO1xuICAgICAgdGhpcy5sYXN0RGFuZ2VyT3BhY2l0eSA9ICcwJztcbiAgICAgIHRoaXMubGFzdEZsYXNoT3BhY2l0eSA9ICcwJztcbiAgICAgIHRoaXMubGFzdFNwZWVkTGluZU9wYWNpdHkgPSAnMCc7XG4gICAgICB0aGlzLmxhc3RTcGVlZExpbmVBY3RpdmUgPSBmYWxzZTtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5zY29yZVJlbmRlckFjY3VtID0gMC4xO1xuICAgICAgdGhpcy5sYXN0UmVuZGVyZWRTY29yZSA9IC0xO1xuICAgIH1cbiAgICBpZiAoc2NyZWVuID09PSAndGl0bGUnIHx8IHNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB7XG4gICAgICB0aGlzLmNsZWFyQ3JhY2tGeCgpO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyBzaG93R2FtZU92ZXIoXG4gICAgc2NvcmU6IG51bWJlcixcbiAgICBkaXN0TWV0ZXJzOiBudW1iZXIsXG4gICAgZG9kZ2VCb251czogbnVtYmVyLFxuICAgIGhpZ2hTY29yZTogbnVtYmVyLFxuICAgIGlzTmV3UmVjb3JkOiBib29sZWFuLFxuICAgIGNhdXNlOiBEZWF0aENhdXNlLFxuICAgIHJhbmtpbmc6IFJhbmtpbmdFbnRyeVtdLFxuICAgIGhpZ2hsaWdodEVudHJ5SWQ6IHN0cmluZyB8IG51bGwsXG4gICAgcmFua0luZGV4OiBudW1iZXIsXG4gICk6IHZvaWQge1xuICAgIHRoaXMuY2xlYXJDcmFja0Z4KCk7XG4gICAgaWYgKGNhdXNlID09PSAna25pZmUnKSB7XG4gICAgICB0aGlzLmdvQ2F1c2UudGV4dENvbnRlbnQgPSAnXHU4RUUyXHUzMDRDXHUzMDYzXHUzMDY2XHUzMDREXHUzMDVGXHU1MzA1XHU0RTAxXHUzMDZFXHU1MjAzXHUzMDZCXHUzMDRCXHUzMDRCXHUzMDYzXHUzMDY2XHUzMDU3XHUzMDdFXHUzMDYzXHUzMDVGXHVGRjAxJztcbiAgICB9IGVsc2UgaWYgKGNhdXNlID09PSAnc3RlYW0nKSB7XG4gICAgICB0aGlzLmdvQ2F1c2UudGV4dENvbnRlbnQgPSAnXHU3MUIxXHUzMDA1XHUzMDZFXHU4NEI4XHU2QzE3XHUzMDZCXHU1NDM5XHUzMDREXHU5OERCXHUzMDcwXHUzMDU1XHUzMDhDXHUzMDY2XHUzMDU3XHUzMDdFXHUzMDYzXHUzMDVGXHVGRjAxJztcbiAgICB9IGVsc2UgaWYgKGNhdXNlID09PSAnZmlyZScpIHtcbiAgICAgIHRoaXMuZ29DYXVzZS50ZXh0Q29udGVudCA9ICdcdTMwQjNcdTMwRjNcdTMwRURcdTMwNkVcdTZGQzBcdTMwNTdcdTMwNDRcdTcwOEVcdTMwNkJcdTcxM0NcdTMwNEJcdTMwOENcdTMwNjZcdTMwNTdcdTMwN0VcdTMwNjNcdTMwNUZcdUZGMDEnO1xuICAgIH0gZWxzZSBpZiAoY2F1c2UgPT09ICdwYW4nKSB7XG4gICAgICB0aGlzLmdvQ2F1c2UudGV4dENvbnRlbnQgPSAnXHU4RUUyXHUzMDRDXHUzMDhBXHU4NDNEXHUzMDYxXHUzMDVGXHUzMEQ1XHUzMEU5XHUzMEE0XHUzMEQxXHUzMEYzXHUzMDZCXHU1M0U5XHUzMDREXHU1MjcyXHUzMDg5XHUzMDhDXHUzMDY2XHUzMDU3XHUzMDdFXHUzMDYzXHUzMDVGXHVGRjAxJztcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy5nb0NhdXNlLnRleHRDb250ZW50ID0gJ1x1MzBCN1x1MzBBN1x1MzBENVx1MzA2RVx1NjI0Qlx1MzA2Qlx1MzA2NFx1MzA0Qlx1MzA3RVx1MzA2M1x1MzA2Nlx1MzA1N1x1MzA3RVx1MzA2M1x1MzA1Rlx1RkYwMSc7XG4gICAgfVxuICAgIHJlbmRlckJydXNoVGV4dCh0aGlzLmdvU2NvcmUsIFN0cmluZyhNYXRoLmZsb29yKHNjb3JlKSksICdicnVzaC1nby1zY29yZS1zdmcnKTtcbiAgICByZW5kZXJCcnVzaFRleHQodGhpcy5nb0Rpc3QsIGAke01hdGguZmxvb3IoZGlzdE1ldGVycyl9bWAsICdicnVzaC1nby1zdGF0LXN2ZycpO1xuICAgIHJlbmRlckJydXNoVGV4dCh0aGlzLmdvQm9udXMsIGArJHtNYXRoLmZsb29yKGRvZGdlQm9udXMpfWAsICdicnVzaC1nby1zdGF0LXN2ZycpO1xuICAgIHJlbmRlckJydXNoVGV4dCh0aGlzLmdvQmVzdCwgU3RyaW5nKE1hdGguZmxvb3IoaGlnaFNjb3JlKSksICdicnVzaC1nby1zdGF0LXN2ZycpO1xuICAgIGlmIChpc05ld1JlY29yZCkge1xuICAgICAgdGhpcy5nb05ld1JlY29yZC50ZXh0Q29udGVudCA9ICdcdTI2MDUgXHU2NUIwXHU4QTE4XHU5MzMyXHU5MDU0XHU2MjEwXHVGRjAxXHU3QjJDMVx1NEY0RCBcdTI2MDUnO1xuICAgICAgdGhpcy5nb05ld1JlY29yZC5jbGFzc0xpc3QuYWRkKCd2aXNpYmxlJyk7XG4gICAgfSBlbHNlIGlmIChyYW5rSW5kZXggPj0gMCkge1xuICAgICAgdGhpcy5nb05ld1JlY29yZC50ZXh0Q29udGVudCA9IGBcdTI2MDUgXHU3QjJDJHtyYW5rSW5kZXggKyAxfVx1NEY0RCBcdTMwRTlcdTMwRjNcdTMwQUZcdTMwQTRcdTMwRjNcdUZGMDEgXHUyNjA1YDtcbiAgICAgIHRoaXMuZ29OZXdSZWNvcmQuY2xhc3NMaXN0LmFkZCgndmlzaWJsZScpO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLmdvTmV3UmVjb3JkLmNsYXNzTGlzdC5yZW1vdmUoJ3Zpc2libGUnKTtcbiAgICB9XG4gICAgdGhpcy5yZW5kZXJSYW5raW5nKHJhbmtpbmcsIGhpZ2hsaWdodEVudHJ5SWQpO1xuICAgIHRoaXMuZ2FtZW92ZXJSZXZlYWxFbGFwc2VkID0gMDtcbiAgICB0aGlzLmdhbWVvdmVyT3ZlcmxheS5zdHlsZS5vcGFjaXR5ID0gJzAnO1xuICAgIGlmICh0aGlzLmdhbWVvdmVyUGFuZWwpIHtcbiAgICAgIHRoaXMuZ2FtZW92ZXJQYW5lbC5zdHlsZS50cmFuc2Zvcm0gPSAndHJhbnNsYXRlWSgyMnB4KSBzY2FsZSgwLjkzKSc7XG4gICAgfVxuICAgIHRoaXMuc2V0U2NyZWVuKCdnYW1lb3ZlcicpO1xuICB9XG5cbiAgcHVibGljIHVwZGF0ZUdhbWVPdmVyUmV2ZWFsKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5nYW1lb3ZlclJldmVhbEVsYXBzZWQgPj0gMC40MikgcmV0dXJuO1xuICAgIHRoaXMuZ2FtZW92ZXJSZXZlYWxFbGFwc2VkID0gTWF0aC5taW4oMC40MiwgdGhpcy5nYW1lb3ZlclJldmVhbEVsYXBzZWQgKyBkdCk7XG4gICAgY29uc3QgayA9IHRoaXMuZ2FtZW92ZXJSZXZlYWxFbGFwc2VkIC8gMC40MjtcbiAgICBjb25zdCBlYXNlID0gMSAtIE1hdGgucG93KDEgLSBrLCAzKTtcbiAgICB0aGlzLmdhbWVvdmVyT3ZlcmxheS5zdHlsZS5vcGFjaXR5ID0gZWFzZS50b0ZpeGVkKDMpO1xuICAgIGlmICh0aGlzLmdhbWVvdmVyUGFuZWwpIHtcbiAgICAgIGNvbnN0IHkgPSAoMSAtIGVhc2UpICogMjI7XG4gICAgICBjb25zdCBzYyA9IDAuOTMgKyBlYXNlICogMC4wNztcbiAgICAgIHRoaXMuZ2FtZW92ZXJQYW5lbC5zdHlsZS50cmFuc2Zvcm0gPSBgdHJhbnNsYXRlWSgke3kudG9GaXhlZCgxKX1weCkgc2NhbGUoJHtzYy50b0ZpeGVkKDMpfSlgO1xuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyBzaG93VG9hc3QodGV4dDogc3RyaW5nLCBjb21ibyA9IDEsIGhpZ2hJbXBhY3QgPSBmYWxzZSk6IHZvaWQge1xuICAgIGlmIChjb21ibyA+PSAyKSB7XG4gICAgICB0aGlzLnRvYXN0QmFubmVyLmlubmVySFRNTCA9IGAke3RleHR9PHNwYW4gY2xhc3M9XCJjb21iby1waWxsXCI+JHtjb21ib31cdTkwMjNcdTU2REVcdTkwN0ZcdUZGMDE8L3NwYW4+YDtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy50b2FzdEJhbm5lci50ZXh0Q29udGVudCA9IHRleHQ7XG4gICAgfVxuICAgIHRoaXMudG9hc3RCYW5uZXIuY2xhc3NMaXN0LnRvZ2dsZSgnaGlnaC1pbXBhY3QnLCBoaWdoSW1wYWN0KTtcbiAgICB0aGlzLnRvYXN0QmFubmVyLmNsYXNzTGlzdC5hZGQoJ2FjdGl2ZScpO1xuICAgIHRoaXMudG9hc3RUaW1lciA9IGhpZ2hJbXBhY3QgPyAxLjU1IDogMS4zO1xuICB9XG5cbiAgcHVibGljIHRyaWdnZXJOZWFyTWlzc0Z4KGhpZ2hJbXBhY3Q6IGJvb2xlYW4pOiB2b2lkIHtcbiAgICB0aGlzLmZsYXNoVGltZXIgPSBoaWdoSW1wYWN0ID8gMC4yNCA6IDAuMTY7XG4gICAgdGhpcy5zcGVlZExpbmVzQm9vc3RUaW1lciA9IGhpZ2hJbXBhY3QgPyAwLjM0IDogMC4yMjtcbiAgfVxuXG4gIHB1YmxpYyB1cGRhdGVIdWQoZGF0YTogSHVkVXBkYXRlRGF0YSwgZHQ6IG51bWJlcik6IHZvaWQge1xuICAgIC8vIFRocm90dGxlIGJydXNoIGNhbGxpZ3JhcGh5IFNWRyBzY29yZSByZS1yZW5kZXJzIHRvIH4xMkh6IHVubGVzcyBzY29yZSBqdW1wcyBzaGFycGx5IChib251cylcbiAgICBjb25zdCBpbnRTY29yZSA9IE1hdGguZmxvb3IoZGF0YS5zY29yZSk7XG4gICAgdGhpcy5zY29yZVJlbmRlckFjY3VtICs9IGR0O1xuICAgIGlmIChcbiAgICAgIGludFNjb3JlICE9PSB0aGlzLmxhc3RSZW5kZXJlZFNjb3JlICYmXG4gICAgICAodGhpcy5zY29yZVJlbmRlckFjY3VtID49IDAuMDg1IHx8IE1hdGguYWJzKGludFNjb3JlIC0gdGhpcy5sYXN0UmVuZGVyZWRTY29yZSkgPj0gMzApXG4gICAgKSB7XG4gICAgICB0aGlzLnNjb3JlUmVuZGVyQWNjdW0gPSAwO1xuICAgICAgdGhpcy5sYXN0UmVuZGVyZWRTY29yZSA9IGludFNjb3JlO1xuICAgICAgcmVuZGVyQnJ1c2hTY29yZSh0aGlzLmh1ZFNjb3JlLCBpbnRTY29yZSk7XG4gICAgICByZW5kZXJCcnVzaFRleHQodGhpcy5odWRCZXN0LCBTdHJpbmcoTWF0aC5mbG9vcihkYXRhLmhpZ2hTY29yZSkpLCAnYnJ1c2gtc3RhdC1zdmcnKTtcbiAgICB9XG4gICAgcmVuZGVyQnJ1c2hUZXh0KHRoaXMuaHVkRGlzdCwgYCR7TWF0aC5mbG9vcihkYXRhLmRpc3RhbmNlTWV0ZXJzKX1tYCwgJ2JydXNoLXN0YXQtc3ZnJyk7XG4gICAgcmVuZGVyQnJ1c2hUZXh0KHRoaXMuaHVkU3BlZWQsIGBMdi4ke2RhdGEuc3BlZWRMZXZlbH1gLCAnYnJ1c2gtc3RhdC1zdmcnKTtcblxuICAgIGNvbnN0IGlzSG90ID0gZGF0YS5kYW5nZXJJbnRlbnNpdHkgPiAwLjU1O1xuICAgIGlmIChpc0hvdCAhPT0gdGhpcy5sYXN0SXNIb3QpIHtcbiAgICAgIHRoaXMubGFzdElzSG90ID0gaXNIb3Q7XG4gICAgICB0aGlzLnRocmVhdERvdC5jbGFzc0xpc3QudG9nZ2xlKCdob3QnLCBpc0hvdCk7XG4gICAgICB0aGlzLmh1ZFNwZWVkLmNsYXNzTGlzdC50b2dnbGUoJ2hvdCcsIGlzSG90KTtcbiAgICB9XG5cbiAgICAvLyBEYXNoIGJhciAmIHN0YXR1cyAoR1BVIHNjYWxlWCBhdm9pZHMgcGVyLWZyYW1lIGxheW91dCByZWNhbGN1bGF0aW9uKVxuICAgIGNvbnN0IHJhdGlvID0gTWF0aC5tYXgoMCwgTWF0aC5taW4oMSwgZGF0YS5kYXNoUmF0aW8pKTtcbiAgICBjb25zdCBzY2FsZVN0ciA9IHJhdGlvLnRvRml4ZWQoMyk7XG4gICAgaWYgKHNjYWxlU3RyICE9PSB0aGlzLmxhc3REYXNoU2NhbGUpIHtcbiAgICAgIHRoaXMubGFzdERhc2hTY2FsZSA9IHNjYWxlU3RyO1xuICAgICAgdGhpcy5kYXNoRmlsbC5zdHlsZS50cmFuc2Zvcm0gPSBgc2NhbGVYKCR7c2NhbGVTdHJ9KWA7XG4gICAgfVxuICAgIGNvbnN0IHJlYWR5ID0gcmF0aW8gPj0gMC45OTk7XG4gICAgaWYgKHJlYWR5ICE9PSB0aGlzLmxhc3REYXNoUmVhZHkgfHwgZGF0YS5pbnZpbmNpYmxlICE9PSB0aGlzLmxhc3RJbnZpbmNpYmxlKSB7XG4gICAgICB0aGlzLmxhc3REYXNoUmVhZHkgPSByZWFkeTtcbiAgICAgIHRoaXMubGFzdEludmluY2libGUgPSBkYXRhLmludmluY2libGU7XG4gICAgICB0aGlzLmRhc2hGaWxsLmNsYXNzTGlzdC50b2dnbGUoJ2Nvb2xkb3duJywgIXJlYWR5ICYmICFkYXRhLmludmluY2libGUpO1xuICAgICAgdGhpcy5kYXNoUGxhdGUuY2xhc3NMaXN0LnRvZ2dsZSgncmVhZHknLCByZWFkeSAmJiAhZGF0YS5pbnZpbmNpYmxlKTtcbiAgICAgIHRoaXMuZGFzaFBsYXRlLmNsYXNzTGlzdC50b2dnbGUoJ2FjdGl2ZS1pZnJhbWUnLCBkYXRhLmludmluY2libGUpO1xuICAgICAgaWYgKHRoaXMubW9iaWxlRGFzaEJ0bikge1xuICAgICAgICB0aGlzLm1vYmlsZURhc2hCdG4uY2xhc3NMaXN0LnRvZ2dsZSgncmVhZHknLCByZWFkeSAmJiAhZGF0YS5pbnZpbmNpYmxlKTtcbiAgICAgICAgdGhpcy5tb2JpbGVEYXNoQnRuLmNsYXNzTGlzdC50b2dnbGUoJ2FjdGl2ZS1pZnJhbWUnLCBkYXRhLmludmluY2libGUpO1xuICAgICAgICB0aGlzLm1vYmlsZURhc2hCdG4uY2xhc3NMaXN0LnRvZ2dsZSgnY29vbGRvd24nLCAhcmVhZHkgJiYgIWRhdGEuaW52aW5jaWJsZSk7XG4gICAgICB9XG4gICAgfVxuICAgIGNvbnN0IHN0YXR1c1RleHQgPSBkYXRhLmludmluY2libGVcbiAgICAgID8gJ1x1NzEyMVx1NjU3NVx1NTZERVx1OTA3Rlx1RkYwMSdcbiAgICAgIDogcmVhZHlcbiAgICAgICAgPyAnXHU2RTk2XHU1MDk5T0snXG4gICAgICAgIDogYCR7TWF0aC5tYXgoMC4xLCBkYXRhLmRhc2hDb29sZG93blJlbWFpbmluZykudG9GaXhlZCgxKX1zYDtcbiAgICBpZiAoc3RhdHVzVGV4dCAhPT0gdGhpcy5sYXN0RGFzaFN0YXR1cykge1xuICAgICAgdGhpcy5sYXN0RGFzaFN0YXR1cyA9IHN0YXR1c1RleHQ7XG4gICAgICB0aGlzLmRhc2hTdGF0dXMudGV4dENvbnRlbnQgPSBzdGF0dXNUZXh0O1xuICAgIH1cblxuICAgIC8vIFdhcm5pbmcgYmFubmVyXG4gICAgaWYgKGRhdGEud2FybmluZ1RleHQgIT09IHRoaXMubGFzdFdhcm5pbmdUZXh0KSB7XG4gICAgICB0aGlzLmxhc3RXYXJuaW5nVGV4dCA9IGRhdGEud2FybmluZ1RleHQ7XG4gICAgICBpZiAoZGF0YS53YXJuaW5nVGV4dCkge1xuICAgICAgICB0aGlzLndhcm5pbmdCYW5uZXIudGV4dENvbnRlbnQgPSBkYXRhLndhcm5pbmdUZXh0O1xuICAgICAgICB0aGlzLndhcm5pbmdCYW5uZXIuY2xhc3NMaXN0LmFkZCgnYWN0aXZlJyk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICB0aGlzLndhcm5pbmdCYW5uZXIuY2xhc3NMaXN0LnJlbW92ZSgnYWN0aXZlJyk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gUmVkIHB1bHNpbmcgZGFuZ2VyIHZpZ25ldHRlXG4gICAgbGV0IGRhbmdlck9wID0gJzAnO1xuICAgIGlmIChkYXRhLmRhbmdlckludGVuc2l0eSA+IDAuMTIpIHtcbiAgICAgIGNvbnN0IHB1bHNlU3BlZWQgPSA2ICsgZGF0YS5kYW5nZXJJbnRlbnNpdHkgKiAxMjtcbiAgICAgIGNvbnN0IHB1bHNlID0gMC43OCArIE1hdGguc2luKGRhdGEudGltZSAqIHB1bHNlU3BlZWQpICogMC4yMjtcbiAgICAgIGRhbmdlck9wID0gTWF0aC5taW4oMC45MiwgZGF0YS5kYW5nZXJJbnRlbnNpdHkgKiBwdWxzZSkudG9GaXhlZCgyKTtcbiAgICB9XG4gICAgaWYgKGRhbmdlck9wICE9PSB0aGlzLmxhc3REYW5nZXJPcGFjaXR5KSB7XG4gICAgICB0aGlzLmxhc3REYW5nZXJPcGFjaXR5ID0gZGFuZ2VyT3A7XG4gICAgICB0aGlzLmRhbmdlclZpZ25ldHRlLnN0eWxlLm9wYWNpdHkgPSBkYW5nZXJPcDtcbiAgICB9XG5cbiAgICAvLyBOZWFyLW1pc3MgZ29sZGVuIGZsYXNoXG4gICAgbGV0IGZsYXNoT3AgPSAnMCc7XG4gICAgaWYgKHRoaXMuZmxhc2hUaW1lciA+IDApIHtcbiAgICAgIHRoaXMuZmxhc2hUaW1lciA9IE1hdGgubWF4KDAsIHRoaXMuZmxhc2hUaW1lciAtIGR0KTtcbiAgICAgIGZsYXNoT3AgPSBNYXRoLm1pbigwLjg1LCB0aGlzLmZsYXNoVGltZXIgKiAzLjYpLnRvRml4ZWQoMik7XG4gICAgfVxuICAgIGlmIChmbGFzaE9wICE9PSB0aGlzLmxhc3RGbGFzaE9wYWNpdHkpIHtcbiAgICAgIHRoaXMubGFzdEZsYXNoT3BhY2l0eSA9IGZsYXNoT3A7XG4gICAgICB0aGlzLm5lYXJNaXNzRmxhc2guc3R5bGUub3BhY2l0eSA9IGZsYXNoT3A7XG4gICAgfVxuXG4gICAgLy8gUmFkaWFsIHNwZWVkL2ZvY3VzIGxpbmVzIChkdXJpbmcgZGFzaCBvciBuZWFyLW1pc3MgYnVyc3QpXG4gICAgaWYgKHRoaXMuc3BlZWRMaW5lc0Jvb3N0VGltZXIgPiAwKSB7XG4gICAgICB0aGlzLnNwZWVkTGluZXNCb29zdFRpbWVyID0gTWF0aC5tYXgoMCwgdGhpcy5zcGVlZExpbmVzQm9vc3RUaW1lciAtIGR0KTtcbiAgICB9XG4gICAgY29uc3QgbGluZUFscGhhID0gZGF0YS5kYXNoaW5nXG4gICAgICA/IDAuNThcbiAgICAgIDogdGhpcy5zcGVlZExpbmVzQm9vc3RUaW1lciA+IDBcbiAgICAgICAgPyBNYXRoLm1pbigwLjc1LCB0aGlzLnNwZWVkTGluZXNCb29zdFRpbWVyICogMi40KVxuICAgICAgICA6IDA7XG4gICAgY29uc3QgbGluZU9wID0gbGluZUFscGhhID4gMC4wMSA/IGxpbmVBbHBoYS50b0ZpeGVkKDIpIDogJzAnO1xuICAgIGlmIChsaW5lT3AgIT09IHRoaXMubGFzdFNwZWVkTGluZU9wYWNpdHkpIHtcbiAgICAgIHRoaXMubGFzdFNwZWVkTGluZU9wYWNpdHkgPSBsaW5lT3A7XG4gICAgICB0aGlzLnNwZWVkTGluZXMuc3R5bGUub3BhY2l0eSA9IGxpbmVPcDtcbiAgICB9XG4gICAgY29uc3QgbGluZUFjdGl2ZSA9IGxpbmVBbHBoYSA+IDAuMDU7XG4gICAgaWYgKGxpbmVBY3RpdmUgIT09IHRoaXMubGFzdFNwZWVkTGluZUFjdGl2ZSkge1xuICAgICAgdGhpcy5sYXN0U3BlZWRMaW5lQWN0aXZlID0gbGluZUFjdGl2ZTtcbiAgICAgIHRoaXMuc3BlZWRMaW5lcy5jbGFzc0xpc3QudG9nZ2xlKCdhY3RpdmUnLCBsaW5lQWN0aXZlKTtcbiAgICB9XG5cbiAgICAvLyBUb2FzdCBmYWRlXG4gICAgaWYgKHRoaXMudG9hc3RUaW1lciA+IDApIHtcbiAgICAgIHRoaXMudG9hc3RUaW1lciAtPSBkdDtcbiAgICAgIGlmICh0aGlzLnRvYXN0VGltZXIgPD0gMCkge1xuICAgICAgICB0aGlzLnRvYXN0QmFubmVyLmNsYXNzTGlzdC5yZW1vdmUoJ2FjdGl2ZScpO1xuICAgICAgfVxuICAgIH1cbiAgfVxufVxuIiwgImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcblxuZXhwb3J0IGludGVyZmFjZSBXYXJtdXBPcHRpb25zIHtcbiAgcmVuZGVyZXI6IFRIUkVFLldlYkdMUmVuZGVyZXI7XG4gIHNjZW5lOiBUSFJFRS5TY2VuZTtcbiAgY2FtZXJhOiBUSFJFRS5DYW1lcmE7XG4gIGRlZmVycmVkT2JqZWN0cz86IFRIUkVFLk9iamVjdDNEW107XG4gIHRleHR1cmVzPzogVEhSRUUuVGV4dHVyZVtdO1xufVxuXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gd2FybXVwU2hhZGVycyh7XG4gIHJlbmRlcmVyLFxuICBzY2VuZSxcbiAgY2FtZXJhLFxuICBkZWZlcnJlZE9iamVjdHMgPSBbXSxcbiAgdGV4dHVyZXMgPSBbXSxcbn06IFdhcm11cE9wdGlvbnMpOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3Qgc2F2ZWRTdGF0ZTogQXJyYXk8e1xuICAgIG9iajogVEhSRUUuT2JqZWN0M0Q7XG4gICAgdmlzaWJsZTogYm9vbGVhbjtcbiAgICBmcnVzdHVtQ3VsbGVkOiBib29sZWFuO1xuICB9PiA9IFtdO1xuXG4gIGNvbnN0IGxpdmVWaXNpYmxlTGlnaHRzID0gbmV3IFNldDxUSFJFRS5MaWdodD4oKTtcbiAgc2NlbmUudHJhdmVyc2VWaXNpYmxlKChvYmopID0+IHtcbiAgICBpZiAob2JqIGluc3RhbmNlb2YgVEhSRUUuTGlnaHQpIGxpdmVWaXNpYmxlTGlnaHRzLmFkZChvYmopO1xuICB9KTtcblxuICBjb25zdCBzdGFnaW5nR3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgc3RhZ2luZ0dyb3VwLm5hbWUgPSAnX1NoYWRlcldhcm11cFN0YWdpbmcnO1xuICBmb3IgKGNvbnN0IG9iaiBvZiBkZWZlcnJlZE9iamVjdHMpIHtcbiAgICBpZiAoIW9iai5wYXJlbnQpIHN0YWdpbmdHcm91cC5hZGQob2JqKTtcbiAgfVxuICBpZiAoc3RhZ2luZ0dyb3VwLmNoaWxkcmVuLmxlbmd0aCA+IDApIHNjZW5lLmFkZChzdGFnaW5nR3JvdXApO1xuXG4gIHRyeSB7XG4gICAgc2NlbmUudHJhdmVyc2UoKG9iaikgPT4ge1xuICAgICAgaWYgKG9iaiBpbnN0YW5jZW9mIFRIUkVFLkxpZ2h0KSB7XG4gICAgICAgIGlmIChvYmoudmlzaWJsZSAmJiAhbGl2ZVZpc2libGVMaWdodHMuaGFzKG9iaikpIHtcbiAgICAgICAgICBzYXZlZFN0YXRlLnB1c2goe1xuICAgICAgICAgICAgb2JqLFxuICAgICAgICAgICAgdmlzaWJsZTogb2JqLnZpc2libGUsXG4gICAgICAgICAgICBmcnVzdHVtQ3VsbGVkOiBvYmouZnJ1c3R1bUN1bGxlZCxcbiAgICAgICAgICB9KTtcbiAgICAgICAgICBvYmoudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGlmIChvYmogaW5zdGFuY2VvZiBUSFJFRS5DYW1lcmEpIHJldHVybjtcbiAgICAgIGlmICghb2JqLnZpc2libGUgfHwgb2JqLmZydXN0dW1DdWxsZWQpIHtcbiAgICAgICAgc2F2ZWRTdGF0ZS5wdXNoKHtcbiAgICAgICAgICBvYmosXG4gICAgICAgICAgdmlzaWJsZTogb2JqLnZpc2libGUsXG4gICAgICAgICAgZnJ1c3R1bUN1bGxlZDogb2JqLmZydXN0dW1DdWxsZWQsXG4gICAgICAgIH0pO1xuICAgICAgICBvYmoudmlzaWJsZSA9IHRydWU7XG4gICAgICAgIG9iai5mcnVzdHVtQ3VsbGVkID0gZmFsc2U7XG4gICAgICB9XG4gICAgfSk7XG5cbiAgICBmb3IgKGNvbnN0IHRleCBvZiB0ZXh0dXJlcykge1xuICAgICAgcmVuZGVyZXIuaW5pdFRleHR1cmUodGV4KTtcbiAgICB9XG5cbiAgICBhd2FpdCByZW5kZXJlci5jb21waWxlQXN5bmMoc2NlbmUsIGNhbWVyYSk7XG4gICAgcmVuZGVyZXIucmVuZGVyKHNjZW5lLCBjYW1lcmEpO1xuXG4gICAgYXdhaXQgbmV3IFByb21pc2U8dm9pZD4oKHJlc29sdmUpID0+IHJlcXVlc3RBbmltYXRpb25GcmFtZSgoKSA9PiByZXNvbHZlKCkpKTtcbiAgfSBmaW5hbGx5IHtcbiAgICBmb3IgKGNvbnN0IGVudHJ5IG9mIHNhdmVkU3RhdGUpIHtcbiAgICAgIGVudHJ5Lm9iai52aXNpYmxlID0gZW50cnkudmlzaWJsZTtcbiAgICAgIGVudHJ5Lm9iai5mcnVzdHVtQ3VsbGVkID0gZW50cnkuZnJ1c3R1bUN1bGxlZDtcbiAgICB9XG4gICAgaWYgKHN0YWdpbmdHcm91cC5wYXJlbnQpIHtcbiAgICAgIGZvciAoY29uc3QgY2hpbGQgb2YgWy4uLnN0YWdpbmdHcm91cC5jaGlsZHJlbl0pIHN0YWdpbmdHcm91cC5yZW1vdmUoY2hpbGQpO1xuICAgICAgc2NlbmUucmVtb3ZlKHN0YWdpbmdHcm91cCk7XG4gICAgfVxuICB9XG59XG4iXSwKICAibWFwcGluZ3MiOiAiO0FBQUEsWUFBWUEsWUFBVztBQUN2QixPQUFPLFlBQVk7OztBQzJEbkIsSUFBTSwwQkFBMEI7QUFHaEMsSUFBTSxtQkFBbUIsb0JBQUksUUFBMkI7QUFFeEQsU0FBUyxnQkFBOEM7QUFDckQsU0FBUSxXQUErQztBQUN6RDtBQUVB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Q0gsZUFBTyxNQUFPLE9BQU8sT0FBTyxPQUFPLFFBQVEsTUFBTyxPQUFPLE1BQU07QUFDL0Q7QUFBQSxNQUNGLEtBQUs7QUFDSCxlQUFPLE9BQU8sT0FBTyxNQUFPLE9BQU8sUUFBUSxPQUFPLE9BQU8sTUFBTTtBQUMvRDtBQUFBLE1BQ0YsS0FBSztBQUNILGVBQU8sT0FBTyxPQUFPLE9BQU8sT0FBTyxPQUFPLE9BQU8sUUFBUSxPQUFPLE9BQU8sTUFBTTtBQUM3RTtBQUFBLE1BQ0YsS0FBSztBQUNILGVBQU8sTUFBTyxPQUFPLE9BQU8sT0FBTyxPQUFPLE9BQU8sUUFBUSxPQUFPLE9BQU8sTUFBTTtBQUM3RTtBQUFBLE1BQ0YsS0FBSztBQUNILGVBQU8sT0FBTyxPQUFPLE1BQU8sT0FBTyxRQUFRLE9BQU8sT0FBTyxNQUFNO0FBQy9EO0FBQUEsTUFDRixLQUFLO0FBQ0gsZUFBTyxPQUFPLE9BQU8sT0FBTyxPQUFPLFFBQVEsT0FBTyxPQUFPLE1BQU07QUFDL0Q7QUFBQSxNQUNGLEtBQUs7QUFDSCxlQUFPLE9BQU8sT0FBTyxNQUFPLE9BQU8sT0FBTyxPQUFPLFFBQVEsTUFBTyxPQUFPLE1BQU07QUFDN0U7QUFBQSxNQUNGLEtBQUs7QUFDSCxlQUFPLE9BQU8sT0FBTyxPQUFPLE9BQU8sUUFBUSxPQUFPLE9BQU8sTUFBTTtBQUMvRDtBQUFBLE1BQ0YsS0FBSztBQUNILGVBQU8sT0FBTyxPQUFPLE9BQU8sT0FBTyxRQUFRLE9BQU8sT0FBTyxNQUFNO0FBQy9EO0FBQUEsTUFDRixLQUFLLFdBQVc7QUFDZCxlQUFPLE9BQU8sT0FBTyxPQUFPLE9BQU8sU0FBUyxPQUFPLE9BQU8sT0FBTyxPQUFPLE1BQU07QUFDOUUsZUFBTyxPQUFPLE9BQU8sT0FBTyxPQUFPLFNBQVMsT0FBTyxPQUFPLE9BQU8sT0FBTyxNQUFNO0FBQzlFLGVBQU8sT0FBTyxPQUFPLE9BQU8sT0FBTyxPQUFPLE9BQU8sUUFBUSxPQUFPLE9BQU8sTUFBTTtBQUM3RSxjQUFNLFdBQVcsS0FBSztBQUFBLFVBQ3BCLE1BQU0sU0FBUyxPQUFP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O0FBQ3BELGFBQVM7QUFBQSxFQUNYLENBQUM7QUFHRCxRQUFNLGNBQWM7QUFBQSxJQUNsQjtBQUFBLElBQ0E7QUFBQSxJQUNBO0FBQUEsSUFDQSxVQUFVLE9BQU87QUFBQSxFQUNuQixDQUFDO0FBRUQsS0FBRyxTQUFTLFNBQVM7QUFDckIsS0FBRyxVQUFVLE9BQU87QUFDcEIsZUFBYTtBQUdiLFFBQU0sUUFBUSxJQUFVLGFBQU07QUFDOUIsV0FBUyxRQUFRLEtBQW1CO0FBQ2xDLDBCQUFzQixPQUFPO0FBQzdCLFVBQU0sT0FBTyxHQUFHO0FBQ2hCLFVBQU0sS0FBSyxLQUFLLElBQUksTUFBTSxTQUFTLEdBQUcsSUFBSTtBQUUxQyxRQUFJLENBQUMsUUFBUTtBQUNYLHFCQUFlO0FBQ2YsVUFBSSxVQUFVO0FBQ2QsYUFBTyxlQUFlLFVBQVU7QUFDOUIsdUJBQWUsVUFBVSxJQUFJO0FBQzdCLHVCQUFlO0FBQ2Ysa0JBQVU7QUFBQSxNQUNaO0FBQ0EsVUFBSSxTQUFTO0FBQ1gsaUJBQVMsRUFBRTtBQUFBLE1BQ2I7QUFBQSxJQUNGO0FBRUEsYUFBUyxPQUFPLE9BQU8sTUFBTTtBQUFBLEVBQy9CO0FBQ0Esd0JBQXNCLE9BQU87QUFDL0I7QUFFQSxLQUFLLEVBQUUsTUFBTSxDQUFDLFFBQVE7QUFDcEIsVUFBUSxNQUFNLDhCQUE4QixHQUFHO0FBQ2pELENBQUM7IiwKICAibmFtZXMiOiBbIlRIUkVFIiwgIlRIUkVFIiwgIlRIUkVFIiwgIkxBTkVfWCIsICJUSFJFRSIsICJUSFJFRSIsICJzaGFrZVgiLCAic2hha2VZIiwgInRhcmdldENhbVgiLCAidGFyZ2V0Q2FtWSIsICJ0YXJnZXRDYW1aIiwgInRhcmdldEZvdiJdCn0K
