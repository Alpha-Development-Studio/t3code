import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ProcessRunner from "../processRunner.ts";
import * as CortexWorktreeVerification from "./CortexWorktreeVerification.ts";

const task = {
  key: "P1",
  title: "Changes",
  prompt: "Changes",
  dependsOn: [],
  verification: ["git rev-parse --verify HEAD"],
  taskType: "coding",
  impact: 3,
  selfCheck: true,
  requireChanges: true,
  crossReview: false,
} as const;

const services = Layer.mergeAll(
  CortexWorktreeVerification.layer.pipe(Layer.provide(ProcessRunner.layer)),
  ProcessRunner.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const tempRoot = path.resolve(".t3");
  yield* fs.makeDirectory(tempRoot, { recursive: true });
  const fixture = yield* fs.makeTempDirectoryScoped({
    directory: tempRoot,
    prefix: "cortex-worktree-test-",
  });
  const project = path.join(fixture, "project");
  const worktree = path.join(fixture, "worktree");
  yield* fs.makeDirectory(project);
  const git = Effect.fn("CortexWorktreeVerificationTest.git")(function* (
    cwd: string,
    ...args: ReadonlyArray<string>
  ) {
    const result = yield* runner.run({
      command: "git",
      cwd,
      args: ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    });
    assert.equal(result.code, 0);
  });
  yield* git(project, "init");
  yield* fs.writeFileString(path.join(project, "tracked.txt"), "original\n");
  yield* git(project, "add", "tracked.txt");
  yield* git(project, "commit", "-m", "initial");
  yield* git(project, "worktree", "add", "-b", "cortex-test", worktree);
  return { fs, path, project, worktree, git };
});

it.live("rejects the project checkout and copies of another worktree's Git metadata", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, path, project, worktree, git } = yield* setup;
      const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
      const foreign = path.join(path.dirname(project), "foreign");
      const alias = path.join(path.dirname(project), "alias");
      yield* fs.makeDirectory(foreign);
      yield* fs.makeDirectory(alias);
      yield* fs.writeFileString(
        path.join(alias, ".git"),
        yield* fs.readFileString(path.join(worktree, ".git")),
      );
      yield* fs.writeFileString(path.join(alias, "tracked.txt"), "original\n");
      yield* git(foreign, "init");
      assert.isNull(yield* verifier.capture({ projectRoot: worktree, worktreeRoot: alias }));
      assert.isNull(yield* verifier.capture({ projectRoot: project, worktreeRoot: alias }));
      assert.isNull(yield* verifier.capture({ projectRoot: project, worktreeRoot: project }));
      assert.isNull(yield* verifier.capture({ projectRoot: project, worktreeRoot: foreign }));
      assert.isNotNull(yield* verifier.capture({ projectRoot: project, worktreeRoot: worktree }));
    }).pipe(Effect.provide(services)),
  ),
);

it.live("requires a clean worktree before recording a baseline", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, path, project, worktree } = yield* setup;
      const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
      yield* fs.writeFileString(path.join(worktree, "tracked.txt"), "changed\n");
      assert.isNull(yield* verifier.capture({ projectRoot: project, worktreeRoot: worktree }));
    }).pipe(Effect.provide(services)),
  ),
);

it.live(
  "enforces the committed file policy on both ends of renames before running checks or sharing a diff",
  () =>
    Effect.gen(function* () {
      const { fs, path, project, worktree, git } = yield* setup;
      const policy = ".cortex/file-policy.json";
      yield* fs.makeDirectory(path.join(project, ".cortex"));
      yield* fs.writeFileString(
        path.join(project, policy),
        JSON.stringify({ allow: ["public/"], deny: ["tracked.txt"] }),
      );
      yield* git(project, "add", policy);
      yield* git(project, "commit", "-m", "policy");
      yield* git(worktree, "pull", "--ff-only", project, "HEAD");
      const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
      const baseline = yield* verifier.capture({ projectRoot: project, worktreeRoot: worktree });
      assert.isNotNull(baseline);
      yield* fs.makeDirectory(path.join(worktree, "public"));
      const allowed = path.join(worktree, "public", "test.txt");
      yield* fs.writeFileString(allowed, "hello\n");
      const inspect = () =>
        verifier.inspect({
          baseline: baseline!,
          task: { ...task, selfCheck: false, crossReview: true },
        });
      assert.equal((yield* inspect()).evidence.filePolicy, "passed");
      yield* git(worktree, "mv", "tracked.txt", "public/moved.txt");
      const rename = yield* inspect();
      assert.equal(rename.evidence.filePolicy, "failed");
      assert.deepEqual(rename.evidence.commands, ["unavailable"]);
      assert.isNull(rename.reviewDiff);
      yield* fs.writeFileString(path.join(worktree, policy), "{}");
      assert.equal((yield* inspect()).verdict.state, "failed");
    }).pipe(Effect.provide(services)),
);

it.live("observes file content, so same-status edits change the snapshot digest", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, path, project, worktree } = yield* setup;
      const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
      const baseline = yield* verifier.capture({ projectRoot: project, worktreeRoot: worktree });
      assert.isNotNull(baseline);
      assert.deepEqual(yield* verifier.observe(baseline!), {
        head: baseline!.head,
        changedPaths: [],
        digest: "",
      });

      const target = path.join(worktree, "tracked.txt");
      yield* fs.writeFileString(target, "first revision\n");
      const first = yield* verifier.observe(baseline!);
      assert.deepEqual(first?.changedPaths, ["tracked.txt"]);
      // A second write keeps `git status` at the same " M" entry but changes the bytes checked.
      yield* fs.writeFileString(target, "second revision\n");
      const second = yield* verifier.observe(baseline!);
      assert.deepEqual(second?.changedPaths, ["tracked.txt"]);
      assert.equal(first?.head, second?.head);
      assert.notEqual(first?.digest, second?.digest);

      yield* fs.writeFileString(target, "first revision\n");
      assert.equal((yield* verifier.observe(baseline!))?.digest, first?.digest);

      yield* fs.writeFileString(path.join(worktree, "untracked.txt"), "new file\n");
      const withUntracked = yield* verifier.observe(baseline!);
      assert.deepEqual(withUntracked?.changedPaths, ["tracked.txt", "untracked.txt"]);
      assert.notEqual(withUntracked?.digest, first?.digest);
    }).pipe(Effect.provide(services)),
  ),
);

it.live("refuses to observe once the worktree moves to another commit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { project, worktree, git } = yield* setup;
      const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
      const baseline = yield* verifier.capture({ projectRoot: project, worktreeRoot: worktree });
      assert.isNotNull(baseline);
      yield* git(worktree, "commit", "--allow-empty", "-m", "moved");
      assert.isNull(yield* verifier.observe(baseline!));
      const inspection = yield* verifier.inspect({ baseline: baseline!, task });
      assert.isNull(inspection.snapshot);
      assert.equal(inspection.evidence.changeTracking, "unavailable");
    }).pipe(Effect.provide(services)),
  ),
);

it.live("does not treat Git bookkeeping alone as verification", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, path, project, worktree } = yield* setup;
      const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
      const baseline = yield* verifier.capture({ projectRoot: project, worktreeRoot: worktree });
      assert.isNotNull(baseline);
      yield* fs.writeFileString(path.join(worktree, "tracked.txt"), "changed\n");
      const inspection = yield* verifier.inspect({
        baseline: baseline!,
        task: { ...task, verification: [], selfCheck: false },
      });
      assert.isNotNull(inspection.snapshot);
      assert.equal(inspection.evidence.changeTracking, "passed");
      assert.equal(inspection.evidence.secrets, "passed");
      assert.equal(inspection.evidence.changes, "passed");
      assert.equal(inspection.verdict.state, "unavailable");
      assert.equal(yield* fs.readFileString(path.join(project, "tracked.txt")), "original\n");
    }).pipe(Effect.provide(services)),
  ),
);

it.live("passes declared checks after the required secrets scan passes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, path, project, worktree } = yield* setup;
      const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
      const baseline = yield* verifier.capture({ projectRoot: project, worktreeRoot: worktree });
      assert.isNotNull(baseline);
      yield* fs.writeFileString(path.join(worktree, "tracked.txt"), "changed\n");
      const inspection = yield* verifier.inspect({
        baseline: baseline!,
        task,
        selfCheckOutput:
          "SELF-CHECK\nFiles changed: tracked.txt\nTests run: git rev-parse (exit 0)\nNot changed: docs",
      });
      assert.deepEqual(inspection.evidence.commands, ["passed"]);
      assert.equal(inspection.evidence.selfCheck, "passed");
      assert.equal(inspection.evidence.secrets, "passed");
      assert.isUndefined(inspection.evidence.filePolicy);
      assert.equal(inspection.verdict.state, "passed");
      assert.deepEqual(inspection.verdict.failed, []);
    }).pipe(Effect.provide(services)),
  ),
);

it.live("scans the staged blob even when the working file no longer contains the secret", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, path, project, worktree, git } = yield* setup;
      const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
      const baseline = yield* verifier.capture({ projectRoot: project, worktreeRoot: worktree });
      assert.isNotNull(baseline);
      yield* fs.writeFileString(
        path.join(worktree, "tracked.txt"),
        "sk-testcredentialvalue123456\n",
      );
      yield* git(worktree, "add", "tracked.txt");
      yield* fs.writeFileString(path.join(worktree, "tracked.txt"), "clean working copy\n");

      const inspection = yield* verifier.inspect({
        baseline: baseline!,
        task: { ...task, selfCheck: false },
      });

      assert.equal(inspection.evidence.secrets, "failed");
      assert.equal(inspection.verdict.state, "failed");
      assert.include(inspection.verdict.failed, "secrets");
    }).pipe(Effect.provide(services)),
  ),
);

it.live("checks for a citation URL in research output", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { project, worktree } = yield* setup;
      const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
      const baseline = yield* verifier.capture({ projectRoot: project, worktreeRoot: worktree });
      assert.isNotNull(baseline);
      const inspection = yield* verifier.inspect({
        baseline: baseline!,
        task: {
          ...task,
          taskType: "research",
          verification: ["git rev-parse --verify HEAD"],
          selfCheck: false,
          requireChanges: false,
        },
        selfCheckOutput: "Source: https://example.invalid/research",
      });

      assert.equal(inspection.evidence.researchCitations, "passed");
      assert.equal(inspection.verdict.state, "passed");
    }).pipe(Effect.provide(services)),
  ),
);

it.live("fails research verification when the output contains no citation URL", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { project, worktree } = yield* setup;
      const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
      const baseline = yield* verifier.capture({ projectRoot: project, worktreeRoot: worktree });
      assert.isNotNull(baseline);
      const inspection = yield* verifier.inspect({
        baseline: baseline!,
        task: {
          ...task,
          taskType: "research",
          verification: ["git rev-parse --verify HEAD"],
          selfCheck: false,
          requireChanges: false,
        },
        selfCheckOutput: "The finding is supported by the report.",
      });

      assert.equal(inspection.evidence.researchCitations, "failed");
      assert.equal(inspection.verdict.state, "failed");
      assert.include(inspection.verdict.failed, "research-citations");
    }).pipe(Effect.provide(services)),
  ),
);

it.live("fails verification when a declared check exits unsuccessfully", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, path, project, worktree } = yield* setup;
      const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
      const baseline = yield* verifier.capture({ projectRoot: project, worktreeRoot: worktree });
      assert.isNotNull(baseline);
      yield* fs.writeFileString(path.join(worktree, "tracked.txt"), "changed\n");
      const inspection = yield* verifier.inspect({
        baseline: baseline!,
        task: { ...task, verification: ["git rev-parse --verify refs/heads/cortex-missing"] },
      });
      assert.deepEqual(inspection.evidence.commands, ["failed"]);
      assert.equal(inspection.verdict.state, "failed");
      assert.deepEqual(inspection.verdict.failed, ["command:1"]);
      const failure = inspection.commandFailures[0];
      assert.equal(failure?.check, "command:1");
      assert.equal(failure?.command, "git rev-parse --verify refs/heads/cortex-missing");
      assert.notEqual(failure?.exitCode, 0);
      assert.isTrue((failure?.output.length ?? 0) > 0);
    }).pipe(Effect.provide(services)),
  ),
);

it.live("reports every check unavailable when the worktree cannot be observed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, path, project, worktree } = yield* setup;
      const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
      const baseline = yield* verifier.capture({ projectRoot: project, worktreeRoot: worktree });
      assert.isNotNull(baseline);
      yield* fs.writeFileString(path.join(worktree, "tracked.txt"), "changed\n");
      const inspection = yield* verifier.inspect({
        baseline: { ...baseline!, head: "b".repeat(40) },
        task,
      });
      assert.isNull(inspection.snapshot);
      assert.deepEqual(inspection.evidence.commands, ["unavailable"]);
      assert.equal(inspection.verdict.state, "unavailable");
      assert.include(inspection.verdict.unavailable, "command:1");
    }).pipe(Effect.provide(services)),
  ),
);
