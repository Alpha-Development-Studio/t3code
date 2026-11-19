import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Earlier builds could hold several active attempts for one task; keep the earliest and void the
  // rest so the uniqueness below can be enforced on an existing database.
  yield* sql`
    UPDATE cortex_execution_attempts
    SET status = 'interrupted',
      end_reason = 'server_restart',
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE status IN ('awaiting_approval', 'approved', 'running', 'verifying')
      AND EXISTS (
        SELECT 1 FROM cortex_execution_attempts AS earlier
        WHERE earlier.project_id = cortex_execution_attempts.project_id
          AND earlier.task_key = cortex_execution_attempts.task_key
          AND earlier.status IN ('awaiting_approval', 'approved', 'running', 'verifying')
          AND (
            earlier.created_at < cortex_execution_attempts.created_at
            OR (
              earlier.created_at = cortex_execution_attempts.created_at
              AND earlier.attempt_id < cortex_execution_attempts.attempt_id
            )
          )
      )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS cortex_execution_attempts_active_task_idx
    ON cortex_execution_attempts(project_id, task_key)
    WHERE status IN ('awaiting_approval', 'approved', 'running', 'verifying')
  `;
});
