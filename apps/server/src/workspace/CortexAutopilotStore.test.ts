import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as CortexAutopilotStore from "./CortexAutopilotStore.ts";

const projectId = ProjectId.make("project:autopilot-store");
const at = "2026-01-01T00:00:00.000Z";
const task = {
  key: "P1",
  title: "Add the endpoint",
  prompt: "Implement the endpoint.",
  dependsOn: [],
  verification: ["pnpm test"],
  taskType: "coding",
  impact: 2,
  selfCheck: false,
  requireChanges: false,
  crossReview: false,
} as const;
const modelSelection = {
  instanceId: ProviderInstanceId.make("test-provider"),
  model: "test-model",
};

const layer = CortexAutopilotStore.layer.pipe(
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provide(NodeServices.layer),
);

it.effect("persists run state, enforces one active project run, and recovers after restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* CortexAutopilotStore.CortexAutopilotStore;
      yield* store.create({
        autopilotId: "autopilot:first",
        autoApproveRisk: "medium",
        projectId,
        tasks: [task],
        modelSelection,
        runtimeMode: "approval-required",
        at,
      });
      const first = yield* store.get("autopilot:first");
      assert.equal(first?.modelSelection.model, "test-model");
      assert.equal(first?.auto_approve_risk, "medium");
      assert.equal(first?.tasks[0]?.key, "P1");
      assert.equal(
        yield* Effect.isFailure(
          store.create({
            autopilotId: "autopilot:duplicate",
            autoApproveRisk: null,
            projectId,
            tasks: [task],
            modelSelection,
            runtimeMode: "approval-required",
            at,
          }),
        ),
        true,
      );

      assert.equal(yield* store.recoverInterrupted("2026-01-01T00:01:00.000Z"), 1);
      assert.equal((yield* store.get("autopilot:first"))?.status, "interrupted");
      assert.equal(
        yield* Effect.isFailure(
          store.create({
            autopilotId: "autopilot:still-active",
            autoApproveRisk: null,
            projectId,
            tasks: [task],
            modelSelection,
            runtimeMode: "approval-required",
            at,
          }),
        ),
        true,
      );

      const recovered = yield* store.get("autopilot:first");
      assert.isNotNull(recovered);
      yield* store.setState({
        autopilotId: recovered!.autopilot_id,
        expectedStatus: recovered!.status,
        expectedUpdatedAt: recovered!.updated_at,
        status: "stopped",
        at: "2026-01-01T00:02:00.000Z",
        finishedAt: "2026-01-01T00:02:00.000Z",
        detail: null,
      });
      yield* store.create({
        autopilotId: "autopilot:next",
        autoApproveRisk: null,
        projectId,
        tasks: [task],
        modelSelection,
        runtimeMode: "approval-required",
        at: "2026-01-01T00:03:00.000Z",
      });
      assert.equal((yield* store.activeForProject(projectId))?.autopilot_id, "autopilot:next");
      assert.equal((yield* store.get("autopilot:next"))?.auto_approve_risk, null);
    }).pipe(Effect.provide(layer)),
  ),
);
