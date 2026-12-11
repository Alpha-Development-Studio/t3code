import {
  CommandId,
  type CortexExecutionEndReason,
  MessageId,
  type CortexPlanTask,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CortexDecisions from "./CortexDecisions.ts";
import * as CortexCrossReview from "./CortexCrossReview.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexSuccessTransition from "./CortexSuccessTransition.ts";
import { redactCortexSecrets } from "./CortexDecisionPolicy.ts";

const TURN_TIMEOUT_MS = 30 * 60 * 1_000;

export interface CortexAttemptSupervisorInput {
  readonly projectId: ProjectId;
  readonly attemptId: string;
  readonly threadId: ThreadId;
  /** Dependencies the plan already counts as complete, so the turn does not redo them. */
  readonly completedDependencies: ReadonlyArray<string>;
}

/**
 * The turn is told what it will be graded on: the checks that run in its worktree, the exact
 * self-check lines the server parses, and the dependency work the plan already counts as done.
 */
export const cortexAttemptTurnText = (
  task: CortexPlanTask & { readonly retryContext?: string | undefined },
  completedDependencies: ReadonlyArray<string>,
): string =>
  [
    `Cortex task ${redactCortexSecrets(task.key)}: ${redactCortexSecrets(task.title)}`,
    "",
    redactCortexSecrets(task.prompt),
    ...(task.retryContext === undefined
      ? []
      : ["", "Context from the previous attempt:", redactCortexSecrets(task.retryContext)]),
    "",
    "Verification checks that will run in this worktree:",
    ...(task.verification.length === 0
      ? ["None. Verification is limited to the recorded file changes."]
      : task.verification.map((command, index) => `${index + 1}. ${redactCortexSecrets(command)}`)),
    "",
    "Required self-check lines in your final message:",
    "Files changed: <paths you changed, or none>",
    "Tests run: <command and its exit code, or none>",
    "Not changed: <paths you left untouched, or none>",
    ...(completedDependencies.length === 0
      ? []
      : ["", `Already completed in the plan: ${completedDependencies.join(", ")}.`]),
  ].join("\n");

export class CortexAttemptSupervisor extends Context.Service<
  CortexAttemptSupervisor,
  {
    /** Runs the approved attempt's turn and moves it into verification when the turn completes. */
    readonly supervise: (input: CortexAttemptSupervisorInput) => Effect.Effect<void>;
    /** Stops the attempt's verification run, interrupting any check process still executing. */
    readonly cancel: (attemptId: string) => Effect.Effect<void>;
  }
>()("t3/workspace/CortexAttemptSupervisor") {}

const make = Effect.gen(function* () {
  const store = yield* CortexExecutionStore.CortexExecutionStore;
  const landing = yield* CortexSuccessTransition.CortexSuccessTransition;
  const decisions = yield* CortexDecisions.CortexDecisions;
  const crossReview = yield* CortexCrossReview.CortexCrossReview;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  // A cancel request reaches the supervisor through this signal so verification's effect tree,
  // including the spawned check process, is interrupted rather than left running.
  const stops = yield* Ref.make<Map<string, Deferred.Deferred<void>>>(new Map());

  const cancel: CortexAttemptSupervisor["Service"]["cancel"] = Effect.fn(
    "CortexAttemptSupervisor.cancel",
  )(function* (attemptId) {
    const stop = (yield* Ref.get(stops)).get(attemptId);
    if (stop !== undefined) yield* Deferred.succeed(stop, undefined);
  });

  const interrupt = (attemptId: string, reason: CortexExecutionEndReason) =>
    DateTime.now.pipe(
      Effect.flatMap((now) => store.interrupt({ attemptId, reason, at: DateTime.formatIso(now) })),
      Effect.ignore,
    );

  const supervise: CortexAttemptSupervisor["Service"]["supervise"] = Effect.fn(
    "CortexAttemptSupervisor.supervise",
  )(function* (input) {
    yield* Effect.gen(function* () {
      const attempt = yield* store.get(input.attemptId);
      if (
        attempt === null ||
        attempt.project_id !== input.projectId ||
        attempt.thread_id !== input.threadId ||
        attempt.status !== "running"
      ) {
        return;
      }

      const dispatched = yield* threads.sendToThread({
        projectId: input.projectId,
        commandId: CommandId.make(`cortex:${input.attemptId}:dispatch`),
        threadId: input.threadId,
        messageId: MessageId.make(`cortex:${input.attemptId}:message`),
        text: cortexAttemptTurnText(attempt.task, input.completedDependencies),
        attachments: [],
        // Queue instead of steering so an approved attempt never joins unrelated live work.
        mode: "queue",
        createdBy: "system",
        creationSource: "server",
      });

      const waited = yield* threads.waitForThread({
        projectId: input.projectId,
        threadId: input.threadId,
        runId: dispatched.run.id,
        timeoutMs: TURN_TIMEOUT_MS,
      });

      if (waited.timedOut) {
        yield* interrupt(input.attemptId, "timed_out");
        yield* threads
          .interruptThread({
            projectId: input.projectId,
            commandId: CommandId.make(`cortex:${input.attemptId}:timeout`),
            threadId: input.threadId,
            reason: "Cortex execution attempt timed out.",
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Cortex turn did not stop after its timeout.", {
                attemptId: input.attemptId,
                cause,
              }),
            ),
          );
        return;
      }
      if (waited.run?.status !== "completed") {
        yield* interrupt(input.attemptId, "turn_failed");
        return;
      }
      const workerRun = waited.run;

      const stop = yield* Deferred.make<void>();
      yield* Ref.update(stops, (current) => new Map(current).set(input.attemptId, stop));

      yield* Effect.gen(function* () {
        const startedAt = yield* DateTime.now;
        yield* store.beginVerification({
          attemptId: input.attemptId,
          at: DateTime.formatIso(startedAt),
        });

        // The self-check judges the turn's own claims, read back from the thread projection: a
        // client never supplies what verification is graded against.
        const selfCheckOutput = yield* threads.getThreadProjection(input.threadId).pipe(
          Effect.map((projection) => {
            const text = projection.messages
              .filter(
                (message) => message.role === "assistant" && message.runId === dispatched.run.id,
              )
              .map((message) => message.text)
              .join("\n\n")
              .trim();
            return text === "" ? null : text;
          }),
          Effect.orElseSucceed(() => null),
        );

        const finishedAt = yield* DateTime.now;
        yield* store.finishVerification({
          attemptId: input.attemptId,
          at: DateTime.formatIso(finishedAt),
          ...(selfCheckOutput === null ? {} : { selfCheckOutput }),
          crossReview: (reviewInput) => crossReview.review({ ...reviewInput, workerRun }),
        });
        // Verification is the gate: only a proven pass moves into the project and advances the
        // plan. A landing failure leaves the verified attempt inspectable instead of hiding it.
        const settled = yield* store.get(input.attemptId);
        if (settled?.status === "verified") {
          // High-impact tasks pause on a review card. Low-impact tasks return null here and keep
          // the existing automatic landing behavior.
          const review = yield* decisions
            .createLandingDecision({
              projectId: input.projectId,
              attemptId: input.attemptId,
              task: settled.task,
              at: DateTime.formatIso(finishedAt),
            })
            .pipe(
              Effect.map((decision) => ({ ready: true as const, decision })),
              Effect.catchCause((cause) =>
                Effect.gen(function* () {
                  yield* Effect.logWarning("Cortex landing review could not be prepared.", {
                    attemptId: input.attemptId,
                    cause,
                  });
                  return { ready: false as const, decision: null };
                }),
              ),
            );
          // A review error must not silently fall through to automatic landing.
          if (review.ready && review.decision === null) {
            yield* landing
              .land({
                projectId: input.projectId,
                attemptId: input.attemptId,
                at: DateTime.formatIso(finishedAt),
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Cortex attempt landing stopped.", {
                    attemptId: input.attemptId,
                    cause,
                  }),
                ),
              );
          }
        }
      }).pipe(
        // Cancellation wins over whichever verification step is running, and interrupting this
        // effect closes the check's child process.
        Effect.raceFirst(Deferred.await(stop)),
        Effect.ensuring(
          Ref.update(stops, (current) => {
            const next = new Map(current);
            next.delete(input.attemptId);
            return next;
          }),
        ),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Cortex attempt supervision stopped.", {
            attemptId: input.attemptId,
            cause,
          });
          yield* interrupt(input.attemptId, "supervision_error");
        }),
      ),
    );
  });

  return CortexAttemptSupervisor.of({ supervise, cancel });
});

export const layer = Layer.effect(CortexAttemptSupervisor, make);
