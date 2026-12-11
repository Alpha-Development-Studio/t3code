import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId, ThreadId, type CortexExecutionTaskSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexWorktreeVerification from "./CortexWorktreeVerification.ts";
import migration from "../persistence/Migrations/099_CortexExecutionAttempts.ts";

const task = {
  key: "P1",
  title: "Example",
  prompt: "Example",
  dependsOn: [],
  verification: ["git rev-parse --verify refs/heads/cortex-missing"],
  taskType: "coding",
  impact: 3,
  selfCheck: false,
  requireChanges: true,
  crossReview: false,
} as const;
const at = "2026-01-01T00:00:00.000Z";

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const testRoot = path.resolve(".t3");
  yield* fs.makeDirectory(testRoot, { recursive: true });
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: testRoot,
    prefix: "cortex-execution-test-",
  });
  const project = path.join(directory, "project");
  yield* fs.makeDirectory(project);
  const git = Effect.fn("CortexExecutionStoreTest.git")(function* (...args: string[]) {
    const result = yield* runner.run({
      command: "git",
      cwd: project,
      args: ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    });
    assert.equal(result.code, 0);
  });
  yield* git("init");
  yield* fs.writeFileString(path.join(project, "tracked.txt"), "original\n");
  yield* git("add", "tracked.txt");
  yield* git("commit", "-m", "initial");
  const branches: string[] = [];
  for (const name of ["one", "two", "three", "four", "five", "six"]) {
    const branch = path.join(directory, `worktree-${name}`);
    yield* git("worktree", "add", "-b", name, branch);
    branches.push(branch);
  }
  return { fs, path, project, branches, dbPath: path.join(directory, "state.sqlite") };
});

const storeLayer = (dbPath: string) =>
  CortexExecutionStore.layer.pipe(
    Layer.provide(CortexWorktreeVerification.layer),
    Layer.provide(ProcessRunner.layer),
    Layer.provideMerge(Sqlite.layerFromPath(dbPath)),
    Layer.provide(NodeServices.layer),
  );

const started = (
  store: CortexExecutionStore.CortexExecutionStore["Service"],
  input: { readonly attemptId: string; readonly threadId: string; readonly worktree: string },
  project: string,
  spec: CortexExecutionTaskSnapshot = task,
) =>
  Effect.gen(function* () {
    // One active attempt per task key: each fixture attempt owns its own key.
    yield* store.create({
      attemptId: input.attemptId,
      projectId: "project",
      task: { ...spec, key: input.attemptId },
      at,
    });
    yield* store.decide({ attemptId: input.attemptId, actor: "owner", approved: true, at });
    yield* store.markRunning({
      attemptId: input.attemptId,
      threadId: input.threadId,
      projectRoot: project,
      worktreePath: input.worktree,
      at,
    });
  });

it.live("binds an approval to one isolated clean worktree", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, path, project, branches, dbPath } = yield* setup;
      const [worktree, other] = branches as [string, string];
      yield* Effect.gen(function* () {
        yield* migration;
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        yield* store.create({
          attemptId: "pending",
          projectId: "project",
          task: { ...task, key: "pending" },
          at,
        });
        assert.isTrue(
          yield* Effect.isFailure(
            store.markRunning({
              attemptId: "pending",
              threadId: "t",
              projectRoot: project,
              worktreePath: worktree,
              at,
            }),
          ),
        );
        yield* store.decide({ attemptId: "pending", actor: "owner", approved: true, at });
        assert.isTrue(
          yield* Effect.isFailure(
            store.decide({ attemptId: "pending", actor: "other", approved: true, at }),
          ),
        );
        yield* store.create({
          attemptId: "denied",
          projectId: "project",
          task: { ...task, key: "denied" },
          at,
        });
        yield* store.decide({ attemptId: "denied", actor: "owner", approved: false, at });
        assert.isTrue(
          yield* Effect.isFailure(
            store.markRunning({
              attemptId: "denied",
              threadId: "denied",
              projectRoot: project,
              worktreePath: other,
              at,
            }),
          ),
        );
      }).pipe(Effect.provide(storeLayer(dbPath)));

      // A fresh process observes the dirty worktree; the approving process never saw it.
      yield* fs.writeFileString(path.join(worktree, "tracked.txt"), "dirty\n");
      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        yield* store.create({
          attemptId: "dirty",
          projectId: "project",
          task: { ...task, key: "dirty" },
          at,
        });
        yield* store.decide({ attemptId: "dirty", actor: "owner", approved: true, at });
        for (const candidate of [worktree, project]) {
          assert.isTrue(
            yield* Effect.isFailure(
              store.markRunning({
                attemptId: "dirty",
                threadId: "dirty",
                projectRoot: project,
                worktreePath: candidate,
                at,
              }),
            ),
          );
        }
        yield* fs.writeFileString(path.join(worktree, "tracked.txt"), "original\n");
        yield* store.markRunning({
          attemptId: "dirty",
          threadId: "dirty",
          projectRoot: project,
          worktreePath: worktree,
          at,
        });
        assert.equal((yield* store.get("dirty"))?.status, "running");
      }).pipe(Effect.provide(storeLayer(dbPath)));
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  ),
);

it.live("blocks completion when files change during verification", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, path, project, branches, dbPath } = yield* setup;
      const [worktree] = branches as [string];
      yield* Effect.gen(function* () {
        yield* migration;
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        yield* started(store, { attemptId: "edit", threadId: "edit", worktree }, project);
        yield* fs.writeFileString(path.join(worktree, "tracked.txt"), "worker edit\n");
        yield* store.beginVerification({ attemptId: "edit", at });
        // Another process rewrites the same file, keeping one " M tracked.txt" status entry.
        yield* fs.writeFileString(path.join(worktree, "tracked.txt"), "concurrent edit\n");
        yield* store.finishVerification({ attemptId: "edit", at });
        const row = yield* store.get("edit");
        assert.equal(row?.status, "blocked");
        const stored = JSON.parse(row!.verification_json!);
        assert.include(stored.verdict.unavailable, "worktree-changed-during-verification");
        assert.notEqual(stored.verdict.state, "passed");
        assert.equal(stored.evidence.commands[0], "failed");
        assert.equal(yield* fs.readFileString(path.join(project, "tracked.txt")), "original\n");
        const during = branches[1]!;
        yield* started(
          store,
          { attemptId: "during", threadId: "during", worktree: during },
          project,
          {
            ...task,
            verification: ["git mv tracked.txt moved.txt"],
            requireChanges: false,
          },
        );
        yield* store.beginVerification({ attemptId: "during", at });
        yield* store.finishVerification({ attemptId: "during", at });
        const changed = yield* store.get("during");
        assert.equal(changed?.status, "blocked");
        assert.include(
          JSON.parse(changed!.verification_json!).verdict.unavailable,
          "worktree-changed-during-verification",
        );
      }).pipe(Effect.provide(storeLayer(dbPath)));
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  ),
);

it.live("ignores caller-supplied evidence and derives the verdict from the server", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, path, project, branches, dbPath } = yield* setup;
      const [worktree] = branches as [string];
      yield* Effect.gen(function* () {
        yield* migration;
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        yield* started(store, { attemptId: "forged", threadId: "forged", worktree }, project);
        yield* fs.writeFileString(path.join(worktree, "tracked.txt"), "worker edit\n");
        yield* store.beginVerification({ attemptId: "forged", at });
        const forged = {
          attemptId: "forged",
          at,
          evidence: {
            commands: ["passed"],
            changeTracking: "passed",
            secrets: "unavailable",
            filePolicy: "passed",
            changes: "passed",
          },
          verdict: { state: "passed", failed: [], unavailable: [] },
        } as unknown as { readonly attemptId: string; readonly at: string };
        yield* store.finishVerification(forged);
        const row = yield* store.get("forged");
        assert.equal(row?.status, "blocked");
        const stored = JSON.parse(row!.verification_json!);
        assert.equal(stored.verdict.state, "failed");
        assert.equal(stored.evidence.commands[0], "failed");
        assert.equal(stored.evidence.secrets, "passed");
        assert.include(stored.verdict.failed, "command:1");
        assert.equal(stored.verdict.commandFailures[0].check, "command:1");
        assert.equal(stored.verdict.commandFailures[0].command, task.verification[0]);
        assert.notEqual(stored.verdict.commandFailures[0].exitCode, 0);
        assert.isTrue(stored.verdict.commandFailures[0].output.length > 0);
      }).pipe(Effect.provide(storeLayer(dbPath)));
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  ),
);

it.live("persists a blocking independent review even when the worker's checks pass", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, path, project, branches, dbPath } = yield* setup;
      const worktree = branches[0]!;
      const reviewer = {
        providerInstanceId: ProviderInstanceId.make("independent"),
        providerName: "Independent reviewer",
        model: "review-model",
        threadId: ThreadId.make("thread:child-review"),
      };
      yield* Effect.gen(function* () {
        yield* migration;
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        yield* started(store, { attemptId: "review", threadId: "worker", worktree }, project, {
          ...task,
          verification: ["git diff --check"],
          crossReview: true,
        });
        yield* fs.writeFileString(path.join(worktree, "tracked.txt"), "worker edit\n");
        yield* store.beginVerification({ attemptId: "review", at });
        yield* store.finishVerification({
          attemptId: "review",
          at,
          crossReview: ({ diffFingerprint }) =>
            Effect.succeed({
              status: "failed",
              reviewer,
              summary: "The worker missed empty input.",
              findings: [
                { severity: "major", path: "tracked.txt", line: 1, finding: "Empty input fails." },
              ],
              diffFingerprint,
              reviewedAt: at,
            }),
        });
      }).pipe(Effect.provide(storeLayer(dbPath)));
      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        const row = yield* store.get("review");
        assert.equal(row?.status, "blocked");
        const stored = JSON.parse(row!.verification_json!);
        assert.deepEqual(stored.evidence.commands, ["passed"]);
        assert.deepEqual(stored.verdict.failed, ["cross-review"]);
        assert.equal(stored.verdict.state, "failed");
        assert.deepEqual(stored.crossReview.reviewer, reviewer);
        assert.equal(stored.crossReview.findings[0].line, 1);
        assert.match(stored.crossReview.diffFingerprint, /^(?:[\da-f]{40}|[\da-f]{64})$/);
      }).pipe(Effect.provide(storeLayer(dbPath)));
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  ),
);

it.live("voids approvals and in-flight attempts across a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { project, branches, dbPath } = yield* setup;
      const [worktree, second] = branches as [string, string];
      yield* Effect.gen(function* () {
        yield* migration;
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        yield* store.create({
          attemptId: "queued",
          projectId: "project",
          task: { ...task, key: "queued" },
          at,
        });
        yield* store.decide({ attemptId: "queued", actor: "owner", approved: true, at });
        yield* started(store, { attemptId: "live", threadId: "live", worktree }, project);
        yield* started(
          store,
          { attemptId: "checking", threadId: "checking", worktree: second },
          project,
        );
        yield* store.beginVerification({ attemptId: "checking", at });
        assert.equal((yield* store.get("checking"))?.status, "verifying");
      }).pipe(Effect.provide(storeLayer(dbPath)));

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        assert.equal(yield* store.recoverInterrupted(at), 3);
        for (const attemptId of ["queued", "live", "checking"]) {
          assert.equal((yield* store.get(attemptId))?.status, "interrupted");
        }
        // A pre-restart approval cannot start work in the new process.
        assert.isTrue(
          yield* Effect.isFailure(
            store.markRunning({
              attemptId: "queued",
              threadId: "queued",
              projectRoot: project,
              worktreePath: worktree,
              at,
            }),
          ),
        );
        assert.isTrue(
          yield* Effect.isFailure(store.finishVerification({ attemptId: "checking", at })),
        );
        assert.equal(yield* store.recoverInterrupted(at), 0);
      }).pipe(Effect.provide(storeLayer(dbPath)));
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  ),
);

it.live("never stores a verified result when recovery races completion", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, path, project, branches, dbPath } = yield* setup;
      const [first, second] = branches as [string, string];
      yield* Effect.gen(function* () {
        yield* migration;
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        yield* started(store, { attemptId: "race", threadId: "race", worktree: first }, project);
        yield* fs.writeFileString(path.join(first, "tracked.txt"), "worker edit\n");
        yield* store.beginVerification({ attemptId: "race", at });
        const [finish, recover] = yield* Effect.all(
          [
            Effect.exit(store.finishVerification({ attemptId: "race", at })),
            store.recoverInterrupted(at),
          ],
          { concurrency: "unbounded" },
        );
        const row = yield* store.get("race");
        assert.notEqual(row?.status, "verified");
        if (Exit.isSuccess(finish)) {
          assert.equal(row?.status, "blocked");
          assert.equal(recover, 0);
        } else {
          assert.equal(row?.status, "interrupted");
          assert.equal(recover, 1);
        }
      }).pipe(Effect.provide(storeLayer(dbPath)));

      yield* Effect.gen(function* () {
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        yield* started(
          store,
          { attemptId: "double", threadId: "double", worktree: second },
          project,
        );
        yield* fs.writeFileString(path.join(second, "tracked.txt"), "worker edit\n");
        yield* store.beginVerification({ attemptId: "double", at });
        const outcomes = yield* Effect.forEach(
          ["first", "second"],
          () => Effect.exit(store.finishVerification({ attemptId: "double", at })),
          { concurrency: "unbounded" },
        );
        assert.equal(outcomes.filter(Exit.isSuccess).length, 1);
        assert.equal((yield* store.get("double"))?.status, "blocked");
      }).pipe(Effect.provide(storeLayer(dbPath)));
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  ),
);

it.live("rejects a second attempt claiming the same worktree or thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { project, branches, dbPath } = yield* setup;
      const [worktree, other] = branches as [string, string];
      yield* Effect.gen(function* () {
        yield* migration;
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        yield* started(store, { attemptId: "owner", threadId: "thread", worktree }, project);
        yield* store.create({
          attemptId: "thief",
          projectId: "project",
          task: { ...task, key: "thief" },
          at,
        });
        yield* store.decide({ attemptId: "thief", actor: "owner", approved: true, at });
        assert.isTrue(
          yield* Effect.isFailure(
            store.markRunning({
              attemptId: "thief",
              threadId: "other-thread",
              projectRoot: project,
              worktreePath: worktree,
              at,
            }),
          ),
        );
        assert.isTrue(
          yield* Effect.isFailure(
            store.markRunning({
              attemptId: "thief",
              threadId: "thread",
              projectRoot: project,
              worktreePath: other,
              at,
            }),
          ),
        );
        assert.equal((yield* store.get("thief"))?.status, "approved");
      }).pipe(Effect.provide(storeLayer(dbPath)));
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  ),
);

it.live("allows one active attempt per task key and frees it when the attempt ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { dbPath } = yield* setup;
      yield* Effect.gen(function* () {
        yield* migration;
        const store = yield* CortexExecutionStore.CortexExecutionStore;
        yield* store.create({ attemptId: "only", projectId: "project", task, at });
        assert.isTrue(
          yield* Effect.isFailure(
            store.create({ attemptId: "second", projectId: "project", task, at }),
          ),
        );
        // A rejected attempt is terminal, so the task key becomes available again.
        yield* store.decide({ attemptId: "only", actor: "owner", approved: false, at });
        yield* store.create({ attemptId: "second", projectId: "project", task, at });
        assert.equal((yield* store.get("second"))?.status, "awaiting_approval");
      }).pipe(Effect.provide(storeLayer(dbPath)));
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  ),
);
