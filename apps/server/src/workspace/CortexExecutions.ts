import {
  CommandId,
  type CortexAutoApproveRisk,
  cortexDependencyEligibleTaskKeys,
  type CortexExecutionAttemptSummary,
  type CortexExecutionTaskSnapshot,
  type CortexPlanTask,
  ProjectCortexExecutionError,
  type ProjectCortexExecutionsResult,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { cortexAttemptSummary } from "./CortexAttemptSummary.ts";
import * as CortexDecisions from "./CortexDecisions.ts";
import * as CortexAttemptSupervisor from "./CortexAttemptSupervisor.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexSuccessTransition from "./CortexSuccessTransition.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import { cortexPlanTaskMatchesSnapshot } from "./CortexPlan.ts";
import { redactCortexSecrets } from "./CortexDecisionPolicy.ts";

const CORTEX_PLAN_RELATIVE_PATH = ".cortex/plan.md";

const planTaskSnapshot = (
  task: CortexPlanTask,
  retryContext?: string,
): CortexExecutionTaskSnapshot => {
  const snapshot = { ...task };
  delete snapshot.verificationStatus;
  return retryContext === undefined ? snapshot : { ...snapshot, retryContext };
};

const RETRY_OUTPUT_LIMIT = 2_000;

/** What a retry tells its thread about the run it replaces. */
export const cortexRetryContext = (attempt: CortexExecutionAttemptSummary): string => {
  const lines = [`The previous attempt ended as ${attempt.status.replaceAll("_", " ")}.`];
  if (attempt.endReason !== undefined) {
    lines.push(`Previous end reason: ${attempt.endReason.replaceAll("_", " ")}.`);
  }
  const failures = attempt.verification?.commandFailures ?? [];
  if (failures.length > 0) {
    lines.push("", "Failed verification checks from that attempt:");
    for (const failure of failures) {
      lines.push(
        `- ${failure.check}: ${failure.command} (${
          failure.timedOut ? "timed out" : `exit code ${failure.exitCode ?? "unknown"}`
        })`,
      );
      const output = redactCortexSecrets(failure.output.trim()).slice(0, RETRY_OUTPUT_LIMIT);
      if (output !== "") lines.push(...output.split("\n").map((line) => `  ${line}`));
    }
  }
  return lines.join("\n");
};

export class CortexExecutions extends Context.Service<
  CortexExecutions,
  {
    readonly list: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<CortexExecutionAttemptSummary>, ProjectCortexExecutionError>;
    readonly subscribe: (
      projectId: ProjectId,
    ) => Stream.Stream<ProjectCortexExecutionsResult, ProjectCortexExecutionError>;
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
      readonly autoApproveRisk?: CortexAutoApproveRisk | null;
      readonly attemptId: string;
      readonly at: string;
      /** The previous attempt whose end reason and failed checks seed this one. */
      readonly retryOfAttemptId?: string;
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
    readonly undo: (input: {
      readonly projectId: ProjectId;
      readonly attemptId: string;
      readonly at: string;
    }) => Effect.Effect<CortexExecutionAttemptSummary, ProjectCortexExecutionError>;
    /** Retries landing a verified attempt whose automatic success transition did not complete. */
    readonly land: (input: {
      readonly projectId: ProjectId;
      readonly attemptId: string;
      readonly at: string;
    }) => Effect.Effect<CortexExecutionAttemptSummary, ProjectCortexExecutionError>;
  }
>()("t3/workspace/CortexExecutions") {}

const make = Effect.gen(function* () {
  const store = yield* CortexExecutionStore.CortexExecutionStore;
  const decisions = yield* CortexDecisions.CortexDecisions;
  const landing = yield* CortexSuccessTransition.CortexSuccessTransition;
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

  // Subscribing before the first read buffers a change that lands between the two, so the
  // snapshot can never be older than a change the client has already been told about.
  const subscribe: CortexExecutions["Service"]["subscribe"] = (projectId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(store.changes);
        const snapshot = list(projectId).pipe(Effect.map((attempts) => ({ attempts })));
        return Stream.concat(
          Stream.fromEffect(snapshot),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => snapshot)),
        );
      }),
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

      const pendingDecision = yield* decisions
        .findPendingForAttempt(input.projectId, input.attemptId)
        .pipe(
          Effect.mapError((cause) =>
            failure(input.projectId, cause.message, { attemptId: input.attemptId, cause }),
          ),
        );
      if (pendingDecision !== null) {
        yield* decisions
          .resolve({
            projectId: input.projectId,
            decisionId: pendingDecision.decisionId,
            action: input.approved === false ? "deny" : "approve",
            actor: input.actor,
            at: input.at,
          })
          .pipe(
            Effect.mapError((cause) =>
              failure(input.projectId, cause.message, { attemptId: input.attemptId, cause }),
            ),
          );
      } else {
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
      }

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
      const eligibleTaskKeys = cortexDependencyEligibleTaskKeys(planFile.cortexPlan);
      if (eligibleTaskKeys === undefined || !eligibleTaskKeys.includes(task.key)) {
        return yield* failure(
          input.projectId,
          `Cortex plan task "${input.taskKey}" is not dependency-eligible.`,
        );
      }

      let retryContext: string | undefined;
      const retryOfAttemptId = input.retryOfAttemptId;
      if (retryOfAttemptId !== undefined) {
        const previous = yield* store.get(retryOfAttemptId).pipe(
          Effect.mapError((cause) =>
            failure(input.projectId, "Failed to read Cortex execution attempts.", {
              attemptId: retryOfAttemptId,
              cause,
            }),
          ),
        );
        if (
          !previous ||
          previous.project_id !== input.projectId ||
          previous.task_key !== input.taskKey
        ) {
          return yield* failure(
            input.projectId,
            "The Cortex attempt to retry was not found for this task.",
            { attemptId: retryOfAttemptId },
          );
        }
        if (
          previous.status !== "blocked" &&
          previous.status !== "rejected" &&
          previous.status !== "interrupted"
        ) {
          return yield* failure(
            input.projectId,
            "Only blocked, rejected or interrupted Cortex attempts can be retried.",
            { attemptId: retryOfAttemptId },
          );
        }
        retryContext = cortexRetryContext(cortexAttemptSummary(previous));
      }

      yield* store
        .create({
          attemptId: input.attemptId,
          projectId: input.projectId,
          task: planTaskSnapshot(task, retryContext),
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

      yield* decisions
        .createAttemptDecision({
          projectId: input.projectId,
          attemptId: input.attemptId,
          task: planTaskSnapshot(task, retryContext),
          autoApproveRisk: input.autoApproveRisk ?? null,
          at: input.at,
        })
        .pipe(
          Effect.mapError((cause) =>
            failure(input.projectId, cause.message, {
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
            const currentTask = preview.tasks.find(
              (candidate) => candidate.key === attempt.task_key,
            );
            if (
              currentTask === undefined ||
              preview.completed.includes(attempt.task_key) ||
              !cortexPlanTaskMatchesSnapshot(currentTask, attempt.task)
            ) {
              return null;
            }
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
          "The Cortex plan changed or is unavailable, so the approved task cannot be checked.",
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
      if (
        attempt.status !== "approved" &&
        attempt.status !== "running" &&
        attempt.status !== "verifying"
      ) {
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

  const undo: CortexExecutions["Service"]["undo"] = Effect.fn("CortexExecutions.undo")(
    function* (input) {
      const attempt = yield* store.get(input.attemptId).pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read Cortex execution attempts.", {
            attemptId: input.attemptId,
            cause,
          }),
        ),
      );
      if (!attempt || attempt.project_id !== input.projectId)
        return yield* notFound(input.projectId, input.attemptId);
      yield* landing
        .undo({
          projectId: input.projectId,
          attemptId: input.attemptId,
          at: input.at,
        })
        .pipe(
          Effect.mapError((cause) =>
            failure(input.projectId, cause.message, {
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
      if (!updated) return yield* notFound(input.projectId, input.attemptId);
      return cortexAttemptSummary(updated);
    },
  );

  const land: CortexExecutions["Service"]["land"] = Effect.fn("CortexExecutions.land")(
    function* (input) {
      const attempt = yield* store.get(input.attemptId).pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read Cortex execution attempts.", {
            attemptId: input.attemptId,
            cause,
          }),
        ),
      );
      if (!attempt || attempt.project_id !== input.projectId)
        return yield* notFound(input.projectId, input.attemptId);
      let landingDecision = yield* decisions
        .findLatestLandingForAttempt(input.projectId, input.attemptId)
        .pipe(
          Effect.mapError((cause) =>
            failure(input.projectId, cause.message, {
              attemptId: input.attemptId,
              cause,
            }),
          ),
        );
      if (
        attempt.task.impact >= 4 &&
        (landingDecision === null ||
          landingDecision.status === "denied" ||
          landingDecision.status === "deferred" ||
          landingDecision.status === "failed")
      ) {
        landingDecision = yield* decisions
          .createLandingDecision({
            projectId: input.projectId,
            attemptId: input.attemptId,
            task: attempt.task,
            at: input.at,
          })
          .pipe(
            Effect.mapError((cause) =>
              failure(input.projectId, cause.message, {
                attemptId: input.attemptId,
                cause,
              }),
            ),
          );
      }
      if (attempt.task.impact >= 4 && landingDecision?.status !== "approved") {
        return yield* failure(
          input.projectId,
          landingDecision?.status === "pending"
            ? "High-impact landing is waiting for a decision in the Cortex decision cards."
            : "A new landing review is required before this high-impact work can be landed.",
          { attemptId: input.attemptId },
        );
      }
      if (
        landingDecision !== null &&
        (landingDecision.status === "pending" ||
          landingDecision.status === "denied" ||
          landingDecision.status === "deferred")
      ) {
        return yield* failure(
          input.projectId,
          landingDecision.status === "pending"
            ? "Landing is waiting for a decision in the Cortex decision cards."
            : "Landing was not approved. Request a new review before trying again.",
          { attemptId: input.attemptId },
        );
      }
      yield* landing
        .land({
          projectId: input.projectId,
          attemptId: input.attemptId,
          at: input.at,
        })
        .pipe(
          Effect.mapError((cause) =>
            failure(input.projectId, cause.message, {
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
      if (!updated) return yield* notFound(input.projectId, input.attemptId);
      return cortexAttemptSummary(updated);
    },
  );

  return CortexExecutions.of({ list, subscribe, approve, create, start, cancel, undo, land });
});

export const layer = Layer.effect(CortexExecutions, make);
