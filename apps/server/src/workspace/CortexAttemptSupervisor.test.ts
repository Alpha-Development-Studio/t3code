import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CortexAttemptSupervisor from "./CortexAttemptSupervisor.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexWorktreeVerification from "./CortexWorktreeVerification.ts";

const projectId = ProjectId.make("project:supervisor");
const threadId = ThreadId.make("thread:supervisor");
const runId = RunId.make("run:supervisor");
const attemptId = "attempt:supervisor";
const at = "2026-01-01T00:00:00.000Z";
const head = "a".repeat(40);

const task = {
  key: "P1",
  title: "Example task",
  prompt: "Do the work",
  dependsOn: [],
  verification: [],
  taskType: "coding",
  impact: 3,
  selfCheck: false,
  requireChanges: false,
  crossReview: false,
} as const;

const verifierLayer = Layer.mock(CortexWorktreeVerification.CortexWorktreeVerification)({
  capture: ({ projectRoot, worktreeRoot }) =>
    Effect.succeed({
      projectRoot,
      worktreeRoot,
      commonGitDirectory: "/repo/.git",
      projectGitDirectory: "/repo/.git",
      worktreeGitDirectory: "/repo/.git/worktrees/supervisor",
      head,
    }),
  observe: () => Effect.succeed({ head, changedPaths: [], digest: "" }),
});

const makeLayer = (threadLayer: Layer.Layer<ThreadManagementService.ThreadManagementService>) =>
  CortexAttemptSupervisor.layer.pipe(
    Layer.provideMerge(CortexExecutionStore.layer.pipe(Layer.provide(verifierLayer))),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(threadLayer),
    Layer.provide(NodeServices.layer),
  );

const startAttempt = Effect.fn("CortexAttemptSupervisorTest.startAttempt")(function* (
  store: CortexExecutionStore.CortexExecutionStore["Service"],
) {
  yield* store.create({ attemptId, projectId, task, at });
  yield* store.decide({ attemptId, actor: "owner", approved: true, at });
  yield* store.markRunning({
    attemptId,
    threadId,
    projectRoot: "/repo",
    worktreePath: "/worktree",
    at,
  });
});

const completedWait = {
  threadId,
  run: { id: runId, status: "completed" },
  timedOut: false,
} as unknown as ThreadManagementService.ThreadManagementWaitResult;

const failedWait = {
  threadId,
  run: { id: runId, status: "failed" },
  timedOut: false,
} as unknown as ThreadManagementService.ThreadManagementWaitResult;

it.live("dispatches the task turn and advances the attempt into verification", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sent = yield* Ref.make<ThreadManagementService.ThreadManagementSendInput | null>(null);
      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: (input) =>
          Ref.set(sent, input).pipe(
            Effect.as({
              run: { id: runId, status: "running" },
            } as unknown as ThreadManagementService.ThreadManagementSendResult),
          ),
        waitForThread: () => Effect.succeed(completedWait),
      });
      const layer = makeLayer(threadLayer);

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const supervisor = yield* CortexAttemptSupervisor.CortexAttemptSupervisor;
        yield* startAttempt(store);

        yield* supervisor.supervise({ projectId, attemptId, threadId });

        assert.equal((yield* store.get(attemptId))?.status, "verifying");
        const dispatched = yield* Ref.get(sent);
        assert.equal(dispatched?.text, "Cortex task P1: Example task\n\nDo the work");
        assert.equal(dispatched?.mode, "queue");
        assert.equal(dispatched?.commandId, `cortex:${attemptId}:dispatch`);
        assert.equal(dispatched?.messageId, `cortex:${attemptId}:message`);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.live("marks the attempt interrupted when its turn does not complete", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: () =>
          Effect.succeed({
            run: { id: runId, status: "running" },
          } as unknown as ThreadManagementService.ThreadManagementSendResult),
        waitForThread: () => Effect.succeed(failedWait),
      });
      const layer = makeLayer(threadLayer);

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const supervisor = yield* CortexAttemptSupervisor.CortexAttemptSupervisor;
        yield* startAttempt(store);

        yield* supervisor.supervise({ projectId, attemptId, threadId });

        assert.equal((yield* store.get(attemptId))?.status, "interrupted");
      }).pipe(Effect.provide(layer));
    }),
  ),
);
