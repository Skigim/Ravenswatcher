// Ravenswatcher API, version 1. Endpoints:
//   GET    /v1/health  liveness, no database access
//   POST   /v1/runs    one validated run per request (plans/telemetry-privacy.md)
//   DELETE /v1/runs    delete all raw runs for an install token
//   GET    /v1/stats   cached aggregate snapshot (min sample size enforced)
// Nothing here reads or stores the client IP.
import { validateInstallDelete, validateRun, type RunPayload } from './validate.ts';
import { loadStatsSnapshot, refreshStats } from './stats.ts';

export interface Env {
  DB: D1Database;
}

const MAX_BODY = 16 * 1024;

function json(status: number, body: unknown, cacheControl = 'no-store'): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': cacheControl },
  });
}

async function sha256(textValue: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(textValue));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function readBody(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const type = request.headers.get('content-type') ?? '';
  if (!/^application\/json\b/i.test(type)) {
    return { ok: false, response: json(415, { error: 'content-type must be application/json' }) };
  }
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY) return { ok: false, response: json(413, { error: 'body too large' }) };
  const raw = await request.text();
  if (raw.length > MAX_BODY) return { ok: false, response: json(413, { error: 'body too large' }) };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, response: json(400, { error: 'invalid JSON' }) };
  }
}

async function insertRun(db: D1Database, run: RunPayload, receivedDay: string): Promise<boolean> {
  // validateRun builds the object in a fixed key order, so this is canonical.
  const hash = await sha256(JSON.stringify(run));
  const result = await db.prepare(
    `INSERT OR IGNORE INTO runs
       (install, payload_hash, consent, app_version, week, received_day, hero, difficulty,
        result, chapter, playtime_s, level, talents, items, melodies)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    run.install, hash, run.consent, run.app_version, run.week, receivedDay, run.hero, run.difficulty,
    run.result, run.chapter, run.playtime_s, run.level,
    JSON.stringify(run.talents), JSON.stringify(run.items), JSON.stringify(run.melodies),
  ).run();
  return result.meta.changes > 0;
}

export async function handle(request: Request, env: Env, now: Date = new Date()): Promise<Response> {
  const { pathname } = new URL(request.url);

  if (pathname === '/v1/health') {
    if (request.method !== 'GET') return json(405, { error: 'method not allowed' });
    return json(200, { ok: true, api: 1 });
  }

  if (pathname === '/v1/runs') {
    if (request.method === 'POST') {
      const body = await readBody(request);
      if (!body.ok) return body.response;
      const checked = validateRun(body.value);
      if (!checked.ok) return json(422, { error: 'invalid payload', field: checked.field, reason: checked.reason });
      const inserted = await insertRun(env.DB, checked.run, now.toISOString().slice(0, 10));
      return json(inserted ? 201 : 200, { ok: true, duplicate: !inserted });
    }
    if (request.method === 'DELETE') {
      const body = await readBody(request);
      if (!body.ok) return body.response;
      const checked = validateInstallDelete(body.value);
      if (!checked.ok) return json(422, { error: 'invalid payload', field: checked.field, reason: checked.reason });
      const res = await env.DB.prepare('DELETE FROM runs WHERE install = ?').bind(checked.install).run();
      return json(200, { ok: true, deleted: res.meta.changes ?? 0 });
    }
    return json(405, { error: 'method not allowed' });
  }

  if (pathname === '/v1/stats') {
    if (request.method !== 'GET') return json(405, { error: 'method not allowed' });
    const snapshot = await loadStatsSnapshot(env.DB);
    return json(200, snapshot, 'public, max-age=300');
  }

  return json(404, { error: 'not found' });
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env);
  },
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await refreshStats(env.DB, new Date());
  },
} satisfies ExportedHandler<Env>;
