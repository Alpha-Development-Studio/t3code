import {
  CommandId,
  cortexDependencyEligibleTaskKeys,
  ProjectCortexExecutionError,
  type CortexAutopilotStatus,
  type CortexAutopilotSummary,
  type CortexAutopilotTaskStatus,
  type CortexAutopilotTaskSummary,
  type CortexExecutionAttemptSummary,
  type CortexExecutionStatus,
  type ModelSelection,
  type ProjectCortexAutopilotControlInput,
  type ProjectCortexAutopilotResult,
  type ProjectCortexAutopilotsResult,
  type ProjectCortexStartAutopilotInput,
  type ProjectId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isCortexProviderQuotaExhausted, isCortexProviderUsable } from "./CortexCrossReview.ts";
import * as CortexAutopilotStore from "./CortexAutopilotStore.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexExecutions from "./CortexExecutions.ts";
import { cortexPlanTaskMatchesSnapshot } from "./CortexPlan.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";

const PLAN_PATH = ".cortex/plan.md";
const MAX_TASKS = 100;
const MAX_ATTEMPTS_PER_TASK = 2;
const RECENT_RUN_LIMIT = 10;
const ACTIVE_STATUSES: ReadonlySet<CortexExecutionStatus> = new Set<CortexExecutionStatus>([
  "awaiting_approval",
  "approved",
  "running",
  "verifying",
]);
const TERMINAL_STATUSES: ReadonlySet<CortexAutopilotStatus> = new Set<CortexAutopilotStatus>([
  "stopped",
  "completed",
  "completed_with_blocks",
]);
const TASK_STATUS: Partial<Record<CortexExecutionStatus, CortexAutopilotTaskStatus>> = {
  awaiting_approval: "awaiting_approval",
  approved: "approved",
  running: "running",
  verifying: "verifying",
  blocked: "blocked",
  rejected: "blocked",
  interrupted: "interrupted",
};

const isExecutionError = Schema.is(ProjectCortexExecutionError);

type RunRow = CortexAutopilotStore.CortexAutopilotRun;
type AttemptSummary = CortexExecutionAttemptSummary;
type LandingState = "pending" | "landed" | "failed" | "undone";

/** A landing is settled once the attempt records a landing, a failed landing, or an undo. */
const landingStateOf = (attempt: AttemptSummary): LandingState | null => {
  if (attempt.status !== "verified") return null;
  if (attempt.landing !== undefined)
    return attempt.landing.state === "landed" ? "landed" : "undone";
  return attempt.landingFailure === undefined ? "pending" : "failed";
};

/** Only attempts created during this run count, so an earlier run cannot exhaust its retries. */
const runAttempts = (run: RunRow, rows: ReadonlyArray<AttemptSummary>) => {
  const keys = new Set(run.tasks.map((task) => task.key));
  return rows.filter((row) => keys.has(row.taskKey) && row.createdAt >= run.created_at);
};

const taskStatusOf = (attempt: AttemptSummary): CortexAutopilotTaskStatus | undefined => {
  if (attempt.status !== "verified") return TASK_STATUS[attempt.status];
  const landing = landingStateOf(attempt);
  if (landing === "pending") return "waiting_landing";
  return landing === "landed" ? "completed" : "blocked";
};

const taskStatus = (input: {
  readonly done: boolean;
  readonly latest: AttemptSummary | undefined;
  readonly blocked: boolean;
  readonly waiting: boolean;
}): CortexAutopilotTaskStatus => {
  if (input.done) return "completed";
  if (input.latest !== undefined) return taskStatusOf(input.latest) ?? "pending";
  if (input.blocked) return "blocked";
  return input.waiting ? "waiting_dependencies" : "pending";
};

const summarize = (
  run: RunRow,
  rows: ReadonlyArray<AttemptSummary>,
  planDone: ReadonlySet<string>,
): CortexAutopilotSummary => {
  const scoped = runAttempts(run, rows);
  const landed = new Set(
    scoped.filter((row) => landingStateOf(row) === "landed").map((row) => row.taskKey),
  );
  const done = (key: string) => landed.has(key) || planDone.has(key);
  const latestOf = (key: string) => scoped.filter((row) => row.taskKey === key).at(-1);
  const tasks = run.tasks.map((task): CortexAutopilotTaskSummary => {
    const taskRows = scoped.filter((row) => row.taskKey === task.key);
    const latest = taskRows.at(-1);
    const blockedBy = task.dependsOn.filter((key) => {
      const status = latestOf(key)?.status;
      return !done(key) && (status === "blocked" || status === "rejected");
    });
    const waiting = task.dependsOn.some(
      (key) => run.tasks.some((candidate) => candidate.key === key) && !done(key),
    );
    return {
      taskKey: task.key,
      title: task.title,
      status: taskStatus({
        done: done(task.key),
        latest,
        blocked: blockedBy.length > 0,
        waiting,
      }),
      attemptCount: taskRows.length,
      attemptId: latest?.attemptId ?? null,
      blockedBy,
    };
  });
  return {
    autopilotId: run.autopilot_id,
    projectId: run.project_id,
    status: run.status,
    tasks,
    modelSelection: run.modelSelection,
    runtimeMode: run.runtime_mode,
    autoApproveRisk: run.auto_approve_risk,
    createdAt: run.created_at,
    updatedAt: run.updated_at,
    finishedAt: run.finished_at,
    detail: run.detail,
  };
};

const nextStatus = (
  status: CortexAutopilotStatus,
  action: "pause" | "resume" | "stop",
): CortexAutopilotStatus | null => {
  if (action === "pause") return status === "running" ? "paused" : null;
  if (action === "resume")
    return status === "paused" || status === "interrupted" ? "running" : null;
  return status === "running" || status === "paused" || status === "interrupted" ? "stopped" : null;
};

export class CortexAutopilot extends Context.Service<
  CortexAutopilot,
  {
    readonly list: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectCortexAutopilotsResult, ProjectCortexExecutionError>;
    readonly subscribe: (
      projectId: ProjectId,
    ) => Stream.Stream<ProjectCortexAutopilotsResult, ProjectCortexExecutionError>;
    readonly start: (
      input: ProjectCortexStartAutopilotInput & { readonly at: string },
    ) => Effect.Effect<ProjectCortexAutopilotResult, ProjectCortexExecutionError>;
    readonly pause: (
      input: ProjectCortexAutopilotControlInput & { readonly at: string },
    ) => Effect.Effect<ProjectCortexAutopilotResult, ProjectCortexExecutionError>;
    readonly resume: (
      input: ProjectCortexAutopilotControlInput & { readonly at: string },
    ) => Effect.Effect<ProjectCortexAutopilotResult, ProjectCortexExecutionError>;
    readonly stop: (
      input: ProjectCortexAutopilotControlInput & { readonly at: string },
    ) => Effect.Effect<ProjectCortexAutopilotResult, ProjectCortexExecutionError>;
  }
>()("t3/workspace/CortexAutopilot") {}

const make = Effect.gen(function* () {
  const store = yield* CortexAutopilotStore.CortexAutopilotStore;
  const attempts = yield* CortexExecutionStore.CortexExecutionStore;
  const executions = yield* CortexExecutions.CortexExecutions;
  const projects = yield* ProjectService.ProjectService;
  const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const launch = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  // Dispatch, pause, resume and stop share this lock, so a run never changes state mid-decision.
  const scheduler = yield* Semaphore.make(1);
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const failure = (projectId: ProjectId, message: string, cause?: unknown) =>
    new ProjectCortexExecutionError({
      projectId,
      message,
      ...(cause === undefined ? {} : { cause }),
    });

  const reasonOf = (error: unknown) =>
    isExecutionError(error)
      ? error.message
      : "The autopilot stopped unexpectedly. Inspect the attempts, then resume.";

  const readPlan = Effect.fn("CortexAutopilot.readPlan")(function* (projectId: ProjectId) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError((cause) => failure(projectId, "Failed to read the project.", cause)));
    if (Option.isNone(project)) return yield* failure(projectId, "Project was not found.");
    const file = yield* files
      .readFile({ cwd: project.value.workspaceRoot, relativePath: PLAN_PATH, allowMissing: true })
      .pipe(
        Effect.mapError((cause) => failure(projectId, "Failed to read the Cortex plan.", cause)),
      );
    if (file.exists === false || file.cortexPlan === undefined)
      return yield* failure(projectId, "Cortex plan was not found.");
    if (file.cortexPlan.validationError !== null)
      return yield* failure(projectId, "The Cortex plan has invalid or ambiguous entries.");
    return file.cortexPlan;
  });

  /** Tasks checked off in the plan count as done even when no attempt landed them. */
  const planCompletedKeys = (projectId: ProjectId) =>
    readPlan(projectId).pipe(
      Effect.map((plan) => new Set(plan.completed)),
      Effect.orElseSucceed(() => new Set<string>()),
    );

  const readRun = Effect.fn("CortexAutopilot.readRun")(function* (
    projectId: ProjectId,
    autopilotId: string,
  ) {
    const run = yield* store
      .get(autopilotId)
      .pipe(
        Effect.mapError((cause) => failure(projectId, "Failed to read autopilot state.", cause)),
      );
    if (run === null || run.project_id !== projectId)
      return yield* failure(projectId, "Cortex autopilot run was not found.");
    return run;
  });

  const runSummary = Effect.fn("CortexAutopilot.runSummary")(function* (
    projectId: ProjectId,
    autopilotId: string,
  ) {
    const run = yield* readRun(projectId, autopilotId);
    const rows = yield* executions.list(projectId);
    return { run: summarize(run, rows, yield* planCompletedKeys(projectId)) };
  });

  const list: CortexAutopilot["Service"]["list"] = Effect.fn("CortexAutopilot.list")(
    function* (projectId) {
      const runs = yield* store
        .listByProject(projectId)
        .pipe(
          Effect.mapError((cause) => failure(projectId, "Failed to read autopilot runs.", cause)),
        );
      const rows = yield* executions.list(projectId);
      const planDone = yield* planCompletedKeys(projectId);
      return {
        runs: runs.slice(0, RECENT_RUN_LIMIT).map((run) => summarize(run, rows, planDone)),
      };
    },
  );

  const subscribe: CortexAutopilot["Service"]["subscribe"] = (projectId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const runChanges = yield* PubSub.subscribe(store.changes);
        const attemptChanges = yield* PubSub.subscribe(attempts.changes);
        return Stream.concat(
          Stream.fromEffect(list(projectId)),
          Stream.merge(
            Stream.fromSubscription(runChanges),
            Stream.fromSubscription(attemptChanges),
          ).pipe(Stream.mapEffect(() => list(projectId))),
        );
      }),
    );

  const setState = (
    run: RunRow,
    status: CortexAutopilotStatus,
    at: string,
    detail: string | null,
  ) =>
    store
      .setState({
        autopilotId: run.autopilot_id,
        expectedStatus: run.status,
        expectedUpdatedAt: run.updated_at,
        status,
        at,
        finishedAt: TERMINAL_STATUSES.has(status) ? at : null,
        detail,
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(run.project_id, "Failed to update autopilot state.", cause),
        ),
      );

  const pauseRun = (run: RunRow, detail: string) =>
    nowIso.pipe(
      Effect.flatMap((at) => setState(run, "paused", at, detail)),
      Effect.catch((cause) =>
        Effect.logWarning("Cortex autopilot could not pause.", {
          autopilotId: run.autopilot_id,
          cause,
        }),
      ),
      Effect.asVoid,
    );

  const cancelActive = Effect.fn("CortexAutopilot.cancelActive")(function* (
    run: RunRow,
    at: string,
  ) {
    const rows = runAttempts(run, yield* executions.list(run.project_id));
    for (const row of rows) {
      if (!ACTIVE_STATUSES.has(row.status)) continue;
      const request = { projectId: run.project_id, attemptId: row.attemptId, at };
      yield* (
        row.status === "awaiting_approval"
          ? executions.approve({ ...request, actor: "autopilot", approved: false })
          : executions.cancel(request)
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Cortex autopilot could not stop an attempt.", {
            attemptId: row.attemptId,
            cause,
          }),
        ),
      );
    }
  });

  const controlUnlocked = Effect.fn("CortexAutopilot.control")(function* (
    input: ProjectCortexAutopilotControlInput & { readonly at: string },
    action: "pause" | "resume" | "stop",
  ) {
    const run = yield* readRun(input.projectId, input.autopilotId);
    const next = nextStatus(run.status, action);
    if (next === null)
      return yield* failure(
        input.projectId,
        `Cortex autopilot cannot ${action} in its current state.`,
      );
    const detail =
      action === "pause"
        ? "Paused. A running task finishes; nothing new starts until you resume."
        : null;
    const changed = yield* setState(run, next, input.at, detail);
    if (!changed)
      return yield* failure(input.projectId, "Cortex autopilot state changed; refresh and retry.");
    if (action === "stop") yield* cancelActive(run, input.at);
    return yield* runSummary(input.projectId, input.autopilotId);
  });

  const control = (
    input: ProjectCortexAutopilotControlInput & { readonly at: string },
    action: "pause" | "resume" | "stop",
  ) => scheduler.withPermits(1)(controlUnlocked(input, action));

  const start: CortexAutopilot["Service"]["start"] = Effect.fn("CortexAutopilot.start")(
    function* (input) {
      const plan = yield* readPlan(input.projectId);
      if (plan.tasks.length === 0)
        return yield* failure(input.projectId, "There are no open tasks to run.");
      if (plan.tasks.length > MAX_TASKS)
        return yield* failure(input.projectId, `Autopilot is limited to ${MAX_TASKS} open tasks.`);
      const rows = yield* executions.list(input.projectId);
      if (
        rows.some(
          (row) =>
            ACTIVE_STATUSES.has(row.status) ||
            (row.status === "verified" &&
              landingStateOf(row) !== "landed" &&
              landingStateOf(row) !== "undone"),
        )
      ) {
        return yield* failure(
          input.projectId,
          "Finish or land the active Cortex attempt before starting autopilot.",
        );
      }
      const autopilotId = yield* random.uuidV4();
      yield* store
        .create({
          autopilotId,
          projectId: input.projectId,
          tasks: plan.tasks,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          autoApproveRisk: input.autoApproveRisk ?? null,
          at: input.at,
        })
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === "CortexAutopilotStateError"
              ? failure(input.projectId, "This project already has an active autopilot run.")
              : failure(input.projectId, "Failed to start Cortex autopilot.", cause),
          ),
        );
      return yield* runSummary(input.projectId, autopilotId);
    },
  );

  const pause: CortexAutopilot["Service"]["pause"] = (input) => control(input, "pause");
  const resume: CortexAutopilot["Service"]["resume"] = (input) => control(input, "resume");
  const stop: CortexAutopilot["Service"]["stop"] = (input) => control(input, "stop");

  /** The worker runs on the chosen model only: a different model would not be the run the user approved. */
  const selectionReady = Effect.fn("CortexAutopilot.selectionReady")(function* (
    projectId: ProjectId,
    selection: ModelSelection,
  ) {
    const providerList = yield* providers.getProviders;
    const provider = providerList.find(
      (candidate) => candidate.instanceId === selection.instanceId,
    );
    if (provider === undefined || !isCortexProviderUsable(provider)) return false;
    if (!provider.models.some((model) => model.slug === selection.model)) return false;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    if (isCortexProviderQuotaExhausted({ provider, model: selection.model, now })) return false;
    return yield* threads
      .isProviderInstanceEnabledForProject({ projectId, instanceId: provider.instanceId })
      .pipe(Effect.orElseSucceed(() => false));
  });

  const readyOrPause = Effect.fn("CortexAutopilot.readyOrPause")(function* (run: RunRow) {
    if (yield* selectionReady(run.project_id, run.modelSelection)) return true;
    yield* pauseRun(
      run,
      "The selected model is unavailable or out of provider-reported quota. Resume when it is ready.",
    );
    return false;
  });

  const launchWorker = Effect.fn("CortexAutopilot.launchWorker")(function* (
    run: RunRow,
    attempt: AttemptSummary,
  ) {
    if (!(yield* readyOrPause(run))) return;
    const at = yield* nowIso;
    const title = run.tasks.find((task) => task.key === attempt.taskKey)?.title ?? attempt.taskKey;
    const launched = yield* Effect.exit(
      launch.launch({
        commandId: CommandId.make(`cortex-autopilot:${attempt.attemptId}:launch`),
        projectId: run.project_id,
        title: `Cortex: ${title}`,
        modelSelection: run.modelSelection,
        runtimeMode: run.runtime_mode,
        interactionMode: "default",
        workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
        createdBy: "system",
        creationSource: "server",
      }),
    );
    if (Exit.isFailure(launched)) {
      yield* pauseRun(
        run,
        "The worker thread could not be launched. Check the provider, then resume.",
      );
      return;
    }
    const started = yield* Effect.exit(
      executions.start({
        projectId: run.project_id,
        attemptId: attempt.attemptId,
        threadId: launched.value.threadId,
        at,
      }),
    );
    if (Exit.isFailure(started)) {
      yield* pauseRun(
        run,
        "The approved task could not be started. Inspect the attempt, then resume.",
      );
    }
  });

  const dispatch = Effect.fn("CortexAutopilot.dispatch")(function* (
    run: RunRow,
    taskKey: string,
    retryOfAttemptId: string | undefined,
  ) {
    const attemptId = yield* random.uuidV4();
    const at = yield* nowIso;
    const created = yield* Effect.exit(
      executions.create({
        projectId: run.project_id,
        taskKey,
        attemptId,
        autoApproveRisk: run.auto_approve_risk,
        at,
        ...(retryOfAttemptId === undefined ? {} : { retryOfAttemptId }),
      }),
    );
    if (Exit.isFailure(created)) {
      yield* pauseRun(
        run,
        `The next task could not be queued: ${reasonOf(Cause.squash(created.cause))}`,
      );
    }
  });

  // Approval and landing are persisted by the decision and execution services, not the scheduler.
  const advance = Effect.fn("CortexAutopilot.advance")(function* (run: RunRow) {
    const plan = yield* readPlan(run.project_id);
    const rows = yield* executions.list(run.project_id);
    const keys = new Set(run.tasks.map((task) => task.key));
    const scoped = runAttempts(run, rows);
    const landed = new Set(
      scoped.filter((row) => landingStateOf(row) === "landed").map((row) => row.taskKey),
    );
    const planDone = new Set(plan.completed);
    const done = (key: string) => landed.has(key) || planDone.has(key);

    if (rows.some((row) => ACTIVE_STATUSES.has(row.status) && !keys.has(row.taskKey))) {
      yield* pauseRun(
        run,
        "Another Cortex attempt is active in this project. Finish it, then resume.",
      );
      return;
    }
    const latestByTask = new Map(scoped.map((row) => [row.taskKey, row] as const));
    for (const row of latestByTask.values()) {
      if (landingStateOf(row) === "failed") {
        yield* pauseRun(
          run,
          `Task ${row.taskKey} could not land. Resolve its landing in the attempt card, then resume.`,
        );
        return;
      }
    }
    for (const task of run.tasks) {
      if (landed.has(task.key) && !planDone.has(task.key)) {
        yield* pauseRun(
          run,
          `Task ${task.key} landed but is not checked off in the plan. Check it off, then resume.`,
        );
        return;
      }
      const current = plan.tasks.find((candidate) => candidate.key === task.key);
      if (
        !done(task.key) &&
        (current === undefined || !cortexPlanTaskMatchesSnapshot(current, task))
      ) {
        yield* pauseRun(run, "The plan changed during this run. Restore it or start a new run.");
        return;
      }
    }

    const active = scoped.find((row) => ACTIVE_STATUSES.has(row.status));
    if (active !== undefined) {
      if (active.status === "approved") yield* launchWorker(run, active);
      return;
    }
    if ([...latestByTask.values()].some((row) => landingStateOf(row) === "pending")) return;

    const eligible = new Set(cortexDependencyEligibleTaskKeys(plan) ?? []);
    for (const task of run.tasks) {
      if (done(task.key) || !eligible.has(task.key)) continue;
      const taskRows = scoped.filter((row) => row.taskKey === task.key);
      const latest = taskRows.at(-1);
      if (latest === undefined) {
        if (yield* readyOrPause(run)) yield* dispatch(run, task.key, undefined);
        return;
      }
      const retryable =
        latest.status === "blocked" ||
        (latest.status === "interrupted" && latest.endReason !== "cancelled");
      if (retryable && taskRows.length < MAX_ATTEMPTS_PER_TASK) {
        if (yield* readyOrPause(run)) yield* dispatch(run, task.key, latest.attemptId);
        return;
      }
    }

    const at = yield* nowIso;
    const remaining = run.tasks.filter((task) => !done(task.key)).length;
    if (remaining === 0) {
      yield* setState(run, "completed", at, null);
      return;
    }
    yield* setState(
      run,
      "completed_with_blocks",
      at,
      `${remaining} ${remaining === 1 ? "task was" : "tasks were"} left open: blocked, rejected, cancelled, or waiting on a dependency that did not land.`,
    );
  });

  const scheduleRunning = Effect.fn("CortexAutopilot.scheduleRunning")(function* () {
    const runs = yield* store
      .listRunning()
      .pipe(
        Effect.catch((cause) =>
          Effect.logError("Cortex autopilot could not list running runs.", { cause }).pipe(
            Effect.map((): ReadonlyArray<RunRow> => []),
          ),
        ),
      );
    for (const run of runs) {
      yield* advance(run).pipe(
        Effect.catch((error) => pauseRun(run, reasonOf(error))),
        Effect.catchCause((cause) =>
          Effect.logError("Cortex autopilot scheduler stopped.", {
            autopilotId: run.autopilot_id,
            cause,
          }).pipe(
            Effect.andThen(
              pauseRun(
                run,
                "The autopilot stopped unexpectedly. Inspect the attempts, then resume.",
              ),
            ),
          ),
        ),
      );
    }
  });

  // A restart cannot prove that a worker or landing finished, so a running run waits for a person.
  yield* store.recoverInterrupted(yield* nowIso);
  const wake = Stream.merge(
    Stream.fromSubscription(yield* PubSub.subscribe(store.changes)),
    Stream.fromSubscription(yield* PubSub.subscribe(attempts.changes)),
  );
  yield* Effect.forkScoped(
    wake.pipe(Stream.runForEach(() => scheduler.withPermits(1)(scheduleRunning()))),
  );

  return CortexAutopilot.of({ list, subscribe, start, pause, resume, stop });
});

export const layer = Layer.effect(CortexAutopilot, make);
