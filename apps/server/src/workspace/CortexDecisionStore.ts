import {
  CortexDecision,
  CortexDecisionKind,
  CortexDecisionPolicy,
  CortexDecisionRisk,
  CortexDecisionStatus,
  CortexExecutionVerification,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

const DecisionRow = Schema.Struct({
  decision_id: Schema.String,
  project_id: Schema.String,
  attempt_id: Schema.NullOr(Schema.String),
  kind: CortexDecisionKind,
  risk: CortexDecisionRisk,
  risk_reasons_json: Schema.String,
  title: Schema.String,
  detail: Schema.String,
  command: Schema.String,
  stays_local: Schema.NullOr(Schema.String),
  push_remote: Schema.NullOr(Schema.String),
  push_destination: Schema.NullOr(Schema.String),
  diff: Schema.NullOr(Schema.String),
  verification_json: Schema.NullOr(Schema.String),
  status: CortexDecisionStatus,
  created_at: Schema.String,
  resolved_at: Schema.NullOr(Schema.String),
  resolution_note: Schema.NullOr(Schema.String),
});
type DecisionRow = typeof DecisionRow.Type;

const PolicyRow = Schema.Struct({
  project_id: Schema.String,
  auto_approve_risk: CortexDecisionPolicy.fields.autoApproveRisk,
  command_allowlist_json: Schema.String,
  updated_at: Schema.String,
});

const decodeRow = Schema.decodeUnknownEffect(DecisionRow);
const decodePolicyRow = Schema.decodeUnknownEffect(PolicyRow);
const decodeVerification = Schema.decodeUnknownSync(CortexExecutionVerification);
const StringArrayJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeStringArray = Schema.encodeSync(StringArrayJson);
const decodeStringArray = Schema.decodeUnknownSync(StringArrayJson);

export class CortexDecisionStoreError extends Schema.TaggedError<CortexDecisionStoreError>()(
  "CortexDecisionStoreError",
  { operation: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Cortex decision state failed during ${this.operation}.`;
  }
}

export class CortexDecisionStateError extends Schema.TaggedError<CortexDecisionStateError>()(
  "CortexDecisionStateError",
  { operation: Schema.String },
) {
  override get message(): string {
    return `Cortex decision cannot ${this.operation} in its current state.`;
  }
}

export interface CortexDecisionCreateInput {
  readonly projectId: string;
  readonly attemptId?: string | null;
  readonly kind: CortexDecisionKind;
  readonly risk: CortexDecisionRisk;
  readonly riskReasons: ReadonlyArray<string>;
  readonly title: string;
  readonly detail: string;
  readonly command: string;
  readonly staysLocal?: string | null;
  readonly pushRemote?: string | null;
  readonly pushDestination?: string | null;
  readonly diff?: string | null;
  readonly verificationJson?: string | null;
  readonly status?: "pending" | "approved";
  readonly resolutionNote?: string | null;
  readonly at: string;
}

const DEFAULT_POLICY: CortexDecisionPolicy = {
  autoApproveRisk: "none",
  commandAllowlist: [],
};

function parseStringArray(json: string): ReadonlyArray<string> {
  try {
    return decodeStringArray(json);
  } catch {
    return [];
  }
}

function toDecision(row: DecisionRow): CortexDecision {
  return {
    decisionId: row.decision_id,
    projectId: row.project_id as CortexDecision["projectId"],
    attemptId: row.attempt_id,
    kind: row.kind,
    risk: row.risk,
    riskReasons: parseStringArray(row.risk_reasons_json),
    title: row.title,
    detail: row.detail,
    command: row.command,
    staysLocal: row.stays_local,
    pushRemote: row.push_remote,
    pushDestination: row.push_destination,
    ...(row.diff === null ? {} : { diff: row.diff }),
    ...(row.verification_json === null
      ? {}
      : (() => {
          try {
            return {
              verification: decodeVerification(JSON.parse(row.verification_json) as unknown),
            };
          } catch {
            return {};
          }
        })()),
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolutionNote: row.resolution_note,
  };
}

export class CortexDecisionStore extends Context.Service<
  CortexDecisionStore,
  {
    readonly create: (
      input: CortexDecisionCreateInput,
    ) => Effect.Effect<CortexDecision, CortexDecisionStoreError | CortexDecisionStateError>;
    readonly get: (
      decisionId: string,
    ) => Effect.Effect<CortexDecision | null, CortexDecisionStoreError>;
    readonly listByProject: (
      projectId: string,
    ) => Effect.Effect<ReadonlyArray<CortexDecision>, CortexDecisionStoreError>;
    readonly listAll: () => Effect.Effect<ReadonlyArray<CortexDecision>, CortexDecisionStoreError>;
    /** Runs both stores against one SQLite transaction. */
    readonly withTransaction: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E | SqlError>;
    readonly findPendingForAttempt: (
      attemptId: string,
    ) => Effect.Effect<CortexDecision | null, CortexDecisionStoreError>;
    readonly findPendingLanding: (
      attemptId: string,
    ) => Effect.Effect<CortexDecision | null, CortexDecisionStoreError>;
    readonly findLatestLanding: (
      attemptId: string,
    ) => Effect.Effect<CortexDecision | null, CortexDecisionStoreError>;
    readonly findPendingPush: (
      projectId: string,
    ) => Effect.Effect<CortexDecision | null, CortexDecisionStoreError>;
    readonly refreshPendingPush: (input: {
      readonly decisionId: string;
      readonly risk: CortexDecisionRisk;
      readonly riskReasons: ReadonlyArray<string>;
      readonly detail: string;
      readonly command: string;
      readonly pushRemote: string;
      readonly pushDestination: string;
    }) => Effect.Effect<CortexDecision, CortexDecisionStoreError | CortexDecisionStateError>;
    readonly resolve: (input: {
      readonly decisionId: string;
      readonly status: "approved" | "denied" | "deferred";
      readonly note: string | null;
      readonly at: string;
      readonly notify?: boolean;
    }) => Effect.Effect<CortexDecision, CortexDecisionStoreError | CortexDecisionStateError>;
    readonly reconcileStatus: (input: {
      readonly decisionId: string;
      readonly status: CortexDecisionStatus;
      readonly note: string;
      readonly at: string;
    }) => Effect.Effect<CortexDecision, CortexDecisionStoreError | CortexDecisionStateError>;
    readonly markPushOutcome: (input: {
      readonly decisionId: string;
      readonly status: "executed" | "failed";
      readonly note: string;
      readonly at: string;
    }) => Effect.Effect<CortexDecision, CortexDecisionStoreError | CortexDecisionStateError>;
    readonly editCommand: (input: {
      readonly decisionId: string;
      readonly command: string;
      readonly risk: CortexDecisionRisk;
      readonly riskReasons: ReadonlyArray<string>;
      readonly pushRemote?: string | null;
      readonly pushDestination?: string | null;
      readonly notify?: boolean;
    }) => Effect.Effect<CortexDecision, CortexDecisionStoreError | CortexDecisionStateError>;
    readonly getPolicy: (
      projectId: string,
    ) => Effect.Effect<CortexDecisionPolicy, CortexDecisionStoreError>;
    readonly setPolicy: (input: {
      readonly projectId: string;
      readonly policy: CortexDecisionPolicy;
      readonly at: string;
    }) => Effect.Effect<CortexDecisionPolicy, CortexDecisionStoreError>;
    readonly changes: PubSub.PubSub<void>;
  }
>()("t3/workspace/CortexDecisionStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const changes = yield* PubSub.unbounded<void>();
  const notify = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  const error = (operation: string) => (cause: unknown) =>
    new CortexDecisionStoreError({ operation, cause });

  const read = Effect.fn("CortexDecisionStore.read")(function* (decisionId: string) {
    const rows = yield* sql`SELECT * FROM cortex_decisions WHERE decision_id = ${decisionId}`;
    if (rows.length === 0) return null;
    return toDecision(yield* decodeRow(rows[0]));
  });

  const get: CortexDecisionStore["Service"]["get"] = (decisionId) =>
    read(decisionId).pipe(Effect.mapError(error("read")));

  const listByProject: CortexDecisionStore["Service"]["listByProject"] = Effect.fn(
    "CortexDecisionStore.listByProject",
  )(
    function* (projectId) {
      const rows = yield* sql`SELECT * FROM cortex_decisions
        WHERE project_id = ${projectId}
        ORDER BY created_at DESC, decision_id DESC`;
      return yield* Effect.forEach(rows, (row) => decodeRow(row).pipe(Effect.map(toDecision)));
    },
    Effect.mapError(error("list")),
  );

  const withTransaction: CortexDecisionStore["Service"]["withTransaction"] = (effect) =>
    sql.withTransaction(effect);

  const listAll: CortexDecisionStore["Service"]["listAll"] = Effect.fn(
    "CortexDecisionStore.listAll",
  )(
    function* () {
      const rows = yield* sql`SELECT * FROM cortex_decisions
        ORDER BY created_at, decision_id`;
      return yield* Effect.forEach(rows, (row) => decodeRow(row).pipe(Effect.map(toDecision)));
    },
    Effect.mapError(error("list")),
  );

  const findPendingForAttempt: CortexDecisionStore["Service"]["findPendingForAttempt"] = Effect.fn(
    "CortexDecisionStore.findPendingForAttempt",
  )(
    function* (attemptId) {
      const rows = yield* sql`SELECT * FROM cortex_decisions
        WHERE attempt_id = ${attemptId} AND kind = 'attempt_run' AND status = 'pending'
        ORDER BY created_at DESC, decision_id DESC LIMIT 1`;
      if (rows.length === 0) return null;
      return toDecision(yield* decodeRow(rows[0]));
    },
    Effect.mapError(error("read")),
  );

  const findPendingLanding: CortexDecisionStore["Service"]["findPendingLanding"] = Effect.fn(
    "CortexDecisionStore.findPendingLanding",
  )(
    function* (attemptId) {
      const rows = yield* sql`SELECT * FROM cortex_decisions
        WHERE attempt_id = ${attemptId} AND kind = 'landing' AND status = 'pending'
        LIMIT 1`;
      if (rows.length === 0) return null;
      return toDecision(yield* decodeRow(rows[0]));
    },
    Effect.mapError(error("read")),
  );

  const findLatestLanding: CortexDecisionStore["Service"]["findLatestLanding"] = Effect.fn(
    "CortexDecisionStore.findLatestLanding",
  )(
    function* (attemptId) {
      const rows = yield* sql`SELECT * FROM cortex_decisions
        WHERE attempt_id = ${attemptId} AND kind = 'landing'
        ORDER BY created_at DESC, CAST(SUBSTR(decision_id, 3) AS INTEGER) DESC LIMIT 1`;
      if (rows.length === 0) return null;
      return toDecision(yield* decodeRow(rows[0]));
    },
    Effect.mapError(error("read")),
  );

  const findPendingPush: CortexDecisionStore["Service"]["findPendingPush"] = Effect.fn(
    "CortexDecisionStore.findPendingPush",
  )(
    function* (projectId) {
      const rows = yield* sql`SELECT * FROM cortex_decisions
        WHERE project_id = ${projectId} AND kind = 'git_push' AND status = 'pending'
        LIMIT 1`;
      if (rows.length === 0) return null;
      return toDecision(yield* decodeRow(rows[0]));
    },
    Effect.mapError(error("read")),
  );

  const create: CortexDecisionStore["Service"]["create"] = Effect.fn("CortexDecisionStore.create")(
    function* (input) {
      const status = input.status ?? "pending";
      const decisionId = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [sequence] = yield* sql<{ readonly seq: number }>`
            INSERT INTO cortex_decision_sequence DEFAULT VALUES RETURNING seq
          `;
            if (sequence === undefined) {
              return yield* new CortexDecisionStoreError({ operation: "allocate id" });
            }
            const id = `D-${String(sequence.seq).padStart(2, "0")}`;
            yield* sql`INSERT INTO cortex_decisions
            (decision_id, project_id, attempt_id, kind, risk, risk_reasons_json, title, detail,
             command, stays_local, push_remote, push_destination, diff, verification_json, status,
             created_at, resolved_at, resolution_note)
            VALUES (${id}, ${input.projectId}, ${input.attemptId ?? null}, ${input.kind},
              ${input.risk}, ${encodeStringArray([...input.riskReasons])}, ${input.title}, ${input.detail},
              ${input.command}, ${input.staysLocal ?? null}, ${input.pushRemote ?? null},
              ${input.pushDestination ?? null}, ${input.diff ?? null}, ${input.verificationJson ?? null},
              ${status}, ${input.at}, ${status === "approved" ? input.at : null},
              ${status === "approved" ? (input.resolutionNote ?? "Auto-approved by the configured policy.") : null})`;
            return id;
          }),
        )
        .pipe(Effect.mapError(error("create")));
      yield* notify;
      const decision = yield* get(decisionId);
      if (decision === null) {
        return yield* new CortexDecisionStateError({ operation: "create" });
      }
      return decision;
    },
  );

  const refreshPendingPush: CortexDecisionStore["Service"]["refreshPendingPush"] = Effect.fn(
    "CortexDecisionStore.refreshPendingPush",
  )(function* (input) {
    const rows = yield* sql`UPDATE cortex_decisions
      SET risk = ${input.risk}, risk_reasons_json = ${encodeStringArray([...input.riskReasons])},
        detail = ${input.detail}, command = ${input.command},
        push_remote = ${input.pushRemote}, push_destination = ${input.pushDestination}
      WHERE decision_id = ${input.decisionId} AND kind = 'git_push' AND status = 'pending'
      RETURNING decision_id`.pipe(Effect.mapError(error("refresh push")));
    if (rows.length !== 1) {
      return yield* new CortexDecisionStateError({ operation: "refresh push" });
    }
    yield* notify;
    const decision = yield* get(input.decisionId);
    if (decision === null) {
      return yield* new CortexDecisionStateError({ operation: "refresh push" });
    }
    return decision;
  });

  const resolve: CortexDecisionStore["Service"]["resolve"] = Effect.fn(
    "CortexDecisionStore.resolve",
  )(function* (input) {
    const rows = yield* sql`UPDATE cortex_decisions
      SET status = ${input.status}, resolved_at = ${input.at}, resolution_note = ${input.note}
      WHERE decision_id = ${input.decisionId} AND status = 'pending'
      RETURNING decision_id`.pipe(Effect.mapError(error("resolve")));
    if (rows.length !== 1) {
      return yield* new CortexDecisionStateError({ operation: "resolve" });
    }
    if (input.notify !== false) yield* notify;
    const decision = yield* get(input.decisionId);
    if (decision === null) {
      return yield* new CortexDecisionStateError({ operation: "resolve" });
    }
    return decision;
  });

  const reconcileStatus: CortexDecisionStore["Service"]["reconcileStatus"] = Effect.fn(
    "CortexDecisionStore.reconcileStatus",
  )(function* (input) {
    const current = yield* get(input.decisionId);
    if (current === null) {
      return yield* new CortexDecisionStateError({ operation: "reconcile" });
    }
    if (current.status === input.status) return current;
    const rows = yield* sql`UPDATE cortex_decisions
      SET status = ${input.status}, resolved_at = ${input.at}, resolution_note = ${input.note}
      WHERE decision_id = ${input.decisionId}
      RETURNING decision_id`.pipe(Effect.mapError(error("reconcile")));
    if (rows.length !== 1) {
      return yield* new CortexDecisionStateError({ operation: "reconcile" });
    }
    yield* notify;
    const decision = yield* get(input.decisionId);
    if (decision === null) {
      return yield* new CortexDecisionStateError({ operation: "reconcile" });
    }
    return decision;
  });

  const markPushOutcome: CortexDecisionStore["Service"]["markPushOutcome"] = Effect.fn(
    "CortexDecisionStore.markPushOutcome",
  )(function* (input) {
    const rows = yield* sql`UPDATE cortex_decisions
      SET status = ${input.status}, resolution_note = ${input.note}
      WHERE decision_id = ${input.decisionId} AND kind = 'git_push' AND status = 'approved'
      RETURNING decision_id`.pipe(Effect.mapError(error("record push outcome")));
    if (rows.length !== 1) {
      return yield* new CortexDecisionStateError({ operation: "record push outcome" });
    }
    yield* notify;
    const decision = yield* get(input.decisionId);
    if (decision === null) {
      return yield* new CortexDecisionStateError({ operation: "record push outcome" });
    }
    return decision;
  });

  const editCommand: CortexDecisionStore["Service"]["editCommand"] = Effect.fn(
    "CortexDecisionStore.editCommand",
  )(function* (input) {
    const rows = yield* sql`UPDATE cortex_decisions
      SET command = ${input.command}, risk = ${input.risk},
        risk_reasons_json = ${encodeStringArray([...input.riskReasons])},
        push_remote = ${input.pushRemote ?? null},
        push_destination = ${input.pushDestination ?? null}
      WHERE decision_id = ${input.decisionId} AND status = 'pending'
      RETURNING decision_id`.pipe(Effect.mapError(error("edit command")));
    if (rows.length !== 1) {
      return yield* new CortexDecisionStateError({ operation: "edit command" });
    }
    if (input.notify !== false) yield* notify;
    const decision = yield* get(input.decisionId);
    if (decision === null) {
      return yield* new CortexDecisionStateError({ operation: "edit command" });
    }
    return decision;
  });

  const getPolicy: CortexDecisionStore["Service"]["getPolicy"] = Effect.fn(
    "CortexDecisionStore.getPolicy",
  )(
    function* (projectId) {
      const rows = yield* sql`SELECT * FROM cortex_decision_policies
        WHERE project_id = ${projectId}`;
      if (rows.length === 0) return DEFAULT_POLICY;
      const row = yield* decodePolicyRow(rows[0]);
      return {
        autoApproveRisk: row.auto_approve_risk,
        commandAllowlist: parseStringArray(row.command_allowlist_json),
      };
    },
    Effect.mapError(error("read policy")),
  );

  const setPolicy: CortexDecisionStore["Service"]["setPolicy"] = Effect.fn(
    "CortexDecisionStore.setPolicy",
  )(
    function* (input) {
      yield* sql`INSERT INTO cortex_decision_policies
        (project_id, auto_approve_risk, command_allowlist_json, updated_at)
        VALUES (${input.projectId}, ${input.policy.autoApproveRisk},
          ${encodeStringArray([...input.policy.commandAllowlist])}, ${input.at})
        ON CONFLICT(project_id) DO UPDATE SET
          auto_approve_risk = excluded.auto_approve_risk,
          command_allowlist_json = excluded.command_allowlist_json,
          updated_at = excluded.updated_at`;
      yield* notify;
      return input.policy;
    },
    Effect.mapError(error("write policy")),
  );

  return CortexDecisionStore.of({
    create,
    get,
    listByProject,
    listAll,
    withTransaction,
    findPendingForAttempt,
    findPendingLanding,
    findLatestLanding,
    findPendingPush,
    refreshPendingPush,
    resolve,
    reconcileStatus,
    markPushOutcome,
    editCommand,
    getPolicy,
    setPolicy,
    changes,
  });
});

export const layer = Layer.effect(CortexDecisionStore, make);
