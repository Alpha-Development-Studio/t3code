import {
  CortexExecutionEndReason,
  CortexExecutionStatus,
  CortexExecutionTaskSnapshot,
  ProjectId,
  ThreadId,
  type CortexExecutionTaskSnapshot as CortexExecutionTaskSnapshotType,
  type CortexCrossReview as CortexCrossReviewType,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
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
  landing_json: Schema.NullOr(Schema.String),
  landing_failure_json: Schema.NullOr(Schema.String),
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
  readonly task: CortexExecutionTaskSnapshotType;
};

const decodeRow = Schema.decodeUnknownEffect(AttemptRow);
const taskJson = Schema.fromJsonString(CortexExecutionTaskSnapshot);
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
      readonly task: CortexExecutionTaskSnapshotType;
      readonly at: string;
    }) => Effect.Effect<void, CortexExecutionStoreError | CortexExecutionStateError>;
    readonly decide: (input: {
      readonly attemptId: string;
      readonly actor: string;
      readonly approved: boolean;
      readonly at: string;
      readonly notify?: boolean;
    }) => Effect.Effect<void, CortexExecutionStoreError | CortexExecutionStateError>;
    /** Edits the plan snapshot only while the attempt is still awaiting a decision. */
    readonly updateAwaitingTask: (input: {
      readonly attemptId: string;
      readonly task: CortexExecutionTaskSnapshotType;
      readonly at: string;
      readonly notify?: boolean;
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
      readonly crossReview?: (input: {
        readonly projectId: ProjectId;
        readonly attemptId: string;
        readonly workerThreadId: ThreadId;
        readonly worktreePath: string;
        readonly task: CortexExecutionTaskSnapshotType;
        readonly diff: string;
        readonly diffFingerprint: string;
        readonly selfCheckOutput?: string;
      }) => Effect.Effect<CortexCrossReviewType>;
    }) => Effect.Effect<void, CortexExecutionStoreError | CortexExecutionStateError>;
    /** Records a completed success transition without changing the verified verdict. */
    readonly markLanded: (input: {
      readonly attemptId: string;
      readonly landingJson: string;
      readonly at: string;
    }) => Effect.Effect<void, CortexExecutionStoreError | CortexExecutionStateError>;
    /** Records why automatic landing stopped; a later retry replaces it. */
    readonly markLandingFailed: (input: {
      readonly attemptId: string;
      readonly failureJson: string;
      readonly at: string;
    }) => Effect.Effect<void, CortexExecutionStoreError | CortexExecutionStateError>;
    readonly markLandingUndone: (input: {
      readonly attemptId: string;
      readonly landingJson: string;
      readonly expectedLandingJson: string;
      readonly at: string;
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
    /** Signals after every committed attempt change; subscribers re-read the rows they need. */
    readonly changes: PubSub.PubSub<void>;
  }
>()("t3/workspace/CortexExecutionStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
  const error = (operation: string) => (cause: unknown) =>
    new CortexExecutionStoreError({ operation, cause });
  const changes = yield* PubSub.unbounded<void>();
  const notify = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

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
    yield* notify;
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
    if (input.notify !== false) yield* notify;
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
    yield* notify;
  });

  const updateAwaitingTask: CortexExecutionStore["Service"]["updateAwaitingTask"] = Effect.fn(
    "CortexExecutionStore.updateAwaitingTask",
  )(function* (input) {
    const attempt = yield* get(input.attemptId);
    if (!attempt || attempt.status !== "awaiting_approval") {
      return yield* new CortexExecutionStateError({ operation: "edit an awaiting task" });
    }
    const encodedTask = yield* encodeTask(input.task).pipe(Effect.mapError(error("edit task")));
    const rows = yield* sql`UPDATE cortex_execution_attempts
        SET task_json = ${encodedTask}, updated_at = ${input.at}
        WHERE attempt_id = ${input.attemptId} AND status = 'awaiting_approval'
          AND task_json = ${attempt.task_json} AND updated_at = ${attempt.updated_at}
        RETURNING attempt_id`.pipe(Effect.mapError(error("edit task")));
    if (rows.length !== 1) {
      return yield* new CortexExecutionStateError({ operation: "edit an awaiting task" });
    }
    if (input.notify !== false) yield* notify;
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
    yield* notify;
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
    const inspection = yield* verifier.inspect({
      baseline,
      task: attempt.task,
      ...(input.selfCheckOutput === undefined ? {} : { selfCheckOutput: input.selfCheckOutput }),
    });
    let crossReview: CortexCrossReviewType | undefined;
    if (attempt.task.crossReview) {
      const unavailable = (
        failureReason: CortexCrossReviewType["failureReason"],
        summary: string,
      ): CortexCrossReviewType => ({
        status: "unavailable",
        summary,
        findings: [],
        ...(inspection.reviewDiffFingerprint === null ||
        inspection.reviewDiffFingerprint === undefined
          ? {}
          : { diffFingerprint: inspection.reviewDiffFingerprint }),
        ...(failureReason === undefined ? {} : { failureReason }),
        reviewedAt: input.at,
      });
      if (
        inspection.evidence.secrets !== "passed" ||
        inspection.reviewDiff === null ||
        inspection.reviewDiff === undefined ||
        inspection.reviewDiffFingerprint === null ||
        inspection.reviewDiffFingerprint === undefined ||
        attempt.thread_id === null ||
        attempt.worktree_path === null
      ) {
        const failureReason =
          inspection.reviewDiffFailure ??
          (inspection.evidence.secrets === "passed" ? "diff-unavailable" : "precheck-failed");
        crossReview = unavailable(
          failureReason,
          "Cross-review could not run because its verification preconditions were unavailable.",
        );
      } else if (input.crossReview === undefined) {
        crossReview = unavailable(
          "provider-unavailable",
          "No independent reviewer was available for this attempt.",
        );
      } else {
        crossReview = yield* input
          .crossReview({
            projectId: ProjectId.make(attempt.project_id),
            attemptId: attempt.attempt_id,
            workerThreadId: ThreadId.make(attempt.thread_id),
            worktreePath: attempt.worktree_path,
            task: attempt.task,
            diff: inspection.reviewDiff,
            diffFingerprint: inspection.reviewDiffFingerprint,
            ...(input.selfCheckOutput === undefined
              ? {}
              : { selfCheckOutput: input.selfCheckOutput }),
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                yield* Effect.logWarning("Cortex cross-review callback failed.", {
                  attemptId: input.attemptId,
                  cause,
                });
                return unavailable(
                  "reviewer-failed",
                  "The independent review could not be completed.",
                );
              }),
            ),
          );
      }
    }
    const evidence = {
      ...inspection.evidence,
      ...(crossReview === undefined ? {} : { crossReview: crossReview.status }),
    };
    const { snapshot, commandFailures } = inspection;
    // The worktree must still hold exactly what was observed when verification started. A worker
    // or another process editing files mid-check makes every result from this pass unusable.
    const stable =
      CortexWorktreeVerification.sameSnapshot(snapshot, startedFrom) &&
      CortexWorktreeVerification.sameSnapshot(yield* verifier.observe(baseline), startedFrom);
    const evaluated = evaluateCortexVerification(
      {
        commands: attempt.task.verification,
        requireChanges: attempt.task.requireChanges,
        selfCheck: attempt.task.selfCheck,
        crossReview: attempt.task.crossReview,
        researchCitations: attempt.task.taskType === "research",
      },
      stable ? evidence : { ...evidence, changeTracking: "unavailable" },
      { gitChecksRequired: true, filePolicyConfigured: evidence.filePolicy !== undefined },
    );
    const unavailable = stable
      ? evaluated.unavailable
      : [...evaluated.unavailable, "worktree-changed-during-verification"];
    const verdict = {
      failed: evaluated.failed,
      unavailable: [...new Set(unavailable)],
      state: evaluated.state,
      ...(commandFailures.length === 0 ? {} : { commandFailures }),
    } as const;
    const result = yield* encodeVerification({
      evidence: stable ? evidence : { ...evidence, changeTracking: "unavailable" },
      snapshot,
      verdict,
      ...(crossReview === undefined ? {} : { crossReview }),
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
    yield* notify;
  });

  /**
   * Startup recovery. Any approval issued before the restart is void: the plan, worktree and
   * process epoch it referred to cannot be assumed to still hold.
   */
  const markLanded: CortexExecutionStore["Service"]["markLanded"] = Effect.fn(
    "CortexExecutionStore.markLanded",
  )(function* (input) {
    const rows = yield* sql`UPDATE cortex_execution_attempts
        SET landing_json = ${input.landingJson}, landing_failure_json = NULL,
          updated_at = ${input.at}
        WHERE attempt_id = ${input.attemptId} AND status = 'verified' AND landing_json IS NULL
        RETURNING attempt_id`.pipe(Effect.mapError(error("land")));
    if (rows.length !== 1)
      return yield* new CortexExecutionStateError({ operation: "record landing" });
    yield* notify;
  });

  const markLandingFailed: CortexExecutionStore["Service"]["markLandingFailed"] = Effect.fn(
    "CortexExecutionStore.markLandingFailed",
  )(function* (input) {
    const rows = yield* sql`UPDATE cortex_execution_attempts
        SET landing_failure_json = ${input.failureJson}, updated_at = ${input.at}
        WHERE attempt_id = ${input.attemptId} AND status = 'verified' AND landing_json IS NULL
        RETURNING attempt_id`.pipe(Effect.mapError(error("record landing failure")));
    if (rows.length !== 1)
      return yield* new CortexExecutionStateError({ operation: "record landing failure" });
    yield* notify;
  });

  const markLandingUndone: CortexExecutionStore["Service"]["markLandingUndone"] = Effect.fn(
    "CortexExecutionStore.markLandingUndone",
  )(function* (input) {
    const rows = yield* sql`UPDATE cortex_execution_attempts
        SET landing_json = ${input.landingJson}, updated_at = ${input.at}
        WHERE attempt_id = ${input.attemptId} AND status = 'verified'
          AND landing_json IS ${input.expectedLandingJson}
        RETURNING attempt_id`.pipe(Effect.mapError(error("undo landing")));
    if (rows.length !== 1)
      return yield* new CortexExecutionStateError({ operation: "undo landing" });
    yield* notify;
  });

  const recoverInterrupted: CortexExecutionStore["Service"]["recoverInterrupted"] = Effect.fn(
    "CortexExecutionStore.recoverInterrupted",
  )(
    function* (at) {
      const rows = yield* sql`UPDATE cortex_execution_attempts SET status = 'interrupted',
        end_reason = 'server_restart', updated_at = ${at}
        WHERE status IN ('awaiting_approval', 'approved', 'running', 'verifying') RETURNING attempt_id`;
      if (rows.length > 0) yield* notify;
      return rows.length;
    },
    Effect.mapError(error("recover")),
  );

  const interrupt: CortexExecutionStore["Service"]["interrupt"] = Effect.fn(
    "CortexExecutionStore.interrupt",
  )(function* (input) {
    const rows = yield* sql`UPDATE cortex_execution_attempts SET status = 'interrupted',
        end_reason = ${input.reason}, updated_at = ${input.at}
        WHERE attempt_id = ${input.attemptId} AND status IN ('approved', 'running', 'verifying')
        RETURNING attempt_id`.pipe(Effect.mapError(error("interrupt")));
    if (rows.length !== 1) return yield* new CortexExecutionStateError({ operation: "interrupt" });
    yield* notify;
  });

  return CortexExecutionStore.of({
    create,
    decide,
    updateAwaitingTask,
    markRunning,
    beginVerification,
    finishVerification,
    markLanded,
    markLandingFailed,
    markLandingUndone,
    recoverInterrupted,
    interrupt,
    get,
    listByProject,
    changes,
  });
});

export const layer = Layer.effect(CortexExecutionStore, make);
