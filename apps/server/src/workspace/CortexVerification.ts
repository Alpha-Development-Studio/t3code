export type CortexCheckStatus = "passed" | "failed" | "unavailable";

export interface CortexVerificationSpec {
  readonly commands: ReadonlyArray<string>;
  readonly requireChanges: boolean;
  readonly selfCheck: boolean;
  readonly crossReview: boolean;
  readonly researchCitations: boolean;
}

export interface CortexVerificationEvidence {
  readonly commands: ReadonlyArray<CortexCheckStatus>;
  readonly changeTracking?: CortexCheckStatus;
  readonly secrets?: CortexCheckStatus;
  readonly filePolicy?: CortexCheckStatus;
  readonly changes?: CortexCheckStatus;
  readonly selfCheck?: CortexCheckStatus;
  readonly crossReview?: CortexCheckStatus;
  readonly researchCitations?: CortexCheckStatus;
}

export interface CortexVerificationVerdict {
  readonly state: CortexCheckStatus;
  readonly failed: ReadonlyArray<string>;
  readonly unavailable: ReadonlyArray<string>;
}

export function hasCortexCitation(output: string): boolean {
  return /https?:\/\/[^\s<>"'`]+/i.test(output);
}

// Git bookkeeping alone does not verify a task. A decisive check must pass and required checks must be available.
export function evaluateCortexVerification(
  spec: CortexVerificationSpec,
  evidence: CortexVerificationEvidence,
  context: { readonly gitChecksRequired: boolean; readonly filePolicyConfigured: boolean },
): CortexVerificationVerdict {
  const failed: string[] = [];
  const unavailable: string[] = [];
  let proven = 0;
  const record = (name: string, status: CortexCheckStatus | undefined, decisive = false) => {
    if (status === "failed") failed.push(name);
    else if (status === "passed") {
      if (decisive) proven += 1;
    } else {
      unavailable.push(name);
    }
  };
  const configured =
    spec.commands.length > 0 ||
    spec.requireChanges ||
    spec.selfCheck ||
    spec.crossReview ||
    spec.researchCitations;
  if (!configured) unavailable.push("verification");
  for (let index = 0; index < spec.commands.length; index++) {
    record(`command:${index + 1}`, evidence.commands[index], true);
  }
  if (evidence.commands.length > spec.commands.length) unavailable.push("command-evidence");
  if (
    configured &&
    (context.gitChecksRequired || spec.requireChanges || spec.selfCheck || spec.crossReview)
  ) {
    record("change-tracking", evidence.changeTracking);
    record("secrets", evidence.secrets);
  }
  if (context.filePolicyConfigured) record("file-policy", evidence.filePolicy);
  if (spec.requireChanges) record("changes", evidence.changes);
  if (spec.selfCheck) record("self-check", evidence.selfCheck, true);
  if (spec.crossReview) {
    record(
      "cross-review",
      evidence.changeTracking !== "passed" || evidence.secrets !== "passed"
        ? "unavailable"
        : evidence.crossReview,
      true,
    );
  }
  if (spec.researchCitations) record("research-citations", evidence.researchCitations, true);
  return {
    state:
      failed.length > 0
        ? "failed"
        : proven > 0 && unavailable.length === 0
          ? "passed"
          : "unavailable",
    failed,
    unavailable,
  };
}

const claimsNone = (value: string) =>
  ["none", "no files", "no changes", "nothing", "n/a", "na", "-"].includes(
    value
      .trim()
      .replace(/[.;,]+$/, "")
      .toLowerCase(),
  );

const normalizePath = (value: string) =>
  value
    .trim()
    .replace(/^[`"'()[\]{}<>,;\s]+|[`"'()[\]{}<>,;\s]+$/g, "")
    .replace(/^\.\//, "")
    .replaceAll("\\", "/");

/** Compares the worker's self-check with paths independently obtained from Git. */
export function checkCortexSelfCheck(
  output: string,
  changedPaths: ReadonlyArray<string>,
): { readonly status: "passed" | "failed"; readonly problems: ReadonlyArray<string> } {
  const fields = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match =
      /^\s*[-*#>_\s]*\*{0,2}(Files changed|Tests run|Not changed)\s*:\s*(.*?)\s*\*{0,2}\s*$/i.exec(
        line,
      );
    if (match) {
      const key = match[1]!.toLowerCase();
      if (!fields.has(key)) fields.set(key, match[2]!.replace(/^[*_]+|[*_]+$/g, "").trim());
    }
  }
  const problems: string[] = [];
  const files = fields.get("files changed");
  const tests = fields.get("tests run");
  const untouched = fields.get("not changed");
  for (const [label, value] of [
    ["Files changed", files],
    ["Tests run", tests],
    ["Not changed", untouched],
  ] as const) {
    if (value === undefined || value.length === 0) problems.push(`Missing or empty: ${label}`);
  }
  const changed = changedPaths.map(normalizePath);
  if (files) {
    if (claimsNone(files)) {
      if (changed.length > 0) problems.push("Reported no file changes, but changed paths exist");
    } else {
      const reported = files
        .split(/[,;·\n]/)
        .map(normalizePath)
        .filter(Boolean);
      if (changed.some((path) => !reported.includes(path)))
        problems.push("Changed paths were not reported");
      if (reported.some((path) => !changed.includes(path)))
        problems.push("Reported paths have no change");
    }
  }
  if (tests && !claimsNone(tests) && !/exit|pass|ok|fail|status|✓|✗/i.test(tests)) {
    problems.push("Tests lack a stated result");
  }
  if (untouched && !claimsNone(untouched)) {
    const normalized = untouched.replaceAll("\\", "/");
    if (changed.some((path) => normalized.includes(path)))
      problems.push("Untouched paths include changes");
  }
  return { status: problems.length > 0 ? "failed" : "passed", problems };
}
