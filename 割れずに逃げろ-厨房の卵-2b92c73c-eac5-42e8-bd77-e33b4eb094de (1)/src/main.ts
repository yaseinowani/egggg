import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { createAudio } from '@pillowfort/web-kit/audio';
import { loadState, saveState } from '@pillowfort/web-kit/platform';
import { loadAllAssets } from './assets.js';
import { KitchenWorld, COUNTER_HALF_WIDTH } from './kitchenWorld.js';
import { ChefHandController } from './chefHand.js';
import { EggEffects } from './eggEffects.js';
import { GameUI } from './ui.js';
import { warmupShaders } from './shaderWarmup.js';
import {
  loadRankingData,
  recordRankingScore,
  sanitizePlayerName,
  savePlayerName,
  updateRankingEntryName,
} from './ranking.js';
import type { DeathCause, GameHandle, GameScreen, GameState, RankingEntry } from './types.js';

const FIXED_DT = 1 / 60;
const EGG_RADIUS = 0.31;
const DASH_DURATION = 0.30;
const DASH_IFRAME_DURATION = 0.40;
const DASH_COOLDOWN = 1.65;

async function main(): Promise<void> {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;

  // Renderer setup (cap DPR at 1.25 desktop / 1.0 mobile for crisp, consistently smooth 60fps)
  const isCoarsePointer = window.matchMedia('(pointer: coarse)').matches;
  const MAX_DPR = isCoarsePointer ? 1.0 : 1.25;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_DPR));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  // Scene & atmospheric kitchen fog
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x16110e);
  scene.fog = new THREE.FogExp2(0x1b1410, 0.013);

  // Camera (far=55 tightly bounds the opaque kitchen back wall at ~40m for better frustum culling & depth precision)
  const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.1, 55);
  camera.position.set(0, 2.35, 4.45);
  camera.lookAt(0, 0.65, -8);

  // Lighting: single shadow-casting key DirectionalLight + HemisphereLight fill (cool bounce handled by hemi + envMap)
  const hemiLight = new THREE.HemisphereLight(0xffdfb8, 0x4b5f75, 1.72);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xffd79e, 2.85);
  keyLight.position.set(3.5, 9.5, 4.5);
  keyLight.castShadow = true;
  // Tight frustum over the playable counter gives crisp shadows at 512x512 (4x fewer shadow pixels)
  keyLight.shadow.mapSize.set(512, 512);
  keyLight.shadow.camera.near = 2;
  keyLight.shadow.camera.far = 24;
  keyLight.shadow.camera.left = -4.8;
  keyLight.shadow.camera.right = 4.8;
  keyLight.shadow.camera.top = 9.5;
  keyLight.shadow.camera.bottom = -5.5;
  keyLight.shadow.bias = -0.0006;
  scene.add(keyLight);
  scene.add(keyLight.target);

  // Audio & storage
  const audio = createAudio({ bgmVolume: 0.42, sfxVolume: 0.72, muteStorageKey: 'egg_escape_muted' });
  const audioLoadPromise = audio.load({
    bgm: 'assets/audio/bgm_chase.mp3',
    jump: 'assets/audio/sfx_jump.wav',
    land: 'assets/audio/sfx_land.wav',
    dash: 'assets/audio/sfx_dash.wav',
    warning: 'assets/audio/sfx_warning.wav',
    slam: 'assets/audio/sfx_slam.wav',
    crack: 'assets/audio/sfx_crack.wav',
    nearMiss: 'assets/audio/sfx_near_miss.wav',
    justDodge: 'assets/audio/sfx_just_dodge.wav',
    knife: 'assets/audio/sfx_knife.wav',
    steam: 'assets/audio/sfx_steam.wav',
    fireBurst: 'assets/audio/sfx_fire_burst.wav',
    panClatter: 'assets/audio/sfx_pan_clatter.wav',
    click: 'assets/audio/sfx_click.wav',
  });

  // Load high score, ranking/nickname, Rapier WASM, and 3D assets in parallel
  const [savedBest, rankingData, , assets] = await Promise.all([
    loadState<number>('high_score', 0),
    loadRankingData(),
    RAPIER.init(),
    loadAllAssets(renderer),
  ]);
  await audioLoadPromise;

  scene.environment = assets.envTexture;

  // Rapier physics world
  const rapierWorld = new RAPIER.World({ x: 0, y: -26.0, z: 0 });

  // Kitchen world, Chef Hand, Effects
  const kitchen = new KitchenWorld(scene, rapierWorld, RAPIER, assets);
  const chefHand = new ChefHandController(scene, assets.chefHandModel);
  const effects = new EggEffects(scene);

  // Player Egg visual pivot + center-anchored rolling group + Rapier dynamic rigid body
  const eggPivot = new THREE.Group();
  const eggSpinGroup = new THREE.Group();
  const eggMesh = assets.eggModel.clone();
  const eggBounds = new THREE.Box3().setFromObject(eggMesh);
  const eggCenterY = (eggBounds.min.y + eggBounds.max.y) * 0.5;
  const eggHalfMajor = Math.max(EGG_RADIUS, (eggBounds.max.y - eggBounds.min.y) * 0.5);
  const eggHalfMinor = EGG_RADIUS;
  eggMesh.position.y = -eggCenterY; // rotate cleanly around the egg's true geometric center
  eggSpinGroup.add(eggMesh);
  eggPivot.add(eggSpinGroup);
  scene.add(eggPivot);

  const eggBodyDesc = RAPIER.RigidBodyDesc.dynamic()
    .setTranslation(0, EGG_RADIUS + 0.05, 0)
    .setLinearDamping(1.2)
    .lockRotations();
  const eggBody = rapierWorld.createRigidBody(eggBodyDesc);
  rapierWorld.createCollider(
    RAPIER.ColliderDesc.ball(EGG_RADIUS).setFriction(0.25).setRestitution(0.1),
    eggBody,
  );

  // State variables
  let screen: GameScreen = 'title';
  let paused = false;
  let ranking: RankingEntry[] = rankingData.ranking;
  let playerName = rankingData.playerName;
  let lastRecordedEntryId: string | null = null;
  let lastRankIndex = -1;
  let highScore = Math.max(
    Number.isFinite(savedBest) ? savedBest : 0,
    ranking.length > 0 ? ranking[0].score : 0,
  );
  let score = 0;
  let distanceMeters = 0;
  let dodgeBonus = 0;
  let combo = 0;
  let maxCombo = 0;
  let comboTimer = 0;
  let dangerIntensity = 0;
  let deathCause: DeathCause = null;
  let elapsed = 0;
  let totalTime = 0;
  let accumulator = 0;

  // Egg movement, genuine 3D rolling, & camera feel state
  let grounded = true;
  let wasGrounded = true;
  let coyoteTimer = 0;
  let jumpBufferTimer = 0;
  let dashTimer = 0;
  let invincibleTimer = 0;
  let dashCooldownTimer = 0;
  let dashDirX = 0;
  let dashDirZ = -1;
  const eggRollQuat = new THREE.Quaternion();
  const rollAxis = new THREE.Vector3();
  const rollDeltaQuat = new THREE.Quaternion();
  const eggLocalUp = new THREE.Vector3();
  const eggTargetScale = new THREE.Vector3(1, 1, 1);
  const titleEuler = new THREE.Euler();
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

  /** Exact distance from egg center to its lowest tangent plane for any 3D roll orientation. */
  function computeEggSupportHeight(q: THREE.Quaternion): number {
    eggLocalUp.set(0, 1, 0).applyQuaternion(q);
    const uy2 = eggLocalUp.y * eggLocalUp.y;
    return Math.sqrt(eggHalfMajor * eggHalfMajor * uy2 + eggHalfMinor * eggHalfMinor * (1 - uy2));
  }

  /** Gently scales forward speed up to ~2000m, then ramps up normally after 2000m. */
  function computeBaseForwardSpeed(): number {
    const distFactor = Math.min(1, distanceMeters / 2000);
    const post2000Factor = Math.min(1, Math.max(0, distanceMeters - 2000) / 1500);
    const timeBoost = Math.min(2.2, elapsed * 0.025);
    return 5.8 + distFactor * 2.2 + timeBoost * (0.55 + 0.45 * distFactor) + post2000Factor * 1.6;
  }

  // Input state (keyboard + native mobile touch/swipe + hardware gamepad)
  const keys = new Set<string>();
  let activeTouchId: number | null = null;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  let touchMoved = false;
  let touchVerticalHandled = false;
  let touchSteerX = 0;
  let lastTapTime = 0;
  let lastTapX = 0;
  let lastTapY = 0;

  function clearTouchInput(): void {
    activeTouchId = null;
    touchSteerX = 0;
    touchMoved = false;
    touchVerticalHandled = false;
  }

  function triggerJumpInput(): void {
    if (screen !== 'playing' || pendingGameOver) return;
    jumpBufferTimer = 0.16;
  }

  function triggerDashInput(): void {
    if (screen !== 'playing' || pendingGameOver) return;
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
    fovKick = Math.max(fovKick, 8.0);

    // Instant snappy burst impulse so dash immediately feels responsive
    const baseForwardSpeed = computeBaseForwardSpeed();
    const dashSpeed = baseForwardSpeed + 14.5;
    const curVel = eggBody.linvel();
    eggBody.setLinvel(
      {
        x: dashDirX * dashSpeed,
        y: Math.max(curVel.y, 0.8),
        z: dashDirZ * dashSpeed,
      },
      true,
    );

    const p = eggBody.translation();
    effects.spawnDashAfterimage(p.x, p.y + eggSpinGroup.position.y, p.z, eggSpinGroup.quaternion);
    effects.spawnDashPuff(p.x, p.y - EGG_RADIUS, p.z);

    chefHand.pushBack(0.95);
    audio.playSfx('dash', { volume: 0.88, jitter: 0.08 });
    navigator.vibrate?.(18);
  }

  function triggerEvadeFeedback(label: string, basePoints: number, highImpact: boolean): void {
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

    // Exhilarating brief slow-motion time dilation on close dodge!
    slowMoTimer = Math.max(slowMoTimer, highImpact ? 0.22 : 0.13);
    slowMoFactor = highImpact ? 0.34 : 0.56;

    if (highImpact) {
      audio.playSfx('justDodge', { volume: 0.9 });
      navigator.vibrate?.([14, 24, 18]);
    } else {
      audio.playSfx('nearMiss', { volume: 0.8 });
      navigator.vibrate?.(12);
    }
  }

  function isTextInputFocused(): boolean {
    const el = document.activeElement;
    if (!(el instanceof HTMLElement)) return false;
    return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
  }

  window.addEventListener('focusin', (e) => {
    const target = e.target;
    if (target instanceof HTMLElement && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
      keys.clear();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (isTextInputFocused()) return;
    if (ui.isRankingModalOpen()) {
      if (e.code === 'Escape') {
        e.preventDefault();
        ui.closeRankingModal();
      }
      return;
    }
    keys.add(e.code);
    if (e.code === 'Space' || e.code === 'ArrowUp' || e.code === 'ArrowDown') {
      e.preventDefault();
    }
    if (screen === 'playing') {
      if (e.code === 'Space') triggerJumpInput();
      if (e.code === 'ShiftLeft' || e.code === 'ShiftRight' || e.code === 'KeyE') {
        triggerDashInput();
      }
    } else if (screen === 'gameover' && (e.code === 'Space' || e.code === 'Enter')) {
      startGame();
    }
  });

  window.addEventListener('keyup', (e) => {
    keys.delete(e.code);
  });

  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    triggerDashInput();
  });

  // Intuitive smartphone touch/swipe controls:
  // - Horizontal drag / swipe left-right: smooth steering across the counter (sliding anchor for instant reversal)
  // - Swipe up or tap: jump
  // - Swipe down or double-tap (or dedicated bottom-right button): dash-dodge
  canvas.addEventListener(
    'touchstart',
    (e) => {
      audio.unlock();
      ui.enableTouchMode();
      if (screen !== 'playing' || pendingGameOver) return;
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

      // Double-tap anywhere on the canvas triggers dash-dodge
      if (now - lastTapTime < 280 && Math.hypot(touch.clientX - lastTapX, touch.clientY - lastTapY) < 72) {
        lastTapTime = 0;
        touchVerticalHandled = true;
        touchMoved = true;
        triggerDashInput();
      }
    },
    { passive: false },
  );

  canvas.addEventListener(
    'touchmove',
    (e) => {
      if (screen !== 'playing' || pendingGameOver) return;
      e.preventDefault();
      if (activeTouchId === null) return;

      let touch: Touch | null = null;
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

      // Horizontal drag steering with sliding anchor so reversing direction is instant
      if (Math.abs(dx) > 8) {
        touchMoved = true;
        touchSteerX = THREE.MathUtils.clamp(dx / dragRange, -1, 1);
        const maxAnchorOffset = dragRange * 1.15;
        if (dx > maxAnchorOffset) touchStartX = touch.clientX - maxAnchorOffset;
        else if (dx < -maxAnchorOffset) touchStartX = touch.clientX + maxAnchorOffset;
      } else {
        touchSteerX = 0;
      }

      // Vertical swipe detection (swipe up -> jump, swipe down -> dash)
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
    { passive: false },
  );

  const onTouchEndOrCancel = (e: TouchEvent) => {
    if (activeTouchId === null) return;
    let endedTouch: Touch | null = null;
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

    if (wasTap && screen === 'playing' && !pendingGameOver) {
      triggerJumpInput();
      lastTapTime = now;
      lastTapX = endedTouch.clientX;
      lastTapY = endedTouch.clientY;
    }
  };
  canvas.addEventListener('touchend', onTouchEndOrCancel, { passive: true });
  canvas.addEventListener('touchcancel', onTouchEndOrCancel, { passive: true });

  // Unlock audio on first user gesture
  const unlockOnce = () => {
    audio.unlock();
    window.removeEventListener('pointerdown', unlockOnce);
    window.removeEventListener('keydown', unlockOnce);
  };
  window.addEventListener('pointerdown', unlockOnce, { passive: true });
  window.addEventListener('keydown', unlockOnce, { passive: true });

  // UI controller
  let nameSaveTimer: number | null = null;
  const ui = new GameUI({
    onStart: () => {
      audio.unlock();
      audio.playSfx('click', { volume: 0.7 });
      if (nameSaveTimer !== null) {
        window.clearTimeout(nameSaveTimer);
        nameSaveTimer = null;
      }
      void savePlayerName(playerName);
      startGame();
    },
    onRetry: () => {
      audio.unlock();
      audio.playSfx('click', { volume: 0.7 });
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
    onNameChange: (rawName: string, commit: boolean) => {
      playerName = sanitizePlayerName(rawName);
      if (screen === 'gameover' && lastRecordedEntryId) {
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
      audio.playSfx('click', { volume: 0.65 });
      ui.renderRanking(ranking, lastRecordedEntryId);
    },
    onCloseRanking: () => {
      audio.unlock();
      audio.playSfx('click', { volume: 0.55 });
    },
  });
  ui.setMuted(audio.isMuted());
  ui.setPlayerName(playerName);
  ui.renderRanking(ranking, null);

  const moveAxes = { x: 0, z: 0 };
  const rapierVec = { x: 0, y: 0, z: 0 };

  function readMovementAxes(): { x: number; z: number } {
    let x = touchSteerX;
    let z = 0;
    if (keys.has('KeyA') || keys.has('ArrowLeft')) x -= 1;
    if (keys.has('KeyD') || keys.has('ArrowRight')) x += 1;
    if (keys.has('KeyW') || keys.has('ArrowUp')) z -= 1;
    if (keys.has('KeyS') || keys.has('ArrowDown')) z += 1;

    // Hardware gamepad support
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

    moveAxes.x = THREE.MathUtils.clamp(x, -1, 1);
    moveAxes.z = THREE.MathUtils.clamp(z, -1, 1);
    return moveAxes;
  }

  function resetRun(): void {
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

  function startGame(): void {
    resetRun();
    screen = 'playing';
    ui.setScreen('playing');
    audio.playBgm('bgm', { loop: true, volume: 0.42, fadeMs: 350 });
  }

  function handleCaught(cause: DeathCause = 'hand'): void {
    if (pendingGameOver || screen !== 'playing') return;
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

    // Layered slow-motion impact audio: sharp crack + deep slowed impact thud + cause accent
    audio.playSfx('crack', { volume: 1.0, rate: 0.88 });
    audio.playSfx('slam', { volume: 0.84, rate: 0.56 });
    if (cause === 'knife') {
      audio.playSfx('knife', { volume: 0.82, rate: 0.68 });
    } else if (cause === 'steam') {
      audio.playSfx('steam', { volume: 0.76, rate: 0.62 });
    } else if (cause === 'fire') {
      audio.playSfx('fireBurst', { volume: 0.92, rate: 0.78 });
    } else if (cause === 'pan') {
      audio.playSfx('panClatter', { volume: 0.95, rate: 0.84 });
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
      void saveState('high_score', highScore);
      ui.updateTitleBest(highScore);
    }
  }

  // Build mutable state snapshot for window.game
  const gameState: GameState = {
    screen: 'title',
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
      inCover: false,
    },
    chef: {
      state: 'stalking',
      slamStyle: 'normal',
      side: 1,
      telegraphDuration: 0.54,
      lungeDuration: 0.115,
      speedLevel: 1,
      x: 0,
      y: 2.6,
      z: 4.5,
      distanceBehind: 4.5,
      dualHandsActive: false,
      activeHands: 1,
    },
  };

  const round2 = (v: number): number => Math.round(v * 100) / 100;
  const round3 = (v: number): number => Math.round(v * 1000) / 1000;

  // Hoisted callbacks & reusable HUD payload to avoid per-frame closure/object allocations
  const chefCallbacks = {
    onWarning: (style: 'quick' | 'normal' | 'heavy' | 'feint', isDoubleSlam: boolean) => {
      const levelPitch = Math.min(0.24, Math.max(0, chefHand.speedLevel - 1) * 0.028);
      const baseRate = style === 'quick' ? 1.18 : style === 'heavy' ? 0.84 : style === 'feint' ? 1.08 : 1.0;
      audio.playSfx('warning', { volume: isDoubleSlam ? 0.82 : 0.65, rate: baseRate + levelPitch, jitter: 0.04 });
    },
    onDualHandsActivate: () => {
      ui.showToast('⚠ シェフが両手で襲ってくる！', 1, true);
      audio.playSfx('warning', { volume: 0.88, rate: 0.82 });
      cameraShake = Math.max(cameraShake, 0.24);
      navigator.vibrate?.([20, 35, 25]);
    },
    onSlam: (intensity: number, style: 'quick' | 'normal' | 'heavy' | 'feint') => {
      cameraShake = Math.max(cameraShake, 0.34 * intensity);
      const rate = style === 'quick' ? 1.16 : style === 'heavy' ? 0.82 : 1.0;
      audio.playSfx('slam', { volume: Math.min(1.0, 0.85 * intensity), rate, jitter: 0.04 });
      navigator.vibrate?.(style === 'heavy' ? 32 : 22);
    },
    onCoverBlock: () => {
      triggerEvadeFeedback('物陰で回避！', 80, true);
    },
    onJustDodge: () => {
      triggerEvadeFeedback('ジャスト回避！', 100, true);
    },
    onNearMiss: () => {
      triggerEvadeFeedback('ギリギリ回避！', 50, false);
    },
    onCatch: () => {
      handleCaught('hand');
    },
  };

  const hazardCallbacks = {
    onKnifeLaunch: () => {
      audio.playSfx('knife', { volume: 0.72, jitter: 0.08 });
    },
    onKnifeHit: () => {
      handleCaught('knife');
    },
    onKnifeDodge: (justDodge: boolean) => {
      triggerEvadeFeedback(justDodge ? '刃をすり抜け！' : '刃を紙一重！', justDodge ? 90 : 70, justDodge);
    },
    onSteamErupt: () => {
      audio.playSfx('steam', { volume: 0.58, jitter: 0.08 });
    },
    onSteamHit: () => {
      handleCaught('steam');
    },
    onSteamDodge: (justDodge: boolean) => {
      triggerEvadeFeedback(justDodge ? '蒸気突破！' : '蒸気スレスレ！', justDodge ? 80 : 60, justDodge);
    },
    onFireErupt: () => {
      audio.playSfx('fireBurst', { volume: 0.72, jitter: 0.08 });
    },
    onFireHit: () => {
      handleCaught('fire');
    },
    onFireDodge: (justDodge: boolean) => {
      triggerEvadeFeedback(justDodge ? '炎を突破！' : '炎スレスレ！', justDodge ? 90 : 65, justDodge);
    },
    onPanWarn: () => {
      audio.playSfx('panClatter', { volume: 0.42, rate: 1.28, jitter: 0.06 });
    },
    onPanBounce: () => {
      audio.playSfx('panClatter', { volume: 0.78, rate: 0.96, jitter: 0.08 });
      cameraShake = Math.max(cameraShake, 0.16);
    },
    onPanHit: () => {
      handleCaught('pan');
    },
    onPanDodge: (justDodge: boolean) => {
      triggerEvadeFeedback(justDodge ? 'フライパン回避！' : 'フライパン紙一重！', justDodge ? 95 : 75, justDodge);
    },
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
    warningText: null as string | null,
    dangerIntensity: 0,
    time: 0,
  };
  let latestWarningText: string | null = null;

  function syncSnapshot(): void {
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
    gameState.lives = screen === 'gameover' || pendingGameOver ? 0 : 1;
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

  function stepSimulation(dt: number, allowSlowMo = true): void {
    let simDt = dt;
    if (allowSlowMo && screen === 'playing' && !pendingGameOver && slowMoTimer > 0) {
      slowMoTimer = Math.max(0, slowMoTimer - dt);
      simDt = dt * slowMoFactor;
      if (slowMoTimer <= 0) {
        slowMoFactor = 1;
      }
    }

    totalTime += simDt;

    if (screen === 'title') {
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
        EGG_RADIUS + bounce + eggSpinGroup.position.y,
      );
      effects.update(simDt, totalTime, 0);

      camera.position.set(Math.sin(totalTime * 0.45) * 0.45, 2.45, 4.75);
      camera.lookAt(0, 0.82, -8);
      keyLight.position.set(3.5, 9.5, 4.5);
      keyLight.target.position.set(0, 0, -4);
      syncSnapshot();
      return;
    }

    if (screen === 'gameover') {
      effects.update(simDt, totalTime, crackPos.z);
      kitchen.update(crackPos.x, crackPos.z, totalTime, chefHand.speedLevel);
      ui.updateGameOverReveal(dt);

      // Gentle cinematic camera settle framing the scattered shells & yolk splat
      const driftX = Math.sin(totalTime * 0.65) * 0.18;
      camera.position.x = THREE.MathUtils.lerp(camera.position.x, crackPos.x * 0.78 + crackTiltDir * 0.55 + driftX, Math.min(1, dt * 3));
      camera.position.y = THREE.MathUtils.lerp(camera.position.y, 2.25, Math.min(1, dt * 3));
      camera.position.z = THREE.MathUtils.lerp(camera.position.z, crackPos.z + 3.65, Math.min(1, dt * 3));
      camera.lookAt(crackPos.x, 0.22, crackPos.z - 0.15);
      camera.rotateZ(crackTiltDir * 0.035);

      syncSnapshot();
      return;
    }

    // Playing state
    if (pendingGameOver) {
      crackElapsed += dt;
      crackDelayTimer -= dt;

      // True dramatic slow-motion curve:
      // 0.00..0.12s: Impact hit-stop freeze (0.025x)
      // 0.12..1.48s: Deep bullet-time slow motion (0.15x -> 0.24x) as shell halves, shards, & yolk drift apart
      // 1.48..2.22s: Smooth cinematic ease-out (0.24x -> 0.78x) to settle before Game Over
      let vfxScale = 1.0;
      if (allowSlowMo) {
        if (crackElapsed < 0.12) {
          vfxScale = 0.025;
        } else if (crackElapsed < 1.48) {
          const k = (crackElapsed - 0.12) / 1.36;
          vfxScale = THREE.MathUtils.lerp(0.15, 0.24, k);
        } else {
          const k = Math.min(1, (crackElapsed - 1.48) / 0.74);
          vfxScale = THREE.MathUtils.lerp(0.24, 0.78, k * k);
        }
      }

      const slowDt = dt * vfxScale;
      effects.update(slowDt, totalTime, crackPos.z);
      kitchen.update(crackPos.x, crackPos.z, totalTime, chefHand.speedLevel);
      ui.updateCrackFx(dt);

      // Sharp initial impact shake decaying fast during hit-stop, then silky slow-motion orbital close-up
      cameraShake = Math.max(0, cameraShake - dt * 2.8);
      fovKick = Math.max(0, fovKick - dt * 16);
      const shakeX = (Math.random() - 0.5) * cameraShake;
      const shakeY = (Math.random() - 0.5) * cameraShake;

      const orbitProgress = Math.min(1, crackElapsed / 2.1);
      const orbitEase = 1 - Math.pow(1 - orbitProgress, 2);
      const orbitAngle = crackTiltDir * (0.16 + orbitEase * 0.42);
      const camDist = THREE.MathUtils.lerp(3.25, 2.72, orbitEase);
      const targetCamX = crackPos.x + Math.sin(orbitAngle) * camDist;
      const targetCamY = THREE.MathUtils.lerp(2.05, 1.72, orbitEase);
      const targetCamZ = crackPos.z + Math.cos(orbitAngle) * camDist;
      const camLerp = Math.min(1, dt * 4.4);

      camera.position.x = THREE.MathUtils.lerp(camera.position.x, targetCamX, camLerp) + shakeX;
      camera.position.y = THREE.MathUtils.lerp(camera.position.y, targetCamY, camLerp) + shakeY;
      camera.position.z = THREE.MathUtils.lerp(camera.position.z, targetCamZ, camLerp);
      camera.lookAt(crackPos.x, 0.34, crackPos.z - 0.08);

      const tiltRamp = Math.min(1, crackElapsed / 0.14);
      const tiltEase = Math.max(0.32, 1 - Math.max(0, crackElapsed - 1.35) * 0.65);
      camera.rotateZ(crackTiltDir * 0.085 * tiltRamp * tiltEase);

      const targetFov = 43 + fovKick;
      if (Math.abs(camera.fov - targetFov) > 0.05) {
        camera.fov = THREE.MathUtils.lerp(camera.fov, targetFov, Math.min(1, dt * 8.0));
        camera.updateProjectionMatrix();
      }

      if (crackDelayTimer <= 0) {
        pendingGameOver = false;
        screen = 'gameover';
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
          lastRankIndex,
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

    // Ground check (counter surface at y=0, or standing on cutting board at y=0.26)
    grounded = pos.y <= EGG_RADIUS + 0.06 || (Math.abs(vel.y) < 0.25 && pos.y < 0.72);
    if (grounded) {
      coyoteTimer = 0.15;
      if (!wasGrounded && vel.y <= 0.1) {
        audio.playSfx('land', { volume: 0.48, jitter: 0.1 });
      }
    } else {
      coyoteTimer = Math.max(0, coyoteTimer - simDt);
    }
    wasGrounded = grounded;

    // Speed scales gently up to ~2000m, then ramps up normally after 2000m
    const baseForwardSpeed = computeBaseForwardSpeed();
    const lateralSpeed = 8.6;
    const move = readMovementAxes();

    let targetVx = move.x * lateralSpeed;
    let targetVz = -(baseForwardSpeed - move.z * 2.8);

    const isDashing = dashTimer > 0;
    const isInvincible = invincibleTimer > 0;

    if (dashTimer > 0) {
      dashTimer = Math.max(0, dashTimer - simDt);
      // Smoothly tapered high-speed dash burst for exhilarating distance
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
          eggSpinGroup.quaternion,
        );
      }
    }

    // Apply responsive velocity with crisp acceleration (extra snappy during dash & turns)
    const accel = isDashing ? 28 : grounded ? 20 : 12.5;
    const nextVx = THREE.MathUtils.lerp(vel.x, targetVx, Math.min(1, simDt * accel));
    const nextVz = THREE.MathUtils.lerp(vel.z, targetVz, Math.min(1, simDt * accel));
    let nextVy = vel.y;

    // Jump execution
    if (jumpBufferTimer > 0 && coyoteTimer > 0) {
      nextVy = 10.4;
      jumpBufferTimer = 0;
      coyoteTimer = 0;
      grounded = false;
      audio.playSfx('jump', { volume: 0.72, jitter: 0.1 });
      navigator.vibrate?.(10);
    }

    rapierVec.x = nextVx;
    rapierVec.y = nextVy;
    rapierVec.z = nextVz;
    eggBody.setLinvel(rapierVec, true);

    // Step Rapier fixed physics
    rapierWorld.step();

    // Clamp egg safely onto the wooden counter width
    const newPos = eggBody.translation();
    const clampedX = THREE.MathUtils.clamp(newPos.x, -(COUNTER_HALF_WIDTH - 0.36), COUNTER_HALF_WIDTH - 0.36);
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

    // Distance & score progression
    const newDist = Math.max(distanceMeters, -p.z);
    distanceMeters = newDist;
    score = distanceMeters * 10 + dodgeBonus;

    // Check if egg is sheltered inside a PotArch cover tunnel
    const coverZone = kitchen.getCoverZoneAt(p.x, p.y, p.z);
    inCover = coverZone !== null;

    // Update Chef Hand AI (uses hoisted callbacks — zero per-frame closure allocations)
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
      chefCallbacks,
    );

    // Update kitchen hazards (rolling chef knives, hot steam vents, stove fire bursts, falling frying pans)
    const hazardStatus = kitchen.updateHazards(
      simDt,
      totalTime,
      p.x,
      p.y,
      p.z,
      isInvincible,
      !pendingGameOver,
      hazardCallbacks,
    );

    // Smooth combined proximity tension (0..1)
    const rawDanger = Math.max(chefHand.dangerLevel, hazardStatus.hazardDanger);
    dangerIntensity = THREE.MathUtils.lerp(dangerIntensity, rawDanger, Math.min(1, dt * 8));

    // Update egg visual transform: genuine continuous 3D rolling + ovoid ground contact + dash squash/stretch!
    const trembleAmp = dangerIntensity > 0.45 && !isInvincible ? (dangerIntensity - 0.45) * 0.055 : 0;
    const jitterX = trembleAmp > 0 ? (Math.random() - 0.5) * trembleAmp : 0;
    const jitterZ = trembleAmp > 0 ? (Math.random() - 0.5) * trembleAmp : 0;
    eggPivot.position.set(p.x + jitterX, p.y, p.z + jitterZ);

    const horizSpeed = Math.hypot(v.x, v.z);
    wobbleTime += simDt * (horizSpeed * 1.4 + 2);
    if (horizSpeed > 0.05) {
      // World-space rolling axis perpendicular to travel: up (0,1,0) × vel (vx,0,vz) = (vz, 0, -vx)
      rollAxis.set(v.z / horizSpeed, 0, -v.x / horizSpeed);
      const currentSupportH = computeEggSupportHeight(eggRollQuat);
      const rollFactor = isDashing ? 1.42 : grounded ? 1.12 : 0.75;
      const dTheta = (horizSpeed * simDt / currentSupportH) * rollFactor;
      rollDeltaQuat.setFromAxisAngle(rollAxis, dTheta);
      eggRollQuat.premultiply(rollDeltaQuat);

      // Subtle ovoid precession wobble so the rolling feels unmistakably egg-shaped
      const wobbleYaw = (Math.sin(wobbleTime * 1.35) * 0.45 + v.x * 0.06) * simDt;
      rollAxis.set(0, 1, 0);
      rollDeltaQuat.setFromAxisAngle(rollAxis, wobbleYaw);
      eggRollQuat.premultiply(rollDeltaQuat);
      eggRollQuat.normalize();
    }

    eggSpinGroup.quaternion.copy(eggRollQuat);
    const supportH = computeEggSupportHeight(eggRollQuat);
    eggSpinGroup.position.y = supportH - EGG_RADIUS;

    const stretchY = isDashing ? 0.84 : !grounded ? 1.12 : 1.0;
    const stretchXZ = 1 / Math.sqrt(stretchY);
    eggTargetScale.set(stretchXZ, stretchY, stretchXZ);
    eggPivot.scale.lerp(eggTargetScale, Math.min(1, dt * 18));

    // Endless world & VFX updates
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
      p.y + eggSpinGroup.position.y,
    );
    effects.update(simDt, totalTime, p.z);

    // Responsive closer/lower third-person chase camera + gentle turn banking + dash FOV kick
    cameraShake = Math.max(0, cameraShake - dt * 1.65);
    fovKick = Math.max(0, fovKick - dt * 18);
    const shakeX = (Math.random() - 0.5) * cameraShake;
    const shakeY = (Math.random() - 0.5) * cameraShake;

    // On narrow portrait phones, pull camera back slightly so all 3 counter lanes remain clearly visible
    const portraitZBoost = camera.aspect < 0.85 ? (0.85 - camera.aspect) * 2.4 : 0;
    const targetCamX = p.x * 0.78;
    const targetCamY = 2.35 + (p.y - EGG_RADIUS) * 0.42 + portraitZBoost * 0.35;
    const targetCamZ = p.z + 4.45 + portraitZBoost + (isDashing ? 0.35 : 0);

    camera.position.x = THREE.MathUtils.lerp(camera.position.x, targetCamX, Math.min(1, dt * 9.5)) + shakeX;
    camera.position.y = THREE.MathUtils.lerp(camera.position.y, targetCamY, Math.min(1, dt * 7.5)) + shakeY;
    camera.position.z = THREE.MathUtils.lerp(camera.position.z, targetCamZ, Math.min(1, dt * 12.0));

    camLookX = THREE.MathUtils.lerp(camLookX, p.x * 0.72, Math.min(1, dt * 10.5));
    const lookY = 0.62 + (p.y - EGG_RADIUS) * 0.28;
    camera.lookAt(camLookX, lookY, p.z - 8.5);

    camRoll = THREE.MathUtils.lerp(camRoll, -v.x * 0.0055, Math.min(1, dt * 7.5));
    camera.rotateZ(camRoll);

    const aspectBoost = camera.aspect < 1.25 ? (1.25 - camera.aspect) * 14 : 0;
    const targetFov = (isDashing ? 66 : 58 + Math.min(4.5, elapsed * 0.045)) + aspectBoost + fovKick;
    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov = THREE.MathUtils.lerp(camera.fov, targetFov, Math.min(1, dt * 11));
      camera.updateProjectionMatrix();
    }

    // Keep shadow frustum centered on the player
    keyLight.position.set(p.x + 3.5, 9.5, p.z + 4.5);
    keyLight.target.position.set(p.x, 0, p.z - 4);
    keyLight.target.updateMatrixWorld();

    // Record warning text for once-per-frame HUD flush
    latestWarningText =
      chefHand.isDoubleSlamTelegraph
        ? '⚠ 両手の挟み撃ちが来る！'
        : chefHand.state === 'telegraph'
          ? '⚠ シェフの手が迫る！'
          : hazardStatus.knifeApproaching
            ? '⚠ 包丁が転がってくる！'
            : hazardStatus.panApproaching
              ? '⚠ フライパンが転がり落ちる！'
              : hazardStatus.fireApproaching
                ? '⚠ コンロの炎が噴き出す！'
                : null;

    syncSnapshot();
  }

  function flushHud(dt: number): void {
    if (screen !== 'playing' || pendingGameOver) return;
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

  // Expose deterministic window.game handle
  const handle: GameHandle = {
    state: gameState,
    sim(seconds: number) {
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
    triggerCatch(cause?: DeathCause) {
      handleCaught(cause ?? 'hand');
    },
    debugSetProgress(targetDist: number, targetScore?: number) {
      distanceMeters = Math.max(0, targetDist);
      if (targetScore !== undefined) {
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
        pixelRatio: renderer.getPixelRatio(),
      };
    },
    getDensityStats() {
      return kitchen.getDensityStats();
    },
  };
  window.game = handle;

  // Responsive resize & context loss handling
  const onResize = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (w <= 0 || h <= 0) return;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_DPR));
    renderer.setSize(w, h, false);
  };
  window.addEventListener('resize', onResize);

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    paused = true;
  });
  canvas.addEventListener('webglcontextrestored', () => {
    paused = false;
  });

  // Warm up WebGL2 shaders behind the loading gate so frame 1 is hitch-free
  await warmupShaders({
    renderer,
    scene,
    camera,
    textures: assets.allTextures,
  });

  ui.setReady(highScore);
  ui.setScreen('title');
  syncSnapshot();

  // Main render loop with THREE.Timer
  const timer = new THREE.Timer();
  function animate(now: number): void {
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
  console.error('Failed to initialize game:', err);
});
