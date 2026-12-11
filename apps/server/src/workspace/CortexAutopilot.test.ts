import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type CortexAutoApproveRisk,
  type CortexAutopilotSummary,
  type CortexExecutionAttemptSummary,
  type CortexPlanPreview,
  type Project,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CortexAutopilot from "./CortexAutopilot.ts";
import * as CortexAutopilotStore from "./CortexAutopilotStore.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexExecutions from "./CortexExecutions.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";

type Attempt = CortexExecutionAttemptSummary;
const fileDatabase = (file: string) =>
  Sqlite.layerFromPath(file).pipe(Layer.provide(NodeServices.layer));
type Database = ReturnType<typeof fileDatabase>;
type TaskFixture = ReturnType<typeof task>;
type AutopilotService = CortexAutopilot.CortexAutopilot["Service"];

const projectId = ProjectId.make("project:autopilot");
const workerInstance = ProviderInstanceId.make("worker-provider");
const selection = { instanceId: workerInstance, model: "worker-model" };
const nowAt = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const ACTIVE = new Set(["awaiting_approval", "approved", "running", "verifying"]);

const task = (key: string, dependsOn: ReadonlyArray<string> = []) => ({
  key,
  title: `Task ${key}`,
  prompt: `Do ${key}.`,
  dependsOn,
  verification: ["pnpm test"],
  taskType: "coding",
  impact: 2,
  selfCheck: false,
  requireChanges: false,
  crossReview: false,
});

const previewOf = (
  tasks: ReadonlyArray<TaskFixture>,
  completed: ReadonlyArray<string>,
): CortexPlanPreview => {
  const open = tasks.filter((candidate) => !completed.includes(candidate.key));
  return {
    tasks: open,
    completed: [...completed],
    warnings: [],
    validationError: null,
    dependencyEligibleTaskKeys: open
      .filter((candidate) => candidate.dependsOn.every((key) => completed.includes(key)))
      .map((candidate) => candidate.key),
  };
};

const workerProvider = (usageLimits?: unknown) =>
  ({
    instanceId: workerInstance,
    driver: "worker-driver",
    displayName: "Worker",
    enabled: true,
    installed: true,
    status: "ready",
    availability: "available",
    auth: { status: "authenticated" },
    models: [{ slug: "worker-model", isDefault: true }],
    ...(usageLimits === undefined ? {} : { usageLimits }),
  }) as unknown as ServerProvider;

const summaryOf = (
  fields: Pick<Attempt, "attemptId" | "taskKey" | "status" | "createdAt"> & Partial<Attempt>,
): Attempt =>
  ({
    threadId: null,
    worktreePath: null,
    approvalBy: null,
    approvalAt: null,
    updatedAt: fields.createdAt,
    ...fields,
  }) as unknown as Attempt;

/**
 * An in-memory execution service that the scheduler drives. Tests play the parts of the decision
 * card, the worker, and landing by calling `decide`, `land`, `block`, and `failLanding`. Each
 * transition is persisted into the fake state before the scheduler is notified.
 */
const makeHarness = (
  tasks: ReadonlyArray<TaskFixture>,
  providers: ReadonlyArray<ServerProvider> = [workerProvider()],
  database: Database = Sqlite.layerMemory,
) =>
  Effect.gen(function* () {
    const plan = yield* Ref.make({ tasks, completed: [] as ReadonlyArray<string> });
    const providersRef = yield* Ref.make(providers);
    const attempts = yield* Ref.make<ReadonlyArray<Attempt>>([]);
    const created = yield* Queue.unbounded<{
      readonly taskKey: string;
      readonly attemptId: string;
      readonly retryOf: string | undefined;
      readonly autoApproveRisk: CortexAutoApproveRisk | null | undefined;
    }>();
    const started = yield* Queue.unbounded<string>();
    const launches = yield* Ref.make(0);
    const activeAtCreate = yield* Ref.make<ReadonlyArray<number>>([]);
    const ids = yield* Ref.make(0);
    const changes = yield* PubSub.unbounded<void>();
    const notify = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

    const patch = (attemptId: string, change: Partial<Attempt>) =>
      Ref.update(attempts, (rows) =>
        rows.map((row) => (row.attemptId === attemptId ? { ...row, ...change } : row)),
      ).pipe(Effect.andThen(notify));
    const attemptOf = (attemptId: string) =>
      Ref.get(attempts).pipe(
        Effect.map((rows) => rows.find((row) => row.attemptId === attemptId) as Attempt),
      );

    const decide = (attemptId: string, approved: boolean) =>
      patch(attemptId, {
        status: approved ? "approved" : "rejected",
        approvalBy: "owner",
        approvalAt: "2026-01-01T00:00:00.000Z",
      });
    const land = (attemptId: string, taskKey: string) =>
      Ref.update(plan, (current) => ({
        ...current,
        completed: [...current.completed, taskKey],
      })).pipe(
        Effect.andThen(
          patch(attemptId, { status: "verified", landing: { state: "landed" } as never }),
        ),
      );
    const checkOff = (taskKey: string) =>
      Ref.update(plan, (current) => ({
        ...current,
        completed: [...current.completed, taskKey],
      })).pipe(Effect.andThen(notify));
    const block = (attemptId: string) => patch(attemptId, { status: "blocked" });
    const failLanding = (attemptId: string) =>
      patch(attemptId, {
        status: "verified",
        landingFailure: { recovery: "retry_landing" } as never,
      });

    const supersede = (taskKey: string, attemptId: string) =>
      nowAt.pipe(
        Effect.flatMap((createdAt) =>
          Ref.update(attempts, (rows) => [
            ...rows,
            summaryOf({ attemptId, taskKey, status: "awaiting_approval", createdAt }),
          ]),
        ),
        Effect.andThen(notify),
      );

    const executions = Layer.mock(CortexExecutions.CortexExecutions)({
      list: () => Ref.get(attempts),
      create: (input) =>
        Effect.gen(function* () {
          const rows = yield* Ref.get(attempts);
          yield* Ref.update(activeAtCreate, (counts) => [
            ...counts,
            rows.filter((row) => ACTIVE.has(row.status)).length,
          ]);
          const row = summaryOf({
            attemptId: input.attemptId,
            taskKey: input.taskKey,
            status: "awaiting_approval",
            createdAt: input.at,
          });
          yield* Ref.update(attempts, (current) => [...current, row]);
          yield* Queue.offer(created, {
            taskKey: input.taskKey,
            attemptId: input.attemptId,
            retryOf: input.retryOfAttemptId,
            autoApproveRisk: input.autoApproveRisk,
          });
          yield* notify;
          return row;
        }),
      approve: (input) =>
        patch(input.attemptId, {
          status: input.approved === false ? "rejected" : "approved",
          approvalBy: input.actor,
          approvalAt: input.at,
        }).pipe(Effect.andThen(attemptOf(input.attemptId))),
      start: (input) =>
        patch(input.attemptId, { status: "running", threadId: input.threadId }).pipe(
          Effect.andThen(Queue.offer(started, input.attemptId)),
          Effect.andThen(attemptOf(input.attemptId)),
        ),
      cancel: (input) =>
        patch(input.attemptId, { status: "interrupted", endReason: "cancelled" }).pipe(
          Effect.andThen(attemptOf(input.attemptId)),
        ),
    });
    const files = Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({
      readFile: (input) =>
        Ref.get(plan).pipe(
          Effect.map((current) => ({
            relativePath: input.relativePath,
            contents: "",
            byteLength: 0,
            truncated: false,
            exists: true,
            cortexPlan: previewOf(current.tasks, current.completed),
          })),
        ),
    });
    const projects = Layer.mock(ProjectService.ProjectService)({
      getById: () =>
        Effect.succeedSome({ id: projectId, workspaceRoot: "/repo" } as unknown as Project),
    });
    const providerRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Ref.get(providersRef),
    });
    const launch = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) =>
        Ref.update(launches, (count) => count + 1).pipe(
          Effect.map(() => ({ threadId: ThreadId.make(`thread-${input.commandId}`) }) as never),
        ),
    });
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      isProviderInstanceEnabledForProject: () => Effect.succeed(true),
    });
    const random = Layer.mock(SecureRandom.SecureRandom)({
      uuidV4: () => Ref.modify(ids, (count) => [`uuid-${count + 1}`, count + 1]),
    });
    const attemptStore = Layer.mock(CortexExecutionStore.CortexExecutionStore)({ changes });

    const layer = CortexAutopilot.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          CortexAutopilotStore.layer.pipe(Layer.provideMerge(database)),
          executions,
          attemptStore,
          files,
          projects,
          providerRegistry,
          launch,
          threads,
          random,
        ),
      ),
      Layer.provide(NodeServices.layer),
    );

    return {
      attempts,
      created,
      started,
      launches,
      activeAtCreate,
      decide,
      land,
      block,
      failLanding,
      checkOff,
      supersede,
      layer,
      providersRef,
    };
  });

const startRun = (
  autopilot: AutopilotService,
  autoApproveRisk: CortexAutoApproveRisk | null = null,
) =>
  nowAt.pipe(
    Effect.flatMap((at) =>
      autopilot.start({
        projectId,
        modelSelection: selection,
        runtimeMode: "approval-required",
        autoApproveRisk,
        at,
      }),
    ),
    Effect.map((result) => result.run),
  );

/** Waits on the persisted snapshot stream rather than polling: the first match resolves it. */
const awaitRun = (
  autopilot: AutopilotService,
  predicate: (run: CortexAutopilotSummary) => boolean,
) =>
  autopilot.subscribe(projectId).pipe(
    Stream.filter((result) => result.runs[0] !== undefined && predicate(result.runs[0])),
    Stream.take(1),
    Stream.runCollect,
    Effect.map((matches) => Array.from(matches)[0]?.runs[0]),
  );

it.effect("runs one eligible task at a time and advances only after each task lands", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness([task("P1"), task("P2"), task("P3", ["P1"])]);
      yield* Effect.gen(function* () {
        const autopilot = yield* CortexAutopilot.CortexAutopilot;
        yield* startRun(autopilot);

        const first = yield* Queue.take(harness.created);
        assert.equal(first.taskKey, "P1");
        yield* harness.decide(first.attemptId, true);
        assert.equal(yield* Queue.take(harness.started), first.attemptId);
        yield* harness.land(first.attemptId, "P1");

        const second = yield* Queue.take(harness.created);
        assert.equal(second.taskKey, "P2");
        yield* harness.decide(second.attemptId, true);
        assert.equal(yield* Queue.take(harness.started), second.attemptId);
        yield* harness.land(second.attemptId, "P2");

        const third = yield* Queue.take(harness.created);
        assert.equal(third.taskKey, "P3");
        yield* harness.decide(third.attemptId, true);
        assert.equal(yield* Queue.take(harness.started), third.attemptId);
        yield* harness.land(third.attemptId, "P3");

        const finished = yield* awaitRun(autopilot, (run) => run.status === "completed");
        assert.equal(
          finished?.tasks.every((row) => row.status === "completed"),
          true,
        );
        assert.deepEqual(yield* Ref.get(harness.activeAtCreate), [0, 0, 0]);
        assert.equal(yield* Ref.get(harness.launches), 3);
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.effect("retries a blocked task once and leaves its dependents blocked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness([task("P1"), task("P2", ["P1"])]);
      yield* Effect.gen(function* () {
        const autopilot = yield* CortexAutopilot.CortexAutopilot;
        yield* startRun(autopilot);

        const first = yield* Queue.take(harness.created);
        yield* harness.decide(first.attemptId, true);
        yield* Queue.take(harness.started);
        yield* harness.block(first.attemptId);

        const retry = yield* Queue.take(harness.created);
        assert.equal(retry.taskKey, "P1");
        assert.equal(retry.retryOf, first.attemptId);
        yield* harness.decide(retry.attemptId, true);
        yield* Queue.take(harness.started);
        yield* harness.block(retry.attemptId);

        const finished = yield* awaitRun(
          autopilot,
          (run) => run.status === "completed_with_blocks",
        );
        assert.equal(finished?.tasks[0]?.attemptCount, 2);
        assert.equal(finished?.tasks[1]?.status, "blocked");
        assert.deepEqual(yield* Ref.get(harness.activeAtCreate), [0, 0]);
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.effect("pauses before dispatch when the selected model is out of provider-reported quota", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const checkedAt = yield* nowAt;
      const harness = yield* makeHarness(
        [task("P1")],
        [
          workerProvider({
            checkedAt,
            windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 100 }],
          }),
        ],
      );
      yield* Effect.gen(function* () {
        const autopilot = yield* CortexAutopilot.CortexAutopilot;
        yield* startRun(autopilot);

        const paused = yield* awaitRun(autopilot, (run) => run.status === "paused");
        assert.include(paused?.detail ?? "", "out of provider-reported quota");
        assert.equal(yield* Queue.size(harness.created), 0);
        assert.equal(yield* Ref.get(harness.launches), 0);
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.effect("holds an approved task while paused and launches it on resume", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness([task("P1")]);
      yield* Effect.gen(function* () {
        const autopilot = yield* CortexAutopilot.CortexAutopilot;
        const run = yield* startRun(autopilot);
        const first = yield* Queue.take(harness.created);

        const paused = yield* autopilot.pause({
          projectId,
          autopilotId: run.autopilotId,
          at: yield* nowAt,
        });
        assert.equal(paused.run.status, "paused");
        yield* harness.decide(first.attemptId, true);

        const resumed = yield* autopilot.resume({
          projectId,
          autopilotId: run.autopilotId,
          at: yield* nowAt,
        });
        assert.equal(resumed.run.status, "running");
        assert.equal(yield* Queue.take(harness.started), first.attemptId);
        assert.equal(yield* Ref.get(harness.launches), 1);
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.effect("stop rejects the awaiting task and ends the run as stopped", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness([task("P1"), task("P2")]);
      yield* Effect.gen(function* () {
        const autopilot = yield* CortexAutopilot.CortexAutopilot;
        const run = yield* startRun(autopilot);
        const first = yield* Queue.take(harness.created);

        const stopped = yield* autopilot.stop({
          projectId,
          autopilotId: run.autopilotId,
          at: yield* nowAt,
        });
        assert.equal(stopped.run.status, "stopped");
        assert.isNotNull(stopped.run.finishedAt);
        const rows = yield* Ref.get(harness.attempts);
        assert.equal(rows.find((row) => row.attemptId === first.attemptId)?.status, "rejected");
        assert.equal(yield* Queue.size(harness.created), 0);
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.effect("pauses the run when a verified task cannot land", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness([task("P1"), task("P2")]);
      yield* Effect.gen(function* () {
        const autopilot = yield* CortexAutopilot.CortexAutopilot;
        yield* startRun(autopilot);
        const first = yield* Queue.take(harness.created);
        yield* harness.decide(first.attemptId, true);
        yield* Queue.take(harness.started);
        yield* harness.failLanding(first.attemptId);

        const paused = yield* awaitRun(autopilot, (run) => run.status === "paused");
        assert.include(paused?.detail ?? "", "could not land");
        assert.equal(yield* Queue.size(harness.created), 0);
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.effect("rejects a second start while the project already has an active attempt", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness([task("P1")]);
      yield* Effect.gen(function* () {
        const autopilot = yield* CortexAutopilot.CortexAutopilot;
        yield* startRun(autopilot);
        yield* Queue.take(harness.created);

        const second = yield* Effect.exit(startRun(autopilot));
        assert.isTrue(Exit.isFailure(second));
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.effect("resumes once a replacement attempt supersedes a task whose landing failed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness([task("P1")]);
      yield* Effect.gen(function* () {
        const autopilot = yield* CortexAutopilot.CortexAutopilot;
        const run = yield* startRun(autopilot);
        const first = yield* Queue.take(harness.created);
        yield* harness.decide(first.attemptId, true);
        yield* Queue.take(harness.started);
        yield* harness.failLanding(first.attemptId);
        const paused = yield* awaitRun(autopilot, (current) => current.status === "paused");
        assert.include(paused?.detail ?? "", "could not land");

        yield* harness.supersede("P1", "attempt-replacement");
        const resumed = yield* autopilot.resume({
          projectId,
          autopilotId: run.autopilotId,
          at: yield* nowAt,
        });
        assert.equal(resumed.run.status, "running");
        yield* harness.decide("attempt-replacement", true);
        assert.equal(yield* Queue.take(harness.started), "attempt-replacement");
        yield* harness.land("attempt-replacement", "P1");
        yield* awaitRun(autopilot, (current) => current.status === "completed");
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.effect("reads tasks checked off by hand when it summarizes a finished run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness([task("P1"), task("P2", ["P1"])]);
      yield* Effect.gen(function* () {
        const autopilot = yield* CortexAutopilot.CortexAutopilot;
        yield* startRun(autopilot);
        const first = yield* Queue.take(harness.created);
        yield* harness.decide(first.attemptId, true);
        yield* Queue.take(harness.started);
        yield* harness.block(first.attemptId);
        const retry = yield* Queue.take(harness.created);
        yield* harness.decide(retry.attemptId, true);
        yield* Queue.take(harness.started);
        yield* harness.block(retry.attemptId);
        const finished = yield* awaitRun(
          autopilot,
          (run) => run.status === "completed_with_blocks",
        );
        assert.equal(finished?.tasks[1]?.status, "blocked");

        yield* harness.checkOff("P1");
        const summary = (yield* autopilot.list(projectId)).runs[0];
        assert.equal(summary?.status, "completed_with_blocks");
        assert.equal(summary?.tasks[0]?.status, "completed");
        assert.equal(summary?.tasks[1]?.status, "pending");
        assert.equal(yield* Queue.size(harness.created), 0);
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.effect(
  "recovers an in-flight run as interrupted after a restart and resumes only on request",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({
          prefix: "cortex-autopilot-restart-",
        });
        const database = fileDatabase(path.join(directory, "state.sqlite"));

        const before = yield* makeHarness([task("P1")], undefined, database);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const autopilot = yield* CortexAutopilot.CortexAutopilot;
            yield* startRun(autopilot, "low");
            const first = yield* Queue.take(before.created);
            assert.equal(first.autoApproveRisk, "low");
            yield* before.decide(first.attemptId, true);
            yield* Queue.take(before.started);
          }).pipe(Effect.provide(before.layer)),
        );

        const after = yield* makeHarness([task("P1")], undefined, database);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const autopilot = yield* CortexAutopilot.CortexAutopilot;
            const run = (yield* autopilot.list(projectId)).runs[0];
            if (run === undefined)
              return yield* Effect.die("The restarted project lost its autopilot run.");
            assert.equal(run.status, "interrupted");
            assert.equal(run.autoApproveRisk, "low");
            assert.equal(yield* Queue.size(after.created), 0);

            const resumed = yield* autopilot.resume({
              projectId,
              autopilotId: run.autopilotId,
              at: yield* nowAt,
            });
            assert.equal(resumed.run.status, "running");
            const next = yield* Queue.take(after.created);
            assert.equal(next.taskKey, "P1");
            assert.equal(next.autoApproveRisk, "low");
          }).pipe(Effect.provide(after.layer)),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);
