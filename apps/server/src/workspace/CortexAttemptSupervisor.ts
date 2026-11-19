import { CommandId, MessageId, type ProjectId, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";

const TURN_TIMEOUT_MS = 30 * 60 * 1_000;

export interface CortexAttemptSupervisorInput {
  readonly projectId: ProjectId;
  readonly attemptId: string;
  readonly threadId: ThreadId;
}

export class CortexAttemptSupervisor extends Context.Service<
  CortexAttemptSupervisor,
  {
    /** Runs the approved attempt's turn and moves it into verification when the turn completes. */
    readonly supervise: (input: CortexAttemptSupervisorInput) => Effect.Effect<void>;
  }
>()("t3/workspace/CortexAttemptSupervisor") {}

const make = Effect.gen(function* () {
  const store = yield* CortexExecutionStore.CortexExecutionStore;
  const threads = yield* ThreadManagementService.ThreadManagementService;

  const interrupt = (attemptId: string) =>
    DateTime.now.pipe(
      Effect.flatMap((now) => store.interrupt({ attemptId, at: DateTime.formatIso(now) })),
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
        text: `Cortex task ${attempt.task.key}: ${attempt.task.title}\n\n${attempt.task.prompt}`,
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

      if (waited.timedOut || waited.run?.status !== "completed") {
        yield* interrupt(input.attemptId);
        return;
      }

      const at = yield* DateTime.now;
      yield* store.beginVerification({
        attemptId: input.attemptId,
        at: DateTime.formatIso(at),
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Cortex attempt supervision stopped.", {
            attemptId: input.attemptId,
            cause,
          });
          yield* interrupt(input.attemptId);
        }),
      ),
    );
  });

  return CortexAttemptSupervisor.of({ supervise });
});

export const layer = Layer.effect(CortexAttemptSupervisor, make);
