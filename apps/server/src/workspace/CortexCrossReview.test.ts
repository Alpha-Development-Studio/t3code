import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  NodeId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CortexCrossReview from "./CortexCrossReview.ts";

const projectId = ProjectId.make("project:cross-review");
const workerThreadId = ThreadId.make("thread:worker");
const reviewerThreadId = ThreadId.make("thread:reviewer");
const reviewerRunId = RunId.make("run:reviewer");
const workerRun = {
  id: RunId.make("run:worker"),
  threadId: workerThreadId,
  rootNodeId: NodeId.make("node:worker"),
  status: "completed",
  activeAttemptId: RunAttemptId.make("attempt:worker"),
  modelSelection: { instanceId: ProviderInstanceId.make("worker-provider"), model: "worker-model" },
} as OrchestrationV2Run;
const reviewSelection = {
  instanceId: ProviderInstanceId.make("reviewer-provider"),
  model: "review-model",
};
const reviewerRun = {
  id: reviewerRunId,
  threadId: reviewerThreadId,
  status: "completed",
  modelSelection: reviewSelection,
  activeAttemptId: RunAttemptId.make("attempt:reviewer"),
} as OrchestrationV2Run;
const task = {
  key: "P1",
  title: "Fix the parser",
  prompt: "Handle empty input.",
  dependsOn: [],
  verification: ["pnpm test"],
  taskType: "coding",
  impact: 2,
  selfCheck: false,
  requireChanges: false,
  crossReview: true,
} as const;

const provider = (instanceId: string, driver: string, models: ReadonlyArray<string>) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    displayName: driver,
    enabled: true,
    installed: true,
    status: "ready",
    availability: "available",
    auth: { status: "authenticated" },
    models: models.map((slug) => ({ slug, isDefault: true })),
  }) as unknown as ServerProvider;

const makeLayer = (
  providers: ReadonlyArray<ServerProvider>,
  output: string,
  delegations: Array<OrchestrationV2ServerCommand>,
  options: {
    workerModel?: string;
    reviewerModel?: string;
    timedOut?: boolean;
    stopped?: Array<RunId | undefined>;
  } = {},
) => {
  const services = Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (input) => {
        delegations.push(input);
        return Effect.succeed({
          sequence: 3,
          storedEvents: [
            {
              event: {
                type: "subagent.updated",
                threadId: workerThreadId,
                runId: workerRun.id,
                payload: { origin: "app_owned", childThreadId: reviewerThreadId },
              },
            },
            { event: { type: "run.created", threadId: reviewerThreadId, payload: reviewerRun } },
          ],
        } as never);
      },
      isProviderInstanceEnabledForProject: () => Effect.succeed(true),
      waitForThread: () =>
        Effect.succeed({
          timedOut: options.timedOut ?? false,
          run: reviewerRun,
        } as never),
      getThreadRecords: (threadId) => {
        const worker = threadId === workerThreadId;
        const model = worker ? options.workerModel : options.reviewerModel;
        return Effect.succeed({
          providerTurns:
            model === undefined
              ? []
              : [
                  {
                    model,
                    runAttemptId: (worker ? workerRun : reviewerRun).activeAttemptId,
                    ordinal: 1,
                  },
                ],
          messages: [{ role: "assistant", runId: reviewerRunId, text: output }],
        } as never);
      },
      interruptThread: ({ runId }) =>
        Effect.sync(() => {
          options.stopped?.push(runId);
          return {} as never;
        }),
    }),
  );
  return CortexCrossReview.layer.pipe(Layer.provide(services));
};

const review = Effect.gen(function* () {
  const reviewer = yield* CortexCrossReview.CortexCrossReview;
  return yield* reviewer.review({
    projectId,
    attemptId: "attempt:cross-review",
    workerThreadId,
    workerRun,
    worktreePath: "/worktree",
    task,
    diff: "diff --git a/parser.ts b/parser.ts",
    diffFingerprint: "a".repeat(64),
  });
});

it.effect("rejects the same model on another provider as an independent reviewer", () =>
  Effect.gen(function* () {
    const launchedSelections: Array<OrchestrationV2ServerCommand> = [];
    const result = yield* review.pipe(
      Effect.provide(
        makeLayer(
          [
            provider("worker-provider", "driver-a", ["worker-model"]),
            provider("alias-provider", "driver-b", [
              "worker-model",
              "broker/worker-model",
              "actual-worker-model",
              "auto",
              "default",
              "devin/adaptive",
            ]),
            { ...provider("summarizer", "driver-b", ["unique"]), reviewSuitability: "unsupported" },
          ],
          '{"verdict":"approve","summary":"Looks good.","findings":[]}',
          launchedSelections,
          { workerModel: "actual-worker-model" },
        ),
      ),
    );

    assert.equal(result.status, "unavailable");
    assert.equal(result.failureReason, "no-independent-model");
    assert.equal(launchedSelections.length, 0);
  }),
);

it.effect("delegates review to a different driver and records the provider-reported model", () =>
  Effect.gen(function* () {
    const launchedSelections: Array<OrchestrationV2ServerCommand> = [];
    const result = yield* review.pipe(
      Effect.provide(
        makeLayer(
          [
            provider("worker-provider", "driver-a", ["worker-model", "same-driver-alternative"]),
            {
              ...provider("write-only", "driver-0", ["unrestricted"]),
              supportedRuntimeModes: ["full-access"],
            },
            provider("general", "driver-aardvark", ["general-model"]),
            {
              ...provider("reviewer-provider", "driver-b", ["review-model"]),
              reviewSuitability: "specialized",
            },
          ],
          '{"verdict":"approve","summary":"No actionable defects.","findings":[]}',
          launchedSelections,
          { reviewerModel: "review-model-v2" },
        ),
      ),
    );

    assert.equal(result.status, "passed");
    assert.equal(result.reviewer?.providerInstanceId, "reviewer-provider");
    assert.equal(result.reviewer?.model, "review-model-v2");
    assert.equal(result.reviewer?.threadId, reviewerThreadId);
    const [request] = launchedSelections;
    assert.ok(request?.type === "delegated_task.review.request");
    assert.equal(request.parentThreadId, workerThreadId);
    assert.equal(request.parentRunId, workerRun.id);
    assert.equal(request.parentNodeId, workerRun.rootNodeId);
    assert.include(request.task, "Act as the review sub-agent");
    assert.include(request.task, "Do not edit files or run commands");
    assert.deepEqual(request.modelSelection, reviewSelection);
  }),
);

it.effect("blocks verification when the independent reviewer requests changes", () =>
  Effect.gen(function* () {
    const launchedSelections: Array<OrchestrationV2ServerCommand> = [];
    const result = yield* review.pipe(
      Effect.provide(
        makeLayer(
          [
            provider("worker-provider", "driver-a", ["worker-model"]),
            provider("reviewer-provider", "driver-b", ["review-model"]),
          ],
          '{"verdict":"request_changes","summary":"Input validation is missing.","findings":[{"severity":"major","path":"parser.ts","line":18,"finding":"Empty input throws."}]}',
          launchedSelections,
        ),
      ),
    );

    assert.equal(result.status, "failed");
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0]?.path, "parser.ts");
  }),
);

it.effect.each([
  { reason: "invalid-response", output: "not JSON", options: {} },
  { reason: "reviewer-failed", output: "", options: { timedOut: true } },
  {
    reason: "no-independent-model",
    output: '{"verdict":"approve","summary":"OK","findings":[]}',
    options: { reviewerModel: "broker/worker-model" },
  },
])("retains child provenance when review is unavailable: $reason", ({ reason, output, options }) =>
  Effect.gen(function* () {
    const stopped: Array<RunId | undefined> = [];
    const result = yield* review.pipe(
      Effect.provide(
        makeLayer(
          [
            provider("worker-provider", "driver-a", ["worker-model"]),
            provider("reviewer-provider", "driver-b", ["review-model"]),
          ],
          output,
          [],
          { ...options, stopped },
        ),
      ),
    );
    assert.equal(result.status, "unavailable");
    assert.equal(result.failureReason, reason);
    assert.equal(result.reviewer?.threadId, reviewerThreadId);
    assert.deepEqual(stopped, options.timedOut ? [reviewerRunId] : []);
  }),
);

it("rejects an oversized response rather than accepting its valid prefix", () => {
  const approved = '{"verdict":"approve","summary":"Looks good.","findings":[]}';
  assert.isNull(CortexCrossReview.parseCortexCrossReviewOutput(approved.padEnd(12_000) + "NO"));
});
