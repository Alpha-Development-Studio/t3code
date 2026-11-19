import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type OrchestrationV2ThreadProjection,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
  verification: ["pnpm test"],
  taskType: "coding",
  impact: 3,
  selfCheck: true,
  requireChanges: false,
  crossReview: false,
} as const;

const selfCheck =
  "SELF-CHECK\nFiles changed: none\nTests run: pnpm test (exit 0)\nNot changed: none";

const passingInspection = {
  evidence: {
    commands: ["passed"],
    changeTracking: "passed",
    secrets: "unavailable",
    filePolicy: "unavailable",
    selfCheck: "passed",
  },
  snapshot: { head, changedPaths: [], digest: "" },
  verdict: { state: "passed", failed: [], unavailable: [] },
  commandFailures: [],
} as const;

const blockingInspection = {
  evidence: {
    commands: ["failed"],
    changeTracking: "passed",
    secrets: "unavailable",
    filePolicy: "unavailable",
  },
  snapshot: { head, changedPaths: [], digest: "" },
  verdict: { state: "failed", failed: ["command:1"], unavailable: [] },
  commandFailures: [
    {
      check: "command:1",
      command: "pnpm test",
      exitCode: 1,
      timedOut: false,
      output: "1 failing",
    },
  ],
} as const;

const verifierLayer = (
  inspection: typeof passingInspection | typeof blockingInspection,
  seen?: Ref.Ref<string | null>,
) =>
  Layer.mock(CortexWorktreeVerification.CortexWorktreeVerification)({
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
    inspect: (input) =>
      (seen === undefined ? Effect.void : Ref.set(seen, input.selfCheckOutput ?? null)).pipe(
        Effect.as(inspection),
      ),
  });

const projection = {
  messages: [{ role: "assistant", runId, text: selfCheck }],
} as unknown as OrchestrationV2ThreadProjection;

const makeLayer = (
  threadLayer: Layer.Layer<ThreadManagementService.ThreadManagementService>,
  verdict: typeof passingInspection | typeof blockingInspection,
  seen?: Ref.Ref<string | null>,
) =>
  CortexAttemptSupervisor.layer.pipe(
    Layer.provideMerge(
      CortexExecutionStore.layer.pipe(Layer.provide(verifierLayer(verdict, seen))),
    ),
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

it.live("dispatches the task turn and settles the attempt through verification", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sent = yield* Ref.make<ThreadManagementService.ThreadManagementSendInput | null>(null);
      const seen = yield* Ref.make<string | null>(null);
      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: (input) =>
          Ref.set(sent, input).pipe(
            Effect.as({
              run: { id: runId, status: "running" },
            } as unknown as ThreadManagementService.ThreadManagementSendResult),
          ),
        waitForThread: () => Effect.succeed(completedWait),
        getThreadProjection: () => Effect.succeed(projection),
      });
      const layer = makeLayer(threadLayer, passingInspection, seen);

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const supervisor = yield* CortexAttemptSupervisor.CortexAttemptSupervisor;
        yield* startAttempt(store);

        // Sections that do not apply are omitted rather than rendered as empty lists.
        assert.equal(
          CortexAttemptSupervisor.cortexAttemptTurnText({ ...task, verification: [] }, []),
          [
            "Cortex task P1: Example task",
            "",
            "Do the work",
            "",
            "Verification checks that will run in this worktree:",
            "None. Verification is limited to the recorded file changes.",
            "",
            "Required self-check lines in your final message:",
            "Files changed: <paths you changed, or none>",
            "Tests run: <command and its exit code, or none>",
            "Not changed: <paths you left untouched, or none>",
          ].join("\n"),
        );

        yield* supervisor.supervise({
          projectId,
          attemptId,
          threadId,
          completedDependencies: ["P0"],
        });

        assert.equal((yield* store.get(attemptId))?.status, "verified");
        // The self-check is graded from the turn's own transcript, never from a caller.
        assert.equal(yield* Ref.get(seen), selfCheck);
        const dispatched = yield* Ref.get(sent);
        // The turn carries the contract it will be graded against, not only the prompt.
        assert.equal(
          dispatched?.text,
          [
            "Cortex task P1: Example task",
            "",
            "Do the work",
            "",
            "Verification checks that will run in this worktree:",
            "1. pnpm test",
            "",
            "Required self-check lines in your final message:",
            "Files changed: <paths you changed, or none>",
            "Tests run: <command and its exit code, or none>",
            "Not changed: <paths you left untouched, or none>",
            "",
            "Already completed in the plan: P0.",
          ].join("\n"),
        );
        assert.equal(dispatched?.mode, "queue");
        assert.equal(dispatched?.commandId, `cortex:${attemptId}:dispatch`);
        assert.equal(dispatched?.messageId, `cortex:${attemptId}:message`);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.live("blocks the attempt when a declared check fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: () =>
          Effect.succeed({
            run: { id: runId, status: "running" },
          } as unknown as ThreadManagementService.ThreadManagementSendResult),
        waitForThread: () => Effect.succeed(completedWait),
        getThreadProjection: () => Effect.succeed(projection),
      });
      const layer = makeLayer(threadLayer, blockingInspection);

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const supervisor = yield* CortexAttemptSupervisor.CortexAttemptSupervisor;
        yield* startAttempt(store);

        yield* supervisor.supervise({
          projectId,
          attemptId,
          threadId,
          completedDependencies: [],
        });

        assert.equal((yield* store.get(attemptId))?.status, "blocked");
        const stored = JSON.parse((yield* store.get(attemptId))!.verification_json!);
        assert.deepEqual(stored.verdict.failed, ["command:1"]);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

const timedOutWait = {
  threadId,
  run: { id: runId, status: "running" },
  timedOut: true,
} as unknown as ThreadManagementService.ThreadManagementWaitResult;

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
      const layer = makeLayer(threadLayer, passingInspection);

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const supervisor = yield* CortexAttemptSupervisor.CortexAttemptSupervisor;
        yield* startAttempt(store);

        yield* supervisor.supervise({
          projectId,
          attemptId,
          threadId,
          completedDependencies: [],
        });

        const row = yield* store.get(attemptId);
        assert.equal(row?.status, "interrupted");
        assert.equal(row?.end_reason, "turn_failed");
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.live("records a timed-out turn as its own end reason", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: () =>
          Effect.succeed({
            run: { id: runId, status: "running" },
          } as unknown as ThreadManagementService.ThreadManagementSendResult),
        waitForThread: () => Effect.succeed(timedOutWait),
      });
      const layer = makeLayer(threadLayer, passingInspection);

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const supervisor = yield* CortexAttemptSupervisor.CortexAttemptSupervisor;
        yield* startAttempt(store);

        yield* supervisor.supervise({
          projectId,
          attemptId,
          threadId,
          completedDependencies: [],
        });

        const row = yield* store.get(attemptId);
        assert.equal(row?.status, "interrupted");
        assert.equal(row?.end_reason, "timed_out");
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.live("records a supervision failure separately from a turn failure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: () => Effect.die(new Error("dispatch failed")),
      });
      const layer = makeLayer(threadLayer, passingInspection);

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const supervisor = yield* CortexAttemptSupervisor.CortexAttemptSupervisor;
        yield* startAttempt(store);

        yield* supervisor.supervise({
          projectId,
          attemptId,
          threadId,
          completedDependencies: [],
        });

        const row = yield* store.get(attemptId);
        assert.equal(row?.status, "interrupted");
        assert.equal(row?.end_reason, "supervision_error");
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.live("interrupts running verification when the attempt is cancelled", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: () =>
          Effect.succeed({
            run: { id: runId, status: "running" },
          } as unknown as ThreadManagementService.ThreadManagementSendResult),
        waitForThread: () => Effect.succeed(completedWait),
        getThreadProjection: () => Effect.succeed(projection),
      });
      // The check never finishes on its own: only cancellation can end verification here.
      const blockingVerifier = Layer.mock(CortexWorktreeVerification.CortexWorktreeVerification)({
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
        inspect: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
      });
      const layer = CortexAttemptSupervisor.layer.pipe(
        Layer.provideMerge(CortexExecutionStore.layer.pipe(Layer.provide(blockingVerifier))),
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provide(threadLayer),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const supervisor = yield* CortexAttemptSupervisor.CortexAttemptSupervisor;
        yield* startAttempt(store);

        const supervised = yield* supervisor
          .supervise({ projectId, attemptId, threadId, completedDependencies: [] })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(started);
        yield* store.interrupt({ attemptId, at, reason: "cancelled" });
        yield* supervisor.cancel(attemptId);
        yield* Fiber.join(supervised);

        // The verification effect was interrupted instead of running to completion.
        yield* Deferred.await(interrupted);
        const row = yield* store.get(attemptId);
        assert.equal(row?.status, "interrupted");
        assert.equal(row?.end_reason, "cancelled");
      }).pipe(Effect.provide(layer));
    }),
  ),
);
