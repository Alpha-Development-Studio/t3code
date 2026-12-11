import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { RepositoryIdentity, ThreadEnvMode } from "./environment.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  CommandId,
  ForwardCompatibleUnion,
  isUnknownUnionMember,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
  type UnknownUnionMember,
} from "./baseSchemas.ts";

const PROJECT_SEARCH_ENTRIES_MAX_LIMIT = 200;
const PROJECT_SEARCH_CONTENTS_MAX_LIMIT = 500;
export const PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH = 256;
const PROJECT_WRITE_FILE_PATH_MAX_LENGTH = 512;
const PROJECT_READ_FILE_PATH_MAX_LENGTH = 512;

export const ProjectScriptIcon = Schema.Literals([
  "play",
  "test",
  "lint",
  "configure",
  "build",
  "debug",
]);
export type ProjectScriptIcon = typeof ProjectScriptIcon.Type;

export const ProjectScript = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  icon: ProjectScriptIcon,
  runOnWorktreeCreate: Schema.Boolean,
  runOnSettle: Schema.optional(Schema.Boolean),
  stopOnSettle: Schema.optional(Schema.Boolean),
  async: Schema.optional(Schema.Boolean),
  previewUrl: Schema.optional(TrimmedNonEmptyString),
  autoOpenPreview: Schema.optional(Schema.Boolean),
});
export type ProjectScript = typeof ProjectScript.Type;

export const ProjectIconColor = Schema.Literals([
  "gray",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
]);
export type ProjectIconColor = typeof ProjectIconColor.Type;

const ProjectLucideIconName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
);

const ProjectEmoji = TrimmedNonEmptyString.check(Schema.isMaxLength(32));

// Grapheme-count validation belongs to the server command boundary, not snapshot decoding.
export const ProjectMonogramText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N}\p{M}\u200c\u200d]*$/u),
);

const ProjectLucideIcon = Schema.Struct({
  kind: Schema.Literal("lucide"),
  name: ProjectLucideIconName,
  color: ProjectIconColor,
});
const ProjectEmojiIcon = Schema.Struct({
  kind: Schema.Literal("emoji"),
  emoji: ProjectEmoji,
});
const ProjectMonogramIcon = Schema.Struct({
  kind: Schema.Literal("monogram"),
  text: ProjectMonogramText,
  color: ProjectIconColor,
});
export const ProjectFaviconPath = TrimmedNonEmptyString.check(
  Schema.isMaxLength(1024),
  Schema.isPattern(/\.(?:avif|gif|icns|ico|jpe?g|png|svg|webp)$/i),
);
export type ProjectFaviconPath = typeof ProjectFaviconPath.Type;

export const ProjectIconOverride = Schema.Union([
  ProjectLucideIcon,
  ProjectEmojiIcon,
  ProjectMonogramIcon,
]);
export type ProjectIconOverride = typeof ProjectIconOverride.Type;

const ProjectLucideIconWithLegacyMonogram = Schema.Struct({
  ...ProjectLucideIcon.fields,
  monogramText: Schema.optional(ProjectMonogramText),
  monogram: Schema.optional(ProjectMonogramText),
});
const projectIconMembers = [
  ProjectLucideIconWithLegacyMonogram,
  ProjectEmojiIcon,
  ProjectMonogramIcon,
] as const;
type ProjectIconMember = (typeof projectIconMembers)[number]["Type"];

const fromLegacyMonogram = (icon: ProjectIconMember): ProjectIconOverride => {
  if (icon.kind !== "lucide") return icon;
  const text = icon.monogramText ?? icon.monogram;
  return text === undefined
    ? { kind: "lucide", name: icon.name, color: icon.color }
    : { kind: "monogram", text, color: icon.color };
};

export const StoredProjectIcon = Schema.Union(projectIconMembers).pipe(
  Schema.decodeTo(
    Schema.toType(ProjectIconOverride),
    SchemaTransformation.transform<ProjectIconOverride, ProjectIconMember>({
      decode: fromLegacyMonogram,
      encode: (icon) => icon,
    }),
  ),
);

export const ReceivedProjectIcon = ForwardCompatibleUnion(projectIconMembers, "kind").pipe(
  Schema.decodeTo(
    Schema.NullOr(Schema.toType(ProjectIconOverride)),
    SchemaTransformation.transform<
      ProjectIconOverride | null,
      ProjectIconMember | UnknownUnionMember<"kind">
    >({
      decode: (icon) => (isUnknownUnionMember(icon) ? null : fromLegacyMonogram(icon)),
      encode: (icon) => icon as ProjectIconMember,
    }),
  ),
);

export const Project = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  faviconPath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  projectIcon: Schema.optional(Schema.NullOr(ReceivedProjectIcon)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
  // Opt-in because background sync performs network I/O and may move the checkout.
  autoPull: Schema.optional(Schema.Boolean),
  scripts: Schema.Array(ProjectScript),
  pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  archivedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type Project = typeof Project.Type;

export const ProjectSnapshot = Schema.Struct({
  projects: Schema.Array(Project),
  updatedAt: IsoDateTime,
});
export type ProjectSnapshot = typeof ProjectSnapshot.Type;

export const ProjectCreatePayload = Schema.Struct({
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  createWorkspaceRootIfMissing: Schema.optional(Schema.Boolean),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
});
export type ProjectCreatePayload = typeof ProjectCreatePayload.Type;

export const ProjectUpdatePayload = Schema.Struct({
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  autoPull: Schema.optional(Schema.Boolean),
  projectIcon: Schema.optional(Schema.NullOr(ProjectIconOverride)),
  faviconPath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
  pinned: Schema.optional(Schema.Boolean),
  archived: Schema.optional(
    Schema.Boolean.annotate({
      description: "Threads and files are kept.",
    }),
  ),
});
export type ProjectUpdatePayload = typeof ProjectUpdatePayload.Type;

export const ProjectMutation = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("project.create"),
    commandId: CommandId,
    projectId: ProjectId,
    ...ProjectCreatePayload.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("project.update"),
    commandId: CommandId,
    projectId: ProjectId,
    ...ProjectUpdatePayload.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("project.delete"),
    commandId: CommandId,
    projectId: ProjectId,
    force: Schema.optional(Schema.Boolean),
  }),
]);
export type ProjectMutation = typeof ProjectMutation.Type;

export class ProjectMutationError extends Schema.TaggedError<ProjectMutationError>()(
  "ProjectMutationError",
  {
    commandId: CommandId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const ProjectEntryKind = Schema.Literals(["file", "directory"]);
export type ProjectEntryKind = typeof ProjectEntryKind.Type;

export const ProjectSearchEntriesInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  query: TrimmedString.check(Schema.isMaxLength(256)),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(PROJECT_SEARCH_ENTRIES_MAX_LIMIT)),
  kind: Schema.optional(ProjectEntryKind),
  imageOnly: Schema.optional(Schema.Boolean),
});
export type ProjectSearchEntriesInput = typeof ProjectSearchEntriesInput.Type;

export const ProjectEntry = Schema.Struct({
  path: TrimmedNonEmptyString,
  kind: ProjectEntryKind,
  ignored: Schema.optional(Schema.Boolean),
});
export type ProjectEntry = typeof ProjectEntry.Type;

export const ProjectSearchEntriesResult = Schema.Struct({
  entries: Schema.Array(ProjectEntry),
  truncated: Schema.Boolean,
});
export type ProjectSearchEntriesResult = typeof ProjectSearchEntriesResult.Type;

export const ProjectSearchContentsInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  // Preserve whitespace because it is significant in content queries.
  query: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH),
  ),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(PROJECT_SEARCH_CONTENTS_MAX_LIMIT)),
  caseSensitive: Schema.Boolean,
  wholeWord: Schema.Boolean,
  useRegex: Schema.Boolean,
});
export type ProjectSearchContentsInput = typeof ProjectSearchContentsInput.Type;

export const ProjectContentMatchRange = Schema.Struct({
  start: NonNegativeInt,
  end: NonNegativeInt,
});
export type ProjectContentMatchRange = typeof ProjectContentMatchRange.Type;

export const ProjectContentMatch = Schema.Struct({
  path: TrimmedNonEmptyString,
  lineNumber: PositiveInt,
  lineContent: Schema.String,
  matchRanges: Schema.Array(ProjectContentMatchRange),
});
export type ProjectContentMatch = typeof ProjectContentMatch.Type;

export const ProjectSearchContentsResult = Schema.Struct({
  matches: Schema.Array(ProjectContentMatch),
  truncated: Schema.Boolean,
  regexFallbackError: Schema.optional(Schema.String),
});
export type ProjectSearchContentsResult = typeof ProjectSearchContentsResult.Type;

export const ProjectListEntriesInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  directoryPath: Schema.optional(TrimmedString),
});
export type ProjectListEntriesInput = typeof ProjectListEntriesInput.Type;

export const ProjectListEntriesResult = Schema.Struct({
  entries: Schema.Array(ProjectEntry),
  truncated: Schema.Boolean,
});
export type ProjectListEntriesResult = typeof ProjectListEntriesResult.Type;

// Untracked files git ignores. Wholly ignored folders such as `node_modules`
// are left out, so the list stays small enough to pick from.
export const ProjectListIgnoredFilesInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  /** Case-insensitive path substring, applied before the listing cap. */
  query: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(256))),
});
export type ProjectListIgnoredFilesInput = typeof ProjectListIgnoredFilesInput.Type;

export const ProjectIgnoredFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  byteLength: NonNegativeInt,
});
export type ProjectIgnoredFile = typeof ProjectIgnoredFile.Type;

export const ProjectListIgnoredFilesResult = Schema.Struct({
  files: Schema.Array(ProjectIgnoredFile),
  truncated: Schema.Boolean,
});
export type ProjectListIgnoredFilesResult = typeof ProjectListIgnoredFilesResult.Type;

export const ProjectEntriesFailure = Schema.Literals([
  "workspace_root_not_found",
  "workspace_root_create_failed",
  "workspace_root_stat_failed",
  "workspace_root_not_directory",
  "search_index_create_failed",
  "search_index_scan_timed_out",
  "search_index_search_failed",
  "directory_list_failed",
]);
export type ProjectEntriesFailure = typeof ProjectEntriesFailure.Type;

type ProjectEntriesFailureContext = {
  readonly failure: ProjectEntriesFailure;
  readonly normalizedCwd?: string;
  readonly timeout?: string;
  readonly detail?: string;
  readonly cause?: unknown;
};

function decodedProjectErrorMessage(props: object): string | undefined {
  if (!("message" in props)) return undefined;
  return typeof props.message === "string" ? props.message : undefined;
}

export class ProjectSearchEntriesError extends Schema.TaggedError<ProjectSearchEntriesError>()(
  "ProjectSearchEntriesError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    queryLength: Schema.optional(NonNegativeInt),
    limit: Schema.optional(PositiveInt),
    failure: Schema.optional(ProjectEntriesFailure),
    normalizedCwd: Schema.optional(TrimmedNonEmptyString),
    timeout: Schema.optional(TrimmedNonEmptyString),
    detail: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // @effect-diagnostics-next-line overriddenSchemaConstructor:off
  constructor(
    props: ProjectEntriesFailureContext & {
      readonly cwd: string;
      readonly queryLength: number;
      readonly limit: number;
    },
  ) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ??
        `Failed to search workspace entries in '${props.cwd}'.`,
    } as any);
  }
}

export class ProjectSearchContentsError extends Schema.TaggedError<ProjectSearchContentsError>()(
  "ProjectSearchContentsError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    queryLength: Schema.optional(NonNegativeInt),
    limit: Schema.optional(PositiveInt),
    failure: Schema.optional(ProjectEntriesFailure),
    normalizedCwd: Schema.optional(TrimmedNonEmptyString),
    timeout: Schema.optional(TrimmedNonEmptyString),
    detail: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // @effect-diagnostics-next-line overriddenSchemaConstructor:off
  constructor(
    props: ProjectEntriesFailureContext & {
      readonly cwd: string;
      readonly queryLength: number;
      readonly limit: number;
    },
  ) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ??
        `Failed to search workspace contents in '${props.cwd}'.`,
    } as any);
  }
}

export class ProjectListEntriesError extends Schema.TaggedError<ProjectListEntriesError>()(
  "ProjectListEntriesError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    failure: Schema.optional(ProjectEntriesFailure),
    normalizedCwd: Schema.optional(TrimmedNonEmptyString),
    timeout: Schema.optional(TrimmedNonEmptyString),
    detail: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // @effect-diagnostics-next-line overriddenSchemaConstructor:off
  constructor(props: ProjectEntriesFailureContext & { readonly cwd: string }) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ?? `Failed to list workspace entries in '${props.cwd}'.`,
    } as any);
  }
}

export const ProjectReadFileInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  // Workspace-relative or absolute host path; only workspace-relative paths are writable.
  relativePath: Schema.NonEmptyString.check(Schema.isMaxLength(PROJECT_READ_FILE_PATH_MAX_LENGTH)),
  // Optional files can be absent without failing the read.
  allowMissing: Schema.optional(Schema.Boolean),
});
export type ProjectReadFileInput = typeof ProjectReadFileInput.Type;

export const CortexPlanTask = Schema.Struct({
  key: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  dependsOn: Schema.Array(Schema.String),
  verification: Schema.Array(Schema.String),
  taskType: Schema.String,
  impact: Schema.Number,
  selfCheck: Schema.Boolean,
  requireChanges: Schema.Boolean,
  crossReview: Schema.Boolean,
  verificationStatus: Schema.optional(Schema.Literals(["not-configured", "not-run"])),
});
export type CortexPlanTask = typeof CortexPlanTask.Type;

/** The task as it was when the attempt was created, plus context carried into a retry. */
export const CortexExecutionTaskSnapshot = Schema.Struct({
  ...CortexPlanTask.fields,
  retryContext: Schema.optional(Schema.String),
});
export type CortexExecutionTaskSnapshot = typeof CortexExecutionTaskSnapshot.Type;

export const CortexPlanPreview = Schema.Struct({
  tasks: Schema.Array(CortexPlanTask),
  completed: Schema.Array(Schema.String),
  warnings: Schema.Array(Schema.String),
  validationError: Schema.NullOr(Schema.String),
  dependencyEligibleTaskKeys: Schema.optional(Schema.Array(Schema.String)),
  // Older servers used this name for dependency eligibility, not execution readiness.
  readyTaskKeys: Schema.optional(Schema.Array(Schema.String)),
});
export type CortexPlanPreview = typeof CortexPlanPreview.Type;

export function cortexDependencyEligibleTaskKeys(
  preview: CortexPlanPreview,
): ReadonlyArray<string> | undefined {
  return preview.validationError ? undefined : preview.dependencyEligibleTaskKeys;
}

export const ProjectReadFileResult = Schema.Struct({
  relativePath: Schema.NonEmptyString,
  contents: Schema.String,
  byteLength: NonNegativeInt,
  truncated: Schema.Boolean,
  // Omitted by older servers; false only for an absent optional file.
  exists: Schema.optional(Schema.Boolean),
  cortexPlan: Schema.optional(CortexPlanPreview),
});
export type ProjectReadFileResult = typeof ProjectReadFileResult.Type;

export const CortexExecutionStatus = Schema.Literals([
  "awaiting_approval",
  "approved",
  "rejected",
  "running",
  "verifying",
  "verified",
  "blocked",
  "interrupted",
]);
export type CortexExecutionStatus = typeof CortexExecutionStatus.Type;

export const CortexExecutionEndReason = Schema.Literals([
  "timed_out",
  "turn_failed",
  "supervision_error",
  "server_restart",
  "cancelled",
]);
export type CortexExecutionEndReason = typeof CortexExecutionEndReason.Type;

export const CortexExecutionCommandFailure = Schema.Struct({
  // The check name the verdict reports, for example "command:2".
  check: Schema.String,
  command: Schema.String,
  exitCode: Schema.NullOr(Schema.Number),
  timedOut: Schema.Boolean,
  // A bounded excerpt of the command's stderr, or its stdout when stderr is empty.
  output: Schema.String,
});
export type CortexExecutionCommandFailure = typeof CortexExecutionCommandFailure.Type;

export const CortexCrossReviewStatus = Schema.Literals(["passed", "failed", "unavailable"]);
export type CortexCrossReviewStatus = typeof CortexCrossReviewStatus.Type;

export const CortexCrossReviewFinding = Schema.Struct({
  severity: Schema.Literals(["blocker", "major", "minor"]),
  path: Schema.String.check(Schema.isMaxLength(1_024)),
  line: Schema.NullOr(PositiveInt),
  finding: Schema.String.check(Schema.isMaxLength(2_000)),
});
export type CortexCrossReviewFinding = typeof CortexCrossReviewFinding.Type;

export const CortexCrossReview = Schema.Struct({
  status: CortexCrossReviewStatus,
  reviewer: Schema.optional(
    Schema.Struct({
      providerInstanceId: ProviderInstanceId,
      providerName: TrimmedNonEmptyString,
      model: TrimmedNonEmptyString,
      threadId: ThreadId,
    }),
  ),
  summary: Schema.String.check(Schema.isMaxLength(4_000)),
  findings: Schema.Array(CortexCrossReviewFinding).check(Schema.isMaxLength(50)),
  diffFingerprint: Schema.optional(Schema.String.check(Schema.isMaxLength(8_000))),
  failureReason: Schema.optional(
    Schema.Literals([
      "precheck-failed",
      "diff-unavailable",
      "diff-too-large",
      "no-independent-model",
      "provider-unavailable",
      "quota-exhausted",
      "reviewer-failed",
      "invalid-response",
    ]),
  ),
  reviewedAt: IsoDateTime,
});
export type CortexCrossReview = typeof CortexCrossReview.Type;

export const CortexExecutionVerification = Schema.Struct({
  state: Schema.Literals(["passed", "failed", "unavailable"]),
  failed: Schema.Array(Schema.String),
  unavailable: Schema.Array(Schema.String),
  commandFailures: Schema.optional(Schema.Array(CortexExecutionCommandFailure)),
  crossReview: Schema.optional(CortexCrossReview),
});
export type CortexExecutionVerification = typeof CortexExecutionVerification.Type;

export const CortexExecutionLanding = Schema.Struct({
  state: Schema.Literals(["landed", "undone"]),
  landedAt: Schema.String,
  undoneAt: Schema.optional(Schema.String),
  checkpointPath: TrimmedNonEmptyString,
  projectHead: Schema.String,
  worktreeCommit: Schema.NullOr(Schema.String),
});
export type CortexExecutionLanding = typeof CortexExecutionLanding.Type;

export const CortexExecutionLandingFailureCode = Schema.Literals([
  "project_head_changed",
  "worktree_changed",
  "plan_changed",
  "landing_conflict",
  "git_state_unavailable",
  "attempt_state_changed",
  "unknown",
]);
export type CortexExecutionLandingFailureCode = typeof CortexExecutionLandingFailureCode.Type;

export const CortexExecutionLandingRecovery = Schema.Literals([
  "retry_landing",
  "restart_attempt",
  "repair_plan",
  "none",
]);
export type CortexExecutionLandingRecovery = typeof CortexExecutionLandingRecovery.Type;

/** Why an automatic landing stopped, and the action that can recover the attempt. */
export const CortexExecutionLandingFailure = Schema.Struct({
  code: CortexExecutionLandingFailureCode,
  message: Schema.String,
  failedAt: Schema.String,
  recovery: CortexExecutionLandingRecovery,
});
export type CortexExecutionLandingFailure = typeof CortexExecutionLandingFailure.Type;

export const CortexExecutionAttemptSummary = Schema.Struct({
  attemptId: TrimmedNonEmptyString,
  taskKey: TrimmedNonEmptyString,
  status: CortexExecutionStatus,
  threadId: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  approvalBy: Schema.NullOr(Schema.String),
  approvalAt: Schema.NullOr(Schema.String),
  // The commit verification compares the attempt's worktree against; omitted by older servers.
  baselineHead: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  // Omitted while the attempt has not ended and by older servers.
  endReason: Schema.optional(CortexExecutionEndReason),
  verification: Schema.optional(CortexExecutionVerification),
  landing: Schema.optional(CortexExecutionLanding),
  landingFailure: Schema.optional(CortexExecutionLandingFailure),
});
export type CortexExecutionAttemptSummary = typeof CortexExecutionAttemptSummary.Type;

export const ProjectCortexExecutionsInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectCortexExecutionsInput = typeof ProjectCortexExecutionsInput.Type;

export const ProjectCortexExecutionsResult = Schema.Struct({
  attempts: Schema.Array(CortexExecutionAttemptSummary),
});
export type ProjectCortexExecutionsResult = typeof ProjectCortexExecutionsResult.Type;

export const CortexAutoApproveRisk = Schema.Literals(["none", "low", "medium"]);
export type CortexAutoApproveRisk = typeof CortexAutoApproveRisk.Type;

export const CortexAutopilotStatus = Schema.Literals([
  "running",
  "paused",
  "interrupted",
  "stopped",
  "completed",
  "completed_with_blocks",
]);
export type CortexAutopilotStatus = typeof CortexAutopilotStatus.Type;

export const CortexAutopilotTaskStatus = Schema.Literals([
  "pending",
  "waiting_dependencies",
  "awaiting_approval",
  "approved",
  "running",
  "verifying",
  "waiting_landing",
  "completed",
  "blocked",
  "interrupted",
]);
export type CortexAutopilotTaskStatus = typeof CortexAutopilotTaskStatus.Type;

export const CortexAutopilotTaskSummary = Schema.Struct({
  taskKey: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  status: CortexAutopilotTaskStatus,
  attemptCount: NonNegativeInt,
  attemptId: Schema.NullOr(TrimmedNonEmptyString),
  blockedBy: Schema.Array(TrimmedNonEmptyString),
});
export type CortexAutopilotTaskSummary = typeof CortexAutopilotTaskSummary.Type;

export const CortexAutopilotSummary = Schema.Struct({
  autopilotId: TrimmedNonEmptyString,
  projectId: ProjectId,
  status: CortexAutopilotStatus,
  tasks: Schema.Array(CortexAutopilotTaskSummary),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  // Null means the run follows the project's decision policy.
  autoApproveRisk: Schema.NullOr(CortexAutoApproveRisk),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  finishedAt: Schema.NullOr(IsoDateTime),
  detail: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2_000))),
});
export type CortexAutopilotSummary = typeof CortexAutopilotSummary.Type;

export const ProjectCortexAutopilotsInput = Schema.Struct({ projectId: ProjectId });
export type ProjectCortexAutopilotsInput = typeof ProjectCortexAutopilotsInput.Type;

export const ProjectCortexAutopilotsResult = Schema.Struct({
  runs: Schema.Array(CortexAutopilotSummary),
});
export type ProjectCortexAutopilotsResult = typeof ProjectCortexAutopilotsResult.Type;

export const ProjectCortexStartAutopilotInput = Schema.Struct({
  projectId: ProjectId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  autoApproveRisk: Schema.optional(Schema.NullOr(CortexAutoApproveRisk)),
});
export type ProjectCortexStartAutopilotInput = typeof ProjectCortexStartAutopilotInput.Type;

export const ProjectCortexAutopilotControlInput = Schema.Struct({
  projectId: ProjectId,
  autopilotId: TrimmedNonEmptyString,
});
export type ProjectCortexAutopilotControlInput = typeof ProjectCortexAutopilotControlInput.Type;

export const ProjectCortexAutopilotResult = Schema.Struct({
  run: CortexAutopilotSummary,
});
export type ProjectCortexAutopilotResult = typeof ProjectCortexAutopilotResult.Type;

export const ProjectCortexApproveExecutionInput = Schema.Struct({
  projectId: ProjectId,
  attemptId: TrimmedNonEmptyString,
  // Omitted means approve; false records a rejection through the same decision path.
  approved: Schema.optional(Schema.Boolean),
});
export type ProjectCortexApproveExecutionInput = typeof ProjectCortexApproveExecutionInput.Type;

export const ProjectCortexApproveExecutionResult = Schema.Struct({
  attempt: CortexExecutionAttemptSummary,
});
export type ProjectCortexApproveExecutionResult = typeof ProjectCortexApproveExecutionResult.Type;

export const ProjectCortexCreateExecutionInput = Schema.Struct({
  projectId: ProjectId,
  taskKey: TrimmedNonEmptyString,
  // The previous attempt whose end reason and failed checks seed this one.
  retryOfAttemptId: Schema.optional(TrimmedNonEmptyString),
});
export type ProjectCortexCreateExecutionInput = typeof ProjectCortexCreateExecutionInput.Type;

export const ProjectCortexCreateExecutionResult = Schema.Struct({
  attempt: CortexExecutionAttemptSummary,
});
export type ProjectCortexCreateExecutionResult = typeof ProjectCortexCreateExecutionResult.Type;

export const ProjectCortexStartExecutionInput = Schema.Struct({
  projectId: ProjectId,
  attemptId: TrimmedNonEmptyString,
  threadId: ThreadId,
});
export type ProjectCortexStartExecutionInput = typeof ProjectCortexStartExecutionInput.Type;

export const ProjectCortexStartExecutionResult = Schema.Struct({
  attempt: CortexExecutionAttemptSummary,
});
export type ProjectCortexStartExecutionResult = typeof ProjectCortexStartExecutionResult.Type;

export const ProjectCortexCancelExecutionInput = Schema.Struct({
  projectId: ProjectId,
  attemptId: TrimmedNonEmptyString,
});
export type ProjectCortexCancelExecutionInput = typeof ProjectCortexCancelExecutionInput.Type;

export const ProjectCortexCancelExecutionResult = Schema.Struct({
  attempt: CortexExecutionAttemptSummary,
});
export type ProjectCortexCancelExecutionResult = typeof ProjectCortexCancelExecutionResult.Type;

export const ProjectCortexUndoExecutionInput = Schema.Struct({
  projectId: ProjectId,
  attemptId: TrimmedNonEmptyString,
});
export type ProjectCortexUndoExecutionInput = typeof ProjectCortexUndoExecutionInput.Type;

export const ProjectCortexUndoExecutionResult = Schema.Struct({
  attempt: CortexExecutionAttemptSummary,
});
export type ProjectCortexUndoExecutionResult = typeof ProjectCortexUndoExecutionResult.Type;

export const ProjectCortexLandExecutionInput = Schema.Struct({
  projectId: ProjectId,
  attemptId: TrimmedNonEmptyString,
});
export type ProjectCortexLandExecutionInput = typeof ProjectCortexLandExecutionInput.Type;

export const ProjectCortexLandExecutionResult = Schema.Struct({
  attempt: CortexExecutionAttemptSummary,
});
export type ProjectCortexLandExecutionResult = typeof ProjectCortexLandExecutionResult.Type;

export const CortexDecisionRisk = Schema.Literals(["low", "medium", "high", "destructive"]);
export type CortexDecisionRisk = typeof CortexDecisionRisk.Type;

export const CortexDecisionStatus = Schema.Literals([
  "pending",
  "approved",
  "denied",
  "deferred",
  "executed",
  "failed",
]);
export type CortexDecisionStatus = typeof CortexDecisionStatus.Type;

export const CortexDecisionKind = Schema.Literals(["attempt_run", "git_push", "landing"]);
export type CortexDecisionKind = typeof CortexDecisionKind.Type;

export const CortexDecisionAction = Schema.Literals(["approve", "deny", "later"]);
export type CortexDecisionAction = typeof CortexDecisionAction.Type;

export const CortexDecisionPolicy = Schema.Struct({
  autoApproveRisk: CortexAutoApproveRisk,
  commandAllowlist: Schema.Array(TrimmedNonEmptyString),
});
export type CortexDecisionPolicy = typeof CortexDecisionPolicy.Type;

export const CortexDecision = Schema.Struct({
  decisionId: TrimmedNonEmptyString,
  projectId: ProjectId,
  attemptId: Schema.NullOr(TrimmedNonEmptyString),
  kind: CortexDecisionKind,
  risk: CortexDecisionRisk,
  riskReasons: Schema.Array(Schema.String),
  title: TrimmedNonEmptyString,
  detail: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  staysLocal: Schema.NullOr(Schema.String),
  pushRemote: Schema.NullOr(Schema.String),
  pushDestination: Schema.NullOr(Schema.String),
  /** A bounded diff shown for landing review cards. */
  diff: Schema.optional(Schema.String),
  /** The verification verdict shown for landing review cards. */
  verification: Schema.optional(CortexExecutionVerification),
  status: CortexDecisionStatus,
  createdAt: Schema.String,
  resolvedAt: Schema.NullOr(Schema.String),
  resolutionNote: Schema.NullOr(Schema.String),
});
export type CortexDecision = typeof CortexDecision.Type;

export const ProjectCortexDecisionsInput = Schema.Struct({ projectId: ProjectId });
export type ProjectCortexDecisionsInput = typeof ProjectCortexDecisionsInput.Type;

export const ProjectCortexDecisionsResult = Schema.Struct({
  decisions: Schema.Array(CortexDecision),
  attention: NonNegativeInt,
  policy: CortexDecisionPolicy,
});
export type ProjectCortexDecisionsResult = typeof ProjectCortexDecisionsResult.Type;

export const ProjectCortexResolveDecisionInput = Schema.Struct({
  projectId: ProjectId,
  decisionId: TrimmedNonEmptyString,
  action: CortexDecisionAction,
  note: Schema.optional(TrimmedNonEmptyString),
});
export type ProjectCortexResolveDecisionInput = typeof ProjectCortexResolveDecisionInput.Type;

export const ProjectCortexResolveDecisionResult = Schema.Struct({
  decision: CortexDecision,
  attempt: Schema.optional(CortexExecutionAttemptSummary),
});
export type ProjectCortexResolveDecisionResult = typeof ProjectCortexResolveDecisionResult.Type;

export const ProjectCortexEditDecisionInput = Schema.Struct({
  projectId: ProjectId,
  decisionId: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
});
export type ProjectCortexEditDecisionInput = typeof ProjectCortexEditDecisionInput.Type;

export const ProjectCortexEditDecisionResult = Schema.Struct({
  decision: CortexDecision,
  attempt: Schema.optional(CortexExecutionAttemptSummary),
});
export type ProjectCortexEditDecisionResult = typeof ProjectCortexEditDecisionResult.Type;

export const ProjectCortexUpdateDecisionPolicyInput = Schema.Struct({
  projectId: ProjectId,
  policy: CortexDecisionPolicy,
});
export type ProjectCortexUpdateDecisionPolicyInput =
  typeof ProjectCortexUpdateDecisionPolicyInput.Type;

export const ProjectCortexUpdateDecisionPolicyResult = Schema.Struct({
  policy: CortexDecisionPolicy,
});
export type ProjectCortexUpdateDecisionPolicyResult =
  typeof ProjectCortexUpdateDecisionPolicyResult.Type;

export const ProjectCortexRequestPushInput = Schema.Struct({ projectId: ProjectId });
export type ProjectCortexRequestPushInput = typeof ProjectCortexRequestPushInput.Type;

export const ProjectCortexRequestPushResult = Schema.Struct({ decision: CortexDecision });
export type ProjectCortexRequestPushResult = typeof ProjectCortexRequestPushResult.Type;

export class ProjectCortexDecisionError extends Schema.TaggedError<ProjectCortexDecisionError>()(
  "ProjectCortexDecisionError",
  {
    projectId: ProjectId,
    decisionId: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class ProjectCortexExecutionError extends Schema.TaggedError<ProjectCortexExecutionError>()(
  "ProjectCortexExecutionError",
  {
    projectId: ProjectId,
    attemptId: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const ProjectFileFailure = Schema.Literals([
  "workspace_path_outside_root",
  "resolved_path_outside_root",
  "path_not_file",
  "binary_file",
  "operation_failed",
]);
export type ProjectFileFailure = typeof ProjectFileFailure.Type;

export const ProjectFileOperation = Schema.Literals([
  "realpath-workspace-root",
  "realpath-target",
  "open",
  "stat",
  "read",
  "close",
  "make-directory",
  "write-file",
]);
export type ProjectFileOperation = typeof ProjectFileOperation.Type;

type ProjectFileFailureContext = {
  readonly cwd: string;
  readonly relativePath: string;
  readonly failure: ProjectFileFailure;
  readonly resolvedPath?: string;
  readonly resolvedWorkspaceRoot?: string;
  readonly operation?: ProjectFileOperation;
  readonly operationPath?: string;
  readonly cause?: unknown;
};

export class ProjectReadFileError extends Schema.TaggedError<ProjectReadFileError>()(
  "ProjectReadFileError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    relativePath: Schema.optional(Schema.NonEmptyString),
    failure: Schema.optional(ProjectFileFailure),
    resolvedPath: Schema.optional(Schema.NonEmptyString),
    resolvedWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
    operation: Schema.optional(ProjectFileOperation),
    operationPath: Schema.optional(Schema.NonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // @effect-diagnostics-next-line overriddenSchemaConstructor:off
  constructor(props: ProjectFileFailureContext) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ??
        `Failed to read workspace file '${props.relativePath}' in '${props.cwd}'.`,
    } as any);
  }
}

export const ProjectWriteFileInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  relativePath: Schema.NonEmptyString.check(Schema.isMaxLength(PROJECT_WRITE_FILE_PATH_MAX_LENGTH)),
  contents: Schema.String,
});
export type ProjectWriteFileInput = typeof ProjectWriteFileInput.Type;

export const ProjectWriteFileResult = Schema.Struct({
  relativePath: Schema.NonEmptyString,
});
export type ProjectWriteFileResult = typeof ProjectWriteFileResult.Type;

export const ProjectEnsureScratchResult = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectEnsureScratchResult = typeof ProjectEnsureScratchResult.Type;

export const ProjectCreateNewInput = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
});
export type ProjectCreateNewInput = typeof ProjectCreateNewInput.Type;

export const ProjectCreateNewResult = Schema.Struct({
  projectId: ProjectId,
  workspaceRoot: TrimmedNonEmptyString,
  /** The project and its files exist either way. */
  commitError: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProjectCreateNewResult = typeof ProjectCreateNewResult.Type;

export const ProjectCreateFromThreadInput = Schema.Struct({
  threadId: ThreadId,
});
export type ProjectCreateFromThreadInput = typeof ProjectCreateFromThreadInput.Type;

export const ProjectCreateFromThreadResult = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectCreateFromThreadResult = typeof ProjectCreateFromThreadResult.Type;

export class ProjectWriteFileError extends Schema.TaggedError<ProjectWriteFileError>()(
  "ProjectWriteFileError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    relativePath: Schema.optional(Schema.NonEmptyString),
    failure: Schema.optional(ProjectFileFailure),
    resolvedPath: Schema.optional(Schema.NonEmptyString),
    resolvedWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
    operation: Schema.optional(ProjectFileOperation),
    operationPath: Schema.optional(Schema.NonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // @effect-diagnostics-next-line overriddenSchemaConstructor:off
  constructor(props: ProjectFileFailureContext) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ??
        `Failed to write workspace file '${props.relativePath}' in '${props.cwd}'.`,
    } as any);
  }
}
