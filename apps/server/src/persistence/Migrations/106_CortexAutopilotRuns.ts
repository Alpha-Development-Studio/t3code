import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS cortex_autopilot_runs (
      autopilot_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN (
        'running', 'paused', 'interrupted', 'stopped', 'completed', 'completed_with_blocks'
      )),
      tasks_json TEXT NOT NULL,
      model_selection_json TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT,
      detail TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS cortex_autopilot_active_project_idx
    ON cortex_autopilot_runs(project_id)
    WHERE status IN ('running', 'paused', 'interrupted')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS cortex_autopilot_project_idx
    ON cortex_autopilot_runs(project_id, created_at DESC, autopilot_id)
  `;
});
