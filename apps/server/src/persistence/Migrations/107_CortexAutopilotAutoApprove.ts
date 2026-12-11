import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // NULL keeps existing runs on the project's decision policy.
  yield* sql`
    ALTER TABLE cortex_autopilot_runs
    ADD COLUMN auto_approve_risk TEXT
    CHECK (auto_approve_risk IS NULL OR auto_approve_risk IN ('none', 'low', 'medium'))
  `;
});
