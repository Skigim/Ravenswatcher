// Opt-in anonymous run telemetry client (plans/telemetry-privacy.md).
//
// Principles enforced in code:
//   - Off by default: nothing is built, queued, or sent unless optedIn === true
//     and consentVersion === CONSENT_VERSION.
//   - Allowlist, not denylist: buildTelemetryPayload extracts only the 14 fields
//     approved for consent version 1 after validating the run with validateStoredRow.
//   - Install token (128 random bits) is stored in telemetry-consent.json next to
//     run-history.sqlite, never inside the history database.
//   - Opting out stops uploads immediately, drops the local queue, and deletes
//     the install token locally.

import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'node:crypto';
import {
  clearUploadQueue,
  deleteQueuedUpload,
  enqueueUpload,
  listQueuedUploads,
  pruneQueuedUploads,
} from './history';
import type { StoredRun } from './history';
import { validateStoredRow } from './history-record';
import { heroCode } from './reader/runs';

export const TELEMETRY_SCHEMA = 1;
export const CONSENT_VERSION = 1;
export const QUEUE_MAX_AGE_MS = 30 * 86_400_000;
export const TELEMETRY_CONFIG_FILE = 'telemetry-consent.json';

export const KNOWN_HEROES: ReadonlySet<string> = new Set([
  'Aladdin', 'Beowulf', 'Carmilla', 'Geppetto', 'Juliet', 'Kintaro', 'Melusine',
  'Merlin', 'Piper', 'Red', 'Romeo', 'Snow_Queen', 'Sun_Wukong',
]);

const GUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTALL_HEX = /^[0-9a-f]{32}$/;
const VERSION_TEXT = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const ITEM_KEY = /^[a-z0-9]{1,64}$/;
const MELODY_NAME = /^[A-Za-z0-9_]{1,64}$/;

export interface TalentPick {
  guid: string;
  rarity_code: number;
}

export interface ItemPick {
  key: string;
  count: number | null;
}

export interface TelemetryPayload {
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

export interface TelemetryConfig {
  /** null = never asked yet; true = opted in; false = opted out. */
  optedIn: boolean | null;
  consentVersion: number;
  installToken: string | null;
  backfilled: boolean;
}

/** Public view sent to the renderer (never exposes the install token). */
export interface TelemetryStatus {
  optedIn: boolean;
  needsConsent: boolean;
  consentVersion: number;
  queuedCount: number;
  hasInstallToken: boolean;
  configured: boolean;
}

export interface PayloadBuildOptions {
  install: string;
  appVersion: string;
  /** Map from memory-order object GUID hex -> canonical item key (e.g. 'dreamcatcher'). */
  objectKeys?: Readonly<Record<string, string>>;
  /** Optional fallback map hero -> (talent key -> canonical text GUID) for pre-1.0 runs. */
  talentGuids?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export type FetchLike = (input: string, init?: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}) => Promise<{ status: number; ok: boolean }>;

export interface TelemetryManagerOptions {
  dataDir: string;
  historyFile: string;
  appVersion: string;
  apiBase?: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  getObjectKeys?: () => Readonly<Record<string, string>>;
  getTalentGuids?: () => Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** ISO 8601 week string in UTC, e.g. '2026-W47'. */
export function isoWeek(date: Date): string {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7; // Mon=1 .. Sun=7
  utc.setUTCDate(utc.getUTCDate() + 4 - day); // nearest Thursday
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((utc.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/**
 * Strict allowlist payload builder matching plans/telemetry-privacy.md and
 * server/src/validate.ts. Returns null when a run is missing required fields
 * or contains unresolvable talents — never guesses or fabricates data.
 */
export function buildTelemetryPayload(
  run: unknown,
  opts: PayloadBuildOptions,
): TelemetryPayload | null {
  if (!INSTALL_HEX.test(opts.install)) return null;
  if (!VERSION_TEXT.test(opts.appVersion)) return null;

  const validated = validateStoredRow(run);
  if (!validated.ok) return null;
  const vr = validated.run;
  if (vr.result !== 'victory' && vr.result !== 'defeat') return null;
  if (vr.endedAt === null) return null;
  if (vr.durationS === null) return null;

  const raw = run as Record<string, unknown>;
  const heroDef = typeof raw.hero_definition === 'string' ? raw.hero_definition : '';
  const hero = heroDef ? heroCode(heroDef) : '';
  if (!KNOWN_HEROES.has(hero)) return null;

  if (vr.difficulty !== null && (vr.difficulty < 0 || vr.difficulty > 20)) return null;
  if (vr.chapter !== null && (vr.chapter < 0 || vr.chapter > 10)) return null;

  const playtime = Math.round(vr.durationS / 10) * 10;
  if (!Number.isInteger(playtime) || playtime < 0 || playtime > 24 * 3600) return null;

  const rawLevel = typeof raw.level === 'number' && Number.isFinite(raw.level) ? Math.floor(raw.level) : null;
  if (rawLevel === null || rawLevel < 1 || rawLevel > 100) return null;

  // Talents: must resolve every selected talent to a canonical lowercase hyphenated GUID.
  const talents: TalentPick[] = [];
  const seenTalents = new Set<string>();
  const rawTalents = raw.talents;
  if (rawTalents !== null && rawTalents !== undefined) {
    if (!Array.isArray(rawTalents) || rawTalents.length > 40) return null;
    const heroFallback = opts.talentGuids?.[hero];
    for (const entry of rawTalents) {
      if (!isObject(entry)) return null;
      const rarityCode = entry.rarity_code;
      if (typeof rarityCode !== 'number' || !Number.isInteger(rarityCode) || rarityCode < 0 || rarityCode > 10) {
        return null;
      }
      let guid = typeof entry.guid === 'string' ? entry.guid.toLowerCase() : '';
      if (!GUID_TEXT.test(guid) && typeof entry.key === 'string' && heroFallback) {
        guid = (heroFallback[entry.key] ?? '').toLowerCase();
      }
      if (!GUID_TEXT.test(guid)) return null;
      if (seenTalents.has(guid)) return null;
      seenTalents.add(guid);
      talents.push({ guid, rarity_code: rarityCode });
    }
  }

  // Items: map memory-order object GUIDs via objectKeys (or accept an already-resolved item key).
  const items: ItemPick[] = [];
  const rawObjects = raw.objects;
  const rawCounts = Array.isArray(raw.object_counts) ? raw.object_counts : null;
  if (rawObjects !== null && rawObjects !== undefined) {
    if (!Array.isArray(rawObjects) || rawObjects.length > 200) return null;
    for (let i = 0; i < rawObjects.length; i++) {
      const obj = rawObjects[i];
      if (typeof obj !== 'string') continue;
      const mapped = opts.objectKeys?.[obj] ?? opts.objectKeys?.[obj.toLowerCase()] ?? (ITEM_KEY.test(obj) ? obj : null);
      if (!mapped || !ITEM_KEY.test(mapped)) continue;
      let count: number | null = null;
      if (rawCounts && i < rawCounts.length) {
        const c = rawCounts[i];
        if (typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= 65535) count = c;
      }
      items.push({ key: mapped, count });
    }
  }

  // Melodies: internal_name only.
  const melodies: string[] = [];
  const rawMelodies = raw.melodies;
  if (Array.isArray(rawMelodies)) {
    for (const m of rawMelodies) {
      if (melodies.length >= 12) break;
      const name = isObject(m) && typeof m.internal_name === 'string'
        ? m.internal_name
        : (typeof m === 'string' ? m : null);
      if (name && MELODY_NAME.test(name)) melodies.push(name);
    }
  }

  return {
    schema: TELEMETRY_SCHEMA,
    consent: CONSENT_VERSION,
    install: opts.install,
    app_version: opts.appVersion,
    hero,
    difficulty: vr.difficulty,
    result: vr.result,
    chapter: vr.chapter,
    playtime_s: playtime,
    level: rawLevel,
    talents,
    items,
    melodies,
    week: isoWeek(new Date(vr.endedAt)),
  };
}

function defaultConfig(): TelemetryConfig {
  return { optedIn: null, consentVersion: 0, installToken: null, backfilled: false };
}

export function loadTelemetryConfig(file: string): TelemetryConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!isObject(raw)) return defaultConfig();
    const optedIn = raw.optedIn === true || raw.optedIn === false ? raw.optedIn : null;
    const consentVersion = typeof raw.consentVersion === 'number' && Number.isInteger(raw.consentVersion) && raw.consentVersion >= 0
      ? raw.consentVersion
      : 0;
    const installToken = typeof raw.installToken === 'string' && INSTALL_HEX.test(raw.installToken)
      ? raw.installToken
      : null;
    const backfilled = raw.backfilled === true;
    return { optedIn, consentVersion, installToken, backfilled };
  } catch {
    return defaultConfig();
  }
}

export function saveTelemetryConfig(file: string, config: TelemetryConfig): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

export class TelemetryManager {
  private readonly configFile: string;
  private readonly historyFile: string;
  private readonly appVersion: string;
  private readonly apiBase: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly getObjectKeys: () => Readonly<Record<string, string>>;
  private readonly getTalentGuids: () => Readonly<Record<string, Readonly<Record<string, string>>>>;
  private config: TelemetryConfig;
  private flushing = false;

  constructor(opts: TelemetryManagerOptions) {
    this.configFile = path.join(opts.dataDir, TELEMETRY_CONFIG_FILE);
    this.historyFile = opts.historyFile;
    this.appVersion = opts.appVersion;
    this.apiBase = (opts.apiBase ?? process.env.RAVENSWATCHER_API_URL ?? '').replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
    this.now = opts.now ?? Date.now;
    this.getObjectKeys = opts.getObjectKeys ?? (() => ({}));
    this.getTalentGuids = opts.getTalentGuids ?? (() => ({}));
    this.config = loadTelemetryConfig(this.configFile);
  }

  private isActive(): boolean {
    return this.config.optedIn === true
      && this.config.consentVersion === CONSENT_VERSION
      && this.config.installToken !== null;
  }

  status(): TelemetryStatus {
    const needsConsent = this.config.optedIn === null
      || (this.config.optedIn === true && this.config.consentVersion !== CONSENT_VERSION);
    let queuedCount = 0;
    try {
      queuedCount = listQueuedUploads(this.historyFile).length;
    } catch { /* history db may not exist yet */ }
    return {
      optedIn: this.isActive(),
      needsConsent,
      consentVersion: this.config.consentVersion,
      queuedCount,
      hasInstallToken: this.config.installToken !== null,
      configured: this.apiBase !== '',
    };
  }

  /** Record the player's consent choice. Opting out immediately clears queue and token. */
  setConsent(optIn: boolean, options?: { backfill?: boolean; existingRuns?: readonly StoredRun[] }): TelemetryStatus {
    if (!optIn) {
      this.config = { optedIn: false, consentVersion: 0, installToken: null, backfilled: false };
      saveTelemetryConfig(this.configFile, this.config);
      clearUploadQueue(this.historyFile);
      return this.status();
    }

    const token = this.config.installToken ?? randomBytes(16).toString('hex');
    const doBackfill = options?.backfill === true && !this.config.backfilled;
    this.config = {
      optedIn: true,
      consentVersion: CONSENT_VERSION,
      installToken: token,
      backfilled: this.config.backfilled || doBackfill,
    };
    saveTelemetryConfig(this.configFile, this.config);

    if (doBackfill && options?.existingRuns) {
      for (const run of options.existingRuns) {
        this.enqueueRun(run);
      }
    }
    return this.status();
  }

  /** Build and queue one completed run if and only if consent is currently active. */
  enqueueRun(run: unknown): boolean {
    if (!this.isActive() || !this.config.installToken) return false;
    const payload = buildTelemetryPayload(run, {
      install: this.config.installToken,
      appVersion: this.appVersion,
      objectKeys: this.getObjectKeys(),
      talentGuids: this.getTalentGuids(),
    });
    if (!payload) return false;
    const runId = isObject(run) && typeof run.id === 'number' && Number.isSafeInteger(run.id) ? run.id : null;
    return enqueueUpload(this.historyFile, runId, CONSENT_VERSION, JSON.stringify(payload), this.now());
  }

  /** Send queued runs to POST /v1/runs. Safe to call when offline or unconfigured. */
  async flushQueue(): Promise<{ sent: number; dropped: number; remaining: number }> {
    if (this.flushing) {
      return { sent: 0, dropped: 0, remaining: listQueuedUploads(this.historyFile).length };
    }
    if (!this.isActive()) {
      return { sent: 0, dropped: 0, remaining: listQueuedUploads(this.historyFile).length };
    }
    const pruned = pruneQueuedUploads(this.historyFile, QUEUE_MAX_AGE_MS, CONSENT_VERSION, this.now());
    if (!this.apiBase) {
      return { sent: 0, dropped: pruned, remaining: listQueuedUploads(this.historyFile).length };
    }

    this.flushing = true;
    let sent = 0;
    let dropped = pruned;
    try {
      const items = listQueuedUploads(this.historyFile);
      for (const item of items) {
        if (!this.isActive()) break;
        let res: { status: number; ok: boolean };
        try {
          res = await this.fetchImpl(`${this.apiBase}/v1/runs`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: item.payload,
          });
        } catch {
          // Network unreachable: keep remaining items queued for next launch.
          break;
        }
        if (res.status === 200 || res.status === 201) {
          deleteQueuedUpload(this.historyFile, item.id);
          sent++;
        } else if (res.status === 400 || res.status === 413 || res.status === 415 || res.status === 422) {
          // Permanent payload rejection; retrying would never succeed.
          deleteQueuedUpload(this.historyFile, item.id);
          dropped++;
        } else {
          // 429 or 5xx: retry later.
          break;
        }
      }
      return { sent, dropped, remaining: listQueuedUploads(this.historyFile).length };
    } finally {
      this.flushing = false;
    }
  }

  /**
   * Send DELETE /v1/runs for the current install token, clear the local queue,
   * and rotate/discard the install token.
   */
  async deleteUploadedRuns(): Promise<{ ok: true; status: TelemetryStatus } | { ok: false; error: string }> {
    const token = this.config.installToken;
    if (token && this.apiBase) {
      try {
        const res = await this.fetchImpl(`${this.apiBase}/v1/runs`, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ install: token }),
        });
        if (!res.ok) {
          return { ok: false, error: `Deletion failed (HTTP ${res.status}).` };
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    clearUploadQueue(this.historyFile);
    this.config = {
      optedIn: this.config.optedIn,
      consentVersion: this.config.optedIn === true ? CONSENT_VERSION : 0,
      installToken: this.config.optedIn === true ? randomBytes(16).toString('hex') : null,
      backfilled: false,
    };
    saveTelemetryConfig(this.configFile, this.config);
    return { ok: true, status: this.status() };
  }
}
