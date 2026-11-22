-- Raw uploaded runs (consent version 1). See plans/telemetry-privacy.md.
-- No IP, timestamp finer than ISO week, or account column by design.
CREATE TABLE runs (
  install      TEXT    NOT NULL,          -- random install token, 32 hex
  payload_hash TEXT    NOT NULL,          -- sha-256 of the canonical payload, dedup key
  consent      INTEGER NOT NULL,
  app_version  TEXT    NOT NULL,
  week         TEXT    NOT NULL,          -- e.g. 2026-W47
  received_day TEXT    NOT NULL,          -- UTC date, drives 180-day retention
  hero         TEXT    NOT NULL,
  difficulty   INTEGER,
  result       TEXT    NOT NULL CHECK (result IN ('victory', 'defeat')),
  chapter      INTEGER,
  playtime_s   INTEGER NOT NULL,
  level        INTEGER NOT NULL,
  talents      TEXT    NOT NULL,          -- JSON [{guid, rarity_code}]
  items        TEXT    NOT NULL,          -- JSON [{key, count}]
  melodies     TEXT    NOT NULL,          -- JSON [internal_name]
  PRIMARY KEY (install, payload_hash)
);

CREATE INDEX runs_hero_difficulty ON runs (hero, difficulty);
CREATE INDEX runs_received_day ON runs (received_day);
