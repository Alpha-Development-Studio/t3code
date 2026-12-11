import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type Project, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as ProcessRunner from "../processRunner.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { cortexAttemptSummary } from "./CortexAttemptSummary.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexSuccessTransition from "./CortexSuccessTransition.ts";
import * as CortexWorktreeVerification from "./CortexWorktreeVerification.ts";

const projectId = ProjectId.make("project:success");
const attemptId = "attempt-success";
const at = "2026-01-01T00:00:00.000Z";
const landedAt = "2026-01-01T00:05:00.000Z";

const task = {
  key: "P1",
  title: "Ship the feature",
  prompt: "Ship the feature",
  dependsOn: [],
  verification: ["git rev-parse --verify HEAD"],
  taskType: "coding",
  impact: 3,
  selfCheck: false,
  requireChanges: true,
  crossReview: false,
} as const;

const project = (workspaceRoot: string): Project => ({
  id: projectId,
  title: "Success transition fixture",
  workspaceRoot,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
});

const projectServiceLayer = (workspaceRoot: string) =>
  Layer.mock(ProjectService.ProjectService)({
    getById: (requestedProjectId) =>
      Effect.succeed(
        requestedProjectId === projectId ? Option.some(project(workspaceRoot)) : Option.none(),
      ),
  });

/**
 * The store still owns the real Git capture/observation path; only the expensive check runner is
 * replaced so this test exercises landing rather than the evidence collector.
 */
const verifierLayer = Layer.effect(
  CortexWorktreeVerification.CortexWorktreeVerification,
  Effect.gen(function* () {
    const real = yield* CortexWorktreeVerification.CortexWorktreeVerification;
    return CortexWorktreeVerification.CortexWorktreeVerification.of({
      capture: (input) => real.capture(input),
      observe: (baseline) => real.observe(baseline),
      inspect: (input) =>
        Effect.gen(function* () {
          const snapshot = yield* real.observe(input.baseline);
          return {
            evidence: {
              commands: ["passed"],
              changeTracking: "passed",
              changes: snapshot?.changedPaths.length ? "passed" : "failed",
              secrets: "passed",
              filePolicy: "passed",
            },
            snapshot,
            verdict: { state: "passed" as const, failed: [], unavailable: [] },
            commandFailures: [],
          };
        }),
    });
  }),
).pipe(Layer.provide(CortexWorktreeVerification.layer.pipe(Layer.provide(ProcessRunner.layer))));

const services = (dbPath: string, workspaceRoot: string) => {
  const storeLayer = CortexExecutionStore.layer.pipe(Layer.provide(verifierLayer));
  return CortexSuccessTransition.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provideMerge(verifierLayer),
    Layer.provideMerge(Sqlite.layerFromPath(dbPath)),
    Layer.provide(projectServiceLayer(workspaceRoot)),
    Layer.provide(ProcessRunner.layer),
    Layer.provide(NodeServices.layer),
  );
};

// The wrapper fails the first landing record after the project has been staged and the plan
// written, exercising rollback and a retry from the same verified worktree.
const retryingServices = (dbPath: string, workspaceRoot: string) => {
  const realStoreLayer = CortexExecutionStore.layer.pipe(Layer.provide(verifierLayer));
  const storeLayer = Layer.effect(
    CortexExecutionStore.CortexExecutionStore,
    Effect.gen(function* () {
      const store = yield* CortexExecutionStore.CortexExecutionStore;
      const failed = yield* Ref.make(false);
      return CortexExecutionStore.CortexExecutionStore.of({
        ...store,
        markLanded: (input) =>
          Ref.getAndSet(failed, true).pipe(
            Effect.flatMap((alreadyFailed) =>
              alreadyFailed
                ? store.markLanded(input)
                : Effect.fail(
                    new CortexExecutionStore.CortexExecutionStateError({
                      operation: "record landing",
                    }),
                  ),
            ),
          ),
      });
    }),
  ).pipe(Layer.provideMerge(realStoreLayer));
  return CortexSuccessTransition.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provideMerge(verifierLayer),
    Layer.provideMerge(Sqlite.layerFromPath(dbPath)),
    Layer.provide(projectServiceLayer(workspaceRoot)),
    Layer.provide(ProcessRunner.layer),
    Layer.provide(NodeServices.layer),
  );
};

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const testRoot = path.resolve(".t3");
  yield* fs.makeDirectory(testRoot, { recursive: true });
  const fixture = yield* fs.makeTempDirectoryScoped({
    directory: testRoot,
    prefix: "cortex-success-test-",
  });
  const projectRoot = path.join(fixture, "project");
  const worktree = path.join(fixture, "worktree");
  const notesPath = path.join(projectRoot, "notes.txt");
  const featurePath = path.join(projectRoot, "feature.txt");
  const worktreeFeaturePath = path.join(worktree, "feature.txt");
  const planPath = path.join(projectRoot, ".cortex", "plan.md");
  const changelogPath = path.join(projectRoot, ".cortex", "changelog.md");
  const checkpointPath = path.join(
    projectRoot,
    ".cortex",
    "checkpoints",
    `${encodeURIComponent(attemptId)}.json`,
  );
  yield* fs.makeDirectory(projectRoot);
  yield* fs.makeDirectory(path.join(projectRoot, ".cortex"), { recursive: true });

  const git = Effect.fn("CortexSuccessTransitionTest.git")(function* (
    cwd: string,
    ...args: ReadonlyArray<string>
  ) {
    const result = yield* runner.run({
      command: "git",
      cwd,
      args: ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    });
    assert.equal(result.code, 0);
    return result.stdout;
  });

  yield* git(projectRoot, "init");
  yield* fs.writeFileString(notesPath, "before\n");
  yield* fs.writeFileString(
    planPath,
    "# Plan\n\n- [ ] P1 Ship the feature\n  verify: git rev-parse --verify HEAD\n  changes: true\n- [ ] P2 Later task\n",
  );
  yield* fs.writeFileString(
    changelogPath,
    "# Cortex changelog\n\n- 2026-01-01 earlier · verified\n",
  );
  yield* git(projectRoot, "add", ".");
  yield* git(projectRoot, "commit", "-m", "initial");
  yield* git(projectRoot, "worktree", "add", "-b", "cortex-success", worktree);

  return {
    fs,
    path,
    projectRoot,
    worktree,
    notesPath,
    featurePath,
    worktreeFeaturePath,
    planPath,
    changelogPath,
    checkpointPath,
    dbPath: path.join(fixture, "state.sqlite"),
    git,
  };
});

it("classifies landing failures into specific recovery actions", () => {
  const cases = [
    [
      "The project HEAD moved after this attempt was verified.",
      "project_head_changed",
      "restart_attempt",
    ],
    ["The attempt worktree changed after verification.", "worktree_changed", "restart_attempt"],
    ["The Cortex plan is unavailable or invalid.", "plan_changed", "repair_plan"],
    [
      "The verified worktree could not be staged into the project.",
      "landing_conflict",
      "retry_landing",
    ],
    ["Could not record the landing.", "git_state_unavailable", "retry_landing"],
    ["This attempt has already been landed.", "attempt_state_changed", "none"],
  ] as const;
  for (const [detail, code, recovery] of cases) {
    const failure = CortexSuccessTransition.classifyCortexLandingFailure(detail, at);
    assert.equal(failure.code, code, detail);
    assert.equal(failure.recovery, recovery, detail);
    assert.equal(failure.message, detail);
    assert.equal(failure.failedAt, at);
  }
});

it.live("retries a failed landing without invalidating the verified worktree", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const transition = yield* CortexSuccessTransition.CortexSuccessTransition;

        yield* store.create({ attemptId, projectId, task, at });
        yield* store.decide({ attemptId, actor: "owner", approved: true, at });
        yield* store.markRunning({
          attemptId,
          threadId: "thread-success-retry",
          projectRoot: fixture.projectRoot,
          worktreePath: fixture.worktree,
          at,
        });
        yield* fixture.fs.writeFileString(fixture.worktreeFeaturePath, "feature\n");
        yield* store.beginVerification({ attemptId, at });
        yield* store.finishVerification({ attemptId, at });
        assert.equal((yield* store.get(attemptId))?.status, "verified");

        const failed = yield* Effect.exit(transition.land({ projectId, attemptId, at: landedAt }));
        assert.isTrue(Exit.isFailure(failed));
        const verified = yield* store.get(attemptId);
        assert.equal(verified?.status, "verified");
        assert.isNull(verified?.landing_json);
        const failure = JSON.parse(verified?.landing_failure_json ?? "null") as {
          readonly code: string;
          readonly recovery: string;
          readonly message: string;
        } | null;
        assert.equal(failure?.code, "git_state_unavailable");
        assert.equal(failure?.recovery, "retry_landing");
        assert.match(failure?.message ?? "", /Could not record the landing/);
        // The failed landing rolled the project back and left the worktree as verification saw it.
        assert.isFalse(yield* fixture.fs.exists(fixture.featurePath));
        assert.equal(yield* fixture.fs.readFileString(fixture.worktreeFeaturePath), "feature\n");

        const retried = yield* transition.land({
          projectId,
          attemptId,
          at: "2026-01-01T00:07:00.000Z",
        });
        assert.equal(retried.state, "landed");
        assert.equal(yield* fixture.fs.readFileString(fixture.featurePath), "feature\n");
        assert.include(yield* fixture.fs.readFileString(fixture.planPath), "- [x] P1");
        const landed = yield* store.get(attemptId);
        assert.isNotNull(landed?.landing_json);
        assert.isNull(landed?.landing_failure_json);
      }).pipe(Effect.provide(retryingServices(fixture.dbPath, fixture.projectRoot)));
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  ),
);

it.live("records a project HEAD change as a recoverable landing failure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const transition = yield* CortexSuccessTransition.CortexSuccessTransition;

        yield* store.create({ attemptId, projectId, task, at });
        yield* store.decide({ attemptId, actor: "owner", approved: true, at });
        yield* store.markRunning({
          attemptId,
          threadId: "thread-success-head-moved",
          projectRoot: fixture.projectRoot,
          worktreePath: fixture.worktree,
          at,
        });
        yield* fixture.fs.writeFileString(fixture.worktreeFeaturePath, "feature\n");
        yield* store.beginVerification({ attemptId, at });
        yield* store.finishVerification({ attemptId, at });
        assert.equal((yield* store.get(attemptId))?.status, "verified");

        yield* fixture.git(fixture.projectRoot, "commit", "--allow-empty", "-m", "moved");
        const failed = yield* Effect.exit(transition.land({ projectId, attemptId, at: landedAt }));
        assert.isTrue(Exit.isFailure(failed));

        const attempt = (yield* store.get(attemptId))!;
        assert.equal(attempt.status, "verified");
        assert.isNull(attempt.landing_json);
        const failure = JSON.parse(attempt.landing_failure_json ?? "null") as {
          readonly code: string;
          readonly recovery: string;
          readonly message: string;
          readonly failedAt: string;
        } | null;
        assert.equal(failure?.code, "project_head_changed");
        assert.equal(failure?.recovery, "restart_attempt");
        assert.equal(failure?.failedAt, landedAt);
        assert.match(failure?.message ?? "", /project HEAD moved/);
        assert.deepEqual(cortexAttemptSummary(attempt).landingFailure, failure);
      }).pipe(Effect.provide(services(fixture.dbPath, fixture.projectRoot)));
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  ),
);

it.live("lands verified work, advances the plan, and appends the changelog", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* setup;
      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const transition = yield* CortexSuccessTransition.CortexSuccessTransition;
        const beforePlan = yield* fixture.fs.readFileString(fixture.planPath);
        const beforeChangelog = yield* fixture.fs.readFileString(fixture.changelogPath);

        yield* store.create({ attemptId, projectId, task, at });
        yield* store.decide({ attemptId, actor: "owner", approved: true, at });
        yield* store.markRunning({
          attemptId,
          threadId: "thread-success",
          projectRoot: fixture.projectRoot,
          worktreePath: fixture.worktree,
          at,
        });
        yield* fixture.fs.writeFileString(fixture.worktreeFeaturePath, "feature\n");
        yield* store.beginVerification({ attemptId, at });
        yield* store.finishVerification({ attemptId, at });
        assert.equal((yield* store.get(attemptId))?.status, "verified");

        // A user's unrelated tracked edit must survive landing and be restored by undo.
        yield* fixture.fs.writeFileString(fixture.notesPath, "before\nuser edit\n");

        const review = yield* transition.review({ projectId, attemptId, at });
        assert.include(review.diff, "feature.txt");
        assert.equal(review.verification.state, "passed");

        const landing = yield* transition.land({ projectId, attemptId, at: landedAt });
        assert.equal(landing.state, "landed");
        assert.isString(landing.worktreeCommit);
        assert.equal(yield* fixture.fs.readFileString(fixture.featurePath), "feature\n");

        const landedPlan = yield* fixture.fs.readFileString(fixture.planPath);
        assert.include(landedPlan, "- [x] P1 Ship the feature");
        assert.include(landedPlan, "- [ ] P2 Later task");
        const landedChangelog = yield* fixture.fs.readFileString(fixture.changelogPath);
        assert.include(landedChangelog, beforeChangelog);
        assert.include(landedChangelog, attemptId);
        assert.include(landedChangelog, "verified");

        const staged = yield* fixture.git(fixture.projectRoot, "diff", "--cached", "--name-only");
        assert.include(staged, "feature.txt");
        const landedStatus = yield* fixture.git(fixture.projectRoot, "status", "--porcelain");
        assert.include(landedStatus, ".cortex/plan.md");
        assert.include(landedStatus, ".cortex/changelog.md");
        assert.isTrue(yield* fixture.fs.exists(fixture.checkpointPath));
        const checkpoint = JSON.parse(yield* fixture.fs.readFileString(fixture.checkpointPath)) as {
          readonly state: string;
          readonly plan: { readonly before: string; readonly after: string };
        };
        assert.equal(checkpoint.state, "landed");
        assert.equal(checkpoint.plan.before, beforePlan);
        assert.equal(checkpoint.plan.after, landedPlan);
        const storedLanding = JSON.parse((yield* store.get(attemptId))!.landing_json!) as {
          readonly state: string;
        };
        assert.equal(storedLanding.state, "landed");

        const undone = yield* transition.undo({
          projectId,
          attemptId,
          at: "2026-01-01T00:06:00.000Z",
        });
        assert.equal(undone.state, "undone");
        assert.equal(yield* fixture.fs.readFileString(fixture.planPath), beforePlan);
        assert.equal(yield* fixture.fs.readFileString(fixture.changelogPath), beforeChangelog);
        assert.isFalse(yield* fixture.fs.exists(fixture.featurePath));
        assert.equal(yield* fixture.fs.readFileString(fixture.notesPath), "before\nuser edit\n");
        const status = yield* fixture.git(fixture.projectRoot, "status", "--porcelain");
        assert.include(status, "notes.txt");
        assert.notInclude(status, "feature.txt");
        const undoneCheckpoint = JSON.parse(
          yield* fixture.fs.readFileString(fixture.checkpointPath),
        ) as { readonly state: string };
        assert.equal(undoneCheckpoint.state, "undone");
        const storedUndone = JSON.parse((yield* store.get(attemptId))!.landing_json!) as {
          readonly state: string;
          readonly undoneAt?: string;
        };
        assert.equal(storedUndone.state, "undone");
        assert.isString(storedUndone.undoneAt);
      }).pipe(Effect.provide(services(fixture.dbPath, fixture.projectRoot)));
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  ),
);
