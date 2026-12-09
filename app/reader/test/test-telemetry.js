'use strict';
// Unit tests for app/telemetry.ts and history.ts upload_queue persistence:
//   - strict allowlist payload builder (no PII, ISO week, 10s rounding, canonical GUIDs)
//   - off by default: zero queuing and zero network calls until opt-in
//   - queue persistence across TelemetryManager restarts
//   - 30-day expiry and old-consent-version pruning
//   - opt-out wipes queue and deletes install token
//   - deleteUploadedRuns sends DELETE /v1/runs and rotates token
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { HISTORY_FILE, enqueueUpload, listQueuedUploads } = require('../../history');
const {
  CONSENT_VERSION,
  QUEUE_MAX_AGE_MS,
  TELEMETRY_CONFIG_FILE,
  TelemetryManager,
  buildTelemetryPayload,
  isoWeek,
  loadTelemetryConfig,
} = require('../../telemetry');

function sampleRun(overrides = {}) {
  return {
    v: 1,
    id: 1764400000000,
    ended: '2026-11-29T18:30:00.000Z',
    result: 'victory',
    hero: 'Hero_Kintaro_Raven',
    hero_definition: 'Heroes\\Kintaro.herodef.ot',
    difficulty: 3,
    map: 2,
    map_name: 'Avalon',
    chapter: 3,
    playtime_s: 2714.4,
    level: 30.8,
    score: { total: 42000, details: ['Base'] },
    talents: [
      { name: 'Slash', key: 'Skill_Kintaro_1', guid: '3693951a-7333-4ff0-83d1-8345aa3bf583', rarity: 'Epic', rarity_code: 2 },
      { name: 'Dash', key: 'Skill_Kintaro_2', guid: 'f7f256f1-a580-4d54-8ea3-6e1cc8f0e4eb', rarity: 'Rare', rarity_code: 1 },
    ],
    hero_stats: { vitality: 500 },
    melodies: [{ internal_name: 'Melody_Attack', name: 'Attack', state: 'completed' }],
    damage: { total: 100000 },
    objects: ['a382ca9cc837ef4a867baa03b3a1e325', '00112233445566778899aabbccddeeff'],
    object_counts: [2, null],
    ...overrides,
  };
}

const OBJECT_KEYS = {
  a382ca9cc837ef4a867baa03b3a1e325: 'dreamcatcher',
  '00112233445566778899aabbccddeeff': 'whetstone',
};

function testPayloadBuilder() {
  assert.strictEqual(isoWeek(new Date('2026-11-29T18:30:00.000Z')), '2026-W48');
  assert.strictEqual(isoWeek(new Date('2026-01-01T00:00:00.000Z')), '2026-W01');

  const install = '0123456789abcdef0123456789abcdef';
  const payload = buildTelemetryPayload(sampleRun(), {
    install,
    appVersion: '1.0.0',
    objectKeys: OBJECT_KEYS,
  });
  assert.ok(payload, 'valid run builds a payload');
  assert.deepStrictEqual(Object.keys(payload), [
    'schema', 'consent', 'install', 'app_version', 'hero', 'difficulty', 'result',
    'chapter', 'playtime_s', 'level', 'talents', 'items', 'melodies', 'week',
  ], 'strict 14-field allowlist');
  assert.strictEqual(payload.hero, 'Kintaro', 'uses heroCode, never skin');
  assert.strictEqual(payload.playtime_s, 2710, 'rounded to nearest 10s');
  assert.strictEqual(payload.level, 30, 'floored integer level');
  assert.strictEqual(payload.week, '2026-W48', 'ISO week, not timestamp');
  assert.deepStrictEqual(payload.talents, [
    { guid: '3693951a-7333-4ff0-83d1-8345aa3bf583', rarity_code: 2 },
    { guid: 'f7f256f1-a580-4d54-8ea3-6e1cc8f0e4eb', rarity_code: 1 },
  ]);
  assert.deepStrictEqual(payload.items, [
    { key: 'dreamcatcher', count: 2 },
    { key: 'whetstone', count: null },
  ]);
  assert.deepStrictEqual(payload.melodies, ['Melody_Attack']);

  // Never includes excluded fields
  const serialized = JSON.stringify(payload);
  assert.ok(!serialized.includes('Hero_Kintaro_Raven'));
  assert.ok(!serialized.includes('Avalon'));
  assert.ok(!serialized.includes('42000'));
  assert.ok(!serialized.includes('1764400000000'));

  // Rejects unknown hero or missing talent GUID without fallback
  assert.strictEqual(buildTelemetryPayload(sampleRun({ hero_definition: 'Heroes\\Unknown.herodef.ot' }), { install, appVersion: '1.0.0' }), null);
  assert.strictEqual(buildTelemetryPayload(sampleRun({ talents: [{ name: 'Old', key: 'Skill_Old', rarity_code: 1 }] }), { install, appVersion: '1.0.0' }), null);

  // Fallback talent map resolves legacy runs cleanly
  const legacy = buildTelemetryPayload(
    sampleRun({ talents: [{ name: 'Old', key: 'Skill_Old', rarity_code: 1 }] }),
    { install, appVersion: '1.0.0', objectKeys: OBJECT_KEYS, talentGuids: { Kintaro: { Skill_Old: '3693951a-7333-4ff0-83d1-8345aa3bf583' } } },
  );
  assert.deepStrictEqual(legacy.talents, [{ guid: '3693951a-7333-4ff0-83d1-8345aa3bf583', rarity_code: 1 }]);
}

async function testLifecycleAndQueue() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ravenswatcher-telemetry-'));
  try {
    const historyFile = path.join(dir, HISTORY_FILE);
    const configFile = path.join(dir, TELEMETRY_CONFIG_FILE);
    let clock = Date.parse('2026-11-29T18:00:00.000Z');
    const calls = [];
    let nextResponse = { status: 201, ok: true };
    let failNetwork = false;

    const makeManager = () => new TelemetryManager({
      dataDir: dir,
      historyFile,
      appVersion: '1.0.0',
      apiBase: 'https://api.test',
      now: () => clock,
      getObjectKeys: () => OBJECT_KEYS,
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init.method, body: init.body });
        if (failNetwork) throw new Error('offline');
        return nextResponse;
      },
    });

    // 1. Off by default: needsConsent=true, nothing queued, zero network calls
    let mgr = makeManager();
    let st = mgr.status();
    assert.strictEqual(st.optedIn, false);
    assert.strictEqual(st.needsConsent, true);
    assert.strictEqual(mgr.enqueueRun(sampleRun()), false);
    assert.deepStrictEqual(await mgr.flushQueue(), { sent: 0, dropped: 0, remaining: 0 });
    assert.strictEqual(calls.length, 0, 'zero network calls while opted out');

    // 2. Opt in with backfill of one existing run; offline keeps it persisted across restart
    failNetwork = true;
    const existing = sampleRun({ id: 1764300000000 });
    st = mgr.setConsent(true, { backfill: true, existingRuns: [existing] });
    assert.strictEqual(st.optedIn, true);
    assert.strictEqual(st.needsConsent, false);
    assert.strictEqual(st.queuedCount, 1);
    assert.strictEqual(mgr.enqueueRun(sampleRun({ id: 1764400000000 })), true);
    assert.strictEqual(mgr.enqueueRun(sampleRun({ id: 1764400000000 })), false, 'dedups by run_id');
    assert.deepStrictEqual(await mgr.flushQueue(), { sent: 0, dropped: 0, remaining: 2 });

    // 3. Restart manager: queue and install token persist
    const tokenBefore = loadTelemetryConfig(configFile).installToken;
    assert.match(tokenBefore, /^[0-9a-f]{32}$/);
    mgr = makeManager();
    assert.strictEqual(mgr.status().queuedCount, 2);

    // 4. Prune rows older than 30 days or under old consent version before sending
    enqueueUpload(historyFile, 999, CONSENT_VERSION - 1, '{}', clock);
    enqueueUpload(historyFile, 998, CONSENT_VERSION, '{}', clock - QUEUE_MAX_AGE_MS - 1000);
    assert.strictEqual(listQueuedUploads(historyFile).length, 4);

    failNetwork = false;
    calls.length = 0;
    const flushed = await mgr.flushQueue();
    assert.deepStrictEqual(flushed, { sent: 2, dropped: 2, remaining: 0 });
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[0].url, 'https://api.test/v1/runs');
    assert.strictEqual(calls[0].method, 'POST');

    // 5. Delete uploaded runs sends DELETE /v1/runs with old token and rotates it
    calls.length = 0;
    nextResponse = { status: 200, ok: true };
    const del = await mgr.deleteUploadedRuns();
    assert.strictEqual(del.ok, true);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].method, 'DELETE');
    assert.deepStrictEqual(JSON.parse(calls[0].body), { install: tokenBefore });
    const tokenAfter = loadTelemetryConfig(configFile).installToken;
    assert.notStrictEqual(tokenAfter, tokenBefore, 'install token rotated after deletion');

    // 6. Opting out clears queued rows and deletes install token locally
    mgr.enqueueRun(sampleRun({ id: 1764500000000 }));
    assert.strictEqual(mgr.status().queuedCount, 1);
    st = mgr.setConsent(false);
    assert.strictEqual(st.optedIn, false);
    assert.strictEqual(st.needsConsent, false);
    assert.strictEqual(st.queuedCount, 0);
    assert.strictEqual(st.hasInstallToken, false);
    assert.strictEqual(loadTelemetryConfig(configFile).installToken, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  testPayloadBuilder();
  await testLifecycleAndQueue();
  console.log('test-telemetry: ok (allowlist payload, queue persistence, pruning, opt-out, delete)');
  return 0;
}

module.exports = { main };
if (require.main === module) {
  main().then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
}
