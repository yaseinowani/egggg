import type { DeathCause, GameScreen, RankingEntry } from './types.js';
import { renderBrushScore, renderBrushText } from './brushScore.js';
import { MAX_PLAYER_NAME_LENGTH, sanitizePlayerName } from './ranking.js';

export interface HudUpdateData {
  score: number;
  distanceMeters: number;
  highScore: number;
  speedLevel: number;
  dashRatio: number; // 0..1 where 1 = ready
  dashCooldownRemaining: number;
  invincible: boolean;
  dashing: boolean;
  warningText: string | null;
  dangerIntensity: number; // 0..1
  time: number;
}

export class GameUI {
  private readonly hudEl = document.getElementById('hud') as HTMLDivElement;
  private readonly titleOverlay = document.getElementById('title-overlay') as HTMLDivElement;
  private readonly rankingOverlay = document.getElementById('ranking-overlay') as HTMLDivElement;
  private readonly gameoverOverlay = document.getElementById('gameover-overlay') as HTMLDivElement;

  private readonly startBtn = document.getElementById('start-btn') as HTMLButtonElement;
  private readonly retryBtn = document.getElementById('retry-btn') as HTMLButtonElement;
  private readonly rankingOpenBtn = document.getElementById('ranking-open-btn') as HTMLButtonElement;
  private readonly rankingCloseBtn = document.getElementById('ranking-close-btn') as HTMLButtonElement;
  private readonly muteBtn = document.getElementById('mute-btn') as HTMLButtonElement;
  private readonly mobileDashBtn = document.getElementById('mobile-dash-btn') as HTMLButtonElement | null;

  private readonly titleNameInput = document.getElementById('title-name-input') as HTMLInputElement;
  private readonly gameoverNameInput = document.getElementById('gameover-name-input') as HTMLInputElement;
  private readonly titleRankingList = document.getElementById('title-ranking-list') as HTMLOListElement;
  private readonly goRankingList = document.getElementById('go-ranking-list') as HTMLOListElement;

  private readonly hudScore = document.getElementById('hud-score') as HTMLDivElement;
  private readonly hudDist = document.getElementById('hud-dist') as HTMLSpanElement;
  private readonly hudBest = document.getElementById('hud-best') as HTMLSpanElement;
  private readonly hudSpeed = document.getElementById('hud-speed') as HTMLDivElement;
  private readonly threatDot = document.getElementById('threat-dot') as HTMLSpanElement;
  private readonly warningBanner = document.getElementById('warning-banner') as HTMLDivElement;
  private readonly toastBanner = document.getElementById('toast-banner') as HTMLDivElement;
  private readonly dashPlate = document.getElementById('dash-plate') as HTMLDivElement;
  private readonly dashFill = document.getElementById('dash-fill') as HTMLDivElement;
  private readonly dashStatus = document.getElementById('dash-status') as HTMLSpanElement;
  private readonly dashLabel = document.getElementById('dash-label') as HTMLSpanElement;
  private readonly controlsHint = document.getElementById('controls-hint') as HTMLDivElement;
  private readonly retryHint = document.getElementById('retry-hint') as HTMLDivElement;

  private readonly dangerVignette = document.getElementById('danger-vignette') as HTMLDivElement;
  private readonly nearMissFlash = document.getElementById('nearmiss-flash') as HTMLDivElement;
  private readonly speedLines = document.getElementById('speed-lines') as unknown as SVGSVGElement;
  private readonly crackFlash = document.getElementById('crack-flash') as HTMLDivElement;
  private readonly crackSlowMoVignette = document.getElementById('crack-slowmo-vignette') as HTMLDivElement;
  private readonly crackBarTop = document.getElementById('crack-bar-top') as HTMLDivElement;
  private readonly crackBarBottom = document.getElementById('crack-bar-bottom') as HTMLDivElement;
  private readonly crackBurstLines = document.getElementById('crack-burst-lines') as unknown as SVGSVGElement;
  private readonly crackSlashFx = document.getElementById('crack-slash-fx') as unknown as SVGSVGElement;
  private readonly crackSplatterGroup = document.getElementById('crack-splatter-group') as unknown as SVGGElement;
  private readonly crackCallout = document.getElementById('crack-callout') as HTMLDivElement;
  private readonly crackCalloutText = document.getElementById('crack-callout-text') as HTMLSpanElement;

  private readonly titleBestVal = document.getElementById('title-best-val') as HTMLSpanElement;
  private readonly goCause = document.getElementById('go-cause') as HTMLDivElement;
  private readonly goScore = document.getElementById('go-score') as HTMLDivElement;
  private readonly goDist = document.getElementById('go-dist') as HTMLDivElement;
  private readonly goBonus = document.getElementById('go-bonus') as HTMLDivElement;
  private readonly goBest = document.getElementById('go-best') as HTMLDivElement;
  private readonly goNewRecord = document.getElementById('go-new-record') as HTMLDivElement;
  private readonly gameoverPanel = this.gameoverOverlay.querySelector('.panel') as HTMLDivElement | null;

  private toastTimer = 0;
  private flashTimer = 0;
  private speedLinesBoostTimer = 0;
  private crackFxElapsed = 0;
  private crackFxActive = false;
  private crackCause: DeathCause = null;
  private gameoverRevealElapsed = 1;
  private touchModeEnabled = false;
  private rankingModalOpen = false;

  // Cached DOM state to avoid redundant per-frame style/text mutations
  private scoreRenderAccum = 0;
  private lastRenderedScore = -1;
  private lastDashScale = '';
  private lastDashStatus = '';
  private lastDashReady = true;
  private lastInvincible = false;
  private lastIsHot = false;
  private lastWarningText: string | null = null;
  private lastDangerOpacity = '0';
  private lastFlashOpacity = '0';
  private lastSpeedLineOpacity = '0';
  private lastSpeedLineActive = false;

  constructor(callbacks: {
    onStart: () => void;
    onRetry: () => void;
    onToggleMute: () => void;
    onDash?: () => void;
    onNameChange?: (name: string, commit: boolean) => void;
    onOpenRanking?: () => void;
    onCloseRanking?: () => void;
  }) {
    this.startBtn.addEventListener('click', () => {
      if (this.startBtn.disabled) return;
      callbacks.onStart();
    });
    this.retryBtn.addEventListener('click', () => callbacks.onRetry());
    this.muteBtn.addEventListener('click', () => callbacks.onToggleMute());

    this.rankingOpenBtn.addEventListener('click', () => {
      this.openRankingModal();
      callbacks.onOpenRanking?.();
    });
    this.rankingCloseBtn.addEventListener('click', () => {
      this.closeRankingModal();
      callbacks.onCloseRanking?.();
    });
    this.rankingOverlay.addEventListener('click', (e) => {
      if (e.target === this.rankingOverlay) {
        this.closeRankingModal();
        callbacks.onCloseRanking?.();
      }
    });

    const wireNicknameInput = (input: HTMLInputElement, peer: HTMLInputElement) => {
      let composing = false;
      const syncValue = (commit: boolean) => {
        const clamped = Array.from(input.value).slice(0, MAX_PLAYER_NAME_LENGTH).join('');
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
      input.addEventListener('compositionstart', () => {
        composing = true;
      });
      input.addEventListener('compositionend', () => {
        composing = false;
        syncValue(false);
      });
      input.addEventListener('input', () => {
        if (composing) return;
        syncValue(false);
      });
      input.addEventListener('blur', () => {
        composing = false;
        syncValue(true);
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !composing && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          e.stopPropagation();
          input.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          input.blur();
        }
      });
    };
    wireNicknameInput(this.titleNameInput, this.gameoverNameInput);
    wireNicknameInput(this.gameoverNameInput, this.titleNameInput);

    if (this.mobileDashBtn && callbacks.onDash) {
      const fireDash = (e: Event) => {
        e.preventDefault();
        e.stopPropagation();
        callbacks.onDash?.();
      };
      this.mobileDashBtn.addEventListener('touchstart', fireDash, { passive: false });
      this.mobileDashBtn.addEventListener('pointerdown', (e) => {
        if (e.pointerType !== 'touch') fireDash(e);
      });
    }

    // Device-aware Japanese control copy
    const isTouch = window.matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
    if (isTouch) {
      this.enableTouchMode();
    }

    renderBrushScore(this.hudScore, 0);
    renderBrushText(this.hudDist, '0m', 'brush-stat-svg');
    renderBrushText(this.hudBest, '0', 'brush-stat-svg');
    renderBrushText(this.hudSpeed, 'Lv.1', 'brush-stat-svg');
    renderBrushText(this.titleBestVal, '0', 'brush-title-best-svg');
  }

  public setPlayerName(name: string): void {
    const cleaned = sanitizePlayerName(name);
    if (this.titleNameInput.value !== cleaned) this.titleNameInput.value = cleaned;
    if (this.gameoverNameInput.value !== cleaned) this.gameoverNameInput.value = cleaned;
  }

  public isRankingModalOpen(): boolean {
    return this.rankingModalOpen;
  }

  public openRankingModal(): void {
    this.rankingModalOpen = true;
    this.titleOverlay.classList.add('ranking-open');
    this.rankingOverlay.classList.add('visible');
  }

  public closeRankingModal(): void {
    this.rankingModalOpen = false;
    this.titleOverlay.classList.remove('ranking-open');
    this.rankingOverlay.classList.remove('visible');
  }

  private renderRankingListInto(
    listEl: HTMLOListElement,
    entries: RankingEntry[],
    highlightEntryId: string | null,
  ): void {
    listEl.textContent = '';
    if (entries.length === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.className = 'ranking-empty';
      emptyLi.textContent = 'まだ記録がありません\n厨房から逃げ出して最初の記録を残そう！';
      listEl.appendChild(emptyLi);
      return;
    }

    let highlightedEl: HTMLLIElement | null = null;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const rank = i + 1;
      const li = document.createElement('li');
      const isCurrent = Boolean(highlightEntryId && entry.id === highlightEntryId);
      li.className = isCurrent ? 'ranking-row is-current' : 'ranking-row';

      const rankSpan = document.createElement('span');
      rankSpan.className =
        rank === 1
          ? 'ranking-rank rank-1'
          : rank === 2
            ? 'ranking-rank rank-2'
            : rank === 3
              ? 'ranking-rank rank-3'
              : 'ranking-rank';
      rankSpan.textContent = `${rank}位`;

      const nameCell = document.createElement('span');
      nameCell.className = 'ranking-name-cell';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'ranking-name';
      nameSpan.textContent = entry.name;
      nameCell.appendChild(nameSpan);

      if (isCurrent) {
        const tag = document.createElement('span');
        tag.className = 'ranking-new-tag';
        tag.textContent = '今回';
        nameCell.appendChild(tag);
        highlightedEl = li;
      }

      const scoreSpan = document.createElement('span');
      scoreSpan.className = 'ranking-score';
      scoreSpan.textContent = `${entry.score.toLocaleString('ja-JP')}点`;

      const distSpan = document.createElement('span');
      distSpan.className = 'ranking-dist';
      distSpan.textContent = `${entry.distanceMeters}m`;

      li.append(rankSpan, nameCell, scoreSpan, distSpan);
      listEl.appendChild(li);
    }

    if (highlightedEl) {
      highlightedEl.scrollIntoView({ block: 'nearest' });
    }
  }

  public renderRanking(entries: RankingEntry[], highlightEntryId: string | null = null): void {
    this.renderRankingListInto(this.titleRankingList, entries, highlightEntryId);
    this.renderRankingListInto(this.goRankingList, entries, highlightEntryId);
  }

  public enableTouchMode(): void {
    if (this.touchModeEnabled) return;
    this.touchModeEnabled = true;
    document.body.classList.add('touch-device');
    this.controlsHint.innerHTML =
      '<strong>移動</strong> 左右ドラッグ　<strong>ジャンプ</strong> タップ / 上スワイプ<br><strong>無敵ダッシュ</strong> 下スワイプ / ダブルタップ / 回避ボタン';
    this.dashLabel.innerHTML = '無敵ダッシュ <span class="keycap">下スワイプ</span>';
    this.retryHint.style.display = 'none';
  }

  public setReady(highScore: number): void {
    this.startBtn.disabled = false;
    this.startBtn.dataset.gate = 'ready';
    const label = this.startBtn.querySelector('.btn-label');
    if (label) {
      label.textContent = '逃げ出す！';
    } else {
      this.startBtn.textContent = '逃げ出す！';
    }
    this.updateTitleBest(highScore);
  }

  public updateTitleBest(highScore: number): void {
    renderBrushText(this.titleBestVal, String(Math.floor(highScore)), 'brush-title-best-svg');
  }

  public setMuted(muted: boolean): void {
    this.muteBtn.textContent = muted ? '🔇' : '🔊';
  }

  public clearCrackFx(): void {
    this.crackFxActive = false;
    this.crackFxElapsed = 0;
    this.crackCause = null;
    this.crackFlash.style.opacity = '0';
    this.crackSlowMoVignette.style.opacity = '0';
    this.crackBarTop.style.opacity = '0';
    this.crackBarTop.style.transform = 'translateY(-100%)';
    this.crackBarBottom.style.opacity = '0';
    this.crackBarBottom.style.transform = 'translateY(100%)';
    this.crackBurstLines.style.opacity = '0';
    this.crackBurstLines.style.transform = 'scale(1.22)';
    this.crackSlashFx.style.opacity = '0';
    this.crackSlashFx.style.transform = 'scale(0.85) translateX(-8%)';
    this.crackSplatterGroup.style.transform = 'scale(0.65)';
    this.crackSplatterGroup.style.opacity = '0';
    this.crackCallout.style.opacity = '0';
    this.crackCallout.style.transform = 'translate(-50%, -50%) scale(2.2) rotate(-10deg)';
    this.hudEl.style.opacity = '1';
  }

  private renderOnomatopoeiaChars(word: string): void {
    let html = '';
    for (let i = 0; i < word.length; i++) {
      const ch = word[i];
      const cls =
        ch === 'ッ'
          ? 'ono-ch ono-small'
          : ch === '！'
            ? 'ono-ch ono-bang'
            : 'ono-ch';
      const tilt = ((i % 2 === 0 ? -1 : 1) * (2.6 + (i % 3) * 1.1)).toFixed(1);
      const dy = (i % 2 === 0 ? -2 : 2).toFixed(0);
      html += `<span class="${cls}" style="transform:translateY(${dy}px) rotate(${tilt}deg)">${ch}</span>`;
    }
    this.crackCalloutText.innerHTML = html;
  }

  public triggerCrackFx(cause: DeathCause): void {
    this.crackFxActive = true;
    this.crackFxElapsed = 0;
    this.crackCause = cause;

    // Hide gameplay HUD, warning, & toast so the cinematic slow-motion shatter & calligraphy command the screen
    this.hudEl.style.opacity = '0';
    this.warningBanner.classList.remove('active');
    this.toastBanner.classList.remove('active');
    this.speedLines.style.opacity = '0';
    this.speedLines.classList.remove('active');
    this.nearMissFlash.style.opacity = '0';

    if (cause === 'knife') {
      this.renderOnomatopoeiaChars('ズバッ！');
    } else if (cause === 'steam') {
      this.renderOnomatopoeiaChars('ブワッ！');
    } else if (cause === 'fire') {
      this.renderOnomatopoeiaChars('ボワッ！');
    } else if (cause === 'pan') {
      this.renderOnomatopoeiaChars('ガシャン！');
    } else {
      this.renderOnomatopoeiaChars('グシャッ！');
    }

    this.crackFlash.style.opacity = '0.96';
    this.crackSlowMoVignette.style.opacity = '0.95';
    this.crackBurstLines.style.opacity = '0.92';
    this.crackBurstLines.style.transform = 'scale(1.16)';
    this.crackSlashFx.style.opacity = '1';
    this.crackSlashFx.style.transform =
      cause === 'knife'
        ? 'scale(1.02) rotate(0deg)'
        : cause === 'steam'
          ? 'scale(1.06) rotate(-18deg)'
          : cause === 'fire'
            ? 'scale(1.12) rotate(-26deg)'
            : cause === 'pan'
              ? 'scale(1.08) rotate(24deg)'
              : 'scale(1.04) rotate(12deg)';
    this.crackSplatterGroup.style.transform = 'scale(0.65)';
    this.crackSplatterGroup.style.opacity = '1';
    this.crackCallout.style.opacity = '1';
    this.crackCallout.style.transform = 'translate(-50%, -50%) scale(2.1) rotate(-10deg)';
  }

  public updateCrackFx(dt: number): void {
    if (!this.crackFxActive) return;
    this.crackFxElapsed += dt;
    const t = this.crackFxElapsed;

    // 1. Crisp two-stage impact flash: white-gold hit-stop punch that clears rapidly so the 3D slow-mo shatter shines
    if (t < 0.08) {
      this.crackFlash.style.opacity = '0.94';
    } else if (t < 0.34) {
      const k = 1 - (t - 0.08) / 0.26;
      this.crackFlash.style.opacity = (k * k * 0.72).toFixed(3);
    } else {
      this.crackFlash.style.opacity = '0';
    }

    // 2. Deep cinematic slow-mo vignette & letterbox bars framing the shattering egg
    let vigAlpha = 0.88;
    if (t < 0.14) {
      vigAlpha = 0.55 + (t / 0.14) * 0.35;
    } else if (t < 1.65) {
      vigAlpha = 0.90;
    } else {
      const k = Math.min(1, (t - 1.65) / 0.52);
      vigAlpha = 0.90 * (1 - k * 0.55);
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

    // 3. Sharp diagonal brush slash sweep (most dramatic on knife, angled strike on hand/steam/fire/pan)
    const baseSlashRot =
      this.crackCause === 'knife'
        ? 0
        : this.crackCause === 'steam'
          ? -18
          : this.crackCause === 'fire'
            ? -26
            : this.crackCause === 'pan'
              ? 24
              : 12;
    if (t < 0.55) {
      const sk = t / 0.55;
      const sweepEase = 1 - Math.pow(1 - Math.min(1, t / 0.16), 3);
      const slashAlpha = t < 0.14 ? 1.0 : Math.max(0, 1 - (t - 0.14) / 0.41);
      const tx = -12 + sweepEase * 14 + sk * 4;
      const sy = 1.12 - sk * 0.42;
      this.crackSlashFx.style.opacity = (slashAlpha * slashAlpha).toFixed(3);
      this.crackSlashFx.style.transform = `translateX(${tx.toFixed(1)}%) scale(1.04, ${sy.toFixed(3)}) rotate(${baseSlashRot}deg)`;
    } else {
      this.crackSlashFx.style.opacity = '0';
    }

    // 4. Sumi-e concentration lines pulse tightly on hit-stop, hold softly during slow-motion, then dissolve
    if (t < 0.16) {
      const lk = t / 0.16;
      const sc = 1.22 - (1 - Math.pow(1 - lk, 3)) * 0.22;
      this.crackBurstLines.style.opacity = '0.92';
      this.crackBurstLines.style.transform = `scale(${sc.toFixed(3)})`;
    } else if (t < 1.50) {
      const lk = (t - 0.16) / 1.34;
      const alpha = 0.88 - lk * 0.36;
      const sc = 1.0 + lk * 0.06;
      this.crackBurstLines.style.opacity = alpha.toFixed(3);
      this.crackBurstLines.style.transform = `scale(${sc.toFixed(3)})`;
    } else if (t < 2.05) {
      const lk = (t - 1.50) / 0.55;
      this.crackBurstLines.style.opacity = Math.max(0, 0.52 * (1 - lk)).toFixed(3);
      this.crackBurstLines.style.transform = `scale(${(1.06 + lk * 0.08).toFixed(3)})`;
    } else {
      this.crackBurstLines.style.opacity = '0';
    }

    // 5. Ink splatter burst expanding outward in slow motion
    const splatK = Math.min(1, t / 1.35);
    const splatScale = 0.68 + (1 - Math.pow(1 - Math.min(1, t / 0.22), 3)) * 0.36 + splatK * 0.16;
    const splatAlpha = t < 1.48 ? 1 : Math.max(0, 1 - (t - 1.48) / 0.44);
    this.crackSplatterGroup.style.transform = `scale(${splatScale.toFixed(3)})`;
    this.crackSplatterGroup.style.opacity = splatAlpha.toFixed(3);

    // 6. Wa-modern brush calligraphy onomatopoeia: explosive hit-stop slam -> sharp recoil -> slow-motion hang -> ink dissolve
    let calloutAlpha = 1;
    let scale = 1;
    let rot = -4.5;
    let shiftX = 0;
    let liftY = 0;
    if (t < 0.10) {
      const k = t / 0.10;
      const ease = 1 - Math.pow(1 - k, 3);
      scale = 2.25 - ease * 1.31;
      rot = -11 + ease * 7.2;
      shiftX = (Math.sin(t * 140) * (1 - k)) * 10;
      liftY = (Math.cos(t * 120) * (1 - k)) * 8;
    } else if (t < 0.26) {
      const k = (t - 0.10) / 0.16;
      scale = 0.94 + Math.sin(k * Math.PI) * 0.15 + k * 0.06;
      rot = -3.8 + Math.sin(k * Math.PI * 4) * (1 - k) * 2.2;
      shiftX = Math.sin(t * 85) * (1 - k) * 6;
      liftY = Math.cos(t * 95) * (1 - k) * 4;
    } else if (t < 1.52) {
      // Silky slow-motion float so player reads the calligraphy while watching the 3D egg shatter below
      const k = (t - 0.26) / 1.26;
      scale = 1.0 + k * 0.085;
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

    // Decay gameplay danger vignette smoothly
    const vig = Math.max(0, 0.48 * (1 - t / 0.75));
    this.dangerVignette.style.opacity = vig.toFixed(3);
  }

  public setScreen(screen: GameScreen): void {
    this.titleOverlay.classList.toggle('visible', screen === 'title');
    this.hudEl.classList.toggle('visible', screen === 'playing');
    this.gameoverOverlay.classList.toggle('visible', screen === 'gameover');
    if (screen !== 'title') {
      this.closeRankingModal();
    }
    if (screen === 'playing') {
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement && activeEl.tagName === 'INPUT') {
        activeEl.blur();
      }
    }
    if (screen !== 'playing') {
      this.warningBanner.classList.remove('active');
      this.toastBanner.classList.remove('active');
      this.dangerVignette.style.opacity = '0';
      this.nearMissFlash.style.opacity = '0';
      this.speedLines.style.opacity = '0';
      this.speedLines.classList.remove('active');
      this.lastWarningText = null;
      this.lastDangerOpacity = '0';
      this.lastFlashOpacity = '0';
      this.lastSpeedLineOpacity = '0';
      this.lastSpeedLineActive = false;
    } else {
      this.scoreRenderAccum = 0.1;
      this.lastRenderedScore = -1;
    }
    if (screen === 'title' || screen === 'playing') {
      this.clearCrackFx();
    }
  }

  public showGameOver(
    score: number,
    distMeters: number,
    dodgeBonus: number,
    highScore: number,
    isNewRecord: boolean,
    cause: DeathCause,
    ranking: RankingEntry[],
    highlightEntryId: string | null,
    rankIndex: number,
  ): void {
    this.clearCrackFx();
    if (cause === 'knife') {
      this.goCause.textContent = '転がってきた包丁の刃にかかってしまった！';
    } else if (cause === 'steam') {
      this.goCause.textContent = '熱々の蒸気に吹き飛ばされてしまった！';
    } else if (cause === 'fire') {
      this.goCause.textContent = 'コンロの激しい炎に焼かれてしまった！';
    } else if (cause === 'pan') {
      this.goCause.textContent = '転がり落ちたフライパンに叩き割られてしまった！';
    } else {
      this.goCause.textContent = 'シェフの手につかまってしまった！';
    }
    renderBrushText(this.goScore, String(Math.floor(score)), 'brush-go-score-svg');
    renderBrushText(this.goDist, `${Math.floor(distMeters)}m`, 'brush-go-stat-svg');
    renderBrushText(this.goBonus, `+${Math.floor(dodgeBonus)}`, 'brush-go-stat-svg');
    renderBrushText(this.goBest, String(Math.floor(highScore)), 'brush-go-stat-svg');
    if (isNewRecord) {
      this.goNewRecord.textContent = '★ 新記録達成！第1位 ★';
      this.goNewRecord.classList.add('visible');
    } else if (rankIndex >= 0) {
      this.goNewRecord.textContent = `★ 第${rankIndex + 1}位 ランクイン！ ★`;
      this.goNewRecord.classList.add('visible');
    } else {
      this.goNewRecord.classList.remove('visible');
    }
    this.renderRanking(ranking, highlightEntryId);
    this.gameoverRevealElapsed = 0;
    this.gameoverOverlay.style.opacity = '0';
    if (this.gameoverPanel) {
      this.gameoverPanel.style.transform = 'translateY(22px) scale(0.93)';
    }
    this.setScreen('gameover');
  }

  public updateGameOverReveal(dt: number): void {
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

  public showToast(text: string, combo = 1, highImpact = false): void {
    if (combo >= 2) {
      this.toastBanner.innerHTML = `${text}<span class="combo-pill">${combo}連回避！</span>`;
    } else {
      this.toastBanner.textContent = text;
    }
    this.toastBanner.classList.toggle('high-impact', highImpact);
    this.toastBanner.classList.add('active');
    this.toastTimer = highImpact ? 1.55 : 1.3;
  }

  public triggerNearMissFx(highImpact: boolean): void {
    this.flashTimer = highImpact ? 0.24 : 0.16;
    this.speedLinesBoostTimer = highImpact ? 0.34 : 0.22;
  }

  public updateHud(data: HudUpdateData, dt: number): void {
    // Throttle brush calligraphy SVG score re-renders to ~12Hz unless score jumps sharply (bonus)
    const intScore = Math.floor(data.score);
    this.scoreRenderAccum += dt;
    if (
      intScore !== this.lastRenderedScore &&
      (this.scoreRenderAccum >= 0.085 || Math.abs(intScore - this.lastRenderedScore) >= 30)
    ) {
      this.scoreRenderAccum = 0;
      this.lastRenderedScore = intScore;
      renderBrushScore(this.hudScore, intScore);
      renderBrushText(this.hudBest, String(Math.floor(data.highScore)), 'brush-stat-svg');
    }
    renderBrushText(this.hudDist, `${Math.floor(data.distanceMeters)}m`, 'brush-stat-svg');
    renderBrushText(this.hudSpeed, `Lv.${data.speedLevel}`, 'brush-stat-svg');

    const isHot = data.dangerIntensity > 0.55;
    if (isHot !== this.lastIsHot) {
      this.lastIsHot = isHot;
      this.threatDot.classList.toggle('hot', isHot);
      this.hudSpeed.classList.toggle('hot', isHot);
    }

    // Dash bar & status (GPU scaleX avoids per-frame layout recalculation)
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
      this.dashFill.classList.toggle('cooldown', !ready && !data.invincible);
      this.dashPlate.classList.toggle('ready', ready && !data.invincible);
      this.dashPlate.classList.toggle('active-iframe', data.invincible);
      if (this.mobileDashBtn) {
        this.mobileDashBtn.classList.toggle('ready', ready && !data.invincible);
        this.mobileDashBtn.classList.toggle('active-iframe', data.invincible);
        this.mobileDashBtn.classList.toggle('cooldown', !ready && !data.invincible);
      }
    }
    const statusText = data.invincible
      ? '無敵回避！'
      : ready
        ? '準備OK'
        : `${Math.max(0.1, data.dashCooldownRemaining).toFixed(1)}s`;
    if (statusText !== this.lastDashStatus) {
      this.lastDashStatus = statusText;
      this.dashStatus.textContent = statusText;
    }

    // Warning banner
    if (data.warningText !== this.lastWarningText) {
      this.lastWarningText = data.warningText;
      if (data.warningText) {
        this.warningBanner.textContent = data.warningText;
        this.warningBanner.classList.add('active');
      } else {
        this.warningBanner.classList.remove('active');
      }
    }

    // Red pulsing danger vignette
    let dangerOp = '0';
    if (data.dangerIntensity > 0.12) {
      const pulseSpeed = 6 + data.dangerIntensity * 12;
      const pulse = 0.78 + Math.sin(data.time * pulseSpeed) * 0.22;
      dangerOp = Math.min(0.92, data.dangerIntensity * pulse).toFixed(2);
    }
    if (dangerOp !== this.lastDangerOpacity) {
      this.lastDangerOpacity = dangerOp;
      this.dangerVignette.style.opacity = dangerOp;
    }

    // Near-miss golden flash
    let flashOp = '0';
    if (this.flashTimer > 0) {
      this.flashTimer = Math.max(0, this.flashTimer - dt);
      flashOp = Math.min(0.85, this.flashTimer * 3.6).toFixed(2);
    }
    if (flashOp !== this.lastFlashOpacity) {
      this.lastFlashOpacity = flashOp;
      this.nearMissFlash.style.opacity = flashOp;
    }

    // Radial speed/focus lines (during dash or near-miss burst)
    if (this.speedLinesBoostTimer > 0) {
      this.speedLinesBoostTimer = Math.max(0, this.speedLinesBoostTimer - dt);
    }
    const lineAlpha = data.dashing
      ? 0.58
      : this.speedLinesBoostTimer > 0
        ? Math.min(0.75, this.speedLinesBoostTimer * 2.4)
        : 0;
    const lineOp = lineAlpha > 0.01 ? lineAlpha.toFixed(2) : '0';
    if (lineOp !== this.lastSpeedLineOpacity) {
      this.lastSpeedLineOpacity = lineOp;
      this.speedLines.style.opacity = lineOp;
    }
    const lineActive = lineAlpha > 0.05;
    if (lineActive !== this.lastSpeedLineActive) {
      this.lastSpeedLineActive = lineActive;
      this.speedLines.classList.toggle('active', lineActive);
    }

    // Toast fade
    if (this.toastTimer > 0) {
      this.toastTimer -= dt;
      if (this.toastTimer <= 0) {
        this.toastBanner.classList.remove('active');
      }
    }
  }
}
