-- Cached nightly aggregate snapshots served by GET /v1/stats.
-- Only aggregate counts and rates; never individual runs or install tokens.
CREATE TABLE stats_snapshots (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  generated_at TEXT    NOT NULL,
  min_sample   INTEGER NOT NULL,
  payload      TEXT    NOT NULL
);
