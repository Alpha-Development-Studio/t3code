import type { CortexDecisionPolicy, CortexDecisionRisk } from "@t3tools/contracts";

const RISK_RANK: Readonly<Record<CortexDecisionRisk, number>> = {
  low: 1,
  medium: 2,
  high: 3,
  destructive: 4,
};

interface ParsedCortexCommand {
  readonly segments: ReadonlyArray<string>;
  readonly understood: boolean;
}

const WRAPPER_HEADS = new Set([
  "sudo",
  "doas",
  "su",
  "env",
  "eval",
  "exec",
  "command",
  "builtin",
  "source",
  ".",
  "xargs",
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "powershell",
  "pwsh",
  "cmd",
  "npx",
  "bunx",
  "time",
  "nice",
  "nohup",
  "stdbuf",
  "script",
  "chroot",
  "setpriv",
  "runuser",
  "taskset",
  "busybox",
  "wsl",
  "start",
]);
const RUNNER_SUBCOMMANDS = new Set(["dlx", "exec", "x"]);
const INLINE_CODE_HEADS = new Set(["node", "deno", "python", "python3", "perl", "ruby", "php"]);
const INLINE_CODE_FLAGS = new Set(["-e", "-c", "-p", "--eval", "--print"]);
const KNOWN_AUTO_APPROVAL_HEADS = new Set([
  "pnpm",
  "npm",
  "yarn",
  "bun",
  "cargo",
  "rustc",
  "go",
  "gofmt",
  "pytest",
  "make",
  "cmake",
  "ninja",
  "tsc",
  "eslint",
  "prettier",
  "vitest",
  "jest",
  "mocha",
  "playwright",
  "cypress",
  "dotnet",
  "mvn",
  "gradle",
  "swift",
  "xcodebuild",
  "git",
  "echo",
  "printf",
  "true",
  "false",
  "ls",
  "pwd",
  "test",
]);

/**
 * Splits a command only at separators this policy understands. Quotes keep separators literal.
 * Redirection, substitution, grouping, wrappers, comments and variable expansion are rejected
 * rather than guessed at, so an unrecognized construct can never inherit auto-approval.
 */
function parseCortexCommand(command: string): ParsedCortexCommand {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let understood = true;
  let pendingOperator = false;
  const flush = () => {
    const segment = current.trim();
    if (segment.length > 0) segments.push(segment);
    current = "";
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote !== null) {
      if (char === quote) {
        quote = null;
        current += char;
        pendingOperator = false;
        continue;
      }
      if (char === "$" || char === "`" || char === "%" || char === "!") understood = false;
      current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      pendingOperator = false;
      continue;
    }
    if (char === "\n" || char === "\r") {
      flush();
      continue;
    }
    if (char === ";" || char === "|") {
      if (char === "|" && command[index + 1] === "|") index += 1;
      if (pendingOperator && current.trim() === "") understood = false;
      flush();
      pendingOperator = true;
      continue;
    }
    if (char === "&") {
      if (command[index + 1] === "&") {
        index += 1;
        if (pendingOperator && current.trim() === "") understood = false;
        flush();
        pendingOperator = true;
        continue;
      }
      understood = false;
      current += char;
      continue;
    }
    if (
      char === "$" ||
      char === "`" ||
      char === "<" ||
      char === ">" ||
      char === "(" ||
      char === ")" ||
      char === "{" ||
      char === "}" ||
      char === "%" ||
      char === "!" ||
      char === "^" ||
      char === "#"
    ) {
      understood = false;
      current += char;
      continue;
    }
    current += char;
    if (char.trim() !== "") pendingOperator = false;
  }

  if (quote !== null || pendingOperator) understood = false;
  flush();
  if (segments.length === 0) understood = false;

  for (const segment of segments) {
    const tokens = segment.split(/\s+/);
    const head = tokens[0]?.toLowerCase() ?? "";
    const headName = head.replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd|bat|ps1)$/, "");
    if (head.length === 0) {
      understood = false;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) understood = false;
    if (WRAPPER_HEADS.has(headName)) understood = false;
    if (["pnpm", "npm", "yarn", "bun"].includes(headName)) {
      if (RUNNER_SUBCOMMANDS.has(tokens[1]?.toLowerCase() ?? "")) understood = false;
    }
    if (headName === "git") {
      if (
        tokens
          .slice(1)
          .some(
            (token) =>
              token === "-c" || token === "--config-env" || token.startsWith("--config-env="),
          )
      )
        understood = false;
    }
    if (
      INLINE_CODE_HEADS.has(headName) &&
      tokens.slice(1).some((token) => INLINE_CODE_FLAGS.has(token))
    )
      understood = false;
  }

  return { segments, understood };
}

const isKnownAutoApprovalSegment = (segment: string) => {
  const head = segment.split(/\s+/)[0]?.toLowerCase();
  return head !== undefined && KNOWN_AUTO_APPROVAL_HEADS.has(head);
};

const matchesAllowlistPrefix = (segment: string, prefix: string) => {
  if (!segment.startsWith(prefix)) return false;
  const next = segment.charAt(prefix.length);
  return next === "" || /\s/.test(next);
};

export interface CommandAssessment {
  readonly risk: CortexDecisionRisk;
  readonly reasons: ReadonlyArray<string>;
}

/**
 * Pattern rules decide severity. The command parser separately rejects ambiguous shell syntax, so
 * an unrecognized construct escalates instead of being treated as harmless.
 */
export function assessCortexCommand(command: string): CommandAssessment {
  const lower = command.toLowerCase();
  const rules: ReadonlyArray<readonly [needle: string, risk: CortexDecisionRisk, reason: string]> =
    [
      ["git push", "high", "publishes commits to a remote"],
      ["git lfs push", "high", "publishes large objects to a remote"],
      ["git reset --hard", "destructive", "discards local commits and changes"],
      ["git clean -f", "destructive", "deletes untracked files"],
      ["git checkout --", "destructive", "discards working-tree changes"],
      ["git restore", "destructive", "discards working-tree changes"],
      ["rm -rf", "destructive", "recursively deletes files"],
      ["rm -fr", "destructive", "recursively deletes files"],
      ["rm -r", "destructive", "recursively deletes files"],
      ["truncate ", "destructive", "truncates files"],
      ["remove-item -recurse", "destructive", "recursively deletes files"],
      ["del /s", "destructive", "recursively deletes files"],
      ["rmdir /s", "destructive", "recursively deletes directories"],
      ["format ", "destructive", "formats a volume"],
      ["mkfs", "destructive", "formats a filesystem"],
      ["npm publish", "high", "publishes a package"],
      ["pnpm publish", "high", "publishes a package"],
      ["yarn publish", "high", "publishes a package"],
      ["bun publish", "high", "publishes a package"],
      ["cargo publish", "high", "publishes a crate"],
      ["dd if=", "destructive", "writes raw blocks"],
      ["drop table", "destructive", "deletes database data"],
      ["shutdown", "high", "powers off the machine"],
      ["chmod -r", "high", "changes permissions recursively"],
      ["chown -r", "high", "changes ownership recursively"],
      ["git commit", "medium", "creates a commit"],
      ["git merge", "medium", "changes branch history"],
      ["git rebase", "medium", "rewrites branch history"],
      ["npm install", "medium", "changes installed dependencies"],
      ["pnpm install", "medium", "changes installed dependencies"],
      ["yarn install", "medium", "changes installed dependencies"],
      ["bun install", "medium", "changes installed dependencies"],
      ["pnpm add", "medium", "changes installed dependencies"],
      ["yarn add", "medium", "changes installed dependencies"],
      ["bun add", "medium", "changes installed dependencies"],
      ["pip install", "medium", "changes installed dependencies"],
      ["cargo build", "low", "builds locally"],
      ["cargo test", "low", "runs local tests"],
    ];

  let risk: CortexDecisionRisk = "low";
  const reasons: string[] = [];
  for (const [needle, level, reason] of rules) {
    if (!lower.includes(needle)) continue;
    if (RISK_RANK[level] > RISK_RANK[risk]) risk = level;
    reasons.push(reason);
  }
  if (lower.includes("|") && /\b(?:sh|bash|powershell)\b/.test(lower)) {
    risk = "high";
    reasons.push("pipes content into a shell");
  }
  if (lower.includes(" curl ") || lower.startsWith("curl ")) {
    if (RISK_RANK.medium > RISK_RANK[risk]) risk = "medium";
    reasons.push("makes a network request");
  }
  if (/\bfind\b/.test(lower) && /\s-delete(?:\s|$)/.test(lower)) {
    risk = "destructive";
    reasons.push("deletes matched files");
  }
  if (/\bfind\b/.test(lower) && /\s-exec(?:dir)?\s/.test(lower)) {
    risk = "high";
    reasons.push("runs a command for matched files");
  }
  if (!parseCortexCommand(command).understood) {
    risk = "high";
    reasons.push("contains shell syntax Cortex cannot verify");
  }
  return {
    risk,
    reasons: reasons.length === 0 ? ["no destructive pattern detected"] : [...new Set(reasons)],
  };
}

/** High and destructive risk are never auto-approved, whatever the policy says. */
export function cortexDecisionAutoApproved(
  policy: CortexDecisionPolicy,
  risk: CortexDecisionRisk,
  command: string,
): boolean {
  if (risk === "high" || risk === "destructive") return false;
  const parsed = parseCortexCommand(command);
  if (!parsed.understood) return false;

  // Re-assess every parsed segment so a caller cannot understate a compound command's risk.
  const assessed = riskFromCommands(parsed.segments);
  const effectiveRisk = RISK_RANK[assessed.risk] > RISK_RANK[risk] ? assessed.risk : risk;
  if (effectiveRisk === "high" || effectiveRisk === "destructive") return false;

  // A prefix only applies when it covers every command in the line. A compound command cannot
  // borrow trust from its first segment.
  const allowlist = policy.commandAllowlist
    .map((prefix) => prefix.trim())
    .filter((prefix) => prefix.length > 0);
  if (
    allowlist.length > 0 &&
    parsed.segments.every((segment) =>
      allowlist.some((prefix) => matchesAllowlistPrefix(segment, prefix)),
    )
  )
    return true;

  const policyRank = policy.autoApproveRisk === "none" ? 0 : RISK_RANK[policy.autoApproveRisk];
  return (
    policyRank > 0 &&
    RISK_RANK[effectiveRisk] <= policyRank &&
    parsed.segments.every(isKnownAutoApprovalSegment)
  );
}

export function riskFromCommands(commands: ReadonlyArray<string>): CommandAssessment {
  let risk: CortexDecisionRisk = "low";
  const reasons: string[] = [];
  for (const command of commands) {
    const assessment = assessCortexCommand(command);
    if (RISK_RANK[assessment.risk] > RISK_RANK[risk]) risk = assessment.risk;
    reasons.push(...assessment.reasons);
  }
  return {
    risk,
    reasons: reasons.length === 0 ? ["no destructive pattern detected"] : [...new Set(reasons)],
  };
}

export interface PushTarget {
  readonly remote: string;
  readonly commit: string;
  readonly destination: string;
  readonly args: ReadonlyArray<string>;
}

const SAFE_REMOTE = /^[A-Za-z0-9._-]+$/;

/**
 * Only the exact source Cortex push shape is acceptable: one named remote, no mirror/follow-tags/
 * submodule side effects, a full commit OID and a branch destination. Force, deletion, extra args
 * and shell metacharacters all fail closed.
 */
export function parseCortexPushCommand(command: string): PushTarget {
  if (/[\n\r;|&'"]/.test(command)) {
    throw new Error(
      "Push cards require an explicit remote and commit-to-branch refspec with safety options.",
    );
  }
  const parts = command.trim().split(/\s+/);
  if (
    parts.length !== 8 ||
    parts[0] !== "git" ||
    parts[1] !== "-c" ||
    parts[3] !== "push" ||
    parts[4] !== "--no-follow-tags" ||
    parts[5] !== "--recurse-submodules=no"
  ) {
    throw new Error(
      "Push cards require an explicit remote and commit-to-branch refspec with safety options.",
    );
  }
  const remote = parts[6]!;
  if (remote === "." || remote.startsWith("-") || !SAFE_REMOTE.test(remote)) {
    throw new Error("Push cards require a named Git remote.");
  }
  if (parts[2] !== `remote.${remote}.mirror=false`) {
    throw new Error("Push cards must disable mirror mode for the selected remote.");
  }
  const [commit, destination, ...extra] = parts[7]!.split(":");
  if (extra.length > 0 || commit === undefined || destination === undefined) {
    throw new Error("Push cards require a commit-to-branch refspec.");
  }
  if (
    !/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(commit) ||
    !destination.startsWith("refs/heads/") ||
    /[~^:?*[\\]/.test(destination) ||
    destination.includes("..") ||
    destination.includes("@{") ||
    destination.endsWith("/") ||
    destination.endsWith(".") ||
    destination.includes("//") ||
    destination.split("/").some((part) => part.length === 0 || part.endsWith(".lock"))
  ) {
    throw new Error(
      "Push cards require a full commit ID and branch destination; force and deletion refspecs are not allowed.",
    );
  }
  return { remote, commit, destination, args: parts };
}

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bbearer\s+[A-Za-z0-9._-]{20,}\b/gi,
];

export function redactCortexSecrets(text: string): string {
  return SECRET_PATTERNS.reduce(
    (current, pattern) => current.replace(pattern, "[redacted-key]"),
    text,
  );
}

/** Strip userinfo (and any credential-shaped text) before a push URL is stored or shown. */
export function publicCortexPushUrl(url: string): string {
  const withoutCredentials = (() => {
    const split = url.split("://");
    if (split.length !== 2) return url;
    const [scheme, rest] = split as [string, string];
    const authorityEnd = rest.indexOf("/");
    const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
    const path = authorityEnd === -1 ? "" : rest.slice(authorityEnd);
    const host = authority.includes("@")
      ? authority.slice(authority.lastIndexOf("@") + 1)
      : authority;
    return `${scheme}://${host}${path}`;
  })();
  return redactCortexSecrets(withoutCredentials);
}
