// Contract tests for the v1 API. The handler runs against a minimal D1 stand-in
// backed by node:sqlite and the real migration files, so the SQL is exercised.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handle, type Env } from '../src/index.ts';

function makeDb(): { env: Env; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(file, dir), 'utf8'));
  }
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async run() {
              const r = sqlite.prepare(sql).run(...(values as (string | number | null)[]));
              return { success: true, meta: { changes: Number(r.changes) } };
            },
          };
        },
      };
    },
  };
  return { env: { DB: db as unknown as D1Database }, sqlite };
}

function validRun(): Record<string, unknown> {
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
    items: [{ key: 'dreamcatcher', count: 1 }, { key: 'whetstone', count: null }],
    melodies: ['Melody_Attack'],
    week: '2026-W47',
  };
}

function post(body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }): Request {
  return new Request('https://api.test/v1/runs', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const NOW = new Date('2026-11-18T12:00:00Z');

test('GET /v1/health answers without touching the database', async () => {
  const res = await handle(new Request('https://api.test/v1/health'), { DB: null as unknown as D1Database });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, api: 1 });
});

test('unknown paths and wrong methods are rejected', async () => {
  const { env } = makeDb();
  assert.equal((await handle(new Request('https://api.test/runs'), env)).status, 404);
  assert.equal((await handle(new Request('https://api.test/v1/runs'), env)).status, 405);
  assert.equal((await handle(post({}, { 'content-type': 'application/json' }).clone(), env)).status, 422);
});

test('a valid run is stored once; a retry is a no-op', async () => {
  const { env, sqlite } = makeDb();
  const first = await handle(post(validRun()), env, NOW);
  assert.equal(first.status, 201);
  assert.deepEqual(await first.json(), { ok: true, duplicate: false });
  const retry = await handle(post(validRun()), env, NOW);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { ok: true, duplicate: true });

  const rows = sqlite.prepare('SELECT * FROM runs').all();
  assert.equal(rows.length, 1);
  const row = rows[0] as Record<string, unknown>;
  assert.equal(row.hero, 'Kintaro');
  assert.equal(row.received_day, '2026-11-18');
  assert.deepEqual(JSON.parse(String(row.items)), [{ key: 'dreamcatcher', count: 1 }, { key: 'whetstone', count: null }]);
  // The table has no column that could hold an address or exact time.
  const columns = sqlite.prepare('PRAGMA table_info(runs)').all().map(c => (c as { name: string }).name);
  assert.ok(!columns.some(c => /ip|addr|ended|timestamp|steam/i.test(c)), columns.join(','));
});

test('transport-level rejections', async () => {
  const { env } = makeDb();
  assert.equal((await handle(post(validRun(), { 'content-type': 'text/plain' }), env)).status, 415);
  assert.equal((await handle(post('{not json'), env)).status, 400);
  assert.equal((await handle(post('x'.repeat(17 * 1024)), env)).status, 413);
});

const MALFORMED: Array<[string, (r: Record<string, unknown>) => void, string]> = [
  ['extra field', r => { r.steam_id = '7656119'; }, 'payload'],
  ['missing field', r => { delete r.week; }, 'payload'],
  ['array payload', () => {}, 'payload'],
  ['schema 2', r => { r.schema = 2; }, 'schema'],
  ['unknown consent', r => { r.consent = 2; }, 'consent'],
  ['skin as hero', r => { r.hero = 'Hero_Kintaro_Raven'; }, 'hero'],
  ['bad result', r => { r.result = 'abandoned'; }, 'result'],
  ['unrounded playtime', r => { r.playtime_s = 2711; }, 'playtime_s'],
  ['negative difficulty', r => { r.difficulty = -1; }, 'difficulty'],
  ['float level', r => { r.level = 30.5; }, 'level'],
  ['memory-order GUID', r => { r.talents = [{ guid: '1a959336337bf04f83d18345aa3bf583', rarity_code: 2 }]; }, 'talents[0].guid'],
  ['uppercase GUID', r => { r.talents = [{ guid: '3693951A-7333-4FF0-83D1-8345AA3BF583', rarity_code: 2 }]; }, 'talents[0].guid'],
  ['duplicate talent', r => { r.talents = [{ guid: '3693951a-7333-4ff0-83d1-8345aa3bf583', rarity_code: 1 }, { guid: '3693951a-7333-4ff0-83d1-8345aa3bf583', rarity_code: 2 }]; }, 'talents'],
  ['talent name smuggled in', r => { r.talents = [{ guid: '3693951a-7333-4ff0-83d1-8345aa3bf583', rarity_code: 2, name: 'x' }]; }, 'talents[0]'],
  ['item count overflow', r => { r.items = [{ key: 'dreamcatcher', count: 70000 }]; }, 'items[0].count'],
  ['display name as item key', r => { r.items = [{ key: 'Dream Catcher', count: 1 }]; }, 'items[0].key'],
  ['too many melodies', r => { r.melodies = Array(13).fill('Melody_Attack'); }, 'melodies'],
  ['timestamp instead of week', r => { r.week = '2026-11-18T12:00:00Z'; }, 'week'],
  ['short install token', r => { r.install = 'abc'; }, 'install'],
];

for (const [name, mutate, field] of MALFORMED) {
  test(`rejects ${name}`, async () => {
    const { env, sqlite } = makeDb();
    const run = validRun();
    mutate(run);
    const res = await handle(post(name === 'array payload' ? [run] : run), env, NOW);
    assert.equal(res.status, 422);
    const body = await res.json() as { field: string };
    assert.equal(body.field, field);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n, 0);
  });
}
