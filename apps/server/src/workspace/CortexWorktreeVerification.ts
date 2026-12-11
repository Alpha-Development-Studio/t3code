import type { CortexExecutionCommandFailure, CortexPlanTask } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ProcessRunner from "../processRunner.ts";
import type { ProcessRunOutput } from "../processRunner.ts";
import {
  checkCortexSelfCheck,
  evaluateCortexVerification,
  hasCortexCitation,
  type CortexCheckStatus,
  type CortexVerificationEvidence,
} from "./CortexVerification.ts";
import { redactCortexSecrets } from "./CortexDecisionPolicy.ts";

/** Bounds a pathological checkout instead of reading an unbounded status stream. */
const MAX_CHANGED_PATHS = 2_000;
// A plan declares its checks as command lines, so their budget has to be bounded here instead.
const COMMAND_TIMEOUT = "10 minutes";
const COMMAND_MAX_OUTPUT_BYTES = 1024 * 1024;
const SECRET_SCAN_MAX_BYTES = 1024 * 1024;
const REVIEW_DIFF_MAX_CHARS = 80_000;
// Failure text is stored on the attempt, so it is bounded rather than the whole build log.
const COMMAND_FAILURE_OUTPUT_CHARS = 4_000;

const failureOutput = (result: ProcessRunOutput): string => {
  const text = redactCortexSecrets(
    (result.stderr.trim() === "" ? result.stdout : result.stderr).trim(),
  );
  return text.length > COMMAND_FAILURE_OUTPUT_CHARS
    ? text.slice(-COMMAND_FAILURE_OUTPUT_CHARS)
    : text;
};

interface CortexCheckRun {
  readonly status: CortexCheckStatus;
  readonly failure?: Omit<CortexExecutionCommandFailure, "check">;
}

interface StatusEntry {
  /** The two-letter `git status --porcelain=v1` state, e.g. `" M"`. */
  readonly state: string;
  readonly path: string;
  readonly original?: string;
}

const unsafeCollation = /[^\x20-\x7E]/;
const safePath = (value: string) =>
  value !== "" &&
  !value.startsWith("/") &&
  !value.includes("\\") &&
  !unsafeCollation.test(value) &&
  value.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/**
 * Parses NUL-delimited porcelain output. Returns null for conflicts, ignored entries and
 * unparseable paths so a caller can never mistake an unreadable tree for a clean one.
 */
function parseWorktreeStatus(status: string): ReadonlyArray<StatusEntry> | null {
  if (status === "") return [];
  if (!status.endsWith("\0")) return null;
  const records = status.slice(0, -1).split("\0");
  const entries: StatusEntry[] = [];
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (!/^[ MADRC?!UT]{2} /.test(record)) return null;
    const state = record.slice(0, 2);
    const entryPath = record.slice(3);
    if (!safePath(entryPath)) return null;
    if (state.includes("!") || state.includes("U") || state === "AA" || state === "DD") return null;
    if (/[RC]/.test(state)) {
      // A rename carries its original path as the next record; it must also be well formed.
      const original = records[++index];
      if (original === undefined || !safePath(original)) return null;
      entries.push({ state, path: entryPath, original });
    } else entries.push({ state, path: entryPath });
    if (entries.length > MAX_CHANGED_PATHS) return null;
  }
  return entries;
}

function hasReliableChanges(entries: ReadonlyArray<StatusEntry>): boolean {
  return entries.length > 0;
}

const POLICY_PATH = ".cortex/file-policy.json";
const policyPaths = Schema.Array(Schema.String.check(Schema.isMaxLength(512))).check(
  Schema.isMaxLength(256),
);
const decodePolicy = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      allow: Schema.optionalKey(policyPaths),
      deny: Schema.optionalKey(policyPaths),
    }),
  ),
  { onExcessProperty: "error" },
);

function matchesPolicyPath(rule: string, candidate: string) {
  return rule.endsWith("/")
    ? candidate === rule.slice(0, -1) || candidate.startsWith(rule)
    : candidate === rule;
}

export interface CortexWorktreeBaseline {
  readonly projectRoot: string;
  readonly worktreeRoot: string;
  readonly commonGitDirectory: string;
  readonly projectGitDirectory: string;
  readonly worktreeGitDirectory: string;
  readonly head: string;
}

/**
 * A server-observed view of the checkout. The digest is built from Git blob hashes of the
 * changed files, so it changes whenever their content changes, even if `git status` still
 * reports the same letters.
 */
export interface CortexWorktreeSnapshot {
  readonly head: string;
  readonly changedPaths: ReadonlyArray<string>;
  readonly digest: string;
}

export const sameSnapshot = (left: CortexWorktreeSnapshot | null, right: CortexWorktreeSnapshot) =>
  left !== null &&
  left.head === right.head &&
  left.digest === right.digest &&
  left.changedPaths.length === right.changedPaths.length &&
  left.changedPaths.every((p, i) => p === right.changedPaths[i]);

export class CortexWorktreeVerification extends Context.Service<
  CortexWorktreeVerification,
  {
    readonly capture: (input: {
      readonly projectRoot: string;
      readonly worktreeRoot: string;
    }) => Effect.Effect<CortexWorktreeBaseline | null>;
    readonly observe: (
      baseline: CortexWorktreeBaseline,
    ) => Effect.Effect<CortexWorktreeSnapshot | null>;
    readonly inspect: (input: {
      readonly baseline: CortexWorktreeBaseline;
      readonly task: CortexPlanTask;
      /** The turn's final assistant text; the self-check parser judges its claims, not its prose. */
      readonly selfCheckOutput?: string;
    }) => Effect.Effect<{
      readonly evidence: CortexVerificationEvidence;
      readonly snapshot: CortexWorktreeSnapshot | null;
      readonly verdict: ReturnType<typeof evaluateCortexVerification>;
      readonly commandFailures: ReadonlyArray<CortexExecutionCommandFailure>;
      readonly reviewDiff?: string | null;
      readonly reviewDiffFingerprint?: string | null;
      readonly reviewDiffFailure?: "precheck-failed" | "diff-unavailable" | "diff-too-large" | null;
    }>;
  }
>()("t3/workspace/CortexWorktreeVerification") {}

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;

  /** A plan declares its checks as shell command lines, not as an argv array. */
  const shellInvocation = (command: string) =>
    platform === "win32"
      ? {
          command: environment["ComSpec"] ?? environment["COMSPEC"] ?? "cmd.exe",
          args: ["/d", "/s", "/c", command],
        }
      : { command: "/bin/sh", args: ["-c", command] };

  const git = Effect.fn("CortexWorktreeVerification.git")(
    function* (cwd: string, args: ReadonlyArray<string>, stdin?: string) {
      const result = yield* runner.run({
        command: "git",
        args: ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
        cwd,
        ...(stdin === undefined ? {} : { stdin }),
        timeout: "30 seconds",
        maxOutputBytes: 1024 * 1024,
      });
      if (
        result.code !== 0 ||
        result.timedOut ||
        result.stdoutTruncated ||
        result.stdoutInvalidUtf8
      ) {
        return null;
      }
      return result.stdout;
    },
    Effect.orElseSucceed(() => null),
  );

  const hasWorktreeBacklink = Effect.fn("CortexWorktreeVerification.hasWorktreeBacklink")(
    function* (worktree: string, gitDirectory: string) {
      const backlinkFile = path.join(gitDirectory, "gitdir");
      const stat = yield* fs.stat(backlinkFile);
      if (stat.type !== "File" || stat.size > 8192) return false;
      const backlink = (yield* fs.readFileString(backlinkFile)).trim();
      if (!backlink || backlink.includes("\0")) return false;
      const [actual, expected] = yield* Effect.all([
        fs.realPath(path.resolve(gitDirectory, backlink)),
        fs.realPath(path.join(worktree, ".git")),
      ]);
      return actual === expected;
    },
    Effect.orElseSucceed(() => false),
  );

  const checkFilePolicy = Effect.fn("CortexWorktreeVerification.checkFilePolicy")(function* (
    baseline: CortexWorktreeBaseline,
    entries: ReadonlyArray<StatusEntry>,
  ): Effect.fn.Return<CortexCheckStatus | undefined> {
    const paths = entries.flatMap((entry) =>
      entry.original === undefined ? [entry.path] : [entry.original, entry.path],
    );
    if (paths.some((p) => p.toLowerCase() === POLICY_PATH || p.toLowerCase() === ".cortex"))
      return "failed";
    // Read the base commit, not a worker-controlled file (or symlink) in the checkout.
    const record = yield* git(baseline.projectRoot, [
      "ls-tree",
      "-z",
      baseline.head,
      "--",
      POLICY_PATH,
    ]);
    if (record === "") return undefined;
    const blob = record?.match(
      /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t\.cortex\/file-policy\.json\0$/,
    )?.[1];
    if (!blob) return "unavailable";
    const contents = yield* git(baseline.projectRoot, ["cat-file", "blob", blob]);
    if (contents === null || contents.length > 64 * 1024) return "unavailable";
    const policy = yield* decodePolicy(contents).pipe(Effect.orElseSucceed(() => null));
    if (policy === null) return "unavailable";
    const allow = policy.allow ?? [];
    const deny = (policy.deny ?? []).map((p) => p.toLowerCase());
    if (
      [...allow, ...deny].some(
        (rule) => !safePath(rule.replace(/\/$/, "")) || /[:*?[\]]/.test(rule),
      )
    )
      return "unavailable";
    return paths.some(
      (p) =>
        deny.some((rule) => matchesPolicyPath(rule, p.toLowerCase())) ||
        (allow.length > 0 && !allow.some((rule) => matchesPolicyPath(rule, p))),
    )
      ? "failed"
      : "passed";
  });

  /**
   * Re-reads the worktree's Git identity and status. Null means the checkout is not a distinct,
   * cleanly-linked worktree of the recorded project, or its status cannot be trusted.
   */
  const readStatus = Effect.fn("CortexWorktreeVerification.readStatus")(function* (
    baseline: CortexWorktreeBaseline,
  ) {
    const worktree = yield* fs.realPath(baseline.worktreeRoot);
    const project = yield* fs.realPath(baseline.projectRoot);
    const [top, common, gitDir, projectCommon, projectGitDir, head, status] = yield* Effect.all(
      [
        git(worktree, ["rev-parse", "--show-toplevel"]),
        git(worktree, ["rev-parse", "--git-common-dir"]),
        git(worktree, ["rev-parse", "--git-dir"]),
        git(project, ["rev-parse", "--git-common-dir"]),
        git(project, ["rev-parse", "--git-dir"]),
        git(worktree, ["rev-parse", "--verify", "HEAD"]),
        git(worktree, [
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignore-submodules=none",
        ]),
      ],
      { concurrency: 1 },
    );
    if ([top, common, gitDir, projectCommon, projectGitDir, head, status].some((v) => v === null))
      return null;
    const [realTop, realCommon, realGitDir, realProjectCommon, realProjectGitDir] =
      yield* Effect.all([
        fs.realPath(top!.trim()),
        fs.realPath(path.resolve(worktree, common!.trim())),
        fs.realPath(path.resolve(worktree, gitDir!.trim())),
        fs.realPath(path.resolve(project, projectCommon!.trim())),
        fs.realPath(path.resolve(project, projectGitDir!.trim())),
      ]);
    if (
      worktree !== baseline.worktreeRoot ||
      project !== baseline.projectRoot ||
      realTop !== worktree ||
      realCommon !== baseline.commonGitDirectory ||
      realProjectCommon !== realCommon ||
      realProjectGitDir !== baseline.projectGitDirectory ||
      realGitDir !== baseline.worktreeGitDirectory ||
      realGitDir === realProjectGitDir ||
      realGitDir === realCommon ||
      !(yield* hasWorktreeBacklink(worktree, realGitDir)) ||
      head!.trim() !== baseline.head
    )
      return null;
    const entries = parseWorktreeStatus(status!);
    if (entries === null) return null;
    return { worktree, entries };
  });

  const observe: CortexWorktreeVerification["Service"]["observe"] = Effect.fn(
    "CortexWorktreeVerification.observe",
  )(function* (baseline) {
    const observation = yield* readStatus(baseline).pipe(Effect.orElseSucceed(() => null));
    if (observation === null) return null;
    const existing: string[] = [];
    const missing = new Set<string>();
    for (const entry of observation.entries) {
      const target = path.join(observation.worktree, entry.path);
      const exists = yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false));
      if (exists) existing.push(entry.path);
      else missing.add(entry.path);
    }
    let blobHashes: ReadonlyArray<string> = [];
    if (existing.length > 0) {
      // `hash-object` reads the working tree directly and writes nothing, so the digest reflects
      // file content without touching the index, HEAD or the object database.
      const output = yield* git(
        observation.worktree,
        ["hash-object", "--stdin-paths"],
        `${existing.join("\n")}\n`,
      );
      if (output === null) return null;
      blobHashes = output.split("\n").filter((line) => line !== "");
      if (blobHashes.length !== existing.length) return null;
      if (blobHashes.some((hash) => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(hash))) return null;
    }
    const byPath = new Map<string, string>();
    for (const [index, entryPath] of existing.entries()) byPath.set(entryPath, blobHashes[index]!);
    const parts = observation.entries
      .map((entry) => {
        const content = byPath.get(entry.path) ?? "deleted";
        return `${entry.state} ${entry.path} ${content}${entry.original === undefined ? "" : `\0${entry.original}`}`;
      })
      .toSorted();
    return {
      head: baseline.head,
      changedPaths: observation.entries.map((entry) => entry.path).toSorted(),
      digest: parts.join("\n"),
    };
  });

  const scanSecrets = Effect.fn("CortexWorktreeVerification.scanSecrets")(function* (
    worktree: string,
    entries: ReadonlyArray<StatusEntry>,
  ): Effect.fn.Return<CortexCheckStatus> {
    let foundSecret = false;
    let incomplete = false;
    const inspectContents = (contents: string) => {
      if (redactCortexSecrets(contents) !== contents) foundSecret = true;
    };

    for (const entry of entries) {
      const indexState = entry.state.charAt(0);
      if ("AMRCTU".includes(indexState)) {
        const indexed = yield* git(worktree, ["show", `:0:${entry.path}`]);
        if (
          indexed === null ||
          new TextEncoder().encode(indexed).byteLength > SECRET_SCAN_MAX_BYTES
        ) {
          incomplete = true;
        } else {
          inspectContents(indexed);
        }
      }

      const worktreeState = entry.state.charAt(1);
      const hasWorktreeVersion =
        worktreeState !== "D" && !(indexState === "D" && worktreeState === " ");
      if (!hasWorktreeVersion) continue;

      const target = path.resolve(worktree, entry.path);
      const realTarget = yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => null));
      if (realTarget === null) {
        incomplete = true;
        continue;
      }
      const relativeTarget = path.relative(worktree, realTarget);
      if (
        path.isAbsolute(relativeTarget) ||
        relativeTarget === ".." ||
        relativeTarget.startsWith(`..${path.sep}`)
      ) {
        incomplete = true;
        continue;
      }
      const metadata = yield* fs.stat(realTarget).pipe(Effect.orElseSucceed(() => null));
      if (metadata === null || metadata.type !== "File" || metadata.size > SECRET_SCAN_MAX_BYTES) {
        incomplete = true;
        continue;
      }
      const contents = yield* fs.readFileString(realTarget).pipe(Effect.orElseSucceed(() => null));
      if (contents === null || contents.includes("\uFFFD")) {
        incomplete = true;
        continue;
      }
      inspectContents(contents);
    }

    return foundSecret ? "failed" : incomplete ? "unavailable" : "passed";
  });

  const buildReviewDiff = Effect.fn("CortexWorktreeVerification.buildReviewDiff")(function* (
    baseline: CortexWorktreeBaseline,
    observation: { readonly worktree: string; readonly entries: ReadonlyArray<StatusEntry> },
  ) {
    const tracked = yield* git(observation.worktree, [
      "diff",
      "--no-ext-diff",
      "--no-color",
      "--unified=3",
      baseline.head,
      "--",
    ]);
    if (tracked === null) return { failure: "diff-unavailable" as const };
    if (tracked.length > REVIEW_DIFF_MAX_CHARS) return { failure: "diff-too-large" as const };
    const sections = tracked.trim() === "" ? [] : [tracked.trimEnd()];
    let length = tracked.length;

    for (const entry of observation.entries) {
      if (entry.state !== "??") continue;
      const target = path.resolve(observation.worktree, entry.path);
      const realTarget = yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => null));
      if (realTarget === null) return { failure: "diff-unavailable" as const };
      const relativeTarget = path.relative(observation.worktree, realTarget);
      if (
        path.isAbsolute(relativeTarget) ||
        relativeTarget === ".." ||
        relativeTarget.startsWith(`..${path.sep}`)
      ) {
        return { failure: "diff-unavailable" as const };
      }
      const metadata = yield* fs.stat(realTarget).pipe(Effect.orElseSucceed(() => null));
      if (metadata === null || metadata.type !== "File") {
        return { failure: "diff-unavailable" as const };
      }
      if (metadata.size > REVIEW_DIFF_MAX_CHARS) return { failure: "diff-too-large" as const };
      const contents = yield* fs.readFileString(realTarget).pipe(Effect.orElseSucceed(() => null));
      if (contents === null || contents.includes("\uFFFD") || contents.includes("\0")) {
        return { failure: "diff-unavailable" as const };
      }
      const section = [
        `diff --git a/${entry.path} b/${entry.path}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${entry.path}`,
        ...contents.split(/\r?\n/).map((line) => `+${line}`),
      ].join("\n");
      length += section.length + 1;
      if (length > REVIEW_DIFF_MAX_CHARS) return { failure: "diff-too-large" as const };
      sections.push(section);
    }

    const diff = sections.join("\n");
    const fingerprint = yield* git(observation.worktree, ["hash-object", "--stdin"], diff);
    if (fingerprint === null || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(fingerprint.trim())) {
      return { failure: "diff-unavailable" as const };
    }
    return { diff, fingerprint: fingerprint.trim() };
  });

  const capture: CortexWorktreeVerification["Service"]["capture"] = Effect.fn(
    "CortexWorktreeVerification.capture",
  )(
    function* (input) {
      const [project, worktree] = yield* Effect.all(
        [fs.realPath(input.projectRoot), fs.realPath(input.worktreeRoot)],
        { concurrency: "unbounded" },
      );
      if (project === worktree) return null;
      const [
        projectTop,
        worktreeTop,
        projectCommon,
        worktreeCommon,
        projectGitDir,
        worktreeGitDir,
        projectHead,
        head,
        status,
      ] = yield* Effect.all(
        [
          git(project, ["rev-parse", "--show-toplevel"]),
          git(worktree, ["rev-parse", "--show-toplevel"]),
          git(project, ["rev-parse", "--git-common-dir"]),
          git(worktree, ["rev-parse", "--git-common-dir"]),
          git(project, ["rev-parse", "--git-dir"]),
          git(worktree, ["rev-parse", "--git-dir"]),
          git(project, ["rev-parse", "--verify", "HEAD"]),
          git(worktree, ["rev-parse", "--verify", "HEAD"]),
          git(worktree, [
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--ignore-submodules=none",
          ]),
        ],
        { concurrency: 1 },
      );
      if (
        [
          projectTop,
          worktreeTop,
          projectCommon,
          worktreeCommon,
          projectGitDir,
          worktreeGitDir,
          projectHead,
          head,
          status,
        ].some((value) => value === null)
      )
        return null;
      const [
        projectTopReal,
        worktreeTopReal,
        projectCommonReal,
        worktreeCommonReal,
        projectGitReal,
        worktreeGitReal,
      ] = yield* Effect.all([
        fs.realPath(projectTop!.trim()),
        fs.realPath(worktreeTop!.trim()),
        fs.realPath(path.resolve(project, projectCommon!.trim())),
        fs.realPath(path.resolve(worktree, worktreeCommon!.trim())),
        fs.realPath(path.resolve(project, projectGitDir!.trim())),
        fs.realPath(path.resolve(worktree, worktreeGitDir!.trim())),
      ]);
      const commit = head!.trim();
      if (
        project !== projectTopReal ||
        worktree !== worktreeTopReal ||
        projectHead!.trim() !== commit ||
        projectCommonReal !== worktreeCommonReal ||
        worktreeGitReal === worktreeCommonReal ||
        worktreeGitReal === projectGitReal ||
        !(yield* hasWorktreeBacklink(worktree, worktreeGitReal)) ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit) ||
        status !== ""
      )
        return null;
      return {
        projectRoot: project,
        worktreeRoot: worktree,
        commonGitDirectory: worktreeCommonReal,
        projectGitDirectory: projectGitReal,
        worktreeGitDirectory: worktreeGitReal,
        head: commit,
      };
    },
    Effect.orElseSucceed(() => null),
  );

  /**
   * Runs one of the plan's checks in the isolated worktree. A check that cannot be started is
   * unavailable; one that starts and does not exit cleanly, or overruns its budget, failed.
   */
  const runCheck = Effect.fn("CortexWorktreeVerification.runCheck")(function* (
    cwd: string,
    command: string,
  ): Effect.fn.Return<CortexCheckRun> {
    const shell = shellInvocation(command);
    const result = yield* runner
      .run({
        command: shell.command,
        args: shell.args,
        cwd,
        timeout: COMMAND_TIMEOUT,
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: COMMAND_MAX_OUTPUT_BYTES,
        outputMode: "truncate",
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (result === null) return { status: "unavailable" };
    if (!result.timedOut && result.code === 0) return { status: "passed" };
    return {
      status: "failed",
      failure: {
        command: redactCortexSecrets(command),
        exitCode: result.code === null ? null : Number(result.code),
        timedOut: result.timedOut,
        output: failureOutput(result),
      },
    };
  });

  const inspect: CortexWorktreeVerification["Service"]["inspect"] = Effect.fn(
    "CortexWorktreeVerification.inspect",
  )(function* ({ baseline, task, selfCheckOutput }) {
    // Every check this service cannot perform itself stays unavailable. Safety and review checks
    // are fail-closed, and Git bookkeeping alone is only supporting evidence, never a completed
    // verification.
    const blank: CortexVerificationEvidence = {
      commands: task.verification.map(() => "unavailable"),
      changeTracking: "unavailable",
      secrets: "unavailable",
      ...(task.requireChanges ? { changes: "unavailable" as const } : {}),
      ...(task.selfCheck ? { selfCheck: "unavailable" as const } : {}),
      ...(task.crossReview ? { crossReview: "unavailable" as const } : {}),
      ...(task.taskType === "research" ? { researchCitations: "unavailable" as const } : {}),
    };
    const spec = {
      commands: task.verification,
      requireChanges: task.requireChanges,
      selfCheck: task.selfCheck,
      crossReview: task.crossReview,
      researchCitations: task.taskType === "research",
    };
    const observation = yield* readStatus(baseline).pipe(Effect.orElseSucceed(() => null));
    const filePolicy =
      observation === null ? "unavailable" : yield* checkFilePolicy(baseline, observation.entries);
    const context = { gitChecksRequired: true, filePolicyConfigured: filePolicy !== undefined };
    // Taken before the checks run: the self-check describes the turn's edits, and a check that
    // writes build output must not be mistaken for one of them.
    const snapshot =
      observation === null ? null : yield* observe(baseline).pipe(Effect.orElseSucceed(() => null));
    if (
      observation === null ||
      snapshot === null ||
      filePolicy === "failed" ||
      filePolicy === "unavailable"
    ) {
      const evidence = filePolicy === undefined ? blank : { ...blank, filePolicy };
      return {
        evidence,
        snapshot,
        verdict: evaluateCortexVerification(spec, evidence, context),
        commandFailures: [],
        ...(task.crossReview
          ? {
              reviewDiff: null,
              reviewDiffFingerprint: null,
              reviewDiffFailure:
                filePolicy === "failed"
                  ? ("precheck-failed" as const)
                  : ("diff-unavailable" as const),
            }
          : {}),
      };
    }
    const commands: CortexCheckStatus[] = [];
    const commandFailures: CortexExecutionCommandFailure[] = [];
    for (const [index, command] of task.verification.entries()) {
      const run = yield* runCheck(observation.worktree, command);
      commands.push(run.status);
      if (run.failure !== undefined) {
        commandFailures.push({ check: `command:${index + 1}`, ...run.failure });
      }
    }
    const changedPaths = observation.entries.map((entry) => entry.path);
    const secrets = yield* scanSecrets(observation.worktree, observation.entries).pipe(
      Effect.orElseSucceed(() => "unavailable" as const),
    );
    const evidence: CortexVerificationEvidence = {
      commands,
      changeTracking: "passed",
      secrets,
      ...(filePolicy === undefined ? {} : { filePolicy }),
      ...(task.requireChanges
        ? { changes: hasReliableChanges(observation.entries) ? "passed" : "failed" }
        : {}),
      ...(task.selfCheck
        ? {
            selfCheck:
              selfCheckOutput === undefined
                ? ("unavailable" as const)
                : checkCortexSelfCheck(selfCheckOutput, changedPaths).status,
          }
        : {}),
      ...(task.crossReview ? { crossReview: "unavailable" as const } : {}),
      ...(task.taskType === "research"
        ? {
            researchCitations:
              selfCheckOutput === undefined
                ? ("unavailable" as const)
                : hasCortexCitation(selfCheckOutput)
                  ? ("passed" as const)
                  : ("failed" as const),
          }
        : {}),
    };
    let reviewDiff:
      | {
          readonly diff: string;
          readonly fingerprint: string;
        }
      | undefined;
    let reviewDiffFailure: "precheck-failed" | "diff-unavailable" | "diff-too-large" | undefined;
    if (task.crossReview) {
      if (secrets !== "passed" || !sameSnapshot(yield* observe(baseline), snapshot)) {
        reviewDiffFailure = "precheck-failed";
      } else {
        const prepared = yield* buildReviewDiff(baseline, observation).pipe(
          Effect.orElseSucceed(() => ({ failure: "diff-unavailable" as const })),
        );
        if ("failure" in prepared) reviewDiffFailure = prepared.failure;
        else reviewDiff = prepared;
      }
    }
    return {
      evidence,
      snapshot,
      verdict: evaluateCortexVerification(spec, evidence, context),
      commandFailures,
      ...(task.crossReview
        ? {
            reviewDiff: reviewDiff?.diff ?? null,
            reviewDiffFingerprint: reviewDiff?.fingerprint ?? null,
            reviewDiffFailure: reviewDiffFailure ?? null,
          }
        : {}),
    };
  });

  return CortexWorktreeVerification.of({ capture, observe, inspect });
});

export const layer = Layer.effect(CortexWorktreeVerification, make);
