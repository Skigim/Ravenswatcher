// Contract tests for DELETE /v1/runs, 180-day retention pruning, and GET /v1/stats.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handle, type Env } from '../src/index.ts';
import { refreshStats, type StatsSnapshot } from '../src/stats.ts';

function makeDb(): { env: Env; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(file, dir), 'utf8'));
  }
  const stmtFor = (sql: string, values: unknown[]) => ({
    async run() {
      const r = sqlite.prepare(sql).run(...(values as (string | number | null)[]));
      return { success: true, meta: { changes: Number(r.changes) } };
    },
    async all<T>() {
      return { results: sqlite.prepare(sql).all(...(values as (string | number | null)[])) as T[] };
    },
    async first<T>() {
      const row = sqlite.prepare(sql).get(...(values as (string | number | null)[]));
      return (row ?? null) as T | null;
    },
  });
  const db = {
    prepare(sql: string) {
      return {
        ...stmtFor(sql, []),
        bind(...values: unknown[]) {
          return stmtFor(sql, values);
        },
      };
    },
  };
  return { env: { DB: db as unknown as D1Database }, sqlite };
}

function makeRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    consent: 1,
    install: '0123456789abcdef0123456789abcdef',
    app_version: '1.0.0',
    hero: 'Kintaro',
    difficulty: 3,
    result: 'victory',
    chapter: 3,
    playtime_s: 2710,
    level: 30,
    talents: [
      { guid: '3693951a-7333-4ff0-83d1-8345aa3bf583', rarity_code: 2 },
      { guid: 'f7f256f1-a580-4d54-8ea3-6e1cc8f0e4eb', rarity_code: 1 },
    ],
    items: [{ key: 'dreamcatcher', count: 1 }, { key: 'whetstone', count: 2 }],
    melodies: ['Melody_Attack'],
    week: '2026-W47',
    ...overrides,
  };
}

function req(method: string, path: string, body?: unknown): Request {
  return new Request(`https://api.test${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

test('DELETE /v1/runs removes only rows for that install token', async () => {
  const { env, sqlite } = makeDb();
  const tokenA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const tokenB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const now = new Date('2026-11-29T12:00:00Z');

  assert.equal((await handle(req('POST', '/v1/runs', makeRun({ install: tokenA, playtime_s: 1000 })), env, now)).status, 201);
  assert.equal((await handle(req('POST', '/v1/runs', makeRun({ install: tokenA, playtime_s: 1010 })), env, now)).status, 201);
  assert.equal((await handle(req('POST', '/v1/runs', makeRun({ install: tokenB, playtime_s: 1020 })), env, now)).status, 201);

  const del = await handle(req('DELETE', '/v1/runs', { install: tokenA }), env, now);
  assert.equal(del.status, 200);
  assert.deepEqual(await del.json(), { ok: true, deleted: 2 });

  const remaining = sqlite.prepare('SELECT install FROM runs').all() as Array<{ install: string }>;
  assert.deepEqual(remaining.map(r => r.install), [tokenB]);
});

test('DELETE /v1/runs rejects malformed install token or extra fields', async () => {
  const { env } = makeDb();
  assert.equal((await handle(req('DELETE', '/v1/runs', { install: 'short' }), env)).status, 422);
  assert.equal((await handle(req('DELETE', '/v1/runs', { install: 'a'.repeat(32), extra: 1 }), env)).status, 422);
  assert.equal((await handle(new Request('https://api.test/v1/runs', { method: 'DELETE' }), env)).status, 415);
});

test('GET /v1/stats returns an empty snapshot before the first refresh', async () => {
  const { env } = makeDb();
  const res = await handle(req('GET', '/v1/stats'), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
  const body = await res.json() as StatsSnapshot;
  assert.equal(body.generated_at, null);
  assert.equal(body.min_sample, 20);
  assert.equal(body.total_runs, 0);
  assert.deepEqual(body.heroes, []);
  assert.equal((await handle(req('POST', '/v1/stats', {}), env)).status, 405);
});

test('refreshStats prunes rows older than 180 days, enforces min_sample, and hides install tokens', async () => {
  const { env, sqlite } = makeDb();
  const now = new Date('2026-11-29T04:00:00Z');
  const oldDate = new Date('2026-05-01T04:00:00Z'); // > 180 days before 2026-11-29
  const recentDate = new Date('2026-11-20T04:00:00Z');

  // 2 expired runs that must be pruned
  for (let i = 0; i < 2; i++) {
    await handle(req('POST', '/v1/runs', makeRun({ hero: 'Aladdin', playtime_s: 100 + i * 10 })), env, oldDate);
  }

  // 20 Kintaro runs (12 wins, 8 defeats) -> meets min_sample=20
  for (let i = 0; i < 20; i++) {
    const run = makeRun({
      install: i.toString(16).padStart(32, '0'),
      hero: 'Kintaro',
      difficulty: 3,
      result: i < 12 ? 'victory' : 'defeat',
      playtime_s: 1000 + i * 10,
      items: i < 5
        ? [{ key: 'dreamcatcher', count: 1 }, { key: 'rareitem', count: 1 }]
        : [{ key: 'dreamcatcher', count: 1 }, { key: 'whetstone', count: 1 }],
    });
    assert.equal((await handle(req('POST', '/v1/runs', run), env, recentDate)).status, 201);
  }

  // 5 Red runs -> below min_sample=20, must be omitted from heroes
  for (let i = 0; i < 5; i++) {
    await handle(req('POST', '/v1/runs', makeRun({ hero: 'Red', playtime_s: 500 + i * 10 })), env, recentDate);
  }

  const { pruned, snapshot } = await refreshStats(env.DB, now);
  assert.equal(pruned, 2);
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n, 25);

  assert.equal(snapshot.total_runs, 25);
  assert.equal(snapshot.heroes.length, 1);
  const kintaro = snapshot.heroes[0]!;
  assert.equal(kintaro.hero, 'Kintaro');
  assert.equal(kintaro.runs, 20);
  assert.equal(kintaro.wins, 12);
  assert.equal(kintaro.win_rate, 0.6);
  assert.equal(kintaro.pick_rate, 0.8);
  assert.deepEqual(kintaro.by_difficulty, [{ difficulty: 3, runs: 20, wins: 12, win_rate: 0.6 }]);

  // dreamcatcher appeared in 20/20 runs; whetstone in 15/20 (< 20, omitted); rareitem in 5/20 (< 20, omitted)
  assert.deepEqual(kintaro.items, [{ key: 'dreamcatcher', runs: 20, wins: 12, pick_rate: 1, win_rate: 0.6 }]);
  assert.equal(kintaro.talents.length, 2);
  assert.ok(kintaro.pairs.some(p => p.kind === 'talent-item' && p.b === 'dreamcatcher' && p.runs === 20));
  assert.ok(!kintaro.pairs.some(p => p.b === 'whetstone' || p.b === 'rareitem'));

  // GET /v1/stats serves the cached snapshot and never leaks install tokens
  const res = await handle(req('GET', '/v1/stats'), env);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes('00000000000000000000000000000000'));
  assert.deepEqual(JSON.parse(text), snapshot);
});
