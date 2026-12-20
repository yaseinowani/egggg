import { loadState, saveState } from '@pillowfort/web-kit/platform';
import type { RankingEntry } from './types.js';

export const DEFAULT_PLAYER_NAME = 'ななしの卵';
export const MAX_PLAYER_NAME_LENGTH = 12;
export const MAX_RANKING_ENTRIES = 10;

const PLAYER_NAME_KEY = 'player_name';
const RANKING_STORAGE_KEY = 'score_ranking';

/** Strip control characters, trim whitespace, and clamp to MAX_PLAYER_NAME_LENGTH code points. */
export function sanitizePlayerName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\r\n\t\u0000-\u001F\u007F]/g, '').trim();
  if (!cleaned) return '';
  return Array.from(cleaned).slice(0, MAX_PLAYER_NAME_LENGTH).join('');
}

/** Resolve display name, falling back to DEFAULT_PLAYER_NAME when blank. */
export function resolveDisplayName(raw: string): string {
  return sanitizePlayerName(raw) || DEFAULT_PLAYER_NAME;
}

function sortRanking(entries: RankingEntry[]): RankingEntry[] {
  return [...entries].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.distanceMeters !== a.distanceMeters) return b.distanceMeters - a.distanceMeters;
    return a.createdAt - b.createdAt;
  });
}

/** Defensively hydrate persisted ranking data into a validated, sorted top-N array. */
export function hydrateRanking(raw: unknown): RankingEntry[] {
  if (!Array.isArray(raw)) return [];
  const valid: RankingEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const score = Number(rec.score);
    const distanceMeters = Number(rec.distanceMeters);
    if (!Number.isFinite(score) || score < 0) continue;
    const safeDist = Number.isFinite(distanceMeters) && distanceMeters >= 0 ? Math.floor(distanceMeters) : 0;
    const createdAt = Number(rec.createdAt);
    const safeCreatedAt = Number.isFinite(createdAt) ? createdAt : i;
    const id = typeof rec.id === 'string' && rec.id ? rec.id : `r_${safeCreatedAt}_${i}`;
    valid.push({
      id,
      name: resolveDisplayName(typeof rec.name === 'string' ? rec.name : ''),
      score: Math.floor(score),
      distanceMeters: safeDist,
      createdAt: safeCreatedAt,
    });
  }
  return sortRanking(valid).slice(0, MAX_RANKING_ENTRIES);
}

export async function loadRankingData(): Promise<{ playerName: string; ranking: RankingEntry[] }> {
  const [rawName, rawRanking] = await Promise.all([
    loadState<string>(PLAYER_NAME_KEY, ''),
    loadState<unknown>(RANKING_STORAGE_KEY, []),
  ]);
  return {
    playerName: sanitizePlayerName(rawName),
    ranking: hydrateRanking(rawRanking),
  };
}

export async function savePlayerName(rawName: string): Promise<string> {
  const sanitized = sanitizePlayerName(rawName);
  await saveState(PLAYER_NAME_KEY, sanitized);
  return sanitized;
}

export interface RecordScoreResult {
  entries: RankingEntry[];
  recordedEntry: RankingEntry;
  /** 0-based rank index in the leaderboard, or -1 if outside MAX_RANKING_ENTRIES. */
  rankIndex: number;
}

export function recordRankingScore(
  currentEntries: RankingEntry[],
  playerName: string,
  score: number,
  distanceMeters: number,
): RecordScoreResult {
  const now = Date.now();
  const recordedEntry: RankingEntry = {
    id: `run_${now}_${Math.random().toString(36).slice(2, 7)}`,
    name: resolveDisplayName(playerName),
    score: Math.max(0, Math.floor(score)),
    distanceMeters: Math.max(0, Math.floor(distanceMeters)),
    createdAt: now,
  };
  const updated = sortRanking([...currentEntries, recordedEntry]).slice(0, MAX_RANKING_ENTRIES);
  const rankIndex = updated.findIndex((entry) => entry.id === recordedEntry.id);
  void saveState(RANKING_STORAGE_KEY, updated);
  return {
    entries: updated,
    recordedEntry,
    rankIndex,
  };
}

export function updateRankingEntryName(
  currentEntries: RankingEntry[],
  entryId: string,
  newName: string,
): RankingEntry[] {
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
