import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE cortex_execution_attempts
    ADD COLUMN end_reason TEXT CHECK (end_reason IN ('timed_out', 'turn_failed', 'supervision_error', 'server_restart', 'cancelled'))
  `;
});
