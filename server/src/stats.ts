// Nightly aggregation and 180-day raw-row retention for GET /v1/stats.
// Privacy guarantees (plans/telemetry-privacy.md):
//   - Only aggregate counts and rates leave the server; never install tokens or single runs.
//   - Every cell below `minSample` (default 20) is omitted so rare combinations cannot single out a player.
//   - Raw rows older than `retentionDays` (default 180) are pruned before aggregation.

import type { ItemPick, TalentPick } from './validate.ts';

export const DEFAULT_RETENTION_DAYS = 180;
export const DEFAULT_MIN_SAMPLE = 20;

export interface DifficultyStat {
  difficulty: number;
  runs: number;
  wins: number;
  win_rate: number;
}

export interface TalentStat {
  guid: string;
  runs: number;
  wins: number;
  pick_rate: number;
  win_rate: number;
}

export interface ItemStat {
  key: string;
  runs: number;
  wins: number;
  pick_rate: number;
  win_rate: number;
}

export interface CooccurrenceStat {
  kind: 'talent-talent' | 'talent-item' | 'item-item';
  a: string;
  b: string;
  runs: number;
  wins: number;
  pick_rate: number;
  win_rate: number;
}

export interface HeroStats {
  hero: string;
  runs: number;
  wins: number;
  pick_rate: number;
  win_rate: number;
  by_difficulty: DifficultyStat[];
  talents: TalentStat[];
  items: ItemStat[];
  pairs: CooccurrenceStat[];
}

export interface StatsSnapshot {
  schema: 1;
  generated_at: string | null;
  window_days: number;
  min_sample: number;
  total_runs: number;
  heroes: HeroStats[];
}

interface RawRunRow {
  hero: string;
  difficulty: number | null;
  result: string;
  talents: string;
  items: string;
}

interface Counter {
  runs: number;
  wins: number;
}

function bump(map: Map<string, Counter>, key: string, won: boolean): void {
  let c = map.get(key);
  if (!c) {
    c = { runs: 0, wins: 0 };
    map.set(key, c);
  }
  c.runs++;
  if (won) c.wins++;
}

function rate(num: number, den: number): number {
  return den > 0 ? Math.round((num / den) * 10000) / 10000 : 0;
}

export function emptySnapshot(minSample = DEFAULT_MIN_SAMPLE, windowDays = DEFAULT_RETENTION_DAYS): StatsSnapshot {
  return {
    schema: 1,
    generated_at: null,
    window_days: windowDays,
    min_sample: minSample,
    total_runs: 0,
    heroes: [],
  };
}

export async function pruneExpiredRuns(
  db: D1Database,
  now: Date = new Date(),
  retentionDays: number = DEFAULT_RETENTION_DAYS,
): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString().slice(0, 10);
  const res = await db.prepare('DELETE FROM runs WHERE received_day < ?').bind(cutoff).run();
  return res.meta.changes ?? 0;
}

export async function computeAggregates(
  db: D1Database,
  now: Date = new Date(),
  minSample: number = DEFAULT_MIN_SAMPLE,
  windowDays: number = DEFAULT_RETENTION_DAYS,
): Promise<StatsSnapshot> {
  const { results } = await db
    .prepare('SELECT hero, difficulty, result, talents, items FROM runs')
    .all<RawRunRow>();

  const rows = results ?? [];
  const totalRuns = rows.length;

  interface HeroBucket {
    runs: number;
    wins: number;
    byDifficulty: Map<number, Counter>;
    talents: Map<string, Counter>;
    items: Map<string, Counter>;
    pairs: Map<string, { kind: CooccurrenceStat['kind']; a: string; b: string; runs: number; wins: number }>;
  }

  const byHero = new Map<string, HeroBucket>();

  for (const row of rows) {
    const won = row.result === 'victory';
    let bucket = byHero.get(row.hero);
    if (!bucket) {
      bucket = {
        runs: 0,
        wins: 0,
        byDifficulty: new Map(),
        talents: new Map(),
        items: new Map(),
        pairs: new Map(),
      };
      byHero.set(row.hero, bucket);
    }
    bucket.runs++;
    if (won) bucket.wins++;

    if (row.difficulty !== null && row.difficulty !== undefined) {
      let dc = bucket.byDifficulty.get(row.difficulty);
      if (!dc) {
        dc = { runs: 0, wins: 0 };
        bucket.byDifficulty.set(row.difficulty, dc);
      }
      dc.runs++;
      if (won) dc.wins++;
    }

    let talentGuids: string[] = [];
    try {
      const parsed = JSON.parse(row.talents) as TalentPick[];
      talentGuids = [...new Set(parsed.map(t => t.guid))].sort();
    } catch { /* ignore corrupted row */ }

    let itemKeys: string[] = [];
    try {
      const parsed = JSON.parse(row.items) as ItemPick[];
      itemKeys = [...new Set(parsed.map(i => i.key))].sort();
    } catch { /* ignore corrupted row */ }

    for (const guid of talentGuids) bump(bucket.talents, guid, won);
    for (const key of itemKeys) bump(bucket.items, key, won);

    const addPair = (kind: CooccurrenceStat['kind'], a: string, b: string) => {
      const id = `${kind}|${a}|${b}`;
      let p = bucket!.pairs.get(id);
      if (!p) {
        p = { kind, a, b, runs: 0, wins: 0 };
        bucket!.pairs.set(id, p);
      }
      p.runs++;
      if (won) p.wins++;
    };

    for (let i = 0; i < talentGuids.length; i++) {
      for (let j = i + 1; j < talentGuids.length; j++) {
        addPair('talent-talent', talentGuids[i]!, talentGuids[j]!);
      }
      for (const key of itemKeys) {
        addPair('talent-item', talentGuids[i]!, key);
      }
    }
    for (let i = 0; i < itemKeys.length; i++) {
      for (let j = i + 1; j < itemKeys.length; j++) {
        addPair('item-item', itemKeys[i]!, itemKeys[j]!);
      }
    }
  }

  const heroes: HeroStats[] = [];
  for (const [hero, bucket] of [...byHero.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (bucket.runs < minSample) continue;

    const by_difficulty: DifficultyStat[] = [...bucket.byDifficulty.entries()]
      .filter(([, c]) => c.runs >= minSample)
      .sort((a, b) => a[0] - b[0])
      .map(([difficulty, c]) => ({
        difficulty,
        runs: c.runs,
        wins: c.wins,
        win_rate: rate(c.wins, c.runs),
      }));

    const talents: TalentStat[] = [...bucket.talents.entries()]
      .filter(([, c]) => c.runs >= minSample)
      .sort((a, b) => b[1].runs - a[1].runs || a[0].localeCompare(b[0]))
      .map(([guid, c]) => ({
        guid,
        runs: c.runs,
        wins: c.wins,
        pick_rate: rate(c.runs, bucket.runs),
        win_rate: rate(c.wins, c.runs),
      }));

    const items: ItemStat[] = [...bucket.items.entries()]
      .filter(([, c]) => c.runs >= minSample)
      .sort((a, b) => b[1].runs - a[1].runs || a[0].localeCompare(b[0]))
      .map(([key, c]) => ({
        key,
        runs: c.runs,
        wins: c.wins,
        pick_rate: rate(c.runs, bucket.runs),
        win_rate: rate(c.wins, c.runs),
      }));

    const pairs: CooccurrenceStat[] = [...bucket.pairs.values()]
      .filter(p => p.runs >= minSample)
      .sort((a, b) => b.runs - a.runs || a.kind.localeCompare(b.kind) || a.a.localeCompare(b.a) || a.b.localeCompare(b.b))
      .map(p => ({
        kind: p.kind,
        a: p.a,
        b: p.b,
        runs: p.runs,
        wins: p.wins,
        pick_rate: rate(p.runs, bucket.runs),
        win_rate: rate(p.wins, p.runs),
      }));

    heroes.push({
      hero,
      runs: bucket.runs,
      wins: bucket.wins,
      pick_rate: rate(bucket.runs, totalRuns),
      win_rate: rate(bucket.wins, bucket.runs),
      by_difficulty,
      talents,
      items,
      pairs,
    });
  }

  return {
    schema: 1,
    generated_at: now.toISOString(),
    window_days: windowDays,
    min_sample: minSample,
    total_runs: totalRuns >= minSample ? totalRuns : 0,
    heroes,
  };
}

export async function refreshStats(
  db: D1Database,
  now: Date = new Date(),
  options?: { retentionDays?: number; minSample?: number },
): Promise<{ pruned: number; snapshot: StatsSnapshot }> {
  const retentionDays = options?.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const minSample = options?.minSample ?? DEFAULT_MIN_SAMPLE;
  const pruned = await pruneExpiredRuns(db, now, retentionDays);
  const snapshot = await computeAggregates(db, now, minSample, retentionDays);
  await db.prepare(
    `INSERT INTO stats_snapshots (id, generated_at, min_sample, payload)
     VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       generated_at = excluded.generated_at,
       min_sample = excluded.min_sample,
       payload = excluded.payload`,
  ).bind(snapshot.generated_at ?? now.toISOString(), minSample, JSON.stringify(snapshot)).run();
  return { pruned, snapshot };
}

export async function loadStatsSnapshot(db: D1Database): Promise<StatsSnapshot> {
  const row = await db.prepare('SELECT payload FROM stats_snapshots WHERE id = 1').first<{ payload: string }>();
  if (!row) return emptySnapshot();
  return JSON.parse(row.payload) as StatsSnapshot;
}
