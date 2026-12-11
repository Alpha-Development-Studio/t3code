import {
  CortexExecutionLanding,
  type CortexExecutionLandingFailure,
  type CortexExecutionVerification,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { cortexVerificationSummary } from "./CortexAttemptSummary.ts";
import {
  cortexPlanTaskMatchesSnapshot,
  markCortexPlanTaskComplete,
  previewCortexPlan,
} from "./CortexPlan.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexWorktreeVerification from "./CortexWorktreeVerification.ts";

const PLAN_PATH = ".cortex/plan.md";
const CHANGELOG_PATH = ".cortex/changelog.md";
const CHECKPOINT_DIRECTORY = ".cortex/checkpoints";
const REVIEW_DIFF_LIMIT = 64 * 1024;

interface StoredBaseline {
  readonly projectRoot: string;
  readonly worktreeRoot: string;
  readonly commonGitDirectory: string;
  readonly projectGitDirectory: string;
  readonly worktreeGitDirectory: string;
  readonly head: string;
}

interface StoredSnapshot {
  readonly head: string;
  readonly changedPaths: ReadonlyArray<string>;
  readonly digest: string;
}

interface LandingCheckpoint {
  readonly version: 1;
  readonly state: "landed" | "undone";
  readonly attemptId: string;
  readonly projectId: string;
  readonly taskKey: string;
  readonly title: string;
  readonly landedAt: string;
  readonly undoneAt?: string;
  readonly projectHead: string;
  readonly worktreeCommit: string | null;
  readonly beforeStash: string;
  readonly afterState: string;
  readonly plan: {
    readonly path: string;
    readonly before: string;
    readonly after: string;
  };
  readonly changelog: {
    readonly path: string;
    readonly before: string | null;
    readonly after: string;
  };
}

export class CortexSuccessTransitionError extends Schema.TaggedError<CortexSuccessTransitionError>()(
  "CortexSuccessTransitionError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Cortex ${this.operation} failed: ${this.detail}`;
  }
}

const failure = (operation: string, detail: string, cause?: unknown) =>
  new CortexSuccessTransitionError({
    operation,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

/** Classifies the first blocking precondition so the attempt can suggest a real recovery. */
export const classifyCortexLandingFailure = (
  detail: string,
  failedAt: string,
): CortexExecutionLandingFailure => {
  if (detail.includes("project HEAD moved")) {
    return { code: "project_head_changed", message: detail, failedAt, recovery: "restart_attempt" };
  }
  if (
    detail.includes("worktree changed") ||
    detail.includes("isolated worktree") ||
    detail.includes("worktree snapshot") ||
    detail.includes("worktree status")
  ) {
    return { code: "worktree_changed", message: detail, failedAt, recovery: "restart_attempt" };
  }
  if (
    detail.includes("plan is unavailable") ||
    detail.includes("plan task is no longer open") ||
    detail.includes("plan task could not be marked complete")
  ) {
    return { code: "plan_changed", message: detail, failedAt, recovery: "repair_plan" };
  }
  if (detail.includes("could not be staged into the project")) {
    return { code: "landing_conflict", message: detail, failedAt, recovery: "retry_landing" };
  }
  if (
    detail.includes("execution attempt was not found") ||
    detail.includes("Only a verified attempt") ||
    detail.includes("already been landed") ||
    detail.includes("project was not found")
  ) {
    return { code: "attempt_state_changed", message: detail, failedAt, recovery: "none" };
  }
  if (detail.startsWith("Could not ")) {
    return { code: "git_state_unavailable", message: detail, failedAt, recovery: "retry_landing" };
  }
  return { code: "unknown", message: detail, failedAt, recovery: "retry_landing" };
};

const parseJson = (value: string | null): unknown => {
  if (value === null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
};

const parseBaseline = (value: string | null): StoredBaseline | null => {
  const parsed = parseJson(value);
  if (typeof parsed !== "object" || parsed === null) return null;
  const candidate = parsed as Record<string, unknown>;
  if (
    typeof candidate.projectRoot !== "string" ||
    typeof candidate.worktreeRoot !== "string" ||
    typeof candidate.commonGitDirectory !== "string" ||
    typeof candidate.projectGitDirectory !== "string" ||
    typeof candidate.worktreeGitDirectory !== "string" ||
    typeof candidate.head !== "string"
  )
    return null;
  return {
    projectRoot: candidate.projectRoot,
    worktreeRoot: candidate.worktreeRoot,
    commonGitDirectory: candidate.commonGitDirectory,
    projectGitDirectory: candidate.projectGitDirectory,
    worktreeGitDirectory: candidate.worktreeGitDirectory,
    head: candidate.head,
  };
};

const parseSnapshot = (value: string | null): StoredSnapshot | null => {
  const parsed = parseJson(value);
  if (typeof parsed !== "object" || parsed === null) return null;
  const snapshot = (parsed as { readonly snapshot?: unknown }).snapshot;
  if (typeof snapshot !== "object" || snapshot === null) return null;
  const candidate = snapshot as Record<string, unknown>;
  if (
    typeof candidate.head !== "string" ||
    typeof candidate.digest !== "string" ||
    !Array.isArray(candidate.changedPaths) ||
    candidate.changedPaths.some((path) => typeof path !== "string")
  )
    return null;
  return {
    head: candidate.head,
    digest: candidate.digest,
    changedPaths: candidate.changedPaths as string[],
  };
};

const decodeLanding = Schema.decodeUnknownSync(CortexExecutionLanding);

const parseLanding = (value: string | null): CortexExecutionLanding | null => {
  const parsed = parseJson(value);
  if (typeof parsed !== "object" || parsed === null) return null;
  try {
    return decodeLanding(parsed);
  } catch {
    return null;
  }
};

const parseCheckpoint = (value: string | null): LandingCheckpoint | null => {
  const parsed = parseJson(value);
  if (typeof parsed !== "object" || parsed === null) return null;
  const candidate = parsed as Record<string, unknown>;
  const plan = candidate.plan;
  const changelog = candidate.changelog;
  if (
    candidate.version !== 1 ||
    (candidate.state !== "landed" && candidate.state !== "undone") ||
    typeof candidate.attemptId !== "string" ||
    typeof candidate.projectId !== "string" ||
    typeof candidate.taskKey !== "string" ||
    typeof candidate.title !== "string" ||
    typeof candidate.landedAt !== "string" ||
    (candidate.undoneAt !== undefined && typeof candidate.undoneAt !== "string") ||
    typeof candidate.projectHead !== "string" ||
    (candidate.worktreeCommit !== null && typeof candidate.worktreeCommit !== "string") ||
    typeof candidate.beforeStash !== "string" ||
    typeof candidate.afterState !== "string" ||
    typeof plan !== "object" ||
    plan === null ||
    typeof (plan as Record<string, unknown>).path !== "string" ||
    typeof (plan as Record<string, unknown>).before !== "string" ||
    typeof (plan as Record<string, unknown>).after !== "string" ||
    typeof changelog !== "object" ||
    changelog === null ||
    typeof (changelog as Record<string, unknown>).path !== "string" ||
    ((changelog as Record<string, unknown>).before !== null &&
      typeof (changelog as Record<string, unknown>).before !== "string") ||
    typeof (changelog as Record<string, unknown>).after !== "string"
  )
    return null;
  return candidate as unknown as LandingCheckpoint;
};

const { sameSnapshot } = CortexWorktreeVerification;

const checkpointRelativePath = (attemptId: string) =>
  `${CHECKPOINT_DIRECTORY}/${encodeURIComponent(attemptId)}.json`;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export class CortexSuccessTransition extends Context.Service<
  CortexSuccessTransition,
  {
    readonly review: (input: {
      readonly projectId: ProjectId;
      readonly attemptId: string;
      readonly at: string;
    }) => Effect.Effect<
      { readonly diff: string; readonly verification: CortexExecutionVerification },
      CortexSuccessTransitionError
    >;
    readonly land: (input: {
      readonly projectId: ProjectId;
      readonly attemptId: string;
      readonly at: string;
    }) => Effect.Effect<CortexExecutionLanding, CortexSuccessTransitionError>;
    readonly undo: (input: {
      readonly projectId: ProjectId;
      readonly attemptId: string;
      readonly at: string;
    }) => Effect.Effect<CortexExecutionLanding, CortexSuccessTransitionError>;
  }
>()("t3/workspace/CortexSuccessTransition") {}

const make = Effect.gen(function* () {
  const store = yield* CortexExecutionStore.CortexExecutionStore;
  const verifier = yield* CortexWorktreeVerification.CortexWorktreeVerification;
  const projectService = yield* ProjectService.ProjectService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const readOptional = Effect.fn("CortexSuccessTransition.readOptional")(function* (
    absolutePath: string,
    operation: string,
  ) {
    const exists = yield* fs
      .exists(absolutePath)
      .pipe(
        Effect.mapError((cause) => failure(operation, `Could not inspect ${absolutePath}.`, cause)),
      );
    if (!exists) return null;
    return yield* fs
      .readFileString(absolutePath)
      .pipe(
        Effect.mapError((cause) => failure(operation, `Could not read ${absolutePath}.`, cause)),
      );
  });

  const writeText = Effect.fn("CortexSuccessTransition.writeText")(function* (
    absolutePath: string,
    contents: string,
    operation: string,
  ) {
    yield* fs
      .makeDirectory(path.dirname(absolutePath), { recursive: true })
      .pipe(
        Effect.mapError((cause) =>
          failure(operation, `Could not create ${path.dirname(absolutePath)}.`, cause),
        ),
      );
    yield* fs
      .writeFileString(absolutePath, contents)
      .pipe(
        Effect.mapError((cause) => failure(operation, `Could not write ${absolutePath}.`, cause)),
      );
  });

  const git = Effect.fn("CortexSuccessTransition.git")(
    function* (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) {
      const result = yield* runner.run({
        command: "git",
        args: ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
        cwd,
        ...(env === undefined ? {} : { env }),
        timeout: "30 seconds",
        maxOutputBytes: 1024 * 1024,
      });
      if (
        result.code !== 0 ||
        result.timedOut ||
        result.stdoutTruncated ||
        result.stdoutInvalidUtf8
      )
        return null;
      return result.stdout;
    },
    Effect.orElseSucceed(() => null),
  );

  const gitText = Effect.fn("CortexSuccessTransition.gitText")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    env?: NodeJS.ProcessEnv,
  ) {
    return (yield* git(cwd, args, env))?.trim() ?? null;
  });

  const captureStash = Effect.fn("CortexSuccessTransition.captureStash")(function* (
    projectRoot: string,
  ) {
    const value = yield* gitText(projectRoot, [
      "-c",
      "user.name=Cortex",
      "-c",
      "user.email=cortex@localhost",
      "stash",
      "create",
    ]);
    if (value === null) return null;
    return value;
  });

  /**
   * Builds the landing commit from a temporary index. The verified worktree keeps its HEAD and
   * status, so a landing that fails after committing can be retried without failing verification.
   */
  const commitVerifiedWorktree = Effect.fn("CortexSuccessTransition.commitVerifiedWorktree")(
    function* (input: {
      readonly baseline: StoredBaseline;
      readonly attemptId: string;
      readonly title: string;
      readonly indexPath: string;
    }) {
      const env = { GIT_INDEX_FILE: input.indexPath };
      yield* fs
        .makeDirectory(path.dirname(input.indexPath), { recursive: true })
        .pipe(
          Effect.mapError((cause) =>
            failure("land", "Could not prepare the landing index.", cause),
          ),
        );
      yield* fs.remove(input.indexPath, { force: true }).pipe(Effect.ignore);
      return yield* Effect.gen(function* () {
        if (
          (yield* git(input.baseline.worktreeRoot, ["read-tree", input.baseline.head], env)) ===
          null
        )
          return yield* failure("land", "Could not read the verified worktree index.");
        if ((yield* git(input.baseline.worktreeRoot, ["add", "-A"], env)) === null)
          return yield* failure("land", "Could not stage the verified worktree.");
        const tree = yield* gitText(input.baseline.worktreeRoot, ["write-tree"], env);
        if (tree === null)
          return yield* failure("land", "Could not write the verified worktree tree.");
        const commit = yield* gitText(
          input.baseline.worktreeRoot,
          [
            "-c",
            "user.name=Cortex",
            "-c",
            "user.email=cortex@localhost",
            "commit-tree",
            tree,
            "-p",
            input.baseline.head,
            "-m",
            `Cortex attempt ${input.attemptId}: ${input.title}`,
          ],
          env,
        );
        if (commit === null)
          return yield* failure("land", "Could not commit the verified worktree.");
        return commit;
      }).pipe(Effect.ensuring(fs.remove(input.indexPath, { force: true }).pipe(Effect.ignore)));
    },
  );

  const projectState = Effect.fn("CortexSuccessTransition.projectState")(function* (
    projectRoot: string,
  ) {
    const status = yield* git(projectRoot, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--",
      ".",
      ":(exclude).cortex/checkpoints",
    ]);
    const diff = yield* git(projectRoot, [
      "diff",
      "HEAD",
      "--binary",
      "--",
      ".",
      ":(exclude).cortex/checkpoints",
    ]);
    if (status === null || diff === null) return null;
    return `${status}\u0000${diff}`;
  });

  const readProjectPlan = Effect.fn("CortexSuccessTransition.readProjectPlan")(function* (
    projectRoot: string,
    operation: string,
  ) {
    const planPath = path.join(projectRoot, PLAN_PATH);
    const contents = yield* readOptional(planPath, operation);
    if (contents === null) return null;
    const preview = previewCortexPlan(contents);
    if (preview.validationError !== null) return null;
    return { contents, preview, planPath };
  });

  const restoreBefore = Effect.fn("CortexSuccessTransition.restoreBefore")(function* (input: {
    readonly projectRoot: string;
    readonly head: string;
    readonly beforeStash: string;
    readonly planPath: string;
    readonly beforePlan: string;
    readonly changelogPath: string;
    readonly beforeChangelog: string | null;
    readonly checkpointPath: string;
  }) {
    yield* git(input.projectRoot, ["reset", "--hard", input.head]).pipe(Effect.ignore);
    if (input.beforeStash !== "")
      yield* git(input.projectRoot, ["stash", "apply", "--index", input.beforeStash]).pipe(
        Effect.ignore,
      );
    yield* writeText(input.planPath, input.beforePlan, "rollback").pipe(Effect.ignore);
    if (input.beforeChangelog === null)
      yield* fs.remove(input.changelogPath, { force: true }).pipe(Effect.ignore);
    else
      yield* writeText(input.changelogPath, input.beforeChangelog, "rollback").pipe(Effect.ignore);
    yield* fs.remove(input.checkpointPath, { force: true }).pipe(Effect.ignore);
  });

  const land: CortexSuccessTransition["Service"]["land"] = Effect.fn(
    "CortexSuccessTransition.land",
  )(function* (input) {
    const attempt = yield* store
      .get(input.attemptId)
      .pipe(
        Effect.mapError((cause) => failure("land", "Could not read the execution attempt.", cause)),
      );
    if (!attempt || attempt.project_id !== input.projectId)
      return yield* failure("land", "The execution attempt was not found for this project.");
    if (attempt.status !== "verified")
      return yield* failure("land", "Only a verified attempt can be landed.");
    if (attempt.landing_json !== null)
      return yield* failure("land", "This attempt has already been landed.");
    if (attempt.worktree_path === null || attempt.baseline_json === null)
      return yield* failure("land", "The verified attempt has no isolated worktree.");
    const baseline = parseBaseline(attempt.baseline_json);
    const verifiedSnapshot = parseSnapshot(attempt.verification_json);
    if (baseline === null || verifiedSnapshot === null)
      return yield* failure("land", "The verified worktree snapshot could not be read.");
    const project = yield* projectService
      .getById(input.projectId)
      .pipe(Effect.mapError((cause) => failure("land", "Could not read the project.", cause)));
    if (Option.isNone(project)) return yield* failure("land", "The project was not found.");
    const projectRoot = project.value.workspaceRoot;
    const projectHead = yield* gitText(projectRoot, ["rev-parse", "--verify", "HEAD"]);
    if (projectHead === null || projectHead !== baseline.head)
      return yield* failure("land", "The project HEAD moved after this attempt was verified.");
    const currentSnapshot = yield* verifier.observe(baseline);
    if (currentSnapshot === null || !sameSnapshot(currentSnapshot, verifiedSnapshot))
      return yield* failure("land", "The attempt worktree changed after verification.");

    const plan = yield* readProjectPlan(projectRoot, "land");
    if (plan === null) return yield* failure("land", "The Cortex plan is unavailable or invalid.");
    const task = plan.preview.tasks.find((candidate) => candidate.key === attempt.task_key);
    if (
      !task ||
      plan.preview.completed.includes(attempt.task_key) ||
      !cortexPlanTaskMatchesSnapshot(task, attempt.task)
    )
      return yield* failure("land", "The plan task is no longer open.");

    const changelogPath = path.join(projectRoot, CHANGELOG_PATH);
    const beforeChangelog = yield* readOptional(changelogPath, "land");
    const beforeStash = yield* captureStash(projectRoot);
    if (beforeStash === null)
      return yield* failure("land", "Could not capture the project's pre-landing Git state.");

    const checkpointPath = path.join(
      projectRoot,
      CHECKPOINT_DIRECTORY,
      `${encodeURIComponent(input.attemptId)}.json`,
    );
    const landingIndexPath = path.join(
      projectRoot,
      CHECKPOINT_DIRECTORY,
      `${encodeURIComponent(input.attemptId)}.landing.index`,
    );
    const worktreeStatus = yield* git(baseline.worktreeRoot, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]);
    if (worktreeStatus === null)
      return yield* failure("land", "Could not read the verified worktree status.");

    const worktreeCommit =
      worktreeStatus === ""
        ? null
        : yield* commitVerifiedWorktree({
            baseline,
            attemptId: input.attemptId,
            title: task.title,
            indexPath: landingIndexPath,
          });
    if (worktreeCommit !== null) {
      const merge = yield* git(projectRoot, [
        "-c",
        "user.name=Cortex",
        "-c",
        "user.email=cortex@localhost",
        "merge",
        "--no-ff",
        "--no-commit",
        worktreeCommit,
      ]);
      if (merge === null) {
        yield* git(projectRoot, ["merge", "--abort"]).pipe(Effect.ignore);
        return yield* failure(
          "land",
          "The verified worktree could not be staged into the project.",
        );
      }
    }

    const checkpointRelative = checkpointRelativePath(input.attemptId);
    const apply = Effect.gen(function* () {
      const currentPlan = yield* readProjectPlan(projectRoot, "land");
      if (currentPlan === null)
        return yield* failure("land", "The Cortex plan is unavailable after staging.");
      const afterPlan = markCortexPlanTaskComplete(currentPlan.contents, attempt.task_key);
      const afterPreview = previewCortexPlan(afterPlan);
      if (!afterPreview.completed.includes(attempt.task_key))
        return yield* failure("land", "The plan task could not be marked complete.");
      yield* writeText(currentPlan.planPath, afterPlan, "land");

      const entry = `- ${input.at.slice(0, 10)} ${input.attemptId} · ${attempt.task_key} ${task.title} · verified · ${checkpointRelative}`;
      const afterChangelog =
        beforeChangelog === null
          ? `# Cortex changelog\n\n${entry}\n`
          : `${beforeChangelog}${beforeChangelog.endsWith("\n") ? "" : "\n"}${entry}\n`;
      yield* writeText(changelogPath, afterChangelog, "land");

      const afterState = yield* projectState(projectRoot);
      if (afterState === null)
        return yield* failure("land", "Could not capture the project's post-landing Git state.");
      const checkpoint: LandingCheckpoint = {
        version: 1,
        state: "landed",
        attemptId: input.attemptId,
        projectId: input.projectId,
        taskKey: attempt.task_key,
        title: task.title,
        landedAt: input.at,
        projectHead: baseline.head,
        worktreeCommit,
        beforeStash,
        afterState,
        plan: { path: PLAN_PATH, before: plan.contents, after: afterPlan },
        changelog: {
          path: CHANGELOG_PATH,
          before: beforeChangelog,
          after: afterChangelog,
        },
      };
      yield* writeText(checkpointPath, `${encodeJson(checkpoint)}\n`, "land");
      const landing: CortexExecutionLanding = {
        state: "landed",
        landedAt: input.at,
        checkpointPath: checkpointRelative,
        projectHead: baseline.head,
        worktreeCommit,
      };
      yield* store
        .markLanded({
          attemptId: input.attemptId,
          landingJson: encodeJson(landing),
          at: input.at,
        })
        .pipe(Effect.mapError((cause) => failure("land", "Could not record the landing.", cause)));
      return landing;
    });
    return yield* apply.pipe(
      Effect.catchCause((cause) =>
        restoreBefore({
          projectRoot,
          head: baseline.head,
          beforeStash,
          planPath: plan.planPath,
          beforePlan: plan.contents,
          changelogPath,
          beforeChangelog,
          checkpointPath,
        }).pipe(Effect.andThen(Effect.failCause(cause))),
      ),
    );
  });

  const undo: CortexSuccessTransition["Service"]["undo"] = Effect.fn(
    "CortexSuccessTransition.undo",
  )(function* (input) {
    const attempt = yield* store
      .get(input.attemptId)
      .pipe(
        Effect.mapError((cause) => failure("undo", "Could not read the execution attempt.", cause)),
      );
    if (!attempt || attempt.project_id !== input.projectId)
      return yield* failure("undo", "The execution attempt was not found for this project.");
    if (attempt.status !== "verified")
      return yield* failure("undo", "Only a verified attempt can be undone.");
    const landing = parseLanding(attempt.landing_json);
    if (landing === null || landing.state !== "landed")
      return yield* failure("undo", "This attempt has no landed success transition.");
    const project = yield* projectService
      .getById(input.projectId)
      .pipe(Effect.mapError((cause) => failure("undo", "Could not read the project.", cause)));
    if (Option.isNone(project)) return yield* failure("undo", "The project was not found.");
    const projectRoot = project.value.workspaceRoot;
    const checkpointPath = path.resolve(projectRoot, landing.checkpointPath);
    const relativeCheckpoint = path.relative(projectRoot, checkpointPath);
    if (
      path.isAbsolute(relativeCheckpoint) ||
      relativeCheckpoint.startsWith(`..${path.sep}`) ||
      relativeCheckpoint === ".."
    )
      return yield* failure("undo", "The landing checkpoint path is outside the project.");
    const checkpointContents = yield* readOptional(checkpointPath, "undo");
    const checkpoint = parseCheckpoint(checkpointContents);
    if (checkpoint === null || checkpoint.attemptId !== input.attemptId)
      return yield* failure("undo", "The landing checkpoint is unavailable or invalid.");
    const currentHead = yield* gitText(projectRoot, ["rev-parse", "--verify", "HEAD"]);
    if (currentHead === null || currentHead !== checkpoint.projectHead)
      return yield* failure("undo", "The project history changed after this attempt landed.");
    const currentState = yield* projectState(projectRoot);
    if (currentState === null || currentState !== checkpoint.afterState)
      return yield* failure("undo", "The project changed after this attempt landed.");
    const planPath = path.join(projectRoot, PLAN_PATH);
    const currentPlan = yield* readOptional(planPath, "undo");
    if (currentPlan !== checkpoint.plan.after)
      return yield* failure("undo", "The plan changed after this attempt landed.");
    const changelogPath = path.join(projectRoot, CHANGELOG_PATH);
    const currentChangelog = yield* readOptional(changelogPath, "undo");
    if (currentChangelog !== checkpoint.changelog.after)
      return yield* failure("undo", "The changelog changed after this attempt landed.");

    if ((yield* git(projectRoot, ["reset", "--hard", checkpoint.projectHead])) === null)
      return yield* failure("undo", "Could not restore the project's pre-landing tree.");
    if (checkpoint.beforeStash !== "") {
      const applied = yield* git(projectRoot, [
        "stash",
        "apply",
        "--index",
        checkpoint.beforeStash,
      ]);
      if (applied === null)
        return yield* failure("undo", "Could not restore the project's pre-landing index.");
    }
    yield* writeText(planPath, checkpoint.plan.before, "undo");
    if (checkpoint.changelog.before === null)
      yield* fs
        .remove(changelogPath, { force: true })
        .pipe(
          Effect.mapError((cause) =>
            failure("undo", "Could not remove the landed changelog.", cause),
          ),
        );
    else yield* writeText(changelogPath, checkpoint.changelog.before, "undo");

    const undoneCheckpoint: LandingCheckpoint = {
      ...checkpoint,
      state: "undone",
      undoneAt: input.at,
    };
    yield* writeText(checkpointPath, `${encodeJson(undoneCheckpoint)}\n`, "undo");
    const undoneLanding: CortexExecutionLanding = {
      ...landing,
      state: "undone",
      undoneAt: input.at,
    };
    yield* store
      .markLandingUndone({
        attemptId: input.attemptId,
        landingJson: encodeJson(undoneLanding),
        expectedLandingJson: attempt.landing_json!,
        at: input.at,
      })
      .pipe(Effect.mapError((cause) => failure("undo", "Could not record the undo.", cause)));
    return undoneLanding;
  });

  const review: CortexSuccessTransition["Service"]["review"] = Effect.fn(
    "CortexSuccessTransition.review",
  )(function* (input) {
    const attempt = yield* store
      .get(input.attemptId)
      .pipe(
        Effect.mapError((cause) => failure("land", "Could not read the execution attempt.", cause)),
      );
    if (!attempt || attempt.project_id !== input.projectId)
      return yield* failure("land", "The execution attempt was not found for this project.");
    if (attempt.status !== "verified")
      return yield* failure("land", "Only a verified attempt can be reviewed for landing.");
    if (attempt.landing_json !== null)
      return yield* failure("land", "This attempt has already been landed.");
    if (attempt.worktree_path === null || attempt.baseline_json === null)
      return yield* failure("land", "The verified attempt has no isolated worktree.");
    const baseline = parseBaseline(attempt.baseline_json);
    const verifiedSnapshot = parseSnapshot(attempt.verification_json);
    if (baseline === null || verifiedSnapshot === null)
      return yield* failure("land", "The verified worktree snapshot could not be read.");
    const verification = cortexVerificationSummary(attempt.verification_json);
    if (verification === undefined)
      return yield* failure("land", "The verification summary could not be read.");
    const project = yield* projectService
      .getById(input.projectId)
      .pipe(Effect.mapError((cause) => failure("land", "Could not read the project.", cause)));
    if (Option.isNone(project)) return yield* failure("land", "The project was not found.");
    const projectRoot = project.value.workspaceRoot;
    const projectHead = yield* gitText(projectRoot, ["rev-parse", "--verify", "HEAD"]);
    if (projectHead === null || projectHead !== baseline.head)
      return yield* failure("land", "The project HEAD moved after this attempt was verified.");
    const currentSnapshot = yield* verifier.observe(baseline);
    if (currentSnapshot === null || !sameSnapshot(currentSnapshot, verifiedSnapshot))
      return yield* failure("land", "The attempt worktree changed after verification.");
    const plan = yield* readProjectPlan(projectRoot, "land");
    if (plan === null) return yield* failure("land", "The Cortex plan is unavailable or invalid.");
    const task = plan.preview.tasks.find((candidate) => candidate.key === attempt.task_key);
    if (
      !task ||
      plan.preview.completed.includes(attempt.task_key) ||
      !cortexPlanTaskMatchesSnapshot(task, attempt.task)
    )
      return yield* failure("land", "The plan task is no longer open.");

    const reviewIndexPath = path.join(
      projectRoot,
      CHECKPOINT_DIRECTORY,
      `${encodeURIComponent(input.attemptId)}.review.index`,
    );
    const diff = yield* Effect.gen(function* () {
      const env = { GIT_INDEX_FILE: reviewIndexPath };
      yield* fs
        .makeDirectory(path.dirname(reviewIndexPath), { recursive: true })
        .pipe(
          Effect.mapError((cause) =>
            failure("land", "Could not prepare the landing review index.", cause),
          ),
        );
      yield* fs.remove(reviewIndexPath, { force: true }).pipe(Effect.ignore);
      if ((yield* git(baseline.worktreeRoot, ["read-tree", baseline.head], env)) === null)
        return yield* failure("land", "Could not read the verified worktree index.");
      if ((yield* git(baseline.worktreeRoot, ["add", "-A"], env)) === null)
        return yield* failure("land", "Could not stage the verified worktree for review.");
      const output = yield* gitText(
        baseline.worktreeRoot,
        ["diff", "--cached", "--no-color", "--no-ext-diff", baseline.head],
        env,
      );
      if (output === null)
        return yield* failure("land", "Could not read the verified worktree diff.");
      return output.length > REVIEW_DIFF_LIMIT
        ? `${output.slice(0, REVIEW_DIFF_LIMIT)}\n... diff truncated ...`
        : output;
    }).pipe(Effect.ensuring(fs.remove(reviewIndexPath, { force: true }).pipe(Effect.ignore)));
    return { diff, verification };
  });

  const recordLandingFailure =
    (input: { readonly attemptId: string; readonly at: string }) =>
    (error: CortexSuccessTransitionError) =>
      store
        .markLandingFailed({
          attemptId: input.attemptId,
          failureJson: encodeJson(classifyCortexLandingFailure(error.detail, input.at)),
          at: input.at,
        })
        .pipe(Effect.ignoreCause);

  // Landing, review and undo are serialized so an automatic landing and a retry cannot race the
  // same attempt into two merges.
  const transitionLock = yield* Semaphore.make(1);
  const reviewLocked: CortexSuccessTransition["Service"]["review"] = Effect.fn(
    "CortexSuccessTransition.reviewLocked",
  )(function* (input) {
    return yield* transitionLock.withPermits(1)(review(input));
  });
  const landLocked: CortexSuccessTransition["Service"]["land"] = Effect.fn(
    "CortexSuccessTransition.land",
  )(function* (input) {
    return yield* transitionLock.withPermits(1)(
      land(input).pipe(Effect.tapError(recordLandingFailure(input))),
    );
  });
  const undoLocked: CortexSuccessTransition["Service"]["undo"] = Effect.fn(
    "CortexSuccessTransition.undo",
  )(function* (input) {
    return yield* transitionLock.withPermits(1)(undo(input));
  });
  return CortexSuccessTransition.of({ review: reviewLocked, land: landLocked, undo: undoLocked });
});

export const layer = Layer.effect(CortexSuccessTransition, make);
