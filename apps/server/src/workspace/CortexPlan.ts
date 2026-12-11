import type {
  CortexExecutionTaskSnapshot,
  CortexPlanPreview,
  CortexPlanTask,
} from "@t3tools/contracts";
import { evaluateCortexVerification } from "./CortexVerification.ts";

export function cortexPlanTaskMatchesSnapshot(
  task: CortexPlanTask,
  snapshot: CortexExecutionTaskSnapshot,
): boolean {
  return (
    task.key === snapshot.key &&
    task.title === snapshot.title &&
    task.prompt === snapshot.prompt &&
    task.taskType === snapshot.taskType &&
    task.impact === snapshot.impact &&
    task.selfCheck === snapshot.selfCheck &&
    task.requireChanges === snapshot.requireChanges &&
    task.crossReview === snapshot.crossReview &&
    task.dependsOn.length === snapshot.dependsOn.length &&
    task.dependsOn.every((dependency, index) => dependency === snapshot.dependsOn[index]) &&
    task.verification.length === snapshot.verification.length &&
    task.verification.every((command, index) => command === snapshot.verification[index])
  );
}

type MutableTask = {
  -readonly [K in keyof CortexPlanTask]: CortexPlanTask[K] extends ReadonlyArray<infer T>
    ? T[]
    : CortexPlanTask[K];
};

/** Marks only the named open task, preserving every other line and the trailing newline. */
export function markCortexPlanTaskComplete(text: string, key: string): string {
  return text
    .split("\n")
    .map((line) => {
      const trimmed = line.trimStart();
      if (!trimmed.startsWith("- [ ]")) return line;
      const after = trimmed.slice(5).trimStart();
      const candidate = after.split(/\s/, 1)[0] ?? "";
      if (candidate !== key) return line;
      const marker = line.indexOf("- [ ]");
      return marker < 0 ? line : `${line.slice(0, marker)}- [x]${line.slice(marker + 5)}`;
    })
    .join("\n");
}

export function previewCortexPlan(text: string): CortexPlanPreview {
  const tasks: MutableTask[] = [];
  const completed: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  const completedKeys = new Set<string>();
  let invalid = false;
  const warnInvalid = (message: string) => {
    warnings.push(message);
    invalid = true;
  };
  let current: MutableTask | undefined;
  let metadataSeen = new Set<string>();
  let inComment = false;
  let fence: { character: string; length: number } | undefined;
  const flush = () => {
    if (!current) return;
    if (seen.has(current.key)) warnInvalid(`Duplicate task key ignored: ${current.key}`);
    else {
      seen.add(current.key);
      tasks.push(current);
    }
    current = undefined;
  };
  const flags: Record<string, "selfCheck" | "requireChanges" | "crossReview"> = {
    selfcheck: "selfCheck",
    "self-check": "selfCheck",
    changes: "requireChanges",
    require_changes: "requireChanges",
    "require-changes": "requireChanges",
    crossreview: "crossReview",
    cross_review: "crossReview",
    "cross-review": "crossReview",
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const trimmed = line.trimStart();
    if (inComment || fence) {
      if (
        /^- \[|^(?:verify|deps|depends|type|impact|selfcheck|self-check|changes|require_changes|require-changes|crossreview|cross_review|cross-review):/.test(
          trimmed,
        )
      ) {
        warnInvalid(`Plan syntax inside a comment or code block is ambiguous: ${line}`);
      }
      if (inComment && trimmed.includes("-->")) inComment = false;
      if (fence) {
        const closing = new RegExp(`^${fence.character}{${fence.length},}\\s*$`);
        if (closing.test(trimmed)) fence = undefined;
      }
      continue;
    }
    if (trimmed.startsWith("<!--")) {
      if (!trimmed.includes("-->")) inComment = true;
      continue;
    }
    const opening = /^(?:`{3,}|~{3,})/.exec(trimmed);
    if (opening) {
      fence = { character: opening[0][0]!, length: opening[0].length };
      continue;
    }
    if (!trimmed || trimmed.startsWith("#")) continue;
    const checklist = /^- \[([ xX])\]/.exec(trimmed);
    if (checklist) {
      flush();
      metadataSeen = new Set();
      const rest = trimmed.slice(5).trim();
      const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
      const key = match?.[1] ?? "";
      const remainder = match?.[2]?.trim() ?? "";
      if (checklist[1] !== " ") {
        if (!key) warnInvalid(`Completed checklist line needs a key: ${line}`);
        else {
          if (completedKeys.has(key)) warnInvalid(`Duplicate completed task key: ${key}`);
          completedKeys.add(key);
          completed.push(key);
        }
        continue;
      }
      if (!key || !remainder) {
        warnInvalid(`Checklist line needs \`P1 Title\`: ${line}`);
        continue;
      }
      const divider = remainder.indexOf("::");
      if (
        divider >= 0 &&
        (!remainder.slice(0, divider).trim() || !remainder.slice(divider + 2).trim())
      ) {
        warnInvalid(`Checklist line needs a nonempty title and prompt: ${line}`);
      }
      current = {
        key,
        title: (divider < 0 ? remainder : remainder.slice(0, divider)).trim(),
        prompt: (divider < 0 ? remainder : remainder.slice(divider + 2)).trim(),
        dependsOn: [],
        verification: [],
        taskType: "coding",
        impact: 3,
        selfCheck: false,
        requireChanges: false,
        crossReview: false,
      };
      continue;
    }
    if (/^- \[/.test(trimmed)) {
      flush();
      warnInvalid(`Unrecognized checklist state: ${line}`);
      continue;
    }
    const metadata =
      /^(verify|deps|depends|type|impact|selfcheck|self-check|changes|require_changes|require-changes|crossreview|cross_review|cross-review):(.*)$/.exec(
        trimmed,
      );
    if (!metadata) {
      const possibleMetadata = /^([a-z_-]+)(?:\s*:|\s+\S)/i.exec(trimmed);
      if (
        possibleMetadata &&
        (line !== trimmed || /^([a-z_-]+)\s*:/i.test(trimmed)) &&
        ["verify", "deps", "depends", "type", "impact", ...Object.keys(flags)].includes(
          possibleMetadata[1]!.toLowerCase(),
        )
      ) {
        warnInvalid(`Unrecognized metadata syntax: ${line}`);
      }
      continue;
    }
    if (!current) {
      warnInvalid(`Metadata without a task: ${line}`);
      continue;
    }
    const name = metadata[1]!;
    const value = metadata[2]!.trim();
    const metadataKey =
      name === "deps" || name === "depends" ? "dependencies" : (flags[name] ?? name);
    if (metadataKey !== "verify") {
      if (metadataSeen.has(metadataKey))
        warnInvalid(`${current.key} has repeated ${metadataKey} metadata`);
      metadataSeen.add(metadataKey);
    }
    if (name === "verify") {
      if (value) current.verification.push(value);
      else warnInvalid(`${current.key} has an empty verification command`);
    } else if (name === "deps" || name === "depends") {
      if (value.split(",").some((dependency) => !dependency.trim())) {
        warnInvalid(`${current.key} has an empty dependency`);
      }
      current.dependsOn = value
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);
    } else if (name === "type") {
      if (value) current.taskType = value;
      else warnInvalid(`${current.key} has an empty task type`);
    } else if (name === "impact") {
      if (/^[+]?[0-9]+$/.test(value) && Number(value) >= 1 && Number(value) <= 5)
        current.impact = Number(value);
      else warnInvalid(`${current.key} has impact \`${value}\`; expected 1-5, keeping 3`);
    } else {
      const property = flags[name]!;
      const normalized = value.toLowerCase();
      if (["true", "yes", "1", "on"].includes(normalized)) current[property] = true;
      else if (["false", "no", "0", "off"].includes(normalized)) current[property] = false;
      else {
        const label =
          property === "selfCheck"
            ? "selfcheck"
            : property === "requireChanges"
              ? "changes"
              : "crossreview";
        warnInvalid(`${current.key} has ${label} \`${value}\`; expected true or false`);
      }
    }
  }
  flush();
  if (inComment) warnInvalid("Unclosed HTML comment in plan");
  if (fence) warnInvalid("Unclosed code block in plan");
  const keys = new Set(tasks.map((task) => task.key));
  for (const key of completedKeys) {
    if (keys.has(key)) warnInvalid(`Task key is both open and completed: ${key}`);
  }
  for (const task of tasks)
    for (const dep of task.dependsOn) {
      if (!keys.has(dep) && !completedKeys.has(dep))
        warnings.push(`${task.key} depends on ${dep}, which is not an open task in this plan`);
    }
  let validationError: string | null = null;
  for (const task of tasks)
    if (task.dependsOn.includes(task.key)) {
      validationError = `${task.key} depends on itself.`;
      break;
    }
  if (!validationError) {
    const byKey = new Map(tasks.map((task) => [task.key, task]));
    const done = new Set<string>();
    const visiting = new Set<string>();
    // Iterative DFS avoids overflowing the server stack on an adversarial plan.
    for (const task of tasks) {
      if (done.has(task.key)) continue;
      const stack: Array<{ key: string; next: number }> = [{ key: task.key, next: 0 }];
      visiting.add(task.key);
      while (stack.length && !validationError) {
        const frame = stack[stack.length - 1]!;
        const deps = byKey.get(frame.key)!.dependsOn;
        if (frame.next >= deps.length) {
          visiting.delete(frame.key);
          done.add(frame.key);
          stack.pop();
          continue;
        }
        const dep = deps[frame.next++]!;
        if (!byKey.has(dep) || done.has(dep)) continue;
        if (visiting.has(dep)) {
          validationError = `Dependency cycle includes ${dep}.`;
          break;
        }
        visiting.add(dep);
        stack.push({ key: dep, next: 0 });
      }
      if (validationError) break;
    }
  }
  if (!validationError && invalid) {
    validationError =
      "Plan has invalid or ambiguous entries; fix the warnings before assessing dependencies.";
  }
  const verificationStrength = (task: CortexPlanTask) =>
    Number(task.verification.length > 0) +
    Number(task.selfCheck) +
    Number(task.requireChanges) +
    Number(task.crossReview);
  const dependencyEligibleTaskKeys = validationError
    ? undefined
    : tasks
        .filter((task) =>
          task.dependsOn.every(
            (dependency) => !keys.has(dependency) && completedKeys.has(dependency),
          ),
        )
        .toSorted(
          (a, b) => b.impact - a.impact || verificationStrength(b) - verificationStrength(a),
        )
        .map((task) => task.key);
  return {
    tasks: tasks.map((task) => {
      const verdict = evaluateCortexVerification(
        {
          commands: task.verification,
          requireChanges: task.requireChanges,
          selfCheck: task.selfCheck,
          crossReview: task.crossReview,
          researchCitations: task.taskType === "research",
        },
        { commands: [] },
        { gitChecksRequired: false, filePolicyConfigured: false },
      );
      return {
        ...task,
        verificationStatus: verdict.unavailable.includes("verification")
          ? ("not-configured" as const)
          : ("not-run" as const),
      };
    }),
    completed,
    warnings,
    validationError,
    ...(dependencyEligibleTaskKeys === undefined ? {} : { dependencyEligibleTaskKeys }),
  };
}
