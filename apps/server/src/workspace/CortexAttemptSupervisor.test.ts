import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type CortexDecision,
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
import * as CortexCrossReview from "./CortexCrossReview.ts";
import * as CortexDecisions from "./CortexDecisions.ts";
import * as CortexDecisionsTestkit from "./CortexDecisions.testkit.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexSuccessTransition from "./CortexSuccessTransition.ts";
import * as CortexWorktreeVerification from "./CortexWorktreeVerification.ts";

const projectId = ProjectId.make("project:supervisor");
const threadId = ThreadId.make("thread:supervisor");
const runId = RunId.make("run:supervisor");
const attemptId = "attempt:supervisor";
const at = "2026-01-01T00:00:00.000Z";
const head = "a".repeat(40);
const crossReviewLayer = Layer.mock(CortexCrossReview.CortexCrossReview)({
  review: () =>
    Effect.succeed({
      status: "unavailable",
      summary: "No independent reviewer in this fixture.",
      findings: [],
      failureReason: "provider-unavailable",
      reviewedAt: at,
    }),
});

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
    secrets: "passed",
    filePolicy: "passed",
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

interface LandingInput {
  readonly projectId: ProjectId;
  readonly attemptId: string;
  readonly at: string;
}

const landed = (landedAt: string) => ({
  state: "landed" as const,
  landedAt,
  checkpointPath: `.cortex/checkpoints/${attemptId}.json`,
  projectHead: head,
  worktreeCommit: null,
});

type Landed = ReturnType<typeof landed>;

const landingLayerFor = (
  land: (
    input: LandingInput,
  ) => Effect.Effect<Landed, CortexSuccessTransition.CortexSuccessTransitionError>,
) =>
  Layer.mock(CortexSuccessTransition.CortexSuccessTransition)({
    review: () =>
      Effect.succeed({
        diff: "",
        verification: { state: "passed" as const, failed: [], unavailable: [] },
      }),
    land,
    undo: () => Effect.die("undo is covered by CortexSuccessTransition tests"),
  });

const landingLayer = landingLayerFor(() => Effect.succeed(landed(at)));

const projection = {
  messages: [{ role: "assistant", runId, text: selfCheck }],
} as unknown as OrchestrationV2ThreadProjection;

const makeLayer = (
  threadLayer: Layer.Layer<ThreadManagementService.ThreadManagementService>,
  verdict: typeof passingInspection | typeof blockingInspection,
  seen?: Ref.Ref<string | null>,
  transitionLayer: Layer.Layer<CortexSuccessTransition.CortexSuccessTransition> = landingLayer,
  decisionsLayer: Layer.Layer<CortexDecisions.CortexDecisions> = CortexDecisionsTestkit.layer,
) =>
  CortexAttemptSupervisor.layer.pipe(
    Layer.provideMerge(
      CortexExecutionStore.layer.pipe(Layer.provide(verifierLayer(verdict, seen))),
    ),
    Layer.provideMerge(transitionLayer),
    Layer.provideMerge(decisionsLayer),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(threadLayer),
    Layer.provide(crossReviewLayer),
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
      const lands = yield* Ref.make<ReadonlyArray<LandingInput>>([]);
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
      const recordingLandingLayer = landingLayerFor((input) =>
        Ref.update(lands, (calls) => [...calls, input]).pipe(Effect.as(landed(input.at))),
      );
      const layer = makeLayer(threadLayer, passingInspection, seen, recordingLandingLayer);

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
        // A retry carries the previous run's outcome ahead of the verification contract.
        assert.equal(
          CortexAttemptSupervisor.cortexAttemptTurnText(
            {
              ...task,
              verification: [],
              retryContext: "The previous attempt ended as blocked.",
            },
            [],
          ),
          [
            "Cortex task P1: Example task",
            "",
            "Do the work",
            "",
            "Context from the previous attempt:",
            "The previous attempt ended as blocked.",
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
        // A verified attempt is handed to the success transition exactly once.
        const completedLandings = yield* Ref.get(lands);
        assert.equal(completedLandings.length, 1);
        assert.equal(completedLandings[0]?.projectId, projectId);
        assert.equal(completedLandings[0]?.attemptId, attemptId);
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

it.live("pauses a high-impact verified attempt on a landing review card", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const lands = yield* Ref.make(0);
      const reviews = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: () =>
          Effect.succeed({
            run: { id: runId, status: "running" },
          } as unknown as ThreadManagementService.ThreadManagementSendResult),
        waitForThread: () => Effect.succeed(completedWait),
        getThreadProjection: () => Effect.succeed(projection),
      });
      const noLanding = landingLayerFor(() =>
        Ref.update(lands, (count) => count + 1).pipe(Effect.as(landed(at))),
      );
      const decisionsLayer = CortexDecisionsTestkit.layerWith({
        createLandingDecision: (input) =>
          Ref.update(reviews, (calls) => [...calls, input]).pipe(
            Effect.as({ decisionId: "landing-review", status: "pending" } as CortexDecision),
          ),
      });
      const layer = makeLayer(threadLayer, passingInspection, undefined, noLanding, decisionsLayer);

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const supervisor = yield* CortexAttemptSupervisor.CortexAttemptSupervisor;
        const highImpactTask = { ...task, impact: 5 } as const;
        yield* store.create({ attemptId, projectId, task: highImpactTask, at });
        yield* store.decide({ attemptId, actor: "owner", approved: true, at });
        yield* store.markRunning({
          attemptId,
          threadId,
          projectRoot: "/repo",
          worktreePath: "/worktree",
          at,
        });

        yield* supervisor.supervise({
          projectId,
          attemptId,
          threadId,
          completedDependencies: [],
        });

        assert.equal((yield* store.get(attemptId))?.status, "verified");
        assert.equal(yield* Ref.get(lands), 0);
        const reviewCalls = yield* Ref.get(reviews);
        assert.equal(reviewCalls.length, 1);
        assert.equal(
          (reviewCalls[0] as { readonly task: { readonly impact: number } }).task.impact,
          5,
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.live("keeps a failed landing verified so it can be retried", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const lands = yield* Ref.make(0);
      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: () =>
          Effect.succeed({
            run: { id: runId, status: "running" },
          } as unknown as ThreadManagementService.ThreadManagementSendResult),
        waitForThread: () => Effect.succeed(completedWait),
        getThreadProjection: () => Effect.succeed(projection),
      });
      const flakyLandingLayer = landingLayerFor(() =>
        Ref.updateAndGet(lands, (count) => count + 1).pipe(
          Effect.flatMap((count) =>
            count === 1
              ? Effect.fail(
                  new CortexSuccessTransition.CortexSuccessTransitionError({
                    operation: "land",
                    detail: "The project HEAD moved after this attempt was verified.",
                  }),
                )
              : Effect.succeed(landed("2026-01-01T00:00:01.000Z")),
          ),
        ),
      );
      const layer = makeLayer(threadLayer, passingInspection, undefined, flakyLandingLayer);

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const supervisor = yield* CortexAttemptSupervisor.CortexAttemptSupervisor;
        const transition = yield* CortexSuccessTransition.CortexSuccessTransition;
        yield* startAttempt(store);

        yield* supervisor.supervise({
          projectId,
          attemptId,
          threadId,
          completedDependencies: [],
        });

        // A failed success transition must not downgrade or discard the verified attempt.
        const failed = yield* store.get(attemptId);
        assert.equal(failed?.status, "verified");
        assert.isNull(failed?.landing_json);
        assert.equal(yield* Ref.get(lands), 1);

        // The same state the UI offers a retry for is accepted by the transition a second time.
        const retried = yield* transition.land({
          projectId,
          attemptId,
          at: "2026-01-01T00:00:02.000Z",
        });
        assert.equal(retried.state, "landed");
        assert.equal(yield* Ref.get(lands), 2);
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

it.live("interrupts a timed-out turn and records its own end reason", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const stopped = yield* Deferred.make<void>();
      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: () =>
          Effect.succeed({
            run: { id: runId, status: "running" },
          } as unknown as ThreadManagementService.ThreadManagementSendResult),
        waitForThread: () => Effect.succeed(timedOutWait),
        interruptThread: () =>
          Deferred.succeed(stopped, undefined).pipe(Effect.as({ type: "no_active_run" as const })),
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

        yield* Deferred.await(stopped);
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
        Layer.provideMerge(landingLayer),
        Layer.provideMerge(CortexDecisionsTestkit.layer),
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provide(threadLayer),
        Layer.provide(crossReviewLayer),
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
