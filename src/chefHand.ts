import * as THREE from 'three';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import type { CoverZone, SlamStyle } from './types.js';

export type HandState = 'stalking' | 'telegraph' | 'lunging' | 'recovering';
export type HandSide = 1 | -1;

export const DUAL_HANDS_SCORE_THRESHOLD = 5000;
const LANE_X = [-1.62, 0.0, 1.62] as const;

export interface HandUpdateCallbacks {
  onWarning: (style: SlamStyle, isDoubleSlam: boolean) => void;
  onSlam: (intensity: number, style: SlamStyle) => void;
  onCoverBlock: () => void;
  onNearMiss: () => void;
  onJustDodge: () => void;
  onCatch: () => void;
  onDualHandsActivate?: () => void;
}

function randRange(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

interface FingerRigEntry {
  prox: THREE.Object3D;
  proxRest: THREE.Quaternion;
  mid: THREE.Object3D | null;
  midRest: THREE.Quaternion;
  splaySign: number;
  phase: number;
}

class SingleChefHand {
  public readonly root = new THREE.Group();
  public readonly warningGroup = new THREE.Group();

  public active = true;
  public state: HandState = 'stalking';
  public slamStyle: SlamStyle = 'normal';
  public side: HandSide;
  public lockSide = false;
  public lockedTarget = false;
  public currentTelegraphDuration = 0.54;
  public currentLungeDuration = 0.115;
  public distanceBehind = 1.15;
  public dangerLevel = 0;
  public lungeCooldown = 2.1;

  private readonly handMesh: THREE.Group;
  private readonly wristPivot: { bone: THREE.Object3D; restQuat: THREE.Quaternion } | null;
  private readonly fingerRig: FingerRigEntry[] = [];
  private readonly thumbProx: { bone: THREE.Object3D; restQuat: THREE.Quaternion } | null;
  private readonly thumbDistal: { bone: THREE.Object3D; restQuat: THREE.Quaternion } | null;
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly warningRing: THREE.Mesh;
  private readonly shadowDisc: THREE.Mesh;
  private readonly ringMat: THREE.MeshBasicMaterial;
  private readonly shadowMat: THREE.MeshBasicMaterial;

  private stateTimer = 0;
  private nextSide: HandSide;
  private sameSideStreak = 0;
  private currentRecoveryDuration = 0.50;
  private currentWindupHeight = 3.45;
  private currentSlamPower = 1.0;
  private currentTrackCutoff = 0.32;
  private currentRingPulseFreq = 30;
  private currentRingBaseScale = 1.0;
  private currentAngleRoll = 0;
  private currentAngleYawOffset = 0;
  private currentEaseExponent = 3.2;
  private feintDipAmp = 0;
  private feintAdjusted = false;
  private targetX = 0;
  private targetZ = 0;
  private startX = 0;
  private startY = 2.6;
  private startZ = 3.5;
  private slamHitChecked = false;
  private currentCurl = 0;
  private currentSpread = 0;
  private currentWristPitch = 0;

  constructor(scene: THREE.Scene, handMesh: THREE.Group, defaultSide: HandSide) {
    this.side = defaultSide;
    this.nextSide = defaultSide;
    this.handMesh = handMesh;
    this.handMesh.scale.set(defaultSide * 0.76, 0.76, 0.76);
    this.handMesh.traverse((obj) => {
      if (obj instanceof THREE.SkinnedMesh) {
        obj.frustumCulled = false;
      }
    });
    this.root.add(this.handMesh);
    scene.add(this.root);

    // Bind articulated skeleton bones from chef_hand.glb and snapshot their rest poses
    const wBone = this.handMesh.getObjectByName('WristPivot');
    this.wristPivot = wBone ? { bone: wBone, restQuat: wBone.quaternion.clone() } : null;
    const fingerSpecs: Array<{ name: string; splaySign: number; phase: number }> = [
      { name: 'Index', splaySign: 1.0, phase: 0.0 },
      { name: 'Middle', splaySign: 0.25, phase: 0.85 },
      { name: 'Ring', splaySign: -0.45, phase: 1.7 },
      { name: 'Pinky', splaySign: -1.15, phase: 2.55 },
    ];
    for (const spec of fingerSpecs) {
      const prox = this.handMesh.getObjectByName(`Finger_${spec.name}_Pivot`);
      if (prox) {
        const mid = prox.getObjectByName(`Finger_${spec.name}_MidPivot`) ?? null;
        this.fingerRig.push({
          prox,
          proxRest: prox.quaternion.clone(),
          mid,
          midRest: mid ? mid.quaternion.clone() : new THREE.Quaternion(),
          splaySign: spec.splaySign,
          phase: spec.phase,
        });
      }
    }
    const tProx = this.handMesh.getObjectByName('Thumb_Pivot');
    this.thumbProx = tProx ? { bone: tProx, restQuat: tProx.quaternion.clone() } : null;
    const tDist = tProx?.getObjectByName('Thumb_DistalPivot');
    this.thumbDistal = tDist ? { bone: tDist, restQuat: tDist.quaternion.clone() } : null;

    // Pulsing danger ring on the wooden counter for clear lunge telegraphing
    this.ringMat = new THREE.MeshBasicMaterial({
      color: 0xff3c28,
      transparent: true,
      opacity: 0.0,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.warningRing = new THREE.Mesh(new THREE.RingGeometry(0.75, 1.08, 32), this.ringMat);
    this.warningRing.rotation.x = -Math.PI / 2;
    this.warningRing.position.y = 0.018;

    this.shadowMat = new THREE.MeshBasicMaterial({
      color: 0x0b0503,
      transparent: true,
      opacity: 0.0,
      depthWrite: false,
    });
    this.shadowDisc = new THREE.Mesh(new THREE.CircleGeometry(0.95, 28), this.shadowMat);
    this.shadowDisc.rotation.x = -Math.PI / 2;
    this.shadowDisc.position.y = 0.012;

    this.warningGroup.add(this.shadowDisc, this.warningRing);
    scene.add(this.warningGroup);
  }

  public setVisible(visible: boolean): void {
    this.active = visible;
    this.root.visible = visible;
    this.warningGroup.visible = visible;
    if (!visible) {
      this.ringMat.opacity = 0;
      this.shadowMat.opacity = 0;
      this.dangerLevel = 0;
    }
  }

  public setSide(side: HandSide): void {
    this.side = side;
    this.nextSide = side;
    this.sameSideStreak = 0;
    this.handMesh.scale.set(side * 0.76, 0.76, 0.76);
  }

  public snapToEntryPose(playerZ: number): void {
    this.root.position.set(this.side * 4.5, 4.1, playerZ + this.distanceBehind + 0.5);
    this.root.rotation.set(0.32, this.side * 0.58, this.side * -0.22);
    this.ringMat.opacity = 0;
    this.shadowMat.opacity = 0;
  }

  public reset(defaultSide: HandSide, visible: boolean): void {
    this.setSide(defaultSide);
    this.lockSide = false;
    this.lockedTarget = false;
    this.state = 'stalking';
    this.slamStyle = 'normal';
    this.sameSideStreak = 0;
    this.currentTelegraphDuration = 0.54;
    this.currentLungeDuration = 0.115;
    this.currentRecoveryDuration = 0.50;
    this.currentWindupHeight = 3.45;
    this.currentSlamPower = 1.0;
    this.currentTrackCutoff = 0.32;
    this.currentRingPulseFreq = 30;
    this.currentRingBaseScale = 1.0;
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
    this.ringMat.color.setHex(0xff3c28);
    this.ringMat.opacity = 0;
    this.shadowMat.opacity = 0;
    this.setVisible(visible);
  }

  public pickSlamProfile(
    difficulty: number,
    speedLevel: number,
    forcedStyle?: SlamStyle,
  ): void {
    const levelIndex = Math.max(0, speedLevel - 1);
    let style: SlamStyle;
    if (forcedStyle) {
      style = forcedStyle;
    } else {
      const roll = Math.random();
      if (difficulty < 0.14) {
        if (roll < 0.28) style = 'quick';
        else if (roll < 0.74) style = 'normal';
        else style = 'heavy';
      } else {
        const quickChance = 0.30 + difficulty * 0.08;
        const normalChance = 0.30 - difficulty * 0.08;
        const heavyChance = 0.24;
        if (roll < quickChance) style = 'quick';
        else if (roll < quickChance + normalChance) style = 'normal';
        else if (roll < quickChance + normalChance + heavyChance) style = 'heavy';
        else style = 'feint';
      }
    }

    this.slamStyle = style;
    // Faster, snappier slam after the red danger mark appears, while still scaling smoothly with level
    const teleLevelScale = Math.max(0.38, Math.pow(0.885, levelIndex));
    const lungeLevelScale = Math.max(0.44, Math.pow(0.90, levelIndex));
    const recLevelScale = Math.max(0.45, Math.pow(0.91, levelIndex));
    const pulseLevelBoost = 1 + Math.min(0.75, levelIndex * 0.085);

    const baseTele = 0.55 * teleLevelScale;
    const baseRec = 0.52 * recLevelScale;
    this.currentAngleRoll = randRange(-0.15, 0.15);
    this.currentAngleYawOffset = randRange(-0.14, 0.14);
    this.feintAdjusted = false;

    if (style === 'quick') {
      this.currentTelegraphDuration = Math.max(0.18, baseTele * randRange(0.74, 0.86));
      this.currentLungeDuration = Math.max(0.050, randRange(0.078, 0.102) * lungeLevelScale);
      this.currentRecoveryDuration = Math.max(0.20, baseRec * randRange(0.74, 0.90));
      this.currentWindupHeight = randRange(3.05, 3.28);
      this.currentSlamPower = randRange(0.78, 0.92);
      this.currentTrackCutoff = 0.28;
      this.currentRingPulseFreq = 40 * pulseLevelBoost;
      this.currentRingBaseScale = 0.96;
      this.currentEaseExponent = 2.7;
      this.feintDipAmp = 0;
      this.ringMat.color.setHex(0xff6b24);
    } else if (style === 'heavy') {
      this.currentTelegraphDuration = Math.max(0.30, baseTele * randRange(1.22, 1.44));
      this.currentLungeDuration = Math.max(0.078, randRange(0.145, 0.188) * lungeLevelScale);
      this.currentRecoveryDuration = Math.max(0.28, baseRec * randRange(1.10, 1.32));
      this.currentWindupHeight = randRange(3.72, 4.04);
      this.currentSlamPower = randRange(1.18, 1.35);
      this.currentTrackCutoff = 0.36;
      this.currentRingPulseFreq = 22 * pulseLevelBoost;
      this.currentRingBaseScale = 1.12;
      this.currentEaseExponent = 4.4;
      this.feintDipAmp = 0;
      this.ringMat.color.setHex(0xd91636);
    } else if (style === 'feint') {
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
      this.ringMat.color.setHex(0xff4c38);
    } else {
      this.currentTelegraphDuration = Math.max(0.22, baseTele * randRange(0.92, 1.10));
      this.currentLungeDuration = Math.max(0.058, randRange(0.108, 0.140) * lungeLevelScale);
      this.currentRecoveryDuration = Math.max(0.24, baseRec * randRange(0.88, 1.08));
      this.currentWindupHeight = randRange(3.36, 3.58);
      this.currentSlamPower = randRange(0.95, 1.08);
      this.currentTrackCutoff = 0.32;
      this.currentRingPulseFreq = 30 * pulseLevelBoost;
      this.currentRingBaseScale = 1.0;
      this.currentEaseExponent = 3.2;
      this.feintDipAmp = 0;
      this.ringMat.color.setHex(0xff3c28);
    }
  }

  public startTelegraph(
    targetX: number,
    targetZ: number,
    lockedTarget: boolean,
    telegraphDurationOverride?: number,
    lungeDurationOverride?: number,
  ): void {
    if (telegraphDurationOverride !== undefined) {
      this.currentTelegraphDuration = telegraphDurationOverride;
    }
    if (lungeDurationOverride !== undefined) {
      this.currentLungeDuration = lungeDurationOverride;
    }
    this.lockedTarget = lockedTarget;
    this.state = 'telegraph';
    this.stateTimer = this.currentTelegraphDuration;
    this.targetX = THREE.MathUtils.clamp(targetX, -2.15, 2.15);
    this.targetZ = targetZ;
    this.startX = this.root.position.x;
    this.startY = this.root.position.y;
    this.startZ = this.root.position.z;
    this.slamHitChecked = false;
  }

  private pickNextCooldown(difficulty: number, speedLevel: number, earlyEaseFactor: number): number {
    const levelIndex = Math.max(0, speedLevel - 1);
    const levelScale = Math.max(0.38, Math.pow(0.90, levelIndex));
    const baseCd = Math.min(THREE.MathUtils.lerp(2.35, 0.90, difficulty), 2.35 * levelScale);
    const cadenceRoll = Math.random();
    let mult: number;
    if (difficulty > 0.14 && cadenceRoll < 0.22) {
      mult = randRange(0.50, 0.74);
    } else if (cadenceRoll > 0.80) {
      mult = randRange(1.24, 1.52);
    } else {
      mult = randRange(0.78, 1.22);
    }
    // Slight extra breathing room before 2000m (up to +14% cooldown at 0m, fading to 0% at 2000m)
    const easeMult = 1 + earlyEaseFactor * 0.14;
    return Math.max(0.40, baseCd * mult * easeMult);
  }

  private pickNextSide(): HandSide {
    if (this.lockSide) return this.side;
    const switchChance = this.sameSideStreak >= 2 ? 0.85 : 0.52;
    if (Math.random() < switchChance) {
      return this.side === 1 ? -1 : 1;
    }
    return this.side;
  }

  private applyBoneDelta(
    bone: THREE.Object3D,
    restQuat: THREE.Quaternion,
    rx: number,
    ry: number,
    rz: number,
  ): void {
    this.tmpEuler.set(rx, ry, rz);
    this.tmpQuat.setFromEuler(this.tmpEuler);
    bone.quaternion.copy(restQuat).multiply(this.tmpQuat);
  }

  public animateFingers(
    dt: number,
    time: number,
    targetCurl: number,
    targetSpread: number,
    targetWristPitch: number,
    waveAmp: number,
    waveSpeed: number,
  ): void {
    const blend = Math.min(1, dt * 14);
    this.currentCurl = THREE.MathUtils.lerp(this.currentCurl, targetCurl, blend);
    this.currentSpread = THREE.MathUtils.lerp(this.currentSpread, targetSpread, blend);
    this.currentWristPitch = THREE.MathUtils.lerp(this.currentWristPitch, targetWristPitch, blend);

    if (this.wristPivot) {
      this.applyBoneDelta(
        this.wristPivot.bone,
        this.wristPivot.restQuat,
        this.currentWristPitch,
        Math.sin(time * 2.1) * 0.04,
        0,
      );
    }

    for (const f of this.fingerRig) {
      const wave = Math.sin(time * waveSpeed + f.phase) * waveAmp;
      const proxCurl = -(this.currentCurl * 0.42 + wave * 0.60);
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
        this.currentSpread * 0.20,
      );
    }
    if (this.thumbDistal) {
      this.applyBoneDelta(
        this.thumbDistal.bone,
        this.thumbDistal.restQuat,
        -(this.currentCurl * 0.42),
        0,
        0,
      );
    }
  }

  public pushBack(amount: number): void {
    this.distanceBehind = Math.min(2.25, this.distanceBehind + amount * 0.52);
  }

  public pullCloser(amount: number): void {
    this.distanceBehind = Math.max(0.35, this.distanceBehind - amount * 0.65);
  }

  public updateIdle(time: number): void {
    this.dangerLevel = 0;
    this.handMesh.scale.set(0.76, 0.76, 0.76);
    this.root.position.set(
      2.45 + Math.sin(time * 1.1) * 0.30,
      2.65 + Math.sin(time * 2.1) * 0.14,
      0.85 + Math.cos(time * 1.3) * 0.22,
    );
    this.root.rotation.set(0.34 + Math.sin(time * 1.8) * 0.06, 0.60, -0.22 + Math.sin(time * 1.1) * 0.06);
    this.animateFingers(0.05, time, 0.12, 0.18, 0.06, 0.10, 3.2);
    this.ringMat.opacity = 0;
    this.shadowMat.opacity = 0;
  }

  /**
   * Advances this hand's state machine. Returns `'caught'` if it caught the player,
   * `'slammed'` on the frame a slam lands, `'ready_to_attack'` when stalking cooldown hits 0,
   * or `'ok'` otherwise.
   */
  public update(
    dt: number,
    elapsed: number,
    difficulty: number,
    speedLevel: number,
    earlyEaseFactor: number,
    playerX: number,
    playerY: number,
    playerZ: number,
    coverZone: CoverZone | null,
    isInvincible: boolean,
    callbacks: HandUpdateCallbacks,
  ): 'ok' | 'ready_to_attack' | 'slammed' | 'caught' {
    if (!this.active) return 'ok';

    const trackSpeed = 4.8 + difficulty * 5.2;
    const s = this.side;

    if (this.state === 'stalking') {
      const targetTrail = THREE.MathUtils.lerp(1.05, 0.35, difficulty);
      this.distanceBehind = THREE.MathUtils.lerp(this.distanceBehind, targetTrail, dt * 0.45);

      const rawDesiredX = playerX + s * 2.35;
      const desiredX =
        s === 1
          ? THREE.MathUtils.clamp(rawDesiredX, 1.65, 3.35)
          : THREE.MathUtils.clamp(rawDesiredX, -3.35, -1.65);
      const desiredZ = playerZ + this.distanceBehind;
      const phaseOffset = s === 1 ? 0 : 1.7;
      const desiredY = 2.75 + Math.sin(elapsed * (3.5 + difficulty * 3) + phaseOffset) * 0.15;

      this.root.position.x = THREE.MathUtils.lerp(this.root.position.x, desiredX, Math.min(1, dt * trackSpeed));
      this.root.position.y = THREE.MathUtils.lerp(this.root.position.y, desiredY, Math.min(1, dt * 5));
      this.root.position.z = THREE.MathUtils.lerp(this.root.position.z, desiredZ, Math.min(1, dt * 6));
      this.root.rotation.set(
        0.32 + Math.sin(elapsed * 4 + phaseOffset) * 0.06,
        s * 0.58,
        s * -0.22 + (desiredX - this.root.position.x) * -0.08,
      );
      this.animateFingers(dt, elapsed + phaseOffset, 0.14 + difficulty * 0.08, 0.16, 0.05, 0.12, 3.8 + difficulty * 2.2);

      this.ringMat.opacity = THREE.MathUtils.lerp(this.ringMat.opacity, 0, dt * 10);
      this.shadowMat.opacity = THREE.MathUtils.lerp(this.shadowMat.opacity, 0.18, dt * 6);
      this.warningGroup.position.set(this.root.position.x - s * 0.55, 0, this.root.position.z - 0.75);
      this.shadowDisc.scale.setScalar(0.6);

      const prox = THREE.MathUtils.clamp((1.55 - this.distanceBehind) / 1.25, 0, 1);
      const imminent = this.lungeCooldown < 0.7 ? (0.7 - this.lungeCooldown) / 0.7 : 0;
      this.dangerLevel = THREE.MathUtils.clamp(prox * 0.52 + imminent * 0.28, 0, 0.75);

      this.lungeCooldown -= dt;
      if (this.lungeCooldown <= 0) {
        return 'ready_to_attack';
      }
      return 'ok';
    }

    if (this.state === 'telegraph') {
      this.stateTimer -= dt;
      const t = 1 - Math.max(0, this.stateTimer / this.currentTelegraphDuration);

      // Slight tracking early in telegraph (disabled for lane-locked simultaneous double slams)
      if (!this.lockedTarget) {
        if (t < this.currentTrackCutoff) {
          const trackRate = this.slamStyle === 'heavy' ? 5.2 : 4.5;
          this.targetX = THREE.MathUtils.lerp(this.targetX, THREE.MathUtils.clamp(playerX, -2.15, 2.15), dt * trackRate);
          this.targetZ = THREE.MathUtils.lerp(this.targetZ, playerZ - 1.1, dt * trackRate);
        } else if (this.slamStyle === 'feint' && !this.feintAdjusted && t >= 0.48) {
          this.feintAdjusted = true;
          this.targetX = THREE.MathUtils.lerp(this.targetX, THREE.MathUtils.clamp(playerX, -2.15, 2.15), 0.35);
        }
      } else if (t < 0.25) {
        // Keep Z aligned with player's forward speed during locked double-hand slam while preserving safe X lane
        this.targetZ = THREE.MathUtils.lerp(this.targetZ, playerZ - 1.05, dt * 4.5);
      }

      let feintDip = 0;
      if (this.feintDipAmp > 0 && t > 0.34 && t < 0.72) {
        const ft = (t - 0.34) / 0.38;
        feintDip = Math.sin(ft * Math.PI) * this.feintDipAmp;
      }

      this.root.position.x = THREE.MathUtils.lerp(this.startX, this.targetX + s * 0.35, t * 0.85);
      this.root.position.y = THREE.MathUtils.lerp(this.startY, this.currentWindupHeight, t) - feintDip;
      this.root.position.z = THREE.MathUtils.lerp(this.startZ, this.targetZ + 0.75, t);
      this.root.rotation.set(
        THREE.MathUtils.lerp(0.24, -0.26, t) + feintDip * 0.25,
        THREE.MathUtils.lerp(s * 0.58, s * 0.24 + this.currentAngleYawOffset, t),
        s * -0.10 * (1 - t) + this.currentAngleRoll * t,
      );
      this.animateFingers(
        dt,
        elapsed,
        THREE.MathUtils.lerp(0.1, this.slamStyle === 'heavy' ? -0.45 : -0.35, t),
        0.75 + t * (this.slamStyle === 'heavy' ? 0.50 : 0.35),
        -0.22 * t,
        0.05,
        8.0,
      );

      // Immediately visible, pulsing danger target ring on the wooden counter
      this.warningGroup.position.set(this.targetX, 0, this.targetZ);
      const pulse = 0.88 + Math.sin(elapsed * this.currentRingPulseFreq) * 0.14;
      this.warningRing.scale.setScalar((1.28 - t * 0.34) * pulse * this.currentRingBaseScale);
      this.shadowDisc.scale.setScalar((0.55 + t * 0.55) * this.currentRingBaseScale);
      this.ringMat.opacity = 0.68 + t * 0.32;
      this.shadowMat.opacity = 0.32 + t * 0.36;

      const distToTarget = Math.hypot(playerX - this.targetX, playerZ - this.targetZ);
      const onTargetFactor = THREE.MathUtils.clamp(1.25 - distToTarget * 0.4, 0.35, 1.0);
      this.dangerLevel = THREE.MathUtils.clamp((0.72 + t * 0.28) * onTargetFactor, 0.35, 1.0);

      if (this.stateTimer <= 0) {
        this.state = 'lunging';
        this.stateTimer = this.currentLungeDuration;
        this.startX = this.root.position.x;
        this.startY = this.root.position.y;
        this.startZ = this.root.position.z;
      }
      return 'ok';
    }

    if (this.state === 'lunging') {
      this.stateTimer -= dt;
      const t = 1 - Math.max(0, this.stateTimer / this.currentLungeDuration);
      const ease = Math.pow(t, this.currentEaseExponent);

      const blockedByCover =
        coverZone !== null &&
        this.targetX >= coverZone.minX - 0.55 &&
        this.targetX <= coverZone.maxX + 0.55 &&
        this.targetZ >= coverZone.minZ - 0.65 &&
        this.targetZ <= coverZone.maxZ + 0.65;

      const landY = blockedByCover ? 1.25 : 0.08;

      this.root.position.x = THREE.MathUtils.lerp(this.startX, this.targetX, ease);
      this.root.position.y = THREE.MathUtils.lerp(this.startY, landY, ease);
      this.root.position.z = THREE.MathUtils.lerp(this.startZ, this.targetZ + 0.30, ease);
      this.root.rotation.set(
        THREE.MathUtils.lerp(-0.26, 0.24, ease),
        THREE.MathUtils.lerp(s * 0.24 + this.currentAngleYawOffset, s * 0.22 + this.currentAngleYawOffset * 0.5, ease),
        this.currentAngleRoll * (1 - ease * 0.7),
      );
      this.animateFingers(dt * 2.2, elapsed, THREE.MathUtils.lerp(-0.3, 0.72, ease), THREE.MathUtils.lerp(0.95, 0.05, ease), 0.18 * ease, 0, 1);

      this.ringMat.opacity = (1 - t) * 0.85;
      this.shadowMat.opacity = 0.62;
      this.dangerLevel = 1.0;

      if (this.stateTimer <= 0 && !this.slamHitChecked) {
        this.slamHitChecked = true;
        const slamIntensity = (blockedByCover ? 0.5 : 1.0) * this.currentSlamPower;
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
            return 'caught';
          }
        } else if (horizDist < 2.55) {
          if (isInvincible && horizDist < 1.75) {
            callbacks.onJustDodge();
            this.pushBack(1.0);
          } else {
            callbacks.onNearMiss();
            this.pushBack(0.75);
          }
        }

        this.nextSide = this.pickNextSide();
        this.state = 'recovering';
        this.stateTimer = this.currentRecoveryDuration;
        return 'slammed';
      }
      return 'ok';
    }

    if (this.state === 'recovering') {
      this.stateTimer -= dt;
      const t = 1 - Math.max(0, this.stateTimer / this.currentRecoveryDuration);
      const switchingSide = !this.lockSide && this.nextSide !== this.side;

      if (switchingSide) {
        this.root.position.x = THREE.MathUtils.lerp(this.root.position.x, s * 4.65, Math.min(1, dt * 6.5));
        this.root.position.y = THREE.MathUtils.lerp(this.root.position.y, 4.35, Math.min(1, dt * 6.5));
        this.root.position.z = THREE.MathUtils.lerp(this.root.position.z, playerZ + this.distanceBehind + 0.6, Math.min(1, dt * 5.0));
      } else {
        this.root.position.y = THREE.MathUtils.lerp(this.root.position.y, 2.55, Math.min(1, dt * 6));
        this.root.position.z = THREE.MathUtils.lerp(this.root.position.z, playerZ + this.distanceBehind, Math.min(1, dt * 4.5));
      }

      this.root.rotation.x = THREE.MathUtils.lerp(this.root.rotation.x, 0.2, Math.min(1, dt * 6));
      this.root.rotation.y = THREE.MathUtils.lerp(this.root.rotation.y, s * 0.52, Math.min(1, dt * 5));
      this.root.rotation.z = THREE.MathUtils.lerp(this.root.rotation.z, s * -0.18, Math.min(1, dt * 5));
      this.animateFingers(dt, elapsed, THREE.MathUtils.lerp(0.65, 0.14, t), THREE.MathUtils.lerp(0.05, 0.18, t), 0.04, 0.06, 3.0);
      this.ringMat.opacity = 0;
      this.shadowMat.opacity = THREE.MathUtils.lerp(0.55, switchingSide ? 0.0 : 0.2, t);
      this.dangerLevel = THREE.MathUtils.lerp(0.5, 0.15, t);

      if (this.stateTimer <= 0) {
        if (switchingSide) {
          this.setSide(this.nextSide);
          this.snapToEntryPose(playerZ);
        } else {
          this.sameSideStreak += 1;
        }
        this.state = 'stalking';
        this.lockedTarget = false;
        this.lungeCooldown = this.pickNextCooldown(difficulty, speedLevel, earlyEaseFactor);
      }
    }

    return 'ok';
  }
}

export class ChefHandController {
  public readonly primary: SingleChefHand;
  public readonly secondary: SingleChefHand;

  public speedLevel = 1;
  public dualHandsActive = false;
  public isDoubleSlamTelegraph = false;
  public dangerLevel = 0;

  private caught = false;

  constructor(scene: THREE.Scene, handTemplate: THREE.Group) {
    // Clone secondary hand via SkeletonUtils so both SkinnedMeshes have independent bone rigs
    const secondaryClone = SkeletonUtils.clone(handTemplate) as THREE.Group;
    this.primary = new SingleChefHand(scene, handTemplate, 1);
    this.secondary = new SingleChefHand(scene, secondaryClone, -1);
    this.reset();
  }

  // Compatibility getters reflecting the most urgent active hand
  public get root(): THREE.Group {
    return this.getLeadHand().root;
  }

  public get state(): HandState {
    if (this.primary.state === 'lunging' || (this.secondary.active && this.secondary.state === 'lunging')) {
      return 'lunging';
    }
    if (this.primary.state === 'telegraph' || (this.secondary.active && this.secondary.state === 'telegraph')) {
      return 'telegraph';
    }
    return this.primary.state;
  }

  public get slamStyle(): SlamStyle {
    return this.getLeadHand().slamStyle;
  }

  public get side(): HandSide {
    return this.getLeadHand().side;
  }

  public get currentTelegraphDuration(): number {
    return this.getLeadHand().currentTelegraphDuration;
  }

  public get currentLungeDuration(): number {
    return this.getLeadHand().currentLungeDuration;
  }

  public get distanceBehind(): number {
    return this.secondary.active
      ? Math.min(this.primary.distanceBehind, this.secondary.distanceBehind)
      : this.primary.distanceBehind;
  }

  public get activeHandsCount(): number {
    return this.dualHandsActive ? 2 : 1;
  }

  private getLeadHand(): SingleChefHand {
    if (!this.secondary.active) return this.primary;
    if (this.secondary.state === 'telegraph' && this.primary.state !== 'telegraph') return this.secondary;
    if (this.secondary.state === 'lunging' && this.primary.state !== 'lunging') return this.secondary;
    return this.primary;
  }

  public reset(): void {
    this.speedLevel = 1;
    this.dualHandsActive = false;
    this.isDoubleSlamTelegraph = false;
    this.dangerLevel = 0;
    this.caught = false;
    this.primary.reset(1, true);
    this.secondary.reset(-1, false);
  }

  public pushBack(amount: number): void {
    this.primary.pushBack(amount);
    if (this.secondary.active) this.secondary.pushBack(amount * 0.85);
  }

  public pullCloser(amount: number): void {
    this.primary.pullCloser(amount);
    if (this.secondary.active) this.secondary.pullCloser(amount);
  }

  public updateIdle(time: number): void {
    this.dangerLevel = 0;
    this.primary.updateIdle(time);
    this.secondary.setVisible(false);
  }

  private launchSingleAttack(
    hand: SingleChefHand,
    other: SingleChefHand,
    difficulty: number,
    playerX: number,
    playerZ: number,
    playerVz: number,
    callbacks: HandUpdateCallbacks,
  ): void {
    hand.pickSlamProfile(difficulty, this.speedLevel);
    const leadTime = randRange(0.16, 0.30);
    const lateralJitter = randRange(-0.18, 0.18);
    let targetX = THREE.MathUtils.clamp(playerX + lateralJitter, -2.15, 2.15);

    // If the other hand is currently telegraphing/lunging, keep horizontal separation so there's always room to dodge
    if (other.active && (other.state === 'telegraph' || other.state === 'lunging')) {
      const otherX = other.warningGroup.position.x;
      if (Math.abs(targetX - otherX) < 1.45) {
        targetX = otherX >= 0 ? THREE.MathUtils.clamp(otherX - 1.62, -2.0, 2.0) : THREE.MathUtils.clamp(otherX + 1.62, -2.0, 2.0);
      }
    }

    const targetZ = playerZ + Math.min(-0.55, playerVz * leadTime);
    hand.startTelegraph(targetX, targetZ, false);
    callbacks.onWarning(hand.slamStyle, false);
  }

  private launchDoubleSlam(
    difficulty: number,
    playerX: number,
    playerZ: number,
    playerVz: number,
    callbacks: HandUpdateCallbacks,
  ): void {
    // Pick a fair 2-lane pincer formation that ALWAYS leaves 1 safe lane (>= 1.55m away from both hands)
    // Formations: [leftHandX, rightHandX]
    const formations: Array<[number, number, number]> = [
      [LANE_X[0], LANE_X[2], LANE_X[1]], // Outer pincer: center safe
      [LANE_X[0], LANE_X[1], LANE_X[2]], // Left+Center: right safe
      [LANE_X[1], LANE_X[2], LANE_X[0]], // Center+Right: left safe
    ];

    // Prefer a formation that threatens the player's current lane while keeping an adjacent lane safe
    const playerLane = playerX < -0.75 ? 0 : playerX > 0.75 ? 2 : 1;
    const threatening = formations.filter(([, , safeX]) => safeX !== LANE_X[playerLane]);
    const pool = threatening.length > 0 ? threatening : formations;
    const [leftX, rightX] = pool[Math.floor(Math.random() * pool.length)];

    // Use normal or heavy profile so simultaneous double slam feels impactful and fair
    const style: SlamStyle = Math.random() < 0.35 ? 'heavy' : 'normal';
    this.primary.pickSlamProfile(difficulty, this.speedLevel, style);
    this.secondary.pickSlamProfile(difficulty, this.speedLevel, style);

    // Give double slam a tiny +0.08s readability bump over single slam so player can spot the safe lane cleanly
    const syncedTele = Math.max(0.32, this.primary.currentTelegraphDuration + 0.08);
    const syncedLunge = this.primary.currentLungeDuration;
    const leadTime = randRange(0.18, 0.28);
    const targetZ = playerZ + Math.min(-0.55, playerVz * leadTime);

    // Primary is right hand (+1), secondary is left hand (-1)
    this.primary.startTelegraph(rightX, targetZ, true, syncedTele, syncedLunge);
    this.secondary.startTelegraph(leftX, targetZ, true, syncedTele, syncedLunge);
    callbacks.onWarning(style, true);
  }

  public update(
    dt: number,
    elapsed: number,
    distanceMeters: number,
    score: number,
    playerX: number,
    playerY: number,
    playerZ: number,
    playerVz: number,
    coverZone: CoverZone | null,
    isInvincible: boolean,
    callbacks: HandUpdateCallbacks,
  ): void {
    if (this.caught) return;

    // Slightly gentler level ramp before 2000m, then normal ramp after 2000m
    const earlyEaseFactor = 1 - THREE.MathUtils.clamp(distanceMeters / 2000, 0, 1);
    const effectiveLevelTime = distanceMeters < 2000 ? elapsed * 0.72 : elapsed - 40 + (distanceMeters - 2000) * 0.02;
    this.speedLevel = 1 + Math.max(0, Math.floor(effectiveLevelTime / 12));
    const difficulty = Math.min(1.0, Math.max(elapsed / 115, distanceMeters / 2600));

    // Activate BOTH chef hands once score reaches ~5000+!
    if (!this.dualHandsActive && score >= DUAL_HANDS_SCORE_THRESHOLD) {
      this.dualHandsActive = true;
      // Lock primary to right side (+1) and secondary to left side (-1)
      this.primary.lockSide = true;
      if (this.primary.side !== 1 && this.primary.state === 'stalking') {
        this.primary.setSide(1);
        this.primary.snapToEntryPose(playerZ);
      }
      this.secondary.reset(-1, true);
      this.secondary.lockSide = true;
      this.secondary.snapToEntryPose(playerZ);
      this.secondary.lungeCooldown = randRange(0.95, 1.35);
      callbacks.onDualHandsActivate?.();
    }

    // If primary was mid-attack on the left when dual hands activated, move it cleanly to right once stalking
    if (this.dualHandsActive && this.primary.side !== 1 && this.primary.state === 'stalking') {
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
      callbacks,
    );
    if (res1 === 'caught') {
      this.caught = true;
      return;
    }

    let res2: 'ok' | 'ready_to_attack' | 'slammed' | 'caught' = 'ok';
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
        callbacks,
      );
      if (res2 === 'caught') {
        this.caught = true;
        return;
      }
    }

    // Coordinate attacks
    if (!this.dualHandsActive) {
      if (res1 === 'ready_to_attack') {
        this.launchSingleAttack(this.primary, this.secondary, difficulty, playerX, playerZ, playerVz, callbacks);
      }
    } else {
      // Dual-hand coordination:
      // 1) If one hand is ready and the other is also stalking & close to ready, ~38% chance of coordinated double-hand slam!
      // 2) Otherwise alternating quick-succession attacks!
      const primaryReady = res1 === 'ready_to_attack';
      const secondaryReady = res2 === 'ready_to_attack';

      if (primaryReady && secondaryReady) {
        this.launchDoubleSlam(difficulty, playerX, playerZ, playerVz, callbacks);
      } else if (primaryReady) {
        if (this.secondary.state === 'stalking' && Math.random() < 0.38) {
          this.launchDoubleSlam(difficulty, playerX, playerZ, playerVz, callbacks);
        } else {
          this.launchSingleAttack(this.primary, this.secondary, difficulty, playerX, playerZ, playerVz, callbacks);
          // Stagger secondary hand for brisk alternating follow-up if it's stalking
          if (this.secondary.state === 'stalking') {
            this.secondary.lungeCooldown = Math.max(0.46, Math.min(this.secondary.lungeCooldown, randRange(0.52, 0.85)));
          }
        }
      } else if (secondaryReady) {
        if (this.primary.state === 'stalking' && Math.random() < 0.38) {
          this.launchDoubleSlam(difficulty, playerX, playerZ, playerVz, callbacks);
        } else {
          this.launchSingleAttack(this.secondary, this.primary, difficulty, playerX, playerZ, playerVz, callbacks);
          if (this.primary.state === 'stalking') {
            this.primary.lungeCooldown = Math.max(0.46, Math.min(this.primary.lungeCooldown, randRange(0.52, 0.85)));
          }
        }
      }
    }

    this.isDoubleSlamTelegraph =
      this.dualHandsActive &&
      this.primary.state === 'telegraph' &&
      this.secondary.state === 'telegraph';

    this.dangerLevel = this.dualHandsActive
      ? Math.max(this.primary.dangerLevel, this.secondary.dangerLevel)
      : this.primary.dangerLevel;
  }
}
