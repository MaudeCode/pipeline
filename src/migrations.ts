import type { SQL } from "bun";
import type { Database } from "./database";

const SCHEMA = `
CREATE TABLE schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  repository TEXT NOT NULL,
  workflow TEXT NOT NULL,
  ref TEXT NOT NULL,
  inputs TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  cursor_at INTEGER NOT NULL,
  next_run_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('scheduled', 'manual')),
  scheduled_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('claimed', 'attempted', 'skipped', 'missed')),
  retry_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (schedule_id, kind, scheduled_at)
);
CREATE INDEX occurrences_status ON occurrences (status);
CREATE TABLE attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurrence_id INTEGER NOT NULL REFERENCES occurrences(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'rejected', 'rate_limited', 'not_sent', 'unknown', 'abandoned')),
  request TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  http_status INTEGER,
  error TEXT,
  run_id INTEGER UNIQUE,
  run_url TEXT,
  html_url TEXT,
  workflow_status TEXT,
  workflow_conclusion TEXT,
  workflow_checked_at INTEGER,
  reconcile_count INTEGER NOT NULL DEFAULT 0,
  reconciled_at INTEGER
);
CREATE INDEX attempts_occurrence ON attempts (occurrence_id);
CREATE INDEX attempts_state ON attempts (state);
`;

/** Lets the unique name index apply: a token's oldest schedule keeps a repeated name, and the others append their ID until the name is free. */
async function renameRepeatedTokenNames(sql: SQL): Promise<void> {
  const rows = (await sql.unsafe("SELECT id, name, created_by_token_id AS tokenId FROM schedules WHERE created_by_token_id IS NOT NULL ORDER BY id")) as { id: number; name: string; tokenId: number }[];
  const key = (tokenId: number, name: string) => JSON.stringify([tokenId, name]);
  const taken = new Set(rows.map((r) => key(r.tokenId, r.name)));
  const kept = new Set<string>();
  for (const { id, name, tokenId } of rows) {
    if (!kept.has(key(tokenId, name))) {
      kept.add(key(tokenId, name));
      continue;
    }
    let free = name;
    do free = `${free} (${id})`;
    while (taken.has(key(tokenId, free)));
    taken.add(key(tokenId, free));
    await sql.unsafe("UPDATE schedules SET name = ? WHERE id = ?", [free, id]);
  }
}

/**
 * Schema changes in order, as SQL or a function; the database records how many it has had. The first 18 are SQLite's
 * alone, and a Postgres database starts from what they make (its `baseline`). A later one runs on both, and adds: the
 * release before it goes on using the database while an update rolls out.
 */
const MIGRATIONS: (string | ((sql: SQL) => Promise<void>))[] = [
  SCHEMA,
  // UI sessions survive restarts. Only a hash of the cookie value is stored.
  `CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, identity TEXT NOT NULL, expires_at INTEGER NOT NULL);`,
  // API tokens. Only a hash of the secret is stored; revoking keeps the row, so schedules can still name their creator.
  `CREATE TABLE api_tokens (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     token_hash TEXT NOT NULL UNIQUE,
     permissions TEXT NOT NULL,
     repositories TEXT,
     created_at INTEGER NOT NULL,
     last_used_at INTEGER,
     revoked_at INTEGER
   );
   CREATE UNIQUE INDEX api_tokens_active_name ON api_tokens (name) WHERE revoked_at IS NULL;
   ALTER TABLE schedules ADD COLUMN created_by_token_id INTEGER REFERENCES api_tokens(id);`,
  `ALTER TABLE api_tokens ADD COLUMN limits TEXT NOT NULL DEFAULT '{}';`,
  renameRepeatedTokenNames,
  // One name per creating token, so a retried create can find its schedule. The operator's names may repeat.
  `CREATE UNIQUE INDEX schedules_token_name ON schedules (created_by_token_id, name) WHERE created_by_token_id IS NOT NULL;`,
  // The repositories the operator put on the Releases page. Names differing only in case are one repository.
  `CREATE TABLE release_repositories (repository TEXT PRIMARY KEY COLLATE NOCASE, added_at INTEGER NOT NULL);`,
  // The GitHub App webhook's secret, which signs its deliveries, and the last delivery it signed. One row, or none while off.
  `CREATE TABLE webhook (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     secret TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     delivered_at INTEGER,
     event TEXT,
     repository TEXT
   );`,
  // A repository's automatic patch release: the days it may go without a release, when that was last checked, and
  // the last patch it cut and when.
  `ALTER TABLE release_repositories ADD COLUMN patch_after_days INTEGER;
   ALTER TABLE release_repositories ADD COLUMN patch_checked_at INTEGER;
   ALTER TABLE release_repositories ADD COLUMN patch_cut_tag TEXT;
   ALTER TABLE release_repositories ADD COLUMN patch_cut_at INTEGER;`,
  // Read newest first across all schedules or within one, including equal-time manual and scheduled runs.
  `CREATE INDEX IF NOT EXISTS occurrences_recent ON occurrences (scheduled_at DESC, id DESC);
   CREATE INDEX IF NOT EXISTS occurrences_schedule_recent ON occurrences (schedule_id, scheduled_at DESC, id DESC);`,
  // Display snapshots only. Drop or migrate these rows if the page payload changes incompatibly.
  `CREATE TABLE IF NOT EXISTS page_snapshots (
     kind TEXT NOT NULL, repository TEXT NOT NULL COLLATE NOCASE, source TEXT NOT NULL, answer TEXT NOT NULL,
     PRIMARY KEY (kind, repository)
   ) WITHOUT ROWID;
   CREATE TRIGGER IF NOT EXISTS forget_release AFTER DELETE ON release_repositories BEGIN
     DELETE FROM page_snapshots WHERE kind = 'release' AND repository = OLD.repository;
   END;`,
  // Staging and production runs Pipeline started that have not finished, so a failure is reported after a restart too.
  `CREATE TABLE IF NOT EXISTS deployments (
     id INTEGER PRIMARY KEY, repository TEXT NOT NULL COLLATE NOCASE, workflow TEXT NOT NULL, title TEXT NOT NULL,
     run_id INTEGER, after_run INTEGER NOT NULL, created_at INTEGER NOT NULL, checks INTEGER NOT NULL DEFAULT 0, checked_at INTEGER
   );`,
  // Hourly totals of the requests made to GitHub. No page shows them, so their writes are never published.
  `CREATE TABLE IF NOT EXISTS github_usage (
     hour INTEGER NOT NULL, cause TEXT NOT NULL, answer TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (hour, cause, answer)
   ) WITHOUT ROWID;`,
  // When each snapshot's GitHub read started. Those saved before this are the oldest, so any read replaces them.
  `ALTER TABLE page_snapshots ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0;`,
  // When something last happened that an answer may not show yet, and whether anything in it was still running. The
  // list of all runs is put together from each repository's; its row only names them.
  `ALTER TABLE page_snapshots ADD COLUMN marked_at INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE page_snapshots ADD COLUMN active INTEGER NOT NULL DEFAULT 0;
   DELETE FROM page_snapshots WHERE kind = 'runs' AND repository = '';`,
  // Answers GitHub will never change, by the SHAs or run attempt they are about. The highest ID is the newest.
  `CREATE TABLE IF NOT EXISTS fixed_answers (
     id INTEGER PRIMARY KEY, repository TEXT NOT NULL COLLATE NOCASE, kind TEXT NOT NULL, key TEXT NOT NULL, source TEXT NOT NULL, answer TEXT NOT NULL,
     UNIQUE (repository, kind, key)
   );
   CREATE TRIGGER IF NOT EXISTS forget_fixed AFTER DELETE ON release_repositories BEGIN
     DELETE FROM fixed_answers WHERE repository = OLD.repository;
   END;`,
  // How the last look through GitHub's list of deliveries went, as JSON (`CatchUp`). A new secret starts without one.
  `ALTER TABLE webhook ADD COLUMN catch_up TEXT;`,
  // What changed, for open pages: each entry a `Change` as JSON, numbered from the one counter row in the transaction
  // that made it, so the numbers are in commit order without a gap. `database` names this log apart from any other's. A release from
  // before the log writes none, so a database that comes back from one starts a new log.
  `DROP TABLE IF EXISTS changes;
   DROP TABLE IF EXISTS change_counter;
   CREATE TABLE changes (revision INTEGER PRIMARY KEY, change TEXT NOT NULL);
   CREATE TABLE change_counter (id INTEGER PRIMARY KEY CHECK (id = 1), database TEXT NOT NULL, revision INTEGER NOT NULL);
   INSERT INTO change_counter VALUES (1, lower(hex(randomblob(12))), 0);`,
  // The running copies of Pipeline: until when each is taken to be alive, by the database's clock, and which one of
  // them does the background work (1, or null). An attempt names the copy that made it; one from before this names none.
  // Whether the App sends every event was known only to the process that asked GitHub, and copies share it.
  `CREATE TABLE IF NOT EXISTS copies (id TEXT PRIMARY KEY, expires_at BIGINT NOT NULL, lease BIGINT UNIQUE);
   ALTER TABLE attempts ADD COLUMN copy_id TEXT;
   ALTER TABLE webhook ADD COLUMN every_event BIGINT;`,
  // Sign-ins under way, each used once, and until when one process alone renews a session's provider tokens.
  `CREATE TABLE IF NOT EXISTS sign_ins (key_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, contents TEXT NOT NULL, expires_at BIGINT NOT NULL);
   ALTER TABLE sessions ADD COLUMN renewing_until BIGINT NOT NULL DEFAULT 0;`,
  // Releases, promotions and deployments started. While it has its repository's turn, of which there is one, a row names
  // the copy at work on it. `sha` and what comes with it are there from just before GitHub is asked, and the run once
  // GitHub named one. `number` orders a repository's starts, and `known` lists the runs GitHub had before this one.
  `CREATE TABLE IF NOT EXISTS starts (
     id TEXT PRIMARY KEY, repository TEXT COLLATE nocase NOT NULL, copy_id TEXT, started_at BIGINT NOT NULL,
     number BIGINT, workflow TEXT, tag TEXT, sha TEXT, known TEXT, run_id BIGINT, html_url TEXT
   );
   CREATE UNIQUE INDEX IF NOT EXISTS starts_turn ON starts (repository) WHERE copy_id IS NOT NULL;`,
  // Until when GitHub refuses an installation's requests, for every copy. Installation 0 is the App itself.
  `CREATE TABLE IF NOT EXISTS rate_limits (installation BIGINT PRIMARY KEY, ends_at BIGINT NOT NULL);`,
  `CREATE TABLE IF NOT EXISTS apple_observers (
     scope TEXT PRIMARY KEY, account TEXT, observation TEXT, problem TEXT, deliveries TEXT NOT NULL DEFAULT '[]',
     ticket TEXT, reading_until BIGINT NOT NULL DEFAULT 0, due_at BIGINT NOT NULL DEFAULT 0, retry_at BIGINT NOT NULL DEFAULT 0
   );`,
  // Each accepted change is both the next immutable catalog and the receipt for a retry.
  `CREATE TABLE IF NOT EXISTS flag_revisions (
     repository TEXT COLLATE nocase NOT NULL, revision BIGINT NOT NULL, request_id TEXT NOT NULL,
     feature_id TEXT, catalog TEXT NOT NULL, audit TEXT NOT NULL,
     PRIMARY KEY (repository, revision), UNIQUE (repository, request_id)
   );`,
  `ALTER TABLE starts ADD COLUMN build_intent TEXT;
   CREATE TABLE IF NOT EXISTS build_archives (
     repository TEXT COLLATE nocase NOT NULL, run_id TEXT NOT NULL, app_id TEXT NOT NULL, platform TEXT NOT NULL,
     version TEXT NOT NULL, build_number BIGINT NOT NULL, variant TEXT NOT NULL, snapshot TEXT NOT NULL, receipt TEXT,
     PRIMARY KEY (repository, run_id), UNIQUE (app_id, platform, version, build_number)
   );`,
  `CREATE TABLE IF NOT EXISTS note_editions (
     scope TEXT NOT NULL, revision BIGINT NOT NULL, repository TEXT COLLATE nocase NOT NULL, run_id TEXT NOT NULL,
     request_id TEXT NOT NULL, edition TEXT NOT NULL, PRIMARY KEY(scope, revision), UNIQUE(scope, request_id)
   );
   CREATE INDEX IF NOT EXISTS note_run ON note_editions(scope, run_id, revision);
   CREATE TABLE IF NOT EXISTS note_publications (
     scope TEXT NOT NULL, sequence BIGINT NOT NULL, snapshot_id TEXT NOT NULL, channel TEXT NOT NULL,
     publication TEXT NOT NULL, PRIMARY KEY(scope, sequence), UNIQUE(scope, snapshot_id, channel)
   );`,
  `CREATE TABLE IF NOT EXISTS flag_cleanups (
     app_id TEXT NOT NULL, platform TEXT NOT NULL, feature_id TEXT NOT NULL, repository TEXT COLLATE nocase NOT NULL,
     shipment TEXT NOT NULL, shadow_snapshots TEXT, quarantine TEXT, ticket TEXT, problem TEXT, attempt TEXT, due_at BIGINT NOT NULL DEFAULT 0,
     PRIMARY KEY (app_id, platform, feature_id)
   );
   CREATE INDEX IF NOT EXISTS cleanup_history ON flag_cleanups (repository, feature_id);`,
  // Unused since tickets stopped deciding flags. Drop it in a later release: 2.5 still reads it during an update.
  `CREATE TABLE IF NOT EXISTS flag_reminders (
     repository TEXT COLLATE nocase NOT NULL, feature_id TEXT NOT NULL, PRIMARY KEY(repository, feature_id)
   );`,
  // App Store Connect and Kanvil as the operator connected them, sealed with a key made from the operator token.
  `CREATE TABLE IF NOT EXISTS connections (id BIGINT PRIMARY KEY CHECK (id = 1), contents TEXT NOT NULL);`,
  // The gateway retains acknowledged identities indefinitely. Keep only the identity and content hashes here.
  `CREATE TABLE IF NOT EXISTS webhook_receipts (id TEXT PRIMARY KEY, digest TEXT NOT NULL);`,
  `CREATE TABLE IF NOT EXISTS relay_changelogs (
     app TEXT PRIMARY KEY, scope TEXT NOT NULL, revision BIGINT NOT NULL, etag TEXT NOT NULL, verified BIGINT NOT NULL
   );`,
  `CREATE TABLE IF NOT EXISTS relay_replays (
    request TEXT PRIMARY KEY, delivery TEXT NOT NULL, generation BIGINT NOT NULL, actor TEXT NOT NULL, at BIGINT NOT NULL, result TEXT NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS relay_incidents (
    name TEXT PRIMARY KEY, event TEXT NOT NULL, active BIGINT NOT NULL, sent BIGINT NOT NULL
  );`,
  // Keep the last dispatch even if the operator subsequently deletes the schedule and its history.
  `CREATE TABLE IF NOT EXISTS website_refreshes (
     app TEXT PRIMARY KEY, etag TEXT, occurrence_id BIGINT NOT NULL
   );`,
  // Secondary indexes for polling, reconciliation lookups, start history, manual cooldowns, and expiry cleanup.
  `CREATE INDEX IF NOT EXISTS attempts_open_runs ON attempts (created_at, workflow_checked_at, id) WHERE run_id IS NOT NULL AND (workflow_status IS NULL OR workflow_status <> 'completed');
   CREATE INDEX IF NOT EXISTS deployments_run ON deployments (run_id, repository);
   CREATE INDEX IF NOT EXISTS deployments_poll ON deployments (created_at, checked_at, id);
   CREATE INDEX IF NOT EXISTS starts_lookup ON starts (repository, workflow, tag, number DESC);
   CREATE INDEX IF NOT EXISTS starts_expiry ON starts (started_at) WHERE copy_id IS NULL;
   CREATE INDEX IF NOT EXISTS occurrences_manual ON occurrences (schedule_id, scheduled_at DESC) WHERE kind = 'manual';
   CREATE INDEX IF NOT EXISTS sessions_expires ON sessions (expires_at);
   CREATE INDEX IF NOT EXISTS sign_ins_kind_expires ON sign_ins (kind, expires_at DESC);`,
  // Track run attempts and re-run follow windows for linked dispatches and deployments.
  `ALTER TABLE attempts ADD COLUMN workflow_followed_at BIGINT;
   ALTER TABLE attempts ADD COLUMN workflow_attempt BIGINT;
   ALTER TABLE attempts ADD COLUMN min_run_attempt BIGINT;
   ALTER TABLE deployments ADD COLUMN min_attempt BIGINT;
   ALTER TABLE starts ADD COLUMN run_attempt BIGINT;`,
];

/** The number of migrations a database this release has opened has had. */
export const SCHEMA_VERSION = MIGRATIONS.length;

/** Give a database every migration it has not had. */
export async function migrate(on: Database, sql: SQL): Promise<void> {
  let version = await on.version(sql);
  if (!version && on.baseline) {
    await sql.unsafe(on.baseline.schema);
    await on.migrated(sql, (version = on.baseline.version));
  }
  // A database a later release has been at has had more than these, and keeps its number.
  while (version < SCHEMA_VERSION) {
    const migration = MIGRATIONS[version]!;
    await (typeof migration === "string" ? sql.unsafe(migration) : migration(sql));
    await on.migrated(sql, ++version);
  }
}
