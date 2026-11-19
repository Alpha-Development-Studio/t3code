import {
  CommandId,
  type CortexExecutionAttemptSummary,
  type CortexExecutionCommandFailure,
  type CortexExecutionVerification,
  type CortexPlanTask,
  ProjectCortexExecutionError,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CortexAttemptSupervisor from "./CortexAttemptSupervisor.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";

const CORTEX_PLAN_RELATIVE_PATH = ".cortex/plan.md";

const isCommandFailure = (value: unknown): value is CortexExecutionCommandFailure => {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.check === "string" &&
    typeof entry.command === "string" &&
    (entry.exitCode === null || typeof entry.exitCode === "number") &&
    typeof entry.timedOut === "boolean" &&
    typeof entry.output === "string"
  );
};

/** Reads a stored verdict defensively: an older or damaged row must not break the list. */
const verificationSummary = (json: string | null): CortexExecutionVerification | undefined => {
  if (json === null) return undefined;
  try {
    const parsed = JSON.parse(json) as {
      readonly verdict?: {
        readonly state?: unknown;
        readonly failed?: unknown;
        readonly unavailable?: unknown;
        readonly commandFailures?: unknown;
      };
    };
    const verdict = parsed.verdict;
    if (verdict === undefined) return undefined;
    const state = verdict.state;
    if (state !== "passed" && state !== "failed" && state !== "unavailable") return undefined;
    if (!Array.isArray(verdict.failed) || !Array.isArray(verdict.unavailable)) return undefined;
    const commandFailures = Array.isArray(verdict.commandFailures)
      ? verdict.commandFailures.filter(isCommandFailure)
      : [];
    return {
      state,
      failed: verdict.failed.filter((item): item is string => typeof item === "string"),
      unavailable: verdict.unavailable.filter((item): item is string => typeof item === "string"),
      ...(commandFailures.length === 0 ? {} : { commandFailures }),
    };
  } catch {
    return undefined;
  }
};

export const cortexAttemptSummary = (
  attempt: CortexExecutionStore.CortexExecutionAttempt,
): CortexExecutionAttemptSummary => {
  const verification = verificationSummary(attempt.verification_json);
  return {
    attemptId: attempt.attempt_id,
    taskKey: attempt.task_key,
    status: attempt.status,
    threadId: attempt.thread_id,
    worktreePath: attempt.worktree_path,
    approvalBy: attempt.approval_by,
    approvalAt: attempt.approval_at,
    createdAt: attempt.created_at,
    updatedAt: attempt.updated_at,
    ...(attempt.end_reason === null ? {} : { endReason: attempt.end_reason }),
    ...(verification === undefined ? {} : { verification }),
  };
};

const planTaskSnapshot = (task: CortexPlanTask): CortexPlanTask => {
  const snapshot = { ...task };
  delete snapshot.verificationStatus;
  return snapshot;
};

export class CortexExecutions extends Context.Service<
  CortexExecutions,
  {
    readonly list: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<CortexExecutionAttemptSummary>, ProjectCortexExecutionError>;
    readonly approve: (input: {
      readonly projectId: ProjectId;
      readonly attemptId: string;
      readonly actor: string;
      readonly at: string;
      /** Omitted means approve; false records a rejection through the same decision path. */
      readonly approved?: boolean;
    }) => Effect.Effect<CortexExecutionAttemptSummary, ProjectCortexExecutionError>;
    readonly create: (input: {
      readonly projectId: ProjectId;
      readonly taskKey: string;
      readonly attemptId: string;
      readonly at: string;
    }) => Effect.Effect<CortexExecutionAttemptSummary, ProjectCortexExecutionError>;
    readonly start: (input: {
      readonly projectId: ProjectId;
      readonly attemptId: string;
      readonly threadId: ThreadId;
      readonly at: string;
    }) => Effect.Effect<CortexExecutionAttemptSummary, ProjectCortexExecutionError>;
    readonly cancel: (input: {
      readonly projectId: ProjectId;
      readonly attemptId: string;
      readonly at: string;
    }) => Effect.Effect<CortexExecutionAttemptSummary, ProjectCortexExecutionError>;
  }
>()("t3/workspace/CortexExecutions") {}

const make = Effect.gen(function* () {
  const store = yield* CortexExecutionStore.CortexExecutionStore;
  const supervisor = yield* CortexAttemptSupervisor.CortexAttemptSupervisor;
  const projectService = yield* ProjectService.ProjectService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const layerScope = yield* Effect.scope;

  const failure = (
    projectId: ProjectId,
    message: string,
    options: { readonly attemptId?: string; readonly cause?: unknown } = {},
  ) =>
    new ProjectCortexExecutionError({
      projectId,
      ...(options.attemptId === undefined ? {} : { attemptId: options.attemptId }),
      message,
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    });

  const notFound = (projectId: ProjectId, attemptId: string) =>
    failure(projectId, "Cortex execution attempt was not found for this project.", {
      attemptId,
    });

  const readProject = (projectId: ProjectId) =>
    projectService
      .getById(projectId)
      .pipe(
        Effect.mapError((cause) =>
          failure(projectId, "Failed to read the Cortex execution project.", { cause }),
        ),
      );

  const list: CortexExecutions["Service"]["list"] = Effect.fn("CortexExecutions.list")(
    function* (projectId) {
      const attempts = yield* store
        .listByProject(projectId)
        .pipe(
          Effect.mapError((cause) =>
            failure(projectId, "Failed to read Cortex execution attempts.", { cause }),
          ),
        );
      return attempts.map(cortexAttemptSummary);
    },
  );

  const approve: CortexExecutions["Service"]["approve"] = Effect.fn("CortexExecutions.approve")(
    function* (input) {
      const attempt = yield* store.get(input.attemptId).pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read Cortex execution attempts.", {
            attemptId: input.attemptId,
            cause,
          }),
        ),
      );
      if (!attempt || attempt.project_id !== input.projectId) {
        return yield* notFound(input.projectId, input.attemptId);
      }

      yield* store
        .decide({
          attemptId: input.attemptId,
          actor: input.actor,
          approved: input.approved ?? true,
          at: input.at,
        })
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === "CortexExecutionStateError"
              ? failure(
                  input.projectId,
                  "Cortex execution attempt is no longer awaiting approval.",
                  { attemptId: input.attemptId },
                )
              : failure(input.projectId, "Failed to approve the Cortex execution attempt.", {
                  attemptId: input.attemptId,
                  cause,
                }),
          ),
        );

      const updated = yield* store.get(input.attemptId).pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read Cortex execution attempts.", {
            attemptId: input.attemptId,
            cause,
          }),
        ),
      );
      if (!updated) {
        return yield* notFound(input.projectId, input.attemptId);
      }
      return cortexAttemptSummary(updated);
    },
  );

  const create: CortexExecutions["Service"]["create"] = Effect.fn("CortexExecutions.create")(
    function* (input) {
      const project = yield* readProject(input.projectId);
      if (Option.isNone(project)) {
        return yield* failure(input.projectId, "Cortex execution project was not found.");
      }

      const planFile = yield* workspaceFileSystem
        .readFile({
          cwd: project.value.workspaceRoot,
          relativePath: CORTEX_PLAN_RELATIVE_PATH,
          allowMissing: true,
        })
        .pipe(
          Effect.mapError((cause) =>
            failure(input.projectId, "Failed to read the Cortex plan for this project.", {
              cause,
            }),
          ),
        );
      if (planFile.exists === false || planFile.cortexPlan === undefined) {
        return yield* failure(input.projectId, "Cortex plan was not found for this project.");
      }
      if (planFile.cortexPlan.validationError !== null) {
        return yield* failure(input.projectId, "The Cortex plan has invalid or ambiguous entries.");
      }

      const task = planFile.cortexPlan.tasks.find((candidate) => candidate.key === input.taskKey);
      if (!task) {
        return yield* failure(
          input.projectId,
          `Cortex plan task "${input.taskKey}" was not found or is not open.`,
        );
      }

      yield* store
        .create({
          attemptId: input.attemptId,
          projectId: input.projectId,
          task: planTaskSnapshot(task),
          at: input.at,
        })
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === "CortexExecutionStateError"
              ? failure(
                  input.projectId,
                  `Cortex execution task "${input.taskKey}" already has an active attempt.`,
                  { attemptId: input.attemptId },
                )
              : failure(input.projectId, "Failed to create the Cortex execution attempt.", {
                  attemptId: input.attemptId,
                  cause,
                }),
          ),
        );

      const created = yield* store.get(input.attemptId).pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read Cortex execution attempts.", {
            attemptId: input.attemptId,
            cause,
          }),
        ),
      );
      if (!created) {
        return yield* failure(input.projectId, "Cortex execution attempt was not created.", {
          attemptId: input.attemptId,
        });
      }
      return cortexAttemptSummary(created);
    },
  );

  const start: CortexExecutions["Service"]["start"] = Effect.fn("CortexExecutions.start")(
    function* (input) {
      const attempt = yield* store.get(input.attemptId).pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read Cortex execution attempts.", {
            attemptId: input.attemptId,
            cause,
          }),
        ),
      );
      if (!attempt || attempt.project_id !== input.projectId) {
        return yield* notFound(input.projectId, input.attemptId);
      }
      if (attempt.status !== "approved") {
        return yield* failure(input.projectId, "Cortex execution attempt is not approved.", {
          attemptId: input.attemptId,
        });
      }

      const project = yield* readProject(input.projectId);
      if (Option.isNone(project)) {
        return yield* failure(input.projectId, "Cortex execution project was not found.", {
          attemptId: input.attemptId,
        });
      }

      // The plan is the only record of what is already done. Refuse work whose dependencies it
      // still lists as open, and refuse to guess when it cannot be read at all.
      const planDependencies = yield* workspaceFileSystem
        .readFile({
          cwd: project.value.workspaceRoot,
          relativePath: CORTEX_PLAN_RELATIVE_PATH,
          allowMissing: true,
        })
        .pipe(
          Effect.map((file) => {
            const preview = file.cortexPlan;
            if (preview === undefined || preview.validationError !== null) return null;
            const completed = new Set(preview.completed);
            return {
              completed: attempt.task.dependsOn.filter((key) => completed.has(key)),
              incomplete: attempt.task.dependsOn.filter((key) => !completed.has(key)),
            };
          }),
          Effect.orElseSucceed(() => null),
        );
      if (planDependencies === null) {
        return yield* failure(
          input.projectId,
          "The Cortex plan is unavailable, so task dependencies cannot be checked.",
          { attemptId: input.attemptId },
        );
      }
      if (planDependencies.incomplete.length > 0) {
        return yield* failure(
          input.projectId,
          `Cortex execution task depends on incomplete plan tasks: ${planDependencies.incomplete.join(", ")}.`,
          { attemptId: input.attemptId },
        );
      }

      const thread = yield* threadManagement.getThreadShell(input.threadId).pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read the Cortex execution thread.", {
            attemptId: input.attemptId,
            cause,
          }),
        ),
      );
      if (!thread || thread.projectId !== input.projectId || thread.worktreePath === null) {
        return yield* failure(
          input.projectId,
          "Cortex execution thread was not found with an isolated worktree in this project.",
          { attemptId: input.attemptId },
        );
      }

      yield* store
        .markRunning({
          attemptId: input.attemptId,
          threadId: input.threadId,
          projectRoot: project.value.workspaceRoot,
          worktreePath: thread.worktreePath,
          at: input.at,
        })
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === "CortexExecutionStateError"
              ? failure(
                  input.projectId,
                  "Cortex execution attempt cannot be started in its current state.",
                  { attemptId: input.attemptId },
                )
              : failure(input.projectId, "Failed to start the Cortex execution attempt.", {
                  attemptId: input.attemptId,
                  cause,
                }),
          ),
        );

      const updated = yield* store.get(input.attemptId).pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read Cortex execution attempts.", {
            attemptId: input.attemptId,
            cause,
          }),
        ),
      );
      if (!updated) {
        return yield* notFound(input.projectId, input.attemptId);
      }
      yield* supervisor
        .supervise({
          projectId: input.projectId,
          attemptId: input.attemptId,
          threadId: input.threadId,
          completedDependencies: planDependencies.completed,
        })
        .pipe(Effect.forkIn(layerScope));
      return cortexAttemptSummary(updated);
    },
  );

  const cancel: CortexExecutions["Service"]["cancel"] = Effect.fn("CortexExecutions.cancel")(
    function* (input) {
      const attempt = yield* store.get(input.attemptId).pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read Cortex execution attempts.", {
            attemptId: input.attemptId,
            cause,
          }),
        ),
      );
      if (!attempt || attempt.project_id !== input.projectId) {
        return yield* notFound(input.projectId, input.attemptId);
      }
      if (attempt.status !== "running" && attempt.status !== "verifying") {
        return yield* failure(
          input.projectId,
          "Cortex execution attempt cannot be cancelled in its current state.",
          { attemptId: input.attemptId },
        );
      }

      // Cancel is recorded first. The supervisor's own failure handling then loses the race instead
      // of overwriting the reason with turn_failed or supervision_error.
      yield* store
        .interrupt({ attemptId: input.attemptId, at: input.at, reason: "cancelled" })
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === "CortexExecutionStateError"
              ? failure(
                  input.projectId,
                  "Cortex execution attempt cannot be cancelled in its current state.",
                  { attemptId: input.attemptId },
                )
              : failure(input.projectId, "Failed to cancel the Cortex execution attempt.", {
                  attemptId: input.attemptId,
                  cause,
                }),
          ),
        );

      // The turn interrupt below only ends a live turn; verification runs in the supervisor, so it
      // needs its own signal or its checks would keep running invisibly after the cancel.
      yield* supervisor.cancel(input.attemptId);

      if (attempt.thread_id !== null) {
        // Stopping the turn is best-effort: the attempt is already cancelled, and the caller must
        // not wait on a provider that ignores the interrupt.
        yield* threadManagement
          .interruptThread({
            projectId: input.projectId,
            commandId: CommandId.make(`cortex:${input.attemptId}:cancel`),
            threadId: ThreadId.make(attempt.thread_id),
            reason: "Cortex execution attempt cancelled.",
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Cortex turn did not stop after cancellation.", {
                attemptId: input.attemptId,
                cause,
              }),
            ),
          );
      }

      const updated = yield* store.get(input.attemptId).pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read Cortex execution attempts.", {
            attemptId: input.attemptId,
            cause,
          }),
        ),
      );
      if (!updated) return yield* notFound(input.projectId, input.attemptId);
      return cortexAttemptSummary(updated);
    },
  );

  return CortexExecutions.of({ list, approve, create, start, cancel });
});

export const layer = Layer.effect(CortexExecutions, make);
