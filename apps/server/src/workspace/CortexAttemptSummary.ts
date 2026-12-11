import {
  type CortexExecutionCommandFailure,
  type CortexExecutionLanding,
  CortexExecutionLandingFailure,
  type CortexExecutionAttemptSummary,
  type CortexExecutionVerification,
  CortexCrossReview,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type * as CortexExecutionStore from "./CortexExecutionStore.ts";

const isCrossReview = Schema.is(CortexCrossReview);

const isCommandFailure = (value: unknown): value is CortexExecutionCommandFailure => {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.check === "string" &&
    typeof entry.command === "string" &&
    (entry.exitCode === null || typeof entry.exitCode === "number") &&
    typeof entry.timedOut === "boolean" &&
    typeof entry.output === "string"
  );
};

/** Reads a stored verdict defensively: an older or damaged row must not break the list. */
export const cortexVerificationSummary = (
  json: string | null,
): CortexExecutionVerification | undefined => {
  if (json === null) return undefined;
  try {
    const parsed = JSON.parse(json) as {
      readonly verdict?: {
        readonly state?: unknown;
        readonly failed?: unknown;
        readonly unavailable?: unknown;
        readonly commandFailures?: unknown;
        readonly crossReview?: unknown;
      };
    };
    const verdict = parsed.verdict;
    if (verdict === undefined) return undefined;
    const state = verdict.state;
    if (state !== "passed" && state !== "failed" && state !== "unavailable") return undefined;
    if (!Array.isArray(verdict.failed) || !Array.isArray(verdict.unavailable)) return undefined;
    const commandFailures = Array.isArray(verdict.commandFailures)
      ? verdict.commandFailures.filter(isCommandFailure)
      : [];
    const crossReview = isCrossReview(verdict.crossReview) ? verdict.crossReview : undefined;
    return {
      state,
      failed: verdict.failed.filter((item): item is string => typeof item === "string"),
      unavailable: verdict.unavailable.filter((item): item is string => typeof item === "string"),
      ...(commandFailures.length === 0 ? {} : { commandFailures }),
      ...(crossReview === undefined ? {} : { crossReview }),
    };
  } catch {
    return undefined;
  }
};

const baselineHead = (json: string | null): string | null => {
  if (json === null) return null;
  try {
    const parsed = JSON.parse(json) as { readonly head?: unknown };
    return typeof parsed.head === "string" ? parsed.head : null;
  } catch {
    return null;
  }
};

const decodeLandingFailure = Schema.decodeUnknownSync(CortexExecutionLandingFailure);

const landingFailureSummary = (json: string | null) => {
  if (json === null) return undefined;
  try {
    return decodeLandingFailure(JSON.parse(json) as unknown);
  } catch {
    return undefined;
  }
};

const landingSummary = (json: string | null): CortexExecutionLanding | undefined => {
  if (json === null) return undefined;
  try {
    const parsed = JSON.parse(json) as {
      readonly state?: unknown;
      readonly landedAt?: unknown;
      readonly undoneAt?: unknown;
      readonly checkpointPath?: unknown;
      readonly projectHead?: unknown;
      readonly worktreeCommit?: unknown;
    };
    if (
      (parsed.state !== "landed" && parsed.state !== "undone") ||
      typeof parsed.landedAt !== "string" ||
      (parsed.undoneAt !== undefined && typeof parsed.undoneAt !== "string") ||
      typeof parsed.checkpointPath !== "string" ||
      typeof parsed.projectHead !== "string" ||
      (parsed.worktreeCommit !== null && typeof parsed.worktreeCommit !== "string")
    )
      return undefined;
    return {
      state: parsed.state,
      landedAt: parsed.landedAt,
      ...(parsed.undoneAt === undefined ? {} : { undoneAt: parsed.undoneAt }),
      checkpointPath: parsed.checkpointPath,
      projectHead: parsed.projectHead,
      worktreeCommit: parsed.worktreeCommit as string | null,
    };
  } catch {
    return undefined;
  }
};

export const cortexAttemptSummary = (
  attempt: CortexExecutionStore.CortexExecutionAttempt,
): CortexExecutionAttemptSummary => {
  const verification = cortexVerificationSummary(attempt.verification_json);
  const landing = landingSummary(attempt.landing_json);
  const landingFailure = landingFailureSummary(attempt.landing_failure_json);
  return {
    attemptId: attempt.attempt_id,
    taskKey: attempt.task_key,
    status: attempt.status,
    threadId: attempt.thread_id,
    worktreePath: attempt.worktree_path,
    approvalBy: attempt.approval_by,
    approvalAt: attempt.approval_at,
    baselineHead: baselineHead(attempt.baseline_json),
    createdAt: attempt.created_at,
    updatedAt: attempt.updated_at,
    ...(attempt.end_reason === null ? {} : { endReason: attempt.end_reason }),
    ...(verification === undefined ? {} : { verification }),
    ...(landing === undefined ? {} : { landing }),
    ...(landingFailure === undefined ? {} : { landingFailure }),
  };
};
