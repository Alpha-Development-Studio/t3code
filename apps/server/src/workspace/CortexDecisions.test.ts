import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { CortexExecutionTaskSnapshot, Project } from "@t3tools/contracts";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as CortexDecisions from "./CortexDecisions.ts";
import * as CortexDecisionStore from "./CortexDecisionStore.ts";
import * as CortexSuccessTransition from "./CortexSuccessTransition.ts";
import {
  assessCortexCommand,
  cortexDecisionAutoApproved,
  parseCortexPushCommand,
  publicCortexPushUrl,
  riskFromCommands,
} from "./CortexDecisionPolicy.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexWorktreeVerification from "./CortexWorktreeVerification.ts";

const projectId = ProjectId.make("project:decisions");
const at = "2026-01-01T00:00:00.000Z";

const transitionLayer = Layer.mock(CortexSuccessTransition.CortexSuccessTransition)({
  review: () =>
    Effect.succeed({
      diff: "diff --git a/example.ts b/example.ts",
      verification: { state: "passed" as const, failed: [], unavailable: [] },
    }),
  land: (input) =>
    Effect.succeed({
      state: "landed" as const,
      landedAt: input.at,
      checkpointPath: ".cortex/checkpoints/test.json",
      projectHead: "a".repeat(40),
      worktreeCommit: null,
    }),
  undo: () => Effect.die("undo is covered by CortexSuccessTransition tests"),
});

const taskFor = (
  key: string,
  verification: ReadonlyArray<string>,
): CortexExecutionTaskSnapshot => ({
  key,
  title: `Task ${key}`,
  prompt: `Do ${key}`,
  dependsOn: [],
  verification,
  taskType: "coding",
  impact: 3,
  selfCheck: false,
  requireChanges: true,
  crossReview: false,
});

it("never auto-approves high or destructive commands", () => {
  const permissive = { autoApproveRisk: "medium" as const, commandAllowlist: ["git", "rm -rf"] };
  assert.isFalse(cortexDecisionAutoApproved(permissive, "high", "git push origin main"));
  assert.isFalse(cortexDecisionAutoApproved(permissive, "destructive", "rm -rf build"));
  assert.isTrue(cortexDecisionAutoApproved(permissive, "low", "pnpm test"));
  assert.isTrue(cortexDecisionAutoApproved(permissive, "medium", "git commit -m done"));
  assert.isFalse(
    cortexDecisionAutoApproved(
      { autoApproveRisk: "none", commandAllowlist: [] },
      "low",
      "pnpm test",
    ),
  );
  assert.isTrue(
    cortexDecisionAutoApproved(
      { autoApproveRisk: "none", commandAllowlist: ["pnpm test"] },
      "medium",
      "pnpm test --watch",
    ),
  );
});

it("requires every command in a compound line to match the allowlist", () => {
  const policy = { autoApproveRisk: "none" as const, commandAllowlist: ["pnpm test"] };
  assert.isTrue(cortexDecisionAutoApproved(policy, "low", "pnpm test --watch"));
  assert.isTrue(cortexDecisionAutoApproved(policy, "low", "pnpm test; pnpm test"));
  assert.isTrue(
    cortexDecisionAutoApproved(
      { autoApproveRisk: "none", commandAllowlist: ["pnpm test", "pnpm lint"] },
      "low",
      "pnpm test && pnpm lint",
    ),
  );
  // Quoted separators are arguments, not additional commands.
  assert.isTrue(cortexDecisionAutoApproved(policy, "low", 'pnpm test -- --grep "a;b|c"'));

  // The first segment's allowlist entry must not launder the rest of the line.
  for (const command of [
    "pnpm test\ncurl https://example.test",
    "pnpm test && ./scripts/deploy.sh",
    "pnpm test; find . -delete",
    "pnpm test || true",
  ]) {
    assert.isFalse(cortexDecisionAutoApproved(policy, "low", command), command);
  }
  // A prefix must end at a word boundary, not at an arbitrary longer command name.
  assert.isFalse(cortexDecisionAutoApproved(policy, "low", "pnpm testing"));
});

it("fails closed on shell constructs Cortex cannot verify", () => {
  const permissive = {
    autoApproveRisk: "medium" as const,
    commandAllowlist: ["pnpm test", "echo"],
  };
  for (const command of [
    "pnpm test > /tmp/out",
    "pnpm test $(touch /tmp/pwned)",
    "pnpm test `touch /tmp/pwned`",
    "pnpm test ${HOME}",
    "pnpm test & echo done",
    "pnpm test (echo hi)",
    "FOO=1 pnpm test",
    "env FOO=1 pnpm test",
    "bash -c 'pnpm test'",
    "pnpm dlx evil",
    "pnpm test # comment",
    "git -c diff.external=evil diff",
    "pnpm test &&",
  ]) {
    assert.isFalse(cortexDecisionAutoApproved(permissive, "low", command), command);
    assert.equal(assessCortexCommand(command).risk, "high", command);
  }
});

it("auto-approves risk thresholds only for known command families", () => {
  const policy = { autoApproveRisk: "medium" as const, commandAllowlist: [] };
  assert.isTrue(cortexDecisionAutoApproved(policy, "low", "pnpm test"));
  assert.isTrue(cortexDecisionAutoApproved(policy, "low", "pnpm test && pnpm build"));
  assert.isTrue(cortexDecisionAutoApproved(policy, "medium", "git commit -m done"));

  for (const command of [
    "./scripts/deploy.sh",
    "rm notes.txt",
    "find . -delete",
    "some-unknown --flag",
  ]) {
    assert.isFalse(cortexDecisionAutoApproved(policy, "low", command), command);
  }
  // An explicit allowlist remains the escape hatch for a trusted custom command.
  assert.isTrue(
    cortexDecisionAutoApproved(
      { autoApproveRisk: "none", commandAllowlist: ["./scripts/deploy.sh"] },
      "low",
      "./scripts/deploy.sh",
    ),
  );
});

it("classifies command risk conservatively", () => {
  assert.equal(assessCortexCommand("pnpm test").risk, "low");
  assert.equal(assessCortexCommand("git commit -m done").risk, "medium");
  assert.equal(assessCortexCommand("git push origin main").risk, "high");
  assert.equal(assessCortexCommand("rm -rf dist").risk, "destructive");
  assert.equal(assessCortexCommand("find . -delete").risk, "destructive");
  assert.equal(assessCortexCommand("pnpm test > /tmp/out").risk, "high");
  assert.equal(riskFromCommands(["pnpm test", "rm -rf dist"]).risk, "destructive");
});

it("accepts only the exact safe push shape", () => {
  const commit = "a".repeat(40);
  const safe = `git -c remote.origin.mirror=false push --no-follow-tags --recurse-submodules=no origin ${commit}:refs/heads/main`;
  const parsed = parseCortexPushCommand(safe);
  assert.equal(parsed.remote, "origin");
  assert.equal(parsed.commit, commit);
  assert.equal(parsed.destination, "refs/heads/main");

  for (const command of [
    safe.replace("--no-follow-tags ", ""),
    `${safe} --force`,
    `git -c remote.origin.mirror=false push --no-follow-tags --recurse-submodules=no origin :refs/heads/main`,
    `git -c remote.origin.mirror=false push --no-follow-tags --recurse-submodules=no ${commit}:refs/heads/main`,
    safe.replace("origin", "."),
    `${safe}; echo unsafe`,
    `git -c remote.origin.mirror=false push --no-follow-tags --recurse-submodules=no origin ${commit}:refs/tags/v1`,
  ]) {
    assert.throws(() => parseCortexPushCommand(command), /Push cards/);
  }
});

it("shows push destinations without embedded credentials", () => {
  assert.equal(
    publicCortexPushUrl("https://user:secret@example.com/owner/repo.git"),
    "https://example.com/owner/repo.git",
  );
});

const gitResult = (cwd: string, args: ReadonlyArray<string>) =>
  ProcessRunner.ProcessRunner.pipe(
    Effect.flatMap((runner) =>
      runner.run({
        command: "git",
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
        cwd,
        timeout: "30 seconds",
        maxOutputBytes: 1024 * 1024,
        outputMode: "truncate",
      }),
    ),
  );

const setupRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const testRoot = path.resolve(".t3");
  yield* fs.makeDirectory(testRoot, { recursive: true });
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: testRoot,
    prefix: "cortex-decisions-test-",
  });
  const repo = path.join(directory, "project");
  const remote = path.join(directory, "remote.git");
  yield* fs.makeDirectory(repo);
  const git = Effect.fn("CortexDecisionsTest.git")(function* (...args: string[]) {
    const result = yield* gitResult(repo, args);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  });
  yield* git("init", "-b", "main");
  yield* git("init", "--bare", remote);
  yield* git("remote", "add", "origin", remote);
  yield* fs.writeFileString(path.join(repo, "tracked.txt"), "initial\n");
  yield* git("add", "tracked.txt");
  yield* git("commit", "-m", "initial");
  yield* git("push", "-u", "origin", "main");
  yield* fs.writeFileString(path.join(repo, "tracked.txt"), "changed\n");
  yield* git("commit", "-am", "second");
  yield* fs.writeFileString(path.join(repo, "untracked.txt"), "stays local\n");
  return { fs, path, repo, remote, git };
});

const projectFor = (workspaceRoot: string): Project => ({
  id: projectId,
  title: "Decision project",
  workspaceRoot,
  defaultModelSelection: null,
  scripts: [],
  createdAt: at,
  updatedAt: at,
  deletedAt: null,
});

const layerFor = (workspaceRoot: string) => {
  const projectServiceLayer = Layer.mock(ProjectService.ProjectService)({
    getById: () => Effect.succeedSome(projectFor(workspaceRoot)),
  });
  const node = NodeServices.layer;
  const runner = ProcessRunner.layer.pipe(Layer.provide(node));
  const sql = Sqlite.layerMemory.pipe(Layer.provide(node));
  const verification = CortexWorktreeVerification.layer.pipe(
    Layer.provide(Layer.mergeAll(runner, node)),
  );
  // The decision tests only need a proven verdict; the real verifier's filesystem checks are
  // covered by CortexSuccessTransition and CortexWorktreeVerification tests.
  const passingVerification = Layer.effect(
    CortexWorktreeVerification.CortexWorktreeVerification,
    Effect.gen(function* () {
      const real = yield* CortexWorktreeVerification.CortexWorktreeVerification;
      return CortexWorktreeVerification.CortexWorktreeVerification.of({
        capture: real.capture,
        observe: real.observe,
        inspect: (input) =>
          real.observe(input.baseline).pipe(
            Effect.map((snapshot) => ({
              evidence: {
                commands: input.task.verification.map(() => "passed" as const),
                changeTracking: "passed" as const,
                secrets: "passed" as const,
                filePolicy: "passed" as const,
                ...(input.task.requireChanges ? { changes: "passed" as const } : {}),
                ...(input.task.selfCheck ? { selfCheck: "passed" as const } : {}),
              },
              snapshot,
              verdict: { state: "passed" as const, failed: [], unavailable: [] },
              commandFailures: [],
            })),
          ),
      });
    }),
  ).pipe(Layer.provide(verification));
  const executionStore = CortexExecutionStore.layer.pipe(
    Layer.provide(Layer.mergeAll(passingVerification, runner, sql, node)),
  );
  const decisionStore = CortexDecisionStore.layer.pipe(Layer.provide(Layer.mergeAll(sql, node)));
  return CortexDecisions.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(executionStore, decisionStore, runner, projectServiceLayer, node),
    ),
    Layer.provide(transitionLayer),
  );
};

const setupLayer = Layer.mergeAll(
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
  NodeServices.layer,
);

it.effect("gates attempts by risk and resolves attempt cards", () =>
  Effect.gen(function* () {
    const decisions = yield* CortexDecisions.CortexDecisions;
    const attempts = yield* CortexExecutionStore.CortexExecutionStore;

    yield* decisions.updatePolicy({
      projectId,
      policy: { autoApproveRisk: "low", commandAllowlist: [] },
      at,
    });
    const lowTask = taskFor("LOW", ["pnpm test"]);
    yield* attempts.create({ attemptId: "low-1", projectId, task: lowTask, at });
    const low = yield* decisions.createAttemptDecision({
      projectId,
      attemptId: "low-1",
      task: lowTask,
      autoApproveRisk: null,
      at,
    });
    assert.equal(low?.status, "approved");
    assert.equal(low?.risk, "low");
    assert.equal((yield* attempts.get("low-1"))?.status, "approved");

    const mediumTask = taskFor("MEDIUM", ["git commit -m done"]);
    yield* attempts.create({ attemptId: "medium-1", projectId, task: mediumTask, at });
    const medium = yield* decisions.createAttemptDecision({
      projectId,
      attemptId: "medium-1",
      task: mediumTask,
      autoApproveRisk: "medium",
      at,
    });
    assert.equal(medium?.status, "approved");
    assert.equal((yield* attempts.get("medium-1"))?.status, "approved");
    assert.equal((yield* decisions.list(projectId)).policy.autoApproveRisk, "low");

    yield* decisions.updatePolicy({
      projectId,
      policy: { autoApproveRisk: "medium", commandAllowlist: ["git push", "rm -rf"] },
      at,
    });
    const highTask = taskFor("HIGH", ["git push origin main"]);
    yield* attempts.create({ attemptId: "high-1", projectId, task: highTask, at });
    const high = yield* decisions.createAttemptDecision({
      projectId,
      attemptId: "high-1",
      task: highTask,
      autoApproveRisk: "medium",
      at,
    });
    assert.equal(high?.status, "pending");
    assert.equal(high?.risk, "high");
    assert.equal((yield* attempts.get("high-1"))?.status, "awaiting_approval");

    const destructiveTask = taskFor("DESTRUCTIVE", ["rm -rf build"]);
    yield* attempts.create({
      attemptId: "destructive-1",
      projectId,
      task: destructiveTask,
      at,
    });
    const destructive = yield* decisions.createAttemptDecision({
      projectId,
      attemptId: "destructive-1",
      task: destructiveTask,
      autoApproveRisk: "medium",
      at,
    });
    assert.equal(destructive?.status, "pending");
    assert.equal(destructive?.risk, "destructive");

    yield* decisions.updatePolicy({
      projectId,
      policy: { autoApproveRisk: "none", commandAllowlist: [] },
      at,
    });
    const editTask = taskFor("EDIT", ["pnpm test"]);
    yield* attempts.create({ attemptId: "edit-1", projectId, task: editTask, at });
    const editCard = yield* decisions.createAttemptDecision({
      projectId,
      attemptId: "edit-1",
      task: editTask,
      at,
    });
    assert.equal(editCard?.command, "pnpm test");
    const edited = yield* decisions.editCommand({
      projectId,
      decisionId: editCard!.decisionId,
      command: "pnpm test\nrm -rf coverage",
    });
    assert.equal(edited.decision.risk, "destructive");
    assert.equal(edited.decision.command, "pnpm test\nrm -rf coverage");
    assert.deepEqual((yield* attempts.get("edit-1"))?.task.verification, [
      "pnpm test",
      "rm -rf coverage",
    ]);
    const approved = yield* decisions.resolve({
      projectId,
      decisionId: editCard!.decisionId,
      action: "approve",
      actor: "owner",
      at: "2026-01-01T00:01:00.000Z",
    });
    assert.equal(approved.decision.status, "approved");
    assert.equal((yield* attempts.get("edit-1"))?.status, "approved");

    const denyTask = taskFor("DENY", ["pnpm test"]);
    yield* attempts.create({ attemptId: "deny-1", projectId, task: denyTask, at });
    const denyCard = yield* decisions.createAttemptDecision({
      projectId,
      attemptId: "deny-1",
      task: denyTask,
      at,
    });
    const denied = yield* decisions.resolve({
      projectId,
      decisionId: denyCard!.decisionId,
      action: "deny",
      actor: "owner",
      at: "2026-01-01T00:02:00.000Z",
    });
    assert.equal(denied.decision.status, "denied");
    assert.equal((yield* attempts.get("deny-1"))?.status, "rejected");

    const laterTask = taskFor("LATER", ["pnpm test"]);
    yield* attempts.create({ attemptId: "later-1", projectId, task: laterTask, at });
    const laterCard = yield* decisions.createAttemptDecision({
      projectId,
      attemptId: "later-1",
      task: laterTask,
      at,
    });
    const deferred = yield* decisions.resolve({
      projectId,
      decisionId: laterCard!.decisionId,
      action: "later",
      actor: "owner",
      at: "2026-01-01T00:03:00.000Z",
    });
    assert.equal(deferred.decision.status, "deferred");
    assert.equal((yield* attempts.get("later-1"))?.status, "awaiting_approval");

    const listed = yield* decisions.list(projectId);
    assert.equal(listed.policy.autoApproveRisk, "none");
    assert.equal(listed.attention, 2);
    assert.isTrue(
      listed.decisions.some((decision) => decision.decisionId === editCard!.decisionId),
    );
  }).pipe(Effect.provide(layerFor("/unused"))),
);

it.live("creates and resolves a high-impact landing review card", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const repo = yield* setupRepository.pipe(Effect.provide(setupLayer));
      return yield* Effect.gen(function* () {
        const decisions = yield* CortexDecisions.CortexDecisions;
        const attempts = yield* CortexExecutionStore.CortexExecutionStore;
        const landingTask = {
          ...taskFor("LAND", ["git rev-parse --verify HEAD"]),
          impact: 5,
        };
        yield* attempts.create({ attemptId: "land-1", projectId, task: landingTask, at });
        yield* attempts.decide({
          attemptId: "land-1",
          actor: "owner",
          approved: true,
          at,
        });
        const worktree = repo.path.join(repo.path.dirname(repo.repo), "landing-worktree");
        yield* repo.git("worktree", "add", "-b", "landing-worktree", worktree, "HEAD");
        yield* attempts.markRunning({
          attemptId: "land-1",
          threadId: "thread-landing",
          projectRoot: repo.repo,
          worktreePath: worktree,
          at,
        });
        yield* repo.fs.writeFileString(repo.path.join(worktree, "tracked.txt"), "landed\n");
        yield* attempts.beginVerification({ attemptId: "land-1", at });
        yield* attempts.finishVerification({ attemptId: "land-1", at });
        assert.equal((yield* attempts.get("land-1"))?.status, "verified");

        const card = yield* decisions.createLandingDecision({
          projectId,
          attemptId: "land-1",
          task: landingTask,
          at,
        });
        assert.equal(card?.kind, "landing");
        assert.equal(card?.status, "pending");
        assert.include(card?.diff ?? "", "diff --git");
        assert.equal(card?.verification?.state, "passed");

        const later = yield* decisions.resolve({
          projectId,
          decisionId: card!.decisionId,
          action: "later",
          actor: "owner",
          at: "2026-01-01T00:03:30.000Z",
        });
        assert.equal(later.decision.status, "pending");
        assert.equal(
          (yield* decisions.findLatestLandingForAttempt(projectId, "land-1"))?.status,
          "pending",
        );

        // A card deferred by an older release is reopened by startup reconciliation.
        const decisionStore = yield* CortexDecisionStore.CortexDecisionStore;
        yield* decisionStore.reconcileStatus({
          decisionId: card!.decisionId,
          status: "deferred",
          note: "Deferred by an older release.",
          at,
        });
        yield* decisions.reconcile("2026-01-01T00:03:45.000Z");
        assert.equal(
          (yield* decisions.findLatestLandingForAttempt(projectId, "land-1"))?.status,
          "pending",
        );

        const approved = yield* decisions.resolve({
          projectId,
          decisionId: card!.decisionId,
          action: "approve",
          actor: "owner",
          at: "2026-01-01T00:04:00.000Z",
        });
        assert.equal(approved.decision.status, "executed");

        const lowTask = taskFor("LOW-LAND", ["pnpm test"]);
        yield* attempts.create({ attemptId: "low-land-1", projectId, task: lowTask, at });
        assert.isNull(
          yield* decisions.createLandingDecision({
            projectId,
            attemptId: "low-land-1",
            task: lowTask,
            at,
          }),
        );

        const deniedReview = yield* decisionStore.create({
          projectId,
          attemptId: "denied-land-1",
          kind: "landing",
          risk: "high",
          riskReasons: ["high-impact plan task"],
          title: "Land denied task?",
          detail: "Review verified work.",
          command: "land verified worktree",
          at,
        });
        yield* decisionStore.resolve({
          decisionId: deniedReview.decisionId,
          status: "denied",
          note: "Not yet.",
          at,
        });
        const reopened = yield* decisions.createLandingDecision({
          projectId,
          attemptId: "denied-land-1",
          task: { ...landingTask, key: "DENIED" },
          at,
        });
        assert.notEqual(reopened?.decisionId, deniedReview.decisionId);
        assert.equal(reopened?.status, "pending");
        assert.equal(
          (yield* decisions.findLatestLandingForAttempt(projectId, "denied-land-1"))?.decisionId,
          reopened?.decisionId,
        );
      }).pipe(Effect.provide(layerFor(repo.repo)));
    }),
  ),
);

it.effect("rolls back an attempt decision when the card write fails", () =>
  Effect.gen(function* () {
    const decisions = yield* CortexDecisions.CortexDecisions;
    const attempts = yield* CortexExecutionStore.CortexExecutionStore;
    const decisionStore = yield* CortexDecisionStore.CortexDecisionStore;

    const task = taskFor("ATOMIC", ["pnpm test"]);
    yield* attempts.create({ attemptId: "atomic-1", projectId, task, at });
    const card = yield* decisions.createAttemptDecision({
      projectId,
      attemptId: "atomic-1",
      task,
      at,
    });
    assert.equal(card?.status, "pending");

    const failed = yield* Effect.exit(
      decisionStore.withTransaction(
        Effect.gen(function* () {
          yield* attempts.decide({
            attemptId: "atomic-1",
            actor: "owner",
            approved: true,
            at,
            notify: false,
          });
          return yield* Effect.fail("the card write failed");
        }),
      ),
    );
    assert.isTrue(Exit.isFailure(failed));
    assert.equal((yield* attempts.get("atomic-1"))?.status, "awaiting_approval");
    assert.equal((yield* decisionStore.get(card!.decisionId))?.status, "pending");
  }).pipe(Effect.provide(layerFor("/unused"))),
);

it.effect("keeps compound and unverifiable verification commands pending", () =>
  Effect.gen(function* () {
    const decisions = yield* CortexDecisions.CortexDecisions;
    const attempts = yield* CortexExecutionStore.CortexExecutionStore;

    yield* decisions.updatePolicy({
      projectId,
      policy: { autoApproveRisk: "none", commandAllowlist: ["pnpm test"] },
      at,
    });
    // The first segment is allowlisted, but the second is neither allowlisted nor proven safe.
    const compoundTask = taskFor("COMPOUND", ["pnpm test", "curl https://example.test"]);
    yield* attempts.create({
      attemptId: "compound-1",
      projectId,
      task: compoundTask,
      at,
    });
    const compound = yield* decisions.createAttemptDecision({
      projectId,
      attemptId: "compound-1",
      task: compoundTask,
      autoApproveRisk: "medium",
      at,
    });
    assert.equal(compound?.status, "pending");
    assert.equal(compound?.risk, "medium");
    assert.equal((yield* attempts.get("compound-1"))?.status, "awaiting_approval");

    yield* decisions.updatePolicy({
      projectId,
      policy: { autoApproveRisk: "medium", commandAllowlist: [] },
      at,
    });
    // Redirection looks low risk to the pattern list, but is a construct the policy rejects.
    const redirectedTask = taskFor("REDIRECTED", ["pnpm test > /tmp/out"]);
    yield* attempts.create({
      attemptId: "redirected-1",
      projectId,
      task: redirectedTask,
      at,
    });
    const redirected = yield* decisions.createAttemptDecision({
      projectId,
      attemptId: "redirected-1",
      task: redirectedTask,
      at,
    });
    assert.equal(redirected?.status, "pending");
    assert.equal(redirected?.risk, "high");
    assert.equal((yield* attempts.get("redirected-1"))?.status, "awaiting_approval");
  }).pipe(Effect.provide(layerFor("/unused"))),
);

it.live("pushes only the approved pinned commit and leaves uncommitted files local", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const repo = yield* setupRepository.pipe(Effect.provide(setupLayer));
      return yield* Effect.gen(function* () {
        const decisions = yield* CortexDecisions.CortexDecisions;

        const pending = yield* decisions.requestPush({ projectId, at });
        const card = pending.decision;
        const head = yield* repo.git("rev-parse", "HEAD");
        assert.equal(card.kind, "git_push");
        assert.equal(card.risk, "high");
        assert.equal(card.status, "pending");
        assert.equal(card.pushRemote, "origin");
        assert.equal(
          card.command,
          `git -c remote.origin.mirror=false push --no-follow-tags --recurse-submodules=no origin ${head}:refs/heads/main`,
        );
        assert.match(card.staysLocal ?? "", /untracked\.txt/);

        const retarget = yield* Effect.exit(
          decisions.editCommand({
            projectId,
            decisionId: card.decisionId,
            command: `git -c remote.other.mirror=false push --no-follow-tags --recurse-submodules=no other ${head}:refs/heads/main`,
          }),
        );
        assert.isTrue(Exit.isFailure(retarget));
        const rebranch = yield* Effect.exit(
          decisions.editCommand({
            projectId,
            decisionId: card.decisionId,
            command: card.command.replace(":refs/heads/main", ":refs/heads/other"),
          }),
        );
        assert.isTrue(Exit.isFailure(rebranch));
        const forced = yield* Effect.exit(
          decisions.editCommand({
            projectId,
            decisionId: card.decisionId,
            command: `${card.command} --force`,
          }),
        );
        assert.isTrue(Exit.isFailure(forced));

        const approved = yield* decisions.resolve({
          projectId,
          decisionId: card.decisionId,
          action: "approve",
          actor: "owner",
          at: "2026-01-01T00:05:00.000Z",
        });
        assert.equal(approved.decision.status, "executed");

        const remoteHead = yield* repo.git(
          "--git-dir",
          repo.remote,
          "rev-parse",
          "refs/heads/main",
        );
        assert.equal(remoteHead, head);
        const remoteFiles = yield* repo.git(
          "--git-dir",
          repo.remote,
          "ls-tree",
          "-r",
          "--name-only",
          "refs/heads/main",
        );
        assert.include(remoteFiles.split("\n"), "tracked.txt");
        assert.notInclude(remoteFiles.split("\n"), "untracked.txt");
        assert.include(
          (yield* repo.git("status", "--porcelain", "--untracked-files=all")).split("\n"),
          "?? untracked.txt",
        );
      }).pipe(Effect.provide(layerFor(repo.repo)));
    }),
  ),
);
