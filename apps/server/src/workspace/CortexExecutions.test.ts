import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type CortexDecision,
  type CortexPlanPreview,
  type OrchestrationV2ThreadShell,
  type Project,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CortexAttemptSupervisor from "./CortexAttemptSupervisor.ts";
import * as CortexDecisions from "./CortexDecisions.ts";
import * as CortexDecisionsTestkit from "./CortexDecisions.testkit.ts";
import * as CortexDecisionStore from "./CortexDecisionStore.ts";
import { cortexAttemptSummary } from "./CortexAttemptSummary.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexExecutions from "./CortexExecutions.ts";
import * as CortexSuccessTransition from "./CortexSuccessTransition.ts";
import * as CortexWorktreeVerification from "./CortexWorktreeVerification.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";

const projectA = ProjectId.make("project:a");
const projectB = ProjectId.make("project:b");
const threadId = ThreadId.make("thread:p1");
const foreignThreadId = ThreadId.make("thread:p2");

const task = {
  key: "P1",
  title: "Example",
  prompt: "Example",
  dependsOn: ["P0"],
  verification: [],
  taskType: "coding",
  impact: 3,
  selfCheck: false,
  requireChanges: true,
  crossReview: false,
} as const;

const plan: CortexPlanPreview = {
  tasks: [{ ...task }, { ...task, key: "P2" }, { ...task, key: "P3" }],
  completed: ["P0"],
  warnings: [],
  validationError: null,
  dependencyEligibleTaskKeys: ["P1", "P2", "P3"],
};

const project: Project = {
  id: projectA,
  title: "Project A",
  workspaceRoot: "/repo-a",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
};

const thread = {
  id: threadId,
  projectId: projectA,
  worktreePath: "/worktrees/p1",
} as unknown as OrchestrationV2ThreadShell;

const foreignThread = {
  id: foreignThreadId,
  projectId: projectB,
  worktreePath: "/worktrees/p2",
} as unknown as OrchestrationV2ThreadShell;

const projectServiceLayer = Layer.mock(ProjectService.ProjectService)({
  getById: (requestedProjectId) =>
    Effect.succeed(requestedProjectId === projectA ? Option.some(project) : Option.none()),
});

const workspaceFileSystemLayerFor = (cortexPlan: CortexPlanPreview) =>
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({
    readFile: (input) =>
      Effect.succeed({
        relativePath: input.relativePath,
        contents: "",
        byteLength: 0,
        truncated: false,
        exists: true,
        cortexPlan,
      }),
  });

const workspaceFileSystemLayer = workspaceFileSystemLayerFor(plan);

// The decision integration needs tasks with verification commands: those become the card's exact
// command, and a task without any commands deliberately gets no card.
const verifiedTask = {
  ...task,
  verification: ["pnpm test", "pnpm build"],
};
const verifiedPlan: CortexPlanPreview = {
  tasks: [
    { ...verifiedTask, key: "V1" },
    { ...verifiedTask, key: "V2" },
  ],
  completed: ["P0"],
  warnings: [],
  validationError: null,
  dependencyEligibleTaskKeys: ["V1", "V2"],
};

const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
  getThreadShell: (requestedThreadId) =>
    Effect.succeed(
      requestedThreadId === threadId
        ? thread
        : requestedThreadId === foreignThreadId
          ? foreignThread
          : null,
    ),
  interruptThread: () => Effect.succeed({ type: "no_active_run" as const }),
});

const worktreeVerificationLayer = Layer.mock(CortexWorktreeVerification.CortexWorktreeVerification)(
  {
    capture: ({ projectRoot, worktreeRoot }) =>
      Effect.succeed({
        projectRoot,
        worktreeRoot,
        commonGitDirectory: "/repo-a/.git",
        projectGitDirectory: "/repo-a/.git",
        worktreeGitDirectory: "/repo-a/.git/worktrees/p1",
        head: "a".repeat(40),
      }),
    observe: () => Effect.succeed({ head: "a".repeat(40), changedPaths: [], digest: "" }),
  },
);

const supervisorLayer = Layer.mock(CortexAttemptSupervisor.CortexAttemptSupervisor)({
  supervise: () => Effect.void,
  cancel: () => Effect.void,
});
const storeLayer = CortexExecutionStore.layer.pipe(Layer.provide(worktreeVerificationLayer));
const transitionLayer = Layer.mock(CortexSuccessTransition.CortexSuccessTransition)({
  review: () => Effect.die("review is covered by CortexSuccessTransition tests"),
  land: () => Effect.die("landing is covered by CortexSuccessTransition tests"),
  undo: () => Effect.die("undo is covered by CortexSuccessTransition tests"),
});
const successfulTransitionLayer = Layer.mock(CortexSuccessTransition.CortexSuccessTransition)({
  review: () => Effect.die("review is covered by CortexSuccessTransition tests"),
  land: (input) =>
    Effect.succeed({
      state: "landed" as const,
      landedAt: input.at,
      checkpointPath: ".cortex/checkpoints/test.json",
      projectHead: "a".repeat(40),
      worktreeCommit: null,
    }),
  undo: () => Effect.die("undo is covered by CortexSuccessTransition tests"),
});
const makeLayer = (
  executionsSupervisorLayer: Layer.Layer<CortexAttemptSupervisor.CortexAttemptSupervisor>,
  workspaceLayer: Layer.Layer<WorkspaceFileSystem.WorkspaceFileSystem> = workspaceFileSystemLayer,
  threadsLayer: Layer.Layer<ThreadManagementService.ThreadManagementService> = threadManagementLayer,
  decisionsLayer: Layer.Layer<CortexDecisions.CortexDecisions> = CortexDecisionsTestkit.layer,
  transition: Layer.Layer<CortexSuccessTransition.CortexSuccessTransition> = transitionLayer,
) =>
  CortexExecutions.layer.pipe(
    Layer.provideMerge(executionsSupervisorLayer),
    Layer.provideMerge(storeLayer),
    Layer.provideMerge(transition),
    Layer.provideMerge(decisionsLayer),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(Layer.mergeAll(projectServiceLayer, workspaceLayer, threadsLayer)),
    Layer.provide(NodeServices.layer),
  );
const layer = makeLayer(supervisorLayer);

// Exercises CortexExecutions against the real CortexDecisions service and SQLite, rather than the
// testkit that only stands in for attempt integration.
const decisionsLayer = CortexDecisions.layer.pipe(
  Layer.provideMerge(CortexDecisionStore.layer),
  Layer.provideMerge(storeLayer),
  Layer.provide(transitionLayer),
  Layer.provideMerge(ProcessRunner.layer),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provide(Layer.mergeAll(projectServiceLayer, NodeServices.layer)),
);
const integratedLayer = CortexExecutions.layer.pipe(
  Layer.provideMerge(supervisorLayer),
  Layer.provideMerge(transitionLayer),
  Layer.provideMerge(decisionsLayer),
  Layer.provide(
    Layer.mergeAll(
      projectServiceLayer,
      workspaceFileSystemLayerFor(verifiedPlan),
      threadManagementLayer,
    ),
  ),
);

it.live("does not let a manual landing bypass a pending landing review", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const decisionsLayer = CortexDecisionsTestkit.layerWith({
        findLatestLandingForAttempt: () =>
          Effect.succeed({ decisionId: "landing-review", status: "pending" } as CortexDecision),
      });
      const layer = makeLayer(
        supervisorLayer,
        workspaceFileSystemLayer,
        threadManagementLayer,
        decisionsLayer,
      );
      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const executions = yield* CortexExecutions.CortexExecutions;
        yield* store.create({
          attemptId: "landing-gate",
          projectId: projectA,
          task,
          at: "2026-01-01T00:00:00.000Z",
        });
        const error = yield* executions
          .land({
            projectId: projectA,
            attemptId: "landing-gate",
            at: "2026-01-01T00:00:00.000Z",
          })
          .pipe(Effect.flip);
        assert.match(error.message, /waiting for a decision/);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.live("requires an approved landing card only for high-impact attempts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const decisionsLayer = CortexDecisionsTestkit.layerWith({
        findLatestLandingForAttempt: () => Effect.succeed(null),
      });
      const layer = makeLayer(
        supervisorLayer,
        workspaceFileSystemLayer,
        threadManagementLayer,
        decisionsLayer,
        successfulTransitionLayer,
      );
      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const executions = yield* CortexExecutions.CortexExecutions;
        const timestamp = "2026-01-01T00:00:00.000Z";
        const highImpactTask = { ...task, key: "HIGH", impact: 5 };
        const lowImpactTask = { ...task, key: "LOW" };
        yield* store.create({
          attemptId: "high-impact-landing",
          projectId: projectA,
          task: highImpactTask,
          at: timestamp,
        });
        const blocked = yield* executions
          .land({ projectId: projectA, attemptId: "high-impact-landing", at: timestamp })
          .pipe(Effect.flip);
        assert.match(blocked.message, /new landing review/);

        yield* store.create({
          attemptId: "low-impact-landing",
          projectId: projectA,
          task: lowImpactTask,
          at: timestamp,
        });
        const landed = yield* executions.land({
          projectId: projectA,
          attemptId: "low-impact-landing",
          at: timestamp,
        });
        assert.equal(landed.attemptId, "low-impact-landing");
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.live("lists and approves attempts within one project only", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* CortexExecutionStore.CortexExecutionStore;
      const executions = yield* CortexExecutions.CortexExecutions;

      yield* store.create({
        attemptId: "a-1",
        projectId: projectA,
        task,
        at: "2026-01-01T00:00:00.000Z",
      });
      yield* store.create({
        attemptId: "a-2",
        projectId: projectA,
        task: { ...task, key: "P2" },
        at: "2026-01-01T00:01:00.000Z",
      });
      yield* store.create({
        attemptId: "b-1",
        projectId: projectB,
        task: { ...task, key: "P3" },
        at: "2026-01-01T00:02:00.000Z",
      });

      const listed = yield* executions.list(projectA);
      assert.deepEqual(
        listed.map((attempt) => attempt.attemptId),
        ["a-1", "a-2"],
      );
      assert.deepEqual(
        listed.map((attempt) => attempt.status),
        ["awaiting_approval", "awaiting_approval"],
      );

      const crossProject = yield* Effect.exit(
        executions.approve({
          projectId: projectA,
          attemptId: "b-1",
          actor: "owner",
          at: "2026-01-01T00:03:00.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(crossProject));
      assert.equal((yield* store.get("b-1"))?.status, "awaiting_approval");

      const approved = yield* executions.approve({
        projectId: projectA,
        attemptId: "a-1",
        actor: "owner",
        at: "2026-01-01T00:04:00.000Z",
      });
      assert.equal(approved.attemptId, "a-1");
      assert.equal(approved.status, "approved");
      assert.equal(approved.approvalBy, "owner");
      assert.equal(approved.approvalAt, "2026-01-01T00:04:00.000Z");
      assert.equal(
        (yield* executions.list(projectA)).find((attempt) => attempt.attemptId === "a-1")?.status,
        "approved",
      );

      const approvedAgain = yield* Effect.exit(
        executions.approve({
          projectId: projectA,
          attemptId: "a-1",
          actor: "owner",
          at: "2026-01-01T00:05:00.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(approvedAgain));

      assert.deepEqual(yield* executions.list(ProjectId.make("project:missing")), []);
      assert.equal((yield* store.get("b-1"))?.status, "awaiting_approval");
    }).pipe(Effect.provide(layer)),
  ),
);

it.live("creates a pending attempt decision card for a new attempt", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const decisions = yield* CortexDecisions.CortexDecisions;
      const executions = yield* CortexExecutions.CortexExecutions;

      const created = yield* executions.create({
        projectId: projectA,
        taskKey: "V1",
        attemptId: "card-1",
        at: "2026-01-01T00:00:00.000Z",
      });
      assert.equal(created.status, "awaiting_approval");

      const listed = yield* decisions.list(projectA);
      assert.equal(listed.attention, 1);
      assert.equal(listed.decisions.length, 1);
      const card = listed.decisions[0]!;
      assert.equal(card.kind, "attempt_run");
      assert.equal(card.attemptId, "card-1");
      assert.equal(card.status, "pending");
      assert.equal(card.risk, "low");
      assert.equal(card.title, "Run V1: Example?");
      assert.equal(card.command, "pnpm test\npnpm build");
      assert.equal(
        (yield* decisions.findPendingForAttempt(projectA, "card-1"))?.decisionId,
        card.decisionId,
      );
    }).pipe(Effect.provide(integratedLayer)),
  ),
);

it.live(
  "refuses to create an attempt until the server confirms its dependencies are complete",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const incompletePlan: CortexPlanPreview = {
          ...plan,
          completed: [],
          dependencyEligibleTaskKeys: [],
        };
        const layer = makeLayer(supervisorLayer, workspaceFileSystemLayerFor(incompletePlan));
        yield* Effect.gen(function* () {
          const store = yield* CortexExecutionStore.CortexExecutionStore;
          const executions = yield* CortexExecutions.CortexExecutions;
          const error = yield* executions
            .create({
              projectId: projectA,
              taskKey: "P1",
              attemptId: "dependency-blocked",
              at: "2026-01-01T00:00:00.000Z",
            })
            .pipe(Effect.flip);

          assert.match(error.message, /not dependency-eligible/);
          assert.isNull(yield* store.get("dependency-blocked"));
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.live("resolves pending attempt cards through the decision service when approving", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const decisions = yield* CortexDecisions.CortexDecisions;
      const executions = yield* CortexExecutions.CortexExecutions;
      const store = yield* CortexExecutionStore.CortexExecutionStore;

      yield* executions.create({
        projectId: projectA,
        taskKey: "V1",
        attemptId: "resolve-approve",
        at: "2026-01-01T00:00:00.000Z",
      });
      yield* executions.create({
        projectId: projectA,
        taskKey: "V2",
        attemptId: "resolve-deny",
        at: "2026-01-01T00:01:00.000Z",
      });

      const pending = yield* decisions.list(projectA);
      assert.equal(pending.attention, 2);
      const approveCard = pending.decisions.find(
        (decision) => decision.attemptId === "resolve-approve",
      )!;
      const denyCard = pending.decisions.find((decision) => decision.attemptId === "resolve-deny")!;
      assert.equal(approveCard.status, "pending");
      assert.equal(denyCard.status, "pending");

      const approved = yield* executions.approve({
        projectId: projectA,
        attemptId: "resolve-approve",
        actor: "owner",
        at: "2026-01-01T00:02:00.000Z",
      });
      assert.equal(approved.status, "approved");

      const denied = yield* executions.approve({
        projectId: projectA,
        attemptId: "resolve-deny",
        actor: "owner",
        approved: false,
        at: "2026-01-01T00:03:00.000Z",
      });
      assert.equal(denied.status, "rejected");

      // The cards, not only the attempt rows, must move. Falling back to a direct store approval
      // would leave both cards pending and the attention count unchanged.
      const resolved = yield* decisions.list(projectA);
      assert.equal(resolved.attention, 0);
      const resolvedApprove = resolved.decisions.find(
        (decision) => decision.decisionId === approveCard.decisionId,
      )!;
      const resolvedDeny = resolved.decisions.find(
        (decision) => decision.decisionId === denyCard.decisionId,
      )!;
      assert.equal(resolvedApprove.status, "approved");
      assert.equal(resolvedApprove.resolvedAt, "2026-01-01T00:02:00.000Z");
      assert.equal(resolvedApprove.resolutionNote, "Approved by a decision card.");
      assert.equal(resolvedDeny.status, "denied");
      assert.equal(resolvedDeny.resolvedAt, "2026-01-01T00:03:00.000Z");
      assert.equal(resolvedDeny.resolutionNote, "Denied by a decision card.");
      assert.equal((yield* store.get("resolve-approve"))?.approval_by, "owner");
      assert.equal((yield* store.get("resolve-deny"))?.status, "rejected");

      const replay = yield* Effect.exit(
        decisions.resolve({
          projectId: projectA,
          decisionId: approveCard.decisionId,
          action: "approve",
          actor: "owner",
          at: "2026-01-01T00:04:00.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(replay));
    }).pipe(Effect.provide(integratedLayer)),
  ),
);

it.live("rejects an awaiting attempt through the decision path", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* CortexExecutionStore.CortexExecutionStore;
      const executions = yield* CortexExecutions.CortexExecutions;

      yield* store.create({
        attemptId: "r-1",
        projectId: projectA,
        task,
        at: "2026-01-01T00:00:00.000Z",
      });

      const rejected = yield* executions.approve({
        projectId: projectA,
        attemptId: "r-1",
        actor: "owner",
        approved: false,
        at: "2026-01-01T00:06:00.000Z",
      });
      assert.equal(rejected.status, "rejected");
      assert.equal(rejected.approvalBy, "owner");
      assert.equal(rejected.approvalAt, "2026-01-01T00:06:00.000Z");
      assert.equal((yield* store.get("r-1"))?.status, "rejected");

      const decidedAgain = yield* Effect.exit(
        executions.approve({
          projectId: projectA,
          attemptId: "r-1",
          actor: "owner",
          at: "2026-01-01T00:07:00.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(decidedAgain));
    }).pipe(Effect.provide(layer)),
  ),
);

it("describes a retry from the previous outcome and failed checks", () => {
  const context = CortexExecutions.cortexRetryContext({
    attemptId: "old",
    taskKey: "P1",
    status: "blocked",
    threadId: null,
    worktreePath: null,
    approvalBy: "owner",
    approvalAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:01:00.000Z",
    endReason: "turn_failed",
    verification: {
      state: "failed",
      failed: ["command:1"],
      unavailable: [],
      commandFailures: [
        {
          check: "command:1",
          command: "pnpm test",
          exitCode: 2,
          timedOut: false,
          output: "AssertionError\n  at foo.test.ts:1",
        },
      ],
    },
  });
  assert.equal(
    context,
    [
      "The previous attempt ended as blocked.",
      "Previous end reason: turn failed.",
      "",
      "Failed verification checks from that attempt:",
      "- command:1: pnpm test (exit code 2)",
      "  AssertionError",
      "    at foo.test.ts:1",
    ].join("\n"),
  );
});

it.live("creates a retry seeded with the rejected attempt's decision", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* CortexExecutionStore.CortexExecutionStore;
      const executions = yield* CortexExecutions.CortexExecutions;

      yield* store.create({
        attemptId: "retry-old",
        projectId: projectA,
        task,
        at: "2026-01-01T00:00:00.000Z",
      });
      yield* store.decide({
        attemptId: "retry-old",
        actor: "owner",
        approved: false,
        at: "2026-01-01T00:01:00.000Z",
      });

      const retried = yield* executions.create({
        projectId: projectA,
        taskKey: "P1",
        attemptId: "retry-new",
        retryOfAttemptId: "retry-old",
        at: "2026-01-01T00:02:00.000Z",
      });
      assert.equal(retried.status, "awaiting_approval");
      assert.match((yield* store.get("retry-new"))?.task.retryContext ?? "", /ended as rejected/);

      const unfinishedRetry = yield* Effect.exit(
        executions.create({
          projectId: projectA,
          taskKey: "P1",
          attemptId: "retry-bad",
          retryOfAttemptId: "retry-new",
          at: "2026-01-01T00:03:00.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(unfinishedRetry));
    }).pipe(Effect.provide(layer)),
  ),
);

it.live("creates an attempt from an open plan task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* CortexExecutionStore.CortexExecutionStore;
      const executions = yield* CortexExecutions.CortexExecutions;

      const created = yield* executions.create({
        projectId: projectA,
        taskKey: "P1",
        attemptId: "created-1",
        at: "2026-01-01T00:10:00.000Z",
      });
      assert.equal(created.attemptId, "created-1");
      assert.equal(created.taskKey, "P1");
      assert.equal(created.status, "awaiting_approval");
      assert.equal(created.threadId, null);
      assert.deepEqual((yield* store.get("created-1"))?.task, task);
      assert.deepEqual(
        (yield* executions.list(projectA)).map((attempt) => attempt.attemptId),
        ["created-1"],
      );

      const missingTask = yield* Effect.exit(
        executions.create({
          projectId: projectA,
          taskKey: "missing",
          attemptId: "created-2",
          at: "2026-01-01T00:11:00.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(missingTask));
      assert.isNull(yield* store.get("created-2"));
    }).pipe(Effect.provide(layer)),
  ),
);

it.live("starts an approved attempt in its project thread worktree", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* CortexExecutionStore.CortexExecutionStore;
      const executions = yield* CortexExecutions.CortexExecutions;

      yield* executions.create({
        projectId: projectA,
        taskKey: "P1",
        attemptId: "start-1",
        at: "2026-01-01T00:20:00.000Z",
      });
      yield* executions.approve({
        projectId: projectA,
        attemptId: "start-1",
        actor: "owner",
        at: "2026-01-01T00:21:00.000Z",
      });

      const started = yield* executions.start({
        projectId: projectA,
        attemptId: "start-1",
        threadId,
        at: "2026-01-01T00:22:00.000Z",
      });
      assert.equal(started.status, "running");
      assert.equal(started.threadId, threadId);
      assert.equal(started.worktreePath, "/worktrees/p1");
      assert.equal((yield* store.get("start-1"))?.status, "running");

      yield* executions.create({
        projectId: projectA,
        taskKey: "P2",
        attemptId: "start-2",
        at: "2026-01-01T00:23:00.000Z",
      });
      const unapproved = yield* Effect.exit(
        executions.start({
          projectId: projectA,
          attemptId: "start-2",
          threadId,
          at: "2026-01-01T00:24:00.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(unapproved));
      assert.equal((yield* store.get("start-2"))?.status, "awaiting_approval");

      yield* executions.create({
        projectId: projectA,
        taskKey: "P3",
        attemptId: "start-3",
        at: "2026-01-01T00:25:00.000Z",
      });
      yield* executions.approve({
        projectId: projectA,
        attemptId: "start-3",
        actor: "owner",
        at: "2026-01-01T00:26:00.000Z",
      });
      const foreign = yield* Effect.exit(
        executions.start({
          projectId: projectA,
          attemptId: "start-3",
          threadId: foreignThreadId,
          at: "2026-01-01T00:27:00.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(foreign));
      assert.equal((yield* store.get("start-3"))?.status, "approved");
    }).pipe(Effect.provide(layer)),
  ),
);

it.live("refuses to start when the approved plan task has changed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const currentPlan = yield* Ref.make(plan);
      const workspaceLayer = Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({
        readFile: (input) =>
          Ref.get(currentPlan).pipe(
            Effect.map((cortexPlan) => ({
              relativePath: input.relativePath,
              contents: "",
              byteLength: 0,
              truncated: false,
              exists: true,
              cortexPlan,
            })),
          ),
      });
      const testLayer = makeLayer(supervisorLayer, workspaceLayer);

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const executions = yield* CortexExecutions.CortexExecutions;
        yield* executions.create({
          projectId: projectA,
          taskKey: "P1",
          attemptId: "plan-drift",
          at: "2026-01-01T00:20:00.000Z",
        });
        yield* executions.approve({
          projectId: projectA,
          attemptId: "plan-drift",
          actor: "owner",
          at: "2026-01-01T00:21:00.000Z",
        });
        yield* Ref.update(currentPlan, (previous) => ({
          ...previous,
          tasks: previous.tasks.map((candidate) =>
            candidate.key === "P1" ? { ...candidate, prompt: "A changed task" } : candidate,
          ),
        }));

        const error = yield* executions
          .start({
            projectId: projectA,
            attemptId: "plan-drift",
            threadId,
            at: "2026-01-01T00:22:00.000Z",
          })
          .pipe(Effect.flip);

        assert.match(error.message, /plan changed/);
        assert.equal((yield* store.get("plan-drift"))?.status, "approved");
      }).pipe(Effect.provide(testLayer));
    }),
  ),
);

it.live("forks supervision after starting an approved attempt", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const supervised =
        yield* Deferred.make<CortexAttemptSupervisor.CortexAttemptSupervisorInput>();
      const testSupervisorLayer = Layer.mock(CortexAttemptSupervisor.CortexAttemptSupervisor)({
        supervise: (input) => Deferred.succeed(supervised, input).pipe(Effect.asVoid),
      });
      const testLayer = makeLayer(testSupervisorLayer);

      yield* Effect.gen(function* () {
        const executions = yield* CortexExecutions.CortexExecutions;

        yield* executions.create({
          projectId: projectA,
          taskKey: "P1",
          attemptId: "start-fork",
          at: "2026-01-01T00:30:00.000Z",
        });
        yield* executions.approve({
          projectId: projectA,
          attemptId: "start-fork",
          actor: "owner",
          at: "2026-01-01T00:31:00.000Z",
        });
        yield* executions.start({
          projectId: projectA,
          attemptId: "start-fork",
          threadId,
          at: "2026-01-01T00:32:00.000Z",
        });

        const input = yield* Deferred.await(supervised);
        assert.equal(input.projectId, projectA);
        assert.equal(input.attemptId, "start-fork");
        assert.equal(input.threadId, threadId);
        // Only dependencies the plan reports as complete are passed to the dispatched turn.
        assert.deepEqual(input.completedDependencies, ["P0"]);
      }).pipe(Effect.provide(testLayer));
    }),
  ),
);

it.live("streams a snapshot when an attempt is created", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const executions = yield* CortexExecutions.CortexExecutions;
      const initialSnapshot = yield* Deferred.make<void>();
      const snapshots = yield* executions.subscribe(projectA).pipe(
        Stream.tap((result) =>
          result.attempts.length === 0
            ? Deferred.succeed(initialSnapshot, undefined).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      // Wait for the empty first snapshot so the create below is seen as a change.
      yield* Deferred.await(initialSnapshot);
      yield* executions.create({
        projectId: projectA,
        taskKey: "P1",
        attemptId: "live-1",
        at: "2026-01-01T00:00:00.000Z",
      });

      const [initial, update] = Array.from(yield* Fiber.join(snapshots));
      assert.deepEqual(initial?.attempts, []);
      assert.equal(update?.attempts[0]?.attemptId, "live-1");
      assert.equal(update?.attempts[0]?.status, "awaiting_approval");
    }).pipe(Effect.provide(layer)),
  ),
);

it.live("exposes the end reason and the verdict checks in the attempt summary", () =>
  Effect.sync(() => {
    const attempt = {
      attempt_id: "attempt:summary",
      project_id: projectA,
      task_key: "P1",
      task_json: JSON.stringify(task),
      status: "blocked",
      thread_id: threadId,
      worktree_path: "/worktrees/p1",
      worktree_git_directory: "/repo-a/.git/worktrees/p1",
      baseline_json: JSON.stringify({ head: "b".repeat(40) }),
      approval_by: "owner",
      approval_at: "2026-01-01T00:00:00.000Z",
      verification_baseline_json: null,
      landing_json: null,
      landing_failure_json: null,
      verification_json: JSON.stringify({
        evidence: { commands: ["failed"] },
        snapshot: { head: "a".repeat(40), changedPaths: [], digest: "" },
        verdict: {
          state: "failed",
          failed: ["command:1"],
          unavailable: ["secrets"],
          commandFailures: [
            {
              check: "command:1",
              command: "pnpm test",
              exitCode: 1,
              timedOut: false,
              output: "1 failing",
            },
          ],
        },
      }),
      end_reason: "turn_failed",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:01:00.000Z",
      task,
    } as const;

    const summary = cortexAttemptSummary(attempt);
    assert.equal(summary.endReason, "turn_failed");
    assert.equal(summary.baselineHead, "b".repeat(40));
    assert.deepEqual(summary.verification, {
      state: "failed",
      failed: ["command:1"],
      unavailable: ["secrets"],
      commandFailures: [
        {
          check: "command:1",
          command: "pnpm test",
          exitCode: 1,
          timedOut: false,
          output: "1 failing",
        },
      ],
    });

    const open = cortexAttemptSummary({
      ...attempt,
      status: "running",
      end_reason: null,
      verification_json: null,
    });
    assert.isUndefined(open.endReason);
    assert.isUndefined(open.verification);
  }),
);

it.live("rejects a second active attempt for the same plan task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* CortexExecutionStore.CortexExecutionStore;
      const executions = yield* CortexExecutions.CortexExecutions;

      yield* executions.create({
        projectId: projectA,
        taskKey: "P1",
        attemptId: "dup-1",
        at: "2026-01-01T00:40:00.000Z",
      });
      const duplicate = yield* Effect.exit(
        executions.create({
          projectId: projectA,
          taskKey: "P1",
          attemptId: "dup-2",
          at: "2026-01-01T00:41:00.000Z",
        }),
      );
      assert.isTrue(Exit.isFailure(duplicate));
      assert.isNull(yield* store.get("dup-2"));
      assert.equal((yield* store.get("dup-1"))?.status, "awaiting_approval");
    }).pipe(Effect.provide(layer)),
  ),
);

it.live("refuses to create an attempt while its plan dependencies are still open", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const blockedPlan: CortexPlanPreview = {
        tasks: [
          { ...task, key: "P4", dependsOn: ["P5"] },
          { ...task, key: "P5", dependsOn: [] },
        ],
        completed: [],
        warnings: [],
        validationError: null,
        dependencyEligibleTaskKeys: ["P5"],
      };
      const testLayer = makeLayer(supervisorLayer, workspaceFileSystemLayerFor(blockedPlan));

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const executions = yield* CortexExecutions.CortexExecutions;

        const created = yield* Effect.exit(
          executions.create({
            projectId: projectA,
            taskKey: "P4",
            attemptId: "blocked-1",
            at: "2026-01-01T00:42:00.000Z",
          }),
        );
        assert.isTrue(Exit.isFailure(created));
        const row = yield* store.get("blocked-1");
        assert.isNull(row);
      }).pipe(Effect.provide(testLayer));
    }),
  ),
);

it.live("cancels a running attempt, records the reason and stops its turn", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const interrupted =
        yield* Ref.make<ThreadManagementService.ThreadManagementInterruptInput | null>(null);
      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (requestedThreadId) =>
          Effect.succeed(requestedThreadId === threadId ? thread : null),
        interruptThread: (input) =>
          Ref.set(interrupted, input).pipe(Effect.as({ type: "no_active_run" as const })),
      });
      const testLayer = makeLayer(supervisorLayer, workspaceFileSystemLayer, threadLayer);

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const executions = yield* CortexExecutions.CortexExecutions;

        yield* executions.create({
          projectId: projectA,
          taskKey: "P1",
          attemptId: "cancel-1",
          at: "2026-01-01T00:50:00.000Z",
        });
        yield* executions.approve({
          projectId: projectA,
          attemptId: "cancel-1",
          actor: "owner",
          at: "2026-01-01T00:51:00.000Z",
        });
        yield* executions.start({
          projectId: projectA,
          attemptId: "cancel-1",
          threadId,
          at: "2026-01-01T00:52:00.000Z",
        });

        const cancelled = yield* executions.cancel({
          projectId: projectA,
          attemptId: "cancel-1",
          at: "2026-01-01T00:53:00.000Z",
        });
        assert.equal(cancelled.status, "interrupted");
        assert.equal(cancelled.endReason, "cancelled");
        assert.equal((yield* store.get("cancel-1"))?.end_reason, "cancelled");

        const stopped = yield* Ref.get(interrupted);
        assert.equal(stopped?.threadId, threadId);
        assert.equal(stopped?.commandId, "cortex:cancel-1:cancel");

        const again = yield* Effect.exit(
          executions.cancel({
            projectId: projectA,
            attemptId: "cancel-1",
            at: "2026-01-01T00:54:00.000Z",
          }),
        );
        assert.isTrue(Exit.isFailure(again));
      }).pipe(Effect.provide(testLayer));
    }),
  ),
);

it.live("cancels a verifying attempt without running its turn again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const interrupted =
        yield* Ref.make<ThreadManagementService.ThreadManagementInterruptInput | null>(null);
      const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (requestedThreadId) =>
          Effect.succeed(requestedThreadId === threadId ? thread : null),
        interruptThread: (input) =>
          Ref.set(interrupted, input).pipe(Effect.as({ type: "no_active_run" as const })),
      });
      const cancelledVerifications = yield* Ref.make<ReadonlyArray<string>>([]);
      const cancelSupervisorLayer = Layer.mock(CortexAttemptSupervisor.CortexAttemptSupervisor)({
        supervise: () => Effect.void,
        cancel: (cancelledAttemptId) =>
          Ref.update(cancelledVerifications, (ids) => [...ids, cancelledAttemptId]),
      });
      const testLayer = makeLayer(cancelSupervisorLayer, workspaceFileSystemLayer, threadLayer);

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const executions = yield* CortexExecutions.CortexExecutions;

        yield* executions.create({
          projectId: projectA,
          taskKey: "P2",
          attemptId: "cancel-verifying",
          at: "2026-01-01T00:55:00.000Z",
        });
        yield* executions.approve({
          projectId: projectA,
          attemptId: "cancel-verifying",
          actor: "owner",
          at: "2026-01-01T00:56:00.000Z",
        });
        yield* executions.start({
          projectId: projectA,
          attemptId: "cancel-verifying",
          threadId,
          at: "2026-01-01T00:57:00.000Z",
        });
        yield* store.beginVerification({
          attemptId: "cancel-verifying",
          at: "2026-01-01T00:58:00.000Z",
        });
        assert.equal((yield* store.get("cancel-verifying"))?.status, "verifying");

        const cancelled = yield* executions.cancel({
          projectId: projectA,
          attemptId: "cancel-verifying",
          at: "2026-01-01T00:59:00.000Z",
        });
        assert.equal(cancelled.endReason, "cancelled");
        assert.equal((yield* Ref.get(interrupted))?.threadId, threadId);
        assert.deepEqual(yield* Ref.get(cancelledVerifications), ["cancel-verifying"]);
      }).pipe(Effect.provide(testLayer));
    }),
  ),
);
