// Payload validation for POST /v1/runs, consent version 1.
// The allowlist and its reasons live in plans/telemetry-privacy.md. A payload
// with any unknown, missing or out-of-range field is rejected, never clamped:
// silently repairing client data would hide reader bugs in the aggregates.

export const SCHEMA = 1;
export const CONSENT_VERSIONS: ReadonlySet<number> = new Set([1]);

/** heroCode() of each hero definition in the cooked game files. */
export const HEROES: ReadonlySet<string> = new Set([
  'Aladdin', 'Beowulf', 'Carmilla', 'Geppetto', 'Juliet', 'Kintaro', 'Melusine',
  'Merlin', 'Piper', 'Red', 'Romeo', 'Snow_Queen', 'Sun_Wukong',
]);

export interface TalentPick { guid: string; rarity_code: number }
export interface ItemPick { key: string; count: number | null }

export interface RunPayload {
  schema: 1;
  consent: number;
  install: string;
  app_version: string;
  hero: string;
  difficulty: number | null;
  result: 'victory' | 'defeat';
  chapter: number | null;
  playtime_s: number;
  level: number;
  talents: TalentPick[];
  items: ItemPick[];
  melodies: string[];
  week: string;
}

export type Validation =
  | { ok: true; run: RunPayload }
  | { ok: false; field: string; reason: string };

const FIELDS = [
  'schema', 'consent', 'install', 'app_version', 'hero', 'difficulty', 'result',
  'chapter', 'playtime_s', 'level', 'talents', 'items', 'melodies', 'week',
] as const;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTALL = /^[0-9a-f]{32}$/;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const ITEM_KEY = /^[a-z0-9]{1,64}$/;
const MELODY = /^[A-Za-z0-9_]{1,64}$/;
const WEEK = /^(20\d\d)-W(0[1-9]|[1-4]\d|5[0-3])$/;

class Reject extends Error {
  readonly field: string;
  constructor(field: string, reason: string) {
    super(reason);
    this.field = field;
  }
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function int(field: string, x: unknown, min: number, max: number): number {
  if (typeof x !== 'number' || !Number.isInteger(x)) throw new Reject(field, 'not an integer');
  if (x < min || x > max) throw new Reject(field, `outside ${min}..${max}`);
  return x;
}

function nullableInt(field: string, x: unknown, min: number, max: number): number | null {
  return x === null ? null : int(field, x, min, max);
}

function text(field: string, x: unknown, pattern: RegExp): string {
  if (typeof x !== 'string' || !pattern.test(x)) throw new Reject(field, 'malformed');
  return x;
}

function list(field: string, x: unknown, max: number): unknown[] {
  if (!Array.isArray(x)) throw new Reject(field, 'not an array');
  if (x.length > max) throw new Reject(field, `more than ${max} entries`);
  return x;
}

function exactKeys(field: string, x: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isObject(x)) throw new Reject(field, 'not an object');
  const extra = Object.keys(x).filter(k => !keys.includes(k));
  if (extra.length) throw new Reject(field, `unknown field ${extra[0]}`);
  const missing = keys.filter(k => !(k in x));
  if (missing.length) throw new Reject(field, `missing field ${missing[0]}`);
  return x;
}

export type InstallValidation =
  | { ok: true; install: string }
  | { ok: false; field: string; reason: string };

export function validateInstallDelete(body: unknown): InstallValidation {
  try {
    const p = exactKeys('payload', body, ['install']);
    return { ok: true, install: text('install', p.install, INSTALL) };
  } catch (e) {
    if (e instanceof Reject) return { ok: false, field: e.field, reason: e.message };
    throw e;
  }
}

export function validateRun(body: unknown): Validation {
  try {
    const p = exactKeys('payload', body, FIELDS);
    if (p.schema !== SCHEMA) throw new Reject('schema', 'unsupported schema');
    const consent = int('consent', p.consent, 1, 1000);
    if (!CONSENT_VERSIONS.has(consent)) throw new Reject('consent', 'unknown consent version');
    const hero = typeof p.hero === 'string' && HEROES.has(p.hero) ? p.hero : null;
    if (hero === null) throw new Reject('hero', 'unknown hero');
    if (p.result !== 'victory' && p.result !== 'defeat') throw new Reject('result', 'not victory or defeat');
    const playtime = int('playtime_s', p.playtime_s, 0, 24 * 3600);
    if (playtime % 10 !== 0) throw new Reject('playtime_s', 'not rounded to 10 s');

    const talents = list('talents', p.talents, 40).map((t, i) => {
      const o = exactKeys(`talents[${i}]`, t, ['guid', 'rarity_code']);
      return {
        guid: text(`talents[${i}].guid`, o.guid, GUID),
        rarity_code: int(`talents[${i}].rarity_code`, o.rarity_code, 0, 10),
      };
    });
    if (new Set(talents.map(t => t.guid)).size !== talents.length) throw new Reject('talents', 'duplicate GUID');

    const items = list('items', p.items, 200).map((t, i) => {
      const o = exactKeys(`items[${i}]`, t, ['key', 'count']);
      return {
        key: text(`items[${i}].key`, o.key, ITEM_KEY),
        count: nullableInt(`items[${i}].count`, o.count, 0, 65535),
      };
    });

    const melodies = list('melodies', p.melodies, 12).map((m, i) => text(`melodies[${i}]`, m, MELODY));

    return {
      ok: true,
      run: {
        schema: SCHEMA,
        consent,
        install: text('install', p.install, INSTALL),
        app_version: text('app_version', p.app_version, VERSION),
        hero,
        difficulty: nullableInt('difficulty', p.difficulty, 0, 20),
        result: p.result,
        chapter: nullableInt('chapter', p.chapter, 0, 10),
        playtime_s: playtime,
        level: int('level', p.level, 1, 100),
        talents,
        items,
        melodies,
        week: text('week', p.week, WEEK),
      },
    };
  } catch (e) {
    if (e instanceof Reject) return { ok: false, field: e.field, reason: e.message };
    throw e;
  }
}
