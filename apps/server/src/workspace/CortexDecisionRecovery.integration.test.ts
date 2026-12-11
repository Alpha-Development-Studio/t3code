import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { Project } from "@t3tools/contracts";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as CortexDecisionRecovery from "./CortexDecisionRecovery.ts";
import * as CortexDecisionStore from "./CortexDecisionStore.ts";
import * as CortexDecisions from "./CortexDecisions.ts";
import * as CortexExecutionRecovery from "./CortexExecutionRecovery.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexSuccessTransition from "./CortexSuccessTransition.ts";

const projectId = ProjectId.make("project:decision-recovery");
const at = "2026-01-01T00:00:00.000Z";

const task = {
  key: "P1",
  title: "Example",
  prompt: "Example",
  dependsOn: [],
  verification: [],
  taskType: "coding",
  impact: 3,
  selfCheck: false,
  requireChanges: false,
  crossReview: false,
} as const;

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
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cortex-decisions-" });
  const repo = path.join(directory, "project");
  const remote = path.join(directory, "remote.git");
  yield* fs.makeDirectory(repo);
  const git = Effect.fn("CortexDecisionRecoveryTest.git")(function* (...args: string[]) {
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
  yield* fs.writeFileString(path.join(repo, "tracked.txt"), "pushed\n");
  yield* git("commit", "-am", "pushed");
  const pushedHead = yield* git("rev-parse", "HEAD");
  yield* git("push", "-u", "origin", "main");
  yield* fs.writeFileString(path.join(repo, "tracked.txt"), "local\n");
  yield* git("commit", "-am", "local");
  const localHead = yield* git("rev-parse", "HEAD");
  return { fs, path, repo, remote, pushedHead, localHead, git };
});

const projectFor = (workspaceRoot: string): Project => ({
  id: projectId,
  title: "Decision recovery project",
  workspaceRoot,
  defaultModelSelection: null,
  scripts: [],
  createdAt: at,
  updatedAt: at,
  deletedAt: null,
});

const pushCommand = (commit: string) =>
  `git -c remote.origin.mirror=false push --no-follow-tags --recurse-submodules=no origin ${commit}:refs/heads/main`;

const setupServices = Layer.mergeAll(
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
  NodeServices.layer,
);

const serverLayer = (dbPath: string, workspaceRoot: string) => {
  const node = NodeServices.layer;
  const runner = ProcessRunner.layer.pipe(Layer.provide(node));
  const sql = Sqlite.layerFromPath(dbPath).pipe(Layer.provide(node));
  const projectService = Layer.mock(ProjectService.ProjectService)({
    getById: () => Effect.succeedSome(projectFor(workspaceRoot)),
  });
  const data = CortexExecutionRecovery.layer.pipe(
    Layer.provideMerge(sql),
    Layer.provide(runner),
    Layer.provide(node),
  );
  const decisionStore = CortexDecisionStore.layer.pipe(Layer.provide(sql), Layer.provide(node));
  const transition = Layer.mock(CortexSuccessTransition.CortexSuccessTransition)({
    review: () =>
      Effect.succeed({
        diff: "diff --git a/example.ts b/example.ts",
        verification: { state: "passed" as const, failed: [], unavailable: [] },
      }),
    land: () => Effect.die("landing is covered by CortexSuccessTransition tests"),
    undo: () => Effect.die("undo is covered by CortexSuccessTransition tests"),
  });
  const decisions = CortexDecisions.layer.pipe(
    Layer.provideMerge(data),
    Layer.provideMerge(decisionStore),
    Layer.provide(transition),
    Layer.provide(runner),
    Layer.provide(projectService),
  );
  return Layer.mergeAll(CortexDecisionRecovery.layer.pipe(Layer.provide(decisions)), decisions);
};

it.live("reconciles attempt cards and approved pushes left by a crashed process", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const repo = yield* setupRepository.pipe(Effect.provide(setupServices));
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cortex-reconcile-" });
      const dbPath = path.join(directory, "state.sqlite");
      const seedLayer = Sqlite.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const attempt = (attemptId: string, status: string, approvalBy: string | null) => {
          const taskJson = JSON.stringify({ ...task, key: attemptId });
          return sql`INSERT INTO cortex_execution_attempts
            (attempt_id, project_id, task_key, task_json, status, approval_by, approval_at,
              created_at, updated_at)
            VALUES (${attemptId}, ${projectId}, ${attemptId}, ${taskJson}, ${status},
              ${approvalBy}, ${approvalBy === null ? null : at}, ${at}, ${at})`;
        };
        const attemptCard = (
          decisionId: string,
          attemptId: string,
          status: "pending" | "approved" | "denied",
        ) =>
          sql`INSERT INTO cortex_decisions
            (decision_id, project_id, attempt_id, kind, risk, risk_reasons_json, title, detail,
              command, stays_local, push_remote, push_destination, status, created_at,
              resolved_at, resolution_note)
            VALUES (${decisionId}, ${projectId}, ${attemptId}, 'attempt_run', 'low',
              '["test"]', 'Run the task?', 'Test card.', 'pnpm test', 'Stays local.', null, null,
              ${status}, ${at}, ${status === "pending" ? null : at}, null)`;

        yield* attempt("attempt-approved", "approved", "owner");
        yield* attempt("attempt-awaiting", "awaiting_approval", null);
        yield* attempt("attempt-rejected", "rejected", "owner");
        yield* attemptCard("card-approved", "attempt-approved", "pending");
        yield* attemptCard("card-awaiting", "attempt-awaiting", "pending");
        yield* attemptCard("card-rejected", "attempt-rejected", "pending");

        const pushCard = (decisionId: string, commit: string) =>
          sql`INSERT INTO cortex_decisions
            (decision_id, project_id, attempt_id, kind, risk, risk_reasons_json, title, detail,
              command, stays_local, push_remote, push_destination, status, created_at,
              resolved_at, resolution_note)
            VALUES (${decisionId}, ${projectId}, null, 'git_push', 'high',
              '["publishes commits"]', 'Push main?', 'Test push.', ${pushCommand(commit)},
              'Only the pinned commit is pushed.', 'origin', ${repo.remote}, 'approved', ${at},
              ${at}, 'Approved; push started.')`;
        yield* pushCard("card-push-confirmed", repo.pushedHead);
        yield* pushCard("card-push-lost", repo.localHead);
      }).pipe(Effect.provide(seedLayer));

      const layer = serverLayer(dbPath, repo.repo);
      yield* Effect.gen(function* () {
        const decisions = yield* CortexDecisionStore.CortexDecisionStore;
        const attempts = yield* CortexExecutionStore.CortexExecutionStore;
        const cards = yield* decisions.listByProject(projectId);
        const byId = new Map(cards.map((card) => [card.decisionId, card]));

        assert.equal(byId.get("card-approved")?.status, "approved");
        assert.equal(byId.get("card-awaiting")?.status, "failed");
        assert.equal(byId.get("card-rejected")?.status, "denied");
        assert.equal(byId.get("card-push-confirmed")?.status, "executed");
        assert.equal(byId.get("card-push-lost")?.status, "failed");
        assert.equal((yield* attempts.get("attempt-approved"))?.status, "interrupted");
        assert.equal((yield* attempts.get("attempt-awaiting"))?.status, "interrupted");
        assert.equal((yield* attempts.get("attempt-rejected"))?.status, "rejected");
        assert.match(byId.get("card-approved")?.resolutionNote ?? "", /startup/);
        assert.match(byId.get("card-awaiting")?.resolutionNote ?? "", /restart/);
        assert.match(byId.get("card-push-confirmed")?.resolutionNote ?? "", /confirmed/);
        assert.match(byId.get("card-push-lost")?.resolutionNote ?? "", /did not reach/);
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
