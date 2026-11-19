import {
  CortexExecutionEndReason,
  CortexExecutionStatus,
  CortexPlanTask,
  type CortexPlanTask as CortexPlanTaskType,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { evaluateCortexVerification } from "./CortexVerification.ts";
import * as CortexWorktreeVerification from "./CortexWorktreeVerification.ts";

const AttemptRow = Schema.Struct({
  attempt_id: Schema.String,
  project_id: Schema.String,
  task_key: Schema.String,
  task_json: Schema.String,
  status: CortexExecutionStatus,
  thread_id: Schema.NullOr(Schema.String),
  worktree_path: Schema.NullOr(Schema.String),
  worktree_git_directory: Schema.NullOr(Schema.String),
  baseline_json: Schema.NullOr(Schema.String),
  approval_by: Schema.NullOr(Schema.String),
  approval_at: Schema.NullOr(Schema.String),
  verification_baseline_json: Schema.NullOr(Schema.String),
  verification_json: Schema.NullOr(Schema.String),
  end_reason: Schema.NullOr(CortexExecutionEndReason),
  created_at: Schema.String,
  updated_at: Schema.String,
});

export class CortexExecutionStoreError extends Schema.TaggedError<CortexExecutionStoreError>()(
  "CortexExecutionStoreError",
  { operation: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Cortex execution state failed during ${this.operation}.`;
  }
}

export class CortexExecutionStateError extends Schema.TaggedError<CortexExecutionStateError>()(
  "CortexExecutionStateError",
  { operation: Schema.String },
) {
  override get message(): string {
    return `Cortex execution cannot ${this.operation} in its current state.`;
  }
}

export type CortexExecutionAttempt = typeof AttemptRow.Type & {
  readonly task: CortexPlanTaskType;
};

const decodeRow = Schema.decodeUnknownEffect(AttemptRow);
const taskJson = Schema.fromJsonString(CortexPlanTask);
const decodeTask = Schema.decodeUnknownEffect(taskJson);
const encodeTask = Schema.encodeEffect(taskJson);
const encodeVerification = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const Baseline = Schema.Struct({
  projectRoot: Schema.String,
  worktreeRoot: Schema.String,
  commonGitDirectory: Schema.String,
  projectGitDirectory: Schema.String,
  worktreeGitDirectory: Schema.String,
  head: Schema.String,
});
const Snapshot = Schema.Struct({
  head: Schema.String,
  changedPaths: Schema.Array(Schema.String),
  digest: Schema.String,
});
const baselineJson = Schema.fromJsonString(Baseline);
const snapshotJson = Schema.fromJsonString(Snapshot);
const encodeBaseline = Schema.encodeEffect(baselineJson);
const decodeBaseline = Schema.decodeUnknownEffect(baselineJson);
const encodeSnapshot = Schema.encodeEffect(snapshotJson);
const decodeSnapshot = Schema.decodeUnknownEffect(snapshotJson);

export class CortexExecutionStore extends Context.Service<
  CortexExecutionStore,
  {
    readonly create: (input: {
      readonly attemptId: string;
      readonly projectId: string;
      readonly task: CortexPlanTaskType;
      readonly at: string;
    }) => Effect.Effect<void, CortexExecutionStoreError | CortexExecutionStateError>;
    readonly decide: (input: {
      readonly attemptId: string;
      readonly actor: string;
      readonly approved: boolean;
      readonly at: string;
    }) => Effect.Effect<void, CortexExecutionStoreError | CortexExecutionStateError>;
    readonly markRunning: (input: {
      readonly attemptId: string;
      readonly threadId: string;
      readonly projectRoot: string;
      readonly worktreePath: string;
      readonly at: string;
    }) => Effect.Effect<void, CortexExecutionStoreError | CortexExecutionStateError>;
    readonly beginVerification: (input: {
      readonly attemptId: string;
      readonly at: string;
    }) => Effect.Effect<void, CortexExecutionStoreError | CortexExecutionStateError>;
    readonly finishVerification: (input: {
      readonly attemptId: string;
      readonly at: string;
      /** The turn's final assistant text, read by the server, for the self-check parser. */
      readonly selfCheckOutput?: string;
    }) => Effect.Effect<void, CortexExecutionStoreError | CortexExecutionStateError>;
    readonly recoverInterrupted: (at: string) => Effect.Effect<number, CortexExecutionStoreError>;
    readonly interrupt: (input: {
      readonly attemptId: string;
      readonly at: string;
      readonly reason: CortexExecutionEndReason;
    }) => Effect.Effect<void, CortexExecutionStoreError | CortexExecutionStateError>;
    readonly get: (
      attemptId: string,
    ) => Effect.Effect<CortexExecutionAttempt | null, CortexExecutionStoreError>;
    readonly listByProject: (
      projectId: string,
    ) => Effect.Effect<ReadonlyArray<CortexExecutionAttempt>, CortexExecutionStoreError>;
  }
>()("t3/workspace/CortexExecutionStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
  const error = (operation: string) => (cause: unknown) =>
    new CortexExecutionStoreError({ operation, cause });

  const get = Effect.fn("CortexExecutionStore.get")(
    function* (attemptId: string) {
      const rows =
        yield* sql`SELECT * FROM cortex_execution_attempts WHERE attempt_id = ${attemptId}`;
      if (rows.length === 0) return null;
      const row = yield* decodeRow(rows[0]);
      return { ...row, task: yield* decodeTask(row.task_json) };
    },
    Effect.mapError(error("read")),
  );

  const listByProject: CortexExecutionStore["Service"]["listByProject"] = Effect.fn(
    "CortexExecutionStore.listByProject",
  )(
    function* (projectId) {
      const rows = yield* sql`SELECT * FROM cortex_execution_attempts
        WHERE project_id = ${projectId}
        ORDER BY created_at, attempt_id`;
      return yield* Effect.forEach(rows, (row) =>
        Effect.gen(function* () {
          const decoded = yield* decodeRow(row);
          return { ...decoded, task: yield* decodeTask(decoded.task_json) };
        }),
      );
    },
    Effect.mapError(error("list")),
  );

  /** The partial unique index is the race-free guard; this read explains its rejection. */
  const hasActiveAttempt = Effect.fn("CortexExecutionStore.hasActiveAttempt")(
    function* (projectId: string, taskKey: string) {
      const rows = yield* sql`SELECT attempt_id FROM cortex_execution_attempts
        WHERE project_id = ${projectId} AND task_key = ${taskKey}
          AND status IN ('awaiting_approval', 'approved', 'running', 'verifying')`;
      return rows.length > 0;
    },
    Effect.mapError(error("read")),
  );

  const create: CortexExecutionStore["Service"]["create"] = Effect.fn(
    "CortexExecutionStore.create",
  )(function* (input) {
    const encodedTask = yield* encodeTask(input.task).pipe(Effect.mapError(error("create")));
    yield* sql`INSERT INTO cortex_execution_attempts
      (attempt_id, project_id, task_key, task_json, status, created_at, updated_at)
      VALUES (${input.attemptId}, ${input.projectId}, ${input.task.key}, ${encodedTask},
        'awaiting_approval', ${input.at}, ${input.at})`.pipe(
      Effect.mapError(error("create")),
      Effect.catchTags({
        CortexExecutionStoreError: (cause) =>
          hasActiveAttempt(input.projectId, input.task.key).pipe(
            Effect.flatMap(
              (
                active,
              ): Effect.Effect<never, CortexExecutionStoreError | CortexExecutionStateError> =>
                active
                  ? Effect.fail(new CortexExecutionStateError({ operation: "create" }))
                  : Effect.fail(cause),
            ),
          ),
      }),
    );
  });

  const decide: CortexExecutionStore["Service"]["decide"] = Effect.fn(
    "CortexExecutionStore.decide",
  )(function* (input) {
    if (!input.actor.trim())
      return yield* new CortexExecutionStateError({ operation: "record approval" });
    const attempt = yield* get(input.attemptId);
    if (!attempt || attempt.status !== "awaiting_approval") {
      return yield* new CortexExecutionStateError({ operation: "record approval" });
    }
    const status = input.approved ? "approved" : "rejected";
    // An approval is bound to this exact row revision, so a decision cannot land on a task that
    // recovery or a concurrent client changed first.
    const rows = yield* sql`UPDATE cortex_execution_attempts
        SET status = ${status}, approval_by = ${input.actor}, approval_at = ${input.at}, updated_at = ${input.at}
        WHERE attempt_id = ${input.attemptId} AND status = 'awaiting_approval'
          AND task_json = ${attempt.task_json} AND updated_at = ${attempt.updated_at}
          AND thread_id IS NULL AND worktree_path IS NULL AND baseline_json IS NULL
          AND verification_baseline_json IS NULL AND verification_json IS NULL
        RETURNING attempt_id`.pipe(Effect.mapError(error("record approval")));
    if (rows.length !== 1)
      return yield* new CortexExecutionStateError({ operation: "record approval" });
  });

  const markRunning: CortexExecutionStore["Service"]["markRunning"] = Effect.fn(
    "CortexExecutionStore.markRunning",
  )(function* (input) {
    if (!input.threadId.trim() || !input.worktreePath.trim()) {
      return yield* new CortexExecutionStateError({ operation: "start" });
    }
    const attempt = yield* get(input.attemptId);
    if (!attempt || attempt.status !== "approved" || attempt.approval_by === null) {
      return yield* new CortexExecutionStateError({
        operation: "start without a current approval",
      });
    }
    const baseline = yield* verifier.capture({
      projectRoot: input.projectRoot,
      worktreeRoot: input.worktreePath,
    });
    if (baseline === null)
      return yield* new CortexExecutionStateError({
        operation: "start without an isolated clean worktree",
      });
    const encodedBaseline = yield* encodeBaseline(baseline).pipe(Effect.mapError(error("start")));
    const rows = yield* sql`UPDATE cortex_execution_attempts
        SET status = 'running', thread_id = ${input.threadId}, worktree_path = ${baseline.worktreeRoot},
          worktree_git_directory = ${baseline.worktreeGitDirectory},
          baseline_json = ${encodedBaseline}, updated_at = ${input.at}
        WHERE attempt_id = ${input.attemptId} AND status = 'approved'
          AND project_id = ${attempt.project_id} AND task_key = ${attempt.task_key}
          AND task_json = ${attempt.task_json} AND approval_by IS ${attempt.approval_by}
          AND approval_at IS ${attempt.approval_at} AND updated_at = ${attempt.updated_at}
          AND thread_id IS NULL AND worktree_path IS NULL AND worktree_git_directory IS NULL
          AND baseline_json IS NULL AND verification_baseline_json IS NULL
          AND verification_json IS NULL
        RETURNING attempt_id`.pipe(Effect.mapError(error("start")));
    if (rows.length !== 1) return yield* new CortexExecutionStateError({ operation: "start" });
  });

  const beginVerification: CortexExecutionStore["Service"]["beginVerification"] = Effect.fn(
    "CortexExecutionStore.beginVerification",
  )(function* (input) {
    const attempt = yield* get(input.attemptId);
    if (!attempt || attempt.status !== "running" || attempt.baseline_json === null) {
      return yield* new CortexExecutionStateError({ operation: "begin verification" });
    }
    const baseline = yield* decodeBaseline(attempt.baseline_json).pipe(
      Effect.mapError(error("begin verification")),
    );
    const snapshot = yield* verifier.observe(baseline);
    if (snapshot === null)
      return yield* new CortexExecutionStateError({
        operation: "begin verification without a server-observed worktree",
      });
    const encoded = yield* encodeSnapshot(snapshot).pipe(
      Effect.mapError(error("begin verification")),
    );
    const rows = yield* sql`UPDATE cortex_execution_attempts
        SET status = 'verifying', verification_baseline_json = ${encoded}, updated_at = ${input.at}
        WHERE attempt_id = ${input.attemptId} AND status = 'running'
          AND task_json = ${attempt.task_json} AND approval_by IS ${attempt.approval_by}
          AND approval_at IS ${attempt.approval_at} AND thread_id IS ${attempt.thread_id}
          AND worktree_path IS ${attempt.worktree_path}
          AND worktree_git_directory IS ${attempt.worktree_git_directory}
          AND baseline_json IS ${attempt.baseline_json}
          AND verification_baseline_json IS NULL AND verification_json IS NULL
          AND updated_at = ${attempt.updated_at}
        RETURNING attempt_id`.pipe(Effect.mapError(error("begin verification")));
    if (rows.length !== 1)
      return yield* new CortexExecutionStateError({ operation: "begin verification" });
  });

  /**
   * Completion is decided only from evidence this server collected: the caller supplies an
   * attempt id and a timestamp, nothing else. The verdict is recomputed here rather than trusted
   * from a stored or passed-in result.
   */
  const finishVerification: CortexExecutionStore["Service"]["finishVerification"] = Effect.fn(
    "CortexExecutionStore.finishVerification",
  )(function* (input) {
    const attempt = yield* get(input.attemptId);
    if (
      !attempt ||
      attempt.status !== "verifying" ||
      attempt.baseline_json === null ||
      attempt.verification_baseline_json === null
    ) {
      return yield* new CortexExecutionStateError({ operation: "finish verification" });
    }
    const baseline = yield* decodeBaseline(attempt.baseline_json).pipe(
      Effect.mapError(error("finish verification")),
    );
    const startedFrom = yield* decodeSnapshot(attempt.verification_baseline_json).pipe(
      Effect.mapError(error("finish verification")),
    );
    const { evidence, snapshot, commandFailures } = yield* verifier.inspect({
      baseline,
      task: attempt.task,
      ...(input.selfCheckOutput === undefined ? {} : { selfCheckOutput: input.selfCheckOutput }),
    });
    // The worktree must still hold exactly what was observed when verification started. A worker
    // or another process editing files mid-check makes every result from this pass unusable.
    const stable =
      snapshot !== null &&
      snapshot.head === startedFrom.head &&
      snapshot.digest === startedFrom.digest &&
      snapshot.changedPaths.length === startedFrom.changedPaths.length &&
      snapshot.changedPaths.every((path, index) => path === startedFrom.changedPaths[index]);
    const evaluated = evaluateCortexVerification(
      {
        commands: attempt.task.verification,
        requireChanges: attempt.task.requireChanges,
        selfCheck: attempt.task.selfCheck,
        crossReview: attempt.task.crossReview,
        researchCitations: attempt.task.taskType === "research",
      },
      stable ? evidence : { ...evidence, changeTracking: "unavailable" },
      { gitChecksRequired: true, filePolicyConfigured: true },
    );
    const unavailable = stable
      ? evaluated.unavailable
      : [...evaluated.unavailable, "worktree-changed-during-verification"];
    const verdict = {
      failed: evaluated.failed,
      unavailable: [...new Set(unavailable)],
      // An unavailable check no longer decides the outcome, but a worktree that moved under the
      // checks invalidates an otherwise proven pass.
      state: evaluated.state === "passed" && !stable ? "unavailable" : evaluated.state,
      ...(commandFailures.length === 0 ? {} : { commandFailures }),
    } as const;
    const result = yield* encodeVerification({
      evidence: stable ? evidence : { ...evidence, changeTracking: "unavailable" },
      snapshot,
      verdict,
    }).pipe(Effect.mapError(error("finish verification")));
    const status = verdict.state === "passed" ? "verified" : "blocked";
    const rows = yield* sql`UPDATE cortex_execution_attempts
        SET status = ${status}, verification_json = ${result}, updated_at = ${input.at}
        WHERE attempt_id = ${input.attemptId} AND status = 'verifying'
          AND task_json = ${attempt.task_json} AND approval_by IS ${attempt.approval_by}
          AND approval_at IS ${attempt.approval_at} AND thread_id IS ${attempt.thread_id}
          AND worktree_path IS ${attempt.worktree_path}
          AND worktree_git_directory IS ${attempt.worktree_git_directory}
          AND baseline_json IS ${attempt.baseline_json}
          AND verification_baseline_json IS ${attempt.verification_baseline_json}
          AND verification_json IS NULL AND updated_at = ${attempt.updated_at}
        RETURNING attempt_id`.pipe(Effect.mapError(error("finish verification")));
    if (rows.length !== 1)
      return yield* new CortexExecutionStateError({ operation: "finish verification" });
  });

  /**
   * Startup recovery. Any approval issued before the restart is void: the plan, worktree and
   * process epoch it referred to cannot be assumed to still hold.
   */
  const recoverInterrupted: CortexExecutionStore["Service"]["recoverInterrupted"] = Effect.fn(
    "CortexExecutionStore.recoverInterrupted",
  )(
    function* (at) {
      const rows = yield* sql`UPDATE cortex_execution_attempts SET status = 'interrupted',
        end_reason = 'server_restart', updated_at = ${at}
        WHERE status IN ('awaiting_approval', 'approved', 'running', 'verifying') RETURNING attempt_id`;
      return rows.length;
    },
    Effect.mapError(error("recover")),
  );

  const interrupt: CortexExecutionStore["Service"]["interrupt"] = Effect.fn(
    "CortexExecutionStore.interrupt",
  )(function* (input) {
    const rows = yield* sql`UPDATE cortex_execution_attempts SET status = 'interrupted',
        end_reason = ${input.reason}, updated_at = ${input.at}
        WHERE attempt_id = ${input.attemptId} AND status IN ('running', 'verifying')
        RETURNING attempt_id`.pipe(Effect.mapError(error("interrupt")));
    if (rows.length !== 1) return yield* new CortexExecutionStateError({ operation: "interrupt" });
  });

  return CortexExecutionStore.of({
    create,
    decide,
    markRunning,
    beginVerification,
    finishVerification,
    recoverInterrupted,
    interrupt,
    get,
    listByProject,
  });
});

export const layer = Layer.effect(CortexExecutionStore, make);
