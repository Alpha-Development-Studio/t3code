import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS cortex_decisions (
      decision_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      attempt_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('attempt_run', 'git_push')),
      risk TEXT NOT NULL CHECK (risk IN ('low', 'medium', 'high', 'destructive')),
      risk_reasons_json TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT NOT NULL,
      command TEXT NOT NULL,
      stays_local TEXT,
      push_remote TEXT,
      push_destination TEXT,
      status TEXT NOT NULL CHECK (
        status IN ('pending', 'approved', 'denied', 'deferred', 'executed', 'failed')
      ),
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      resolution_note TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS cortex_decisions_project_idx
    ON cortex_decisions(project_id, created_at, decision_id)
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS cortex_decisions_pending_push_idx
    ON cortex_decisions(project_id)
    WHERE kind = 'git_push' AND status = 'pending'
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS cortex_decisions_pending_attempt_idx
    ON cortex_decisions(attempt_id)
    WHERE kind = 'attempt_run' AND status = 'pending'
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS cortex_decision_sequence (
      seq INTEGER PRIMARY KEY AUTOINCREMENT
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS cortex_decision_policies (
      project_id TEXT PRIMARY KEY,
      auto_approve_risk TEXT NOT NULL CHECK (auto_approve_risk IN ('none', 'low', 'medium')),
      command_allowlist_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
});
