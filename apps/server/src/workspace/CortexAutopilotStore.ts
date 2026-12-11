import {
  CortexAutoApproveRisk,
  CortexAutopilotStatus,
  CortexPlanTask,
  ModelSelection,
  ProjectId,
  RuntimeMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const RunRow = Schema.Struct({
  autopilot_id: Schema.String,
  project_id: ProjectId,
  status: CortexAutopilotStatus,
  tasks_json: Schema.String,
  model_selection_json: Schema.String,
  runtime_mode: RuntimeMode,
  auto_approve_risk: Schema.NullOr(CortexAutoApproveRisk),
  created_at: Schema.String,
  updated_at: Schema.String,
  finished_at: Schema.NullOr(Schema.String),
  detail: Schema.NullOr(Schema.String),
});

const tasksJson = Schema.fromJsonString(Schema.Array(CortexPlanTask));
const modelSelectionJson = Schema.fromJsonString(ModelSelection);
const decodeRow = Schema.decodeUnknownEffect(RunRow);
const decodeTasks = Schema.decodeUnknownEffect(tasksJson);
const encodeTasks = Schema.encodeEffect(tasksJson);
const decodeModelSelection = Schema.decodeUnknownEffect(modelSelectionJson);
const encodeModelSelection = Schema.encodeEffect(modelSelectionJson);

export type CortexAutopilotRun = Omit<typeof RunRow.Type, "tasks_json" | "model_selection_json"> & {
  readonly tasks: ReadonlyArray<CortexPlanTask>;
  readonly modelSelection: ModelSelection;
  readonly project_id: ProjectId;
};

export class CortexAutopilotStoreError extends Schema.TaggedError<CortexAutopilotStoreError>()(
  "CortexAutopilotStoreError",
  { operation: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Cortex autopilot state failed during ${this.operation}.`;
  }
}

export class CortexAutopilotStateError extends Schema.TaggedError<CortexAutopilotStateError>()(
  "CortexAutopilotStateError",
  { operation: Schema.String },
) {
  override get message(): string {
    return `Cortex autopilot cannot ${this.operation} in its current state.`;
  }
}

export class CortexAutopilotStore extends Context.Service<
  CortexAutopilotStore,
  {
    readonly create: (input: {
      readonly autopilotId: string;
      readonly projectId: ProjectId;
      readonly tasks: ReadonlyArray<CortexPlanTask>;
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
      readonly autoApproveRisk: CortexAutoApproveRisk | null;
      readonly at: string;
    }) => Effect.Effect<void, CortexAutopilotStoreError | CortexAutopilotStateError>;
    readonly get: (
      autopilotId: string,
    ) => Effect.Effect<CortexAutopilotRun | null, CortexAutopilotStoreError>;
    readonly listByProject: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<CortexAutopilotRun>, CortexAutopilotStoreError>;
    readonly activeForProject: (
      projectId: ProjectId,
    ) => Effect.Effect<CortexAutopilotRun | null, CortexAutopilotStoreError>;
    readonly listRunning: () => Effect.Effect<
      ReadonlyArray<CortexAutopilotRun>,
      CortexAutopilotStoreError
    >;
    readonly setState: (input: {
      readonly autopilotId: string;
      readonly expectedStatus: CortexAutopilotStatus;
      readonly expectedUpdatedAt: string;
      readonly status: CortexAutopilotStatus;
      readonly at: string;
      readonly finishedAt: string | null;
      readonly detail: string | null;
    }) => Effect.Effect<boolean, CortexAutopilotStoreError>;
    readonly recoverInterrupted: (at: string) => Effect.Effect<number, CortexAutopilotStoreError>;
    readonly changes: PubSub.PubSub<void>;
  }
>()("t3/workspace/CortexAutopilotStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const changes = yield* PubSub.unbounded<void>();
  const notify = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  const error = (operation: string) => (cause: unknown) =>
    new CortexAutopilotStoreError({ operation, cause });

  const decode = Effect.fn("CortexAutopilotStore.decode")(function* (value: unknown) {
    const row = yield* decodeRow(value);
    const [tasks, modelSelection] = yield* Effect.all([
      decodeTasks(row.tasks_json),
      decodeModelSelection(row.model_selection_json),
    ]);
    const { tasks_json: _tasksJson, model_selection_json: _modelSelectionJson, ...stored } = row;
    return { ...stored, tasks, modelSelection };
  });

  const get: CortexAutopilotStore["Service"]["get"] = Effect.fn("CortexAutopilotStore.get")(
    function* (autopilotId) {
      const rows =
        yield* sql`SELECT * FROM cortex_autopilot_runs WHERE autopilot_id = ${autopilotId}`;
      return rows.length === 0 ? null : yield* decode(rows[0]);
    },
    Effect.mapError(error("read")),
  );

  const listByProject: CortexAutopilotStore["Service"]["listByProject"] = Effect.fn(
    "CortexAutopilotStore.listByProject",
  )(
    function* (projectId) {
      const rows = yield* sql`SELECT * FROM cortex_autopilot_runs
        WHERE project_id = ${projectId}
        ORDER BY created_at DESC, autopilot_id DESC`;
      return yield* Effect.forEach(rows, decode);
    },
    Effect.mapError(error("list")),
  );

  const activeForProject: CortexAutopilotStore["Service"]["activeForProject"] = Effect.fn(
    "CortexAutopilotStore.activeForProject",
  )(
    function* (projectId) {
      const rows = yield* sql`SELECT * FROM cortex_autopilot_runs
        WHERE project_id = ${projectId}
          AND status IN ('running', 'paused', 'interrupted')
        ORDER BY created_at DESC, autopilot_id DESC
        LIMIT 1`;
      return rows.length === 0 ? null : yield* decode(rows[0]);
    },
    Effect.mapError(error("read active run")),
  );

  const listRunning: CortexAutopilotStore["Service"]["listRunning"] = Effect.fn(
    "CortexAutopilotStore.listRunning",
  )(
    function* () {
      const rows = yield* sql`SELECT * FROM cortex_autopilot_runs
        WHERE status = 'running'
        ORDER BY created_at, autopilot_id`;
      return yield* Effect.forEach(rows, decode);
    },
    Effect.mapError(error("list running runs")),
  );

  const hasActiveRun = (projectId: ProjectId) =>
    sql`SELECT autopilot_id FROM cortex_autopilot_runs
      WHERE project_id = ${projectId}
        AND status IN ('running', 'paused', 'interrupted')`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(error("check active run")),
    );

  const create: CortexAutopilotStore["Service"]["create"] = Effect.fn(
    "CortexAutopilotStore.create",
  )(function* (input): Effect.fn.Return<
    void,
    CortexAutopilotStoreError | CortexAutopilotStateError
  > {
    if (yield* hasActiveRun(input.projectId))
      return yield* new CortexAutopilotStateError({ operation: "start another run" });
    const tasks = yield* encodeTasks(input.tasks).pipe(Effect.mapError(error("encode tasks")));
    const modelSelection = yield* encodeModelSelection(input.modelSelection).pipe(
      Effect.mapError(error("encode model selection")),
    );
    yield* sql`INSERT INTO cortex_autopilot_runs
      (autopilot_id, project_id, status, tasks_json, model_selection_json, runtime_mode, auto_approve_risk,
        created_at, updated_at, finished_at, detail)
      VALUES (${input.autopilotId}, ${input.projectId}, 'running', ${tasks},
        ${modelSelection}, ${input.runtimeMode}, ${input.autoApproveRisk}, ${input.at}, ${input.at}, NULL, NULL)`.pipe(
      Effect.mapError(error("create")),
    );
    yield* notify;
  });

  const setState: CortexAutopilotStore["Service"]["setState"] = Effect.fn(
    "CortexAutopilotStore.setState",
  )(function* (input) {
    const rows = yield* sql`UPDATE cortex_autopilot_runs
      SET status = ${input.status}, updated_at = ${input.at},
        finished_at = ${input.finishedAt}, detail = ${input.detail}
      WHERE autopilot_id = ${input.autopilotId}
        AND status = ${input.expectedStatus}
        AND updated_at = ${input.expectedUpdatedAt}
      RETURNING autopilot_id`.pipe(Effect.mapError(error("update")));
    if (rows.length === 1) yield* notify;
    return rows.length === 1;
  });

  const recoverInterrupted: CortexAutopilotStore["Service"]["recoverInterrupted"] = Effect.fn(
    "CortexAutopilotStore.recoverInterrupted",
  )(function* (at) {
    const rows = yield* sql`UPDATE cortex_autopilot_runs
      SET status = 'interrupted', updated_at = ${at},
        detail = 'Server restarted; resume to continue.'
      WHERE status = 'running'
      RETURNING autopilot_id`.pipe(Effect.mapError(error("recover")));
    if (rows.length > 0) yield* notify;
    return rows.length;
  });

  return CortexAutopilotStore.of({
    create,
    get,
    listByProject,
    activeForProject,
    listRunning,
    setState,
    recoverInterrupted,
    changes,
  });
});

export const layer = Layer.effect(CortexAutopilotStore, make);
