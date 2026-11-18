import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS cortex_execution_attempts (
      attempt_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      task_key TEXT NOT NULL,
      task_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('awaiting_approval', 'approved', 'rejected', 'running', 'verifying', 'verified', 'blocked', 'interrupted')),
      thread_id TEXT UNIQUE,
      worktree_path TEXT UNIQUE,
      worktree_git_directory TEXT UNIQUE,
      baseline_json TEXT,
      approval_by TEXT,
      approval_at TEXT,
      verification_baseline_json TEXT,
      verification_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS cortex_execution_attempts_project_idx
    ON cortex_execution_attempts(project_id, created_at, attempt_id)
  `;
});
