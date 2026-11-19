import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as CortexExecutionRecovery from "./CortexExecutionRecovery.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";

const at = "2026-01-01T00:00:00.000Z";

const task = {
  key: "P1",
  title: "Example",
  prompt: "Example",
  dependsOn: [],
  verification: [],
  taskType: "coding",
  impact: 3,
  selfCheck: false,
  requireChanges: false,
  crossReview: false,
} as const;

const attempts = [
  ["approved", "approved"],
  ["awaiting", "awaiting_approval"],
  ["blocked", "blocked"],
  ["interrupted", "interrupted"],
  ["rejected", "rejected"],
  ["running", "running"],
  ["verified", "verified"],
  ["verifying", "verifying"],
] as const;

const staleStatuses = new Set(["awaiting_approval", "approved", "running", "verifying"]);

it.live("startup recovery marks only nonterminal Cortex attempts interrupted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cortex-recovery-" });
      const dbPath = path.join(directory, "state.sqlite");
      const seedLayer = Sqlite.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_schema
          WHERE type = 'table' AND name = 'cortex_execution_attempts'
        `;
        assert.deepEqual(
          tables.map((table) => table.name),
          ["cortex_execution_attempts"],
        );

        for (const [attemptId, status] of attempts) {
          // One active attempt per task key, so each seeded attempt owns its own key.
          const taskJson = JSON.stringify({ ...task, key: attemptId });
          yield* sql`INSERT INTO cortex_execution_attempts
            (attempt_id, project_id, task_key, task_json, status, created_at, updated_at)
            VALUES (${attemptId}, ${"project:recovery"}, ${attemptId}, ${taskJson}, ${status},
              ${at}, ${at})`;
        }
      }).pipe(Effect.provide(seedLayer));

      // A fresh server layer observes the migrated database left by the previous process.
      const recoveryLayer = CortexExecutionRecovery.layer.pipe(
        Layer.provideMerge(Sqlite.layerFromPath(dbPath)),
        Layer.provide(ProcessRunner.layer),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        for (const [attemptId, status] of attempts) {
          const row = yield* store.get(attemptId);
          assert.equal(row?.status, staleStatuses.has(status) ? "interrupted" : status);
          // A restart voids in-flight work for its own reason, distinct from a failed turn.
          assert.equal(row?.end_reason, staleStatuses.has(status) ? "server_restart" : null);
        }
      }).pipe(Effect.provide(recoveryLayer));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
