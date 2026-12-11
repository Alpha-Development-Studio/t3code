import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE cortex_decisions_next (
      decision_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      attempt_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('attempt_run', 'git_push', 'landing')),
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
      resolution_note TEXT,
      diff TEXT,
      verification_json TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO cortex_decisions_next
      (decision_id, project_id, attempt_id, kind, risk, risk_reasons_json, title, detail,
        command, stays_local, push_remote, push_destination, status, created_at, resolved_at,
        resolution_note)
    SELECT decision_id, project_id, attempt_id, kind, risk, risk_reasons_json, title, detail,
      command, stays_local, push_remote, push_destination, status, created_at, resolved_at,
      resolution_note
    FROM cortex_decisions
  `;
  yield* sql`DROP TABLE cortex_decisions`;
  yield* sql`ALTER TABLE cortex_decisions_next RENAME TO cortex_decisions`;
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
    CREATE UNIQUE INDEX IF NOT EXISTS cortex_decisions_pending_landing_idx
    ON cortex_decisions(attempt_id)
    WHERE kind = 'landing' AND status = 'pending'
  `;
});
