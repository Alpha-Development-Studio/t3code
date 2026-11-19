import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type CortexPlanPreview,
  type OrchestrationV2ThreadShell,
  type Project,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CortexAttemptSupervisor from "./CortexAttemptSupervisor.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexExecutions from "./CortexExecutions.ts";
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
  dependsOn: [],
  verification: [],
  taskType: "coding",
  impact: 3,
  selfCheck: false,
  requireChanges: true,
  crossReview: false,
} as const;

const plan: CortexPlanPreview = {
  tasks: [{ ...task }],
  completed: [],
  warnings: [],
  validationError: null,
  dependencyEligibleTaskKeys: ["P1"],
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

const workspaceFileSystemLayer = Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({
  readFile: (input) =>
    Effect.succeed({
      relativePath: input.relativePath,
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: true,
      cortexPlan: plan,
    }),
});

const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
  getThreadShell: (requestedThreadId) =>
    Effect.succeed(
      requestedThreadId === threadId
        ? thread
        : requestedThreadId === foreignThreadId
          ? foreignThread
          : null,
    ),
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
  },
);

const supervisorLayer = Layer.mock(CortexAttemptSupervisor.CortexAttemptSupervisor)({
  supervise: () => Effect.void,
});
const storeLayer = CortexExecutionStore.layer.pipe(Layer.provide(worktreeVerificationLayer));
const makeLayer = (
  executionsSupervisorLayer: Layer.Layer<CortexAttemptSupervisor.CortexAttemptSupervisor>,
) =>
  CortexExecutions.layer.pipe(
    Layer.provideMerge(executionsSupervisorLayer),
    Layer.provideMerge(storeLayer),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(
      Layer.mergeAll(projectServiceLayer, workspaceFileSystemLayer, threadManagementLayer),
    ),
    Layer.provide(NodeServices.layer),
  );
const layer = makeLayer(supervisorLayer);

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
        taskKey: "P1",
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
        taskKey: "P1",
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
      }).pipe(Effect.provide(testLayer));
    }),
  ),
);
