export type GameScreen = 'title' | 'playing' | 'gameover';
export type DeathCause = 'hand' | 'knife' | 'steam' | 'fire' | 'pan' | null;

export interface PlayerSnapshot {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  grounded: boolean;
  dashing: boolean;
  invincible: boolean;
  inCover: boolean;
}

export type SlamStyle = 'quick' | 'normal' | 'heavy' | 'feint';

export interface ChefSnapshot {
  state: 'stalking' | 'telegraph' | 'lunging' | 'recovering';
  slamStyle: SlamStyle;
  side: 1 | -1;
  telegraphDuration: number;
  lungeDuration: number;
  speedLevel: number;
  x: number;
  y: number;
  z: number;
  distanceBehind: number;
  dualHandsActive: boolean;
  activeHands: number;
}

export interface RankingEntry {
  id: string;
  name: string;
  score: number;
  distanceMeters: number;
  createdAt: number;
}

export interface GameState {
  screen: GameScreen;
  score: number;
  highScore: number;
  playerName: string;
  ranking: RankingEntry[];
  distanceMeters: number;
  dodgeBonus: number;
  combo: number;
  maxCombo: number;
  dangerIntensity: number;
  deathCause: DeathCause;
  lives: number;
  elapsed: number;
  dashCooldownRatio: number;
  player: PlayerSnapshot;
  chef: ChefSnapshot;
}

export interface CoverZone {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  roofY: number;
}

export interface PerfInfo {
  calls: number;
  triangles: number;
  geometries: number;
  textures: number;
  programs: number;
  pixelRatio: number;
}

export interface DensityStats {
  stage: number;
  nextChunkIndex: number;
  activeStaticProps: number;
  activeHazards: number;
  chunkPropCounts: Array<{ chunkIndex: number; props: number }>;
}

export interface GameHandle {
  state: GameState;
  sim(seconds: number): void;
  pause(): void;
  resume(): void;
  startGame(): void;
  triggerCatch(cause?: DeathCause): void;
  debugSetProgress?: (distanceMeters: number, score?: number) => void;
  getPerfInfo?: () => PerfInfo;
  getDensityStats?: () => DensityStats;
}

declare global {
  interface Window {
    game?: GameHandle;
  }
}
