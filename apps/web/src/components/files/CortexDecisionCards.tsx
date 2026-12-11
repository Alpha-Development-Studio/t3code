import { useAtomCommand } from "~/state/use-atom-command";
import { projectEnvironment } from "~/state/projects";
import { useGT } from "gt-react";
import { useState } from "react";
import type { CortexDecision, EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useProjectCortexDecisionsQuery } from "./projectFilesQueryState";

interface CortexDecisionCardsProps {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  enabled: boolean;
  canOperate: boolean;
}

const RISK_CLASS: Readonly<Record<CortexDecision["risk"], string>> = {
  low: "text-muted-foreground",
  medium: "text-warning-foreground",
  high: "text-warning-foreground",
  destructive: "text-destructive",
};

export function CortexDecisionCards({
  environmentId,
  projectId,
  enabled,
  canOperate,
}: CortexDecisionCardsProps) {
  const gt = useGT();
  const decisions = useProjectCortexDecisionsQuery(environmentId, projectId, enabled);
  const resolveDecision = useAtomCommand(projectEnvironment.resolveCortexDecision);
  const editDecision = useAtomCommand(projectEnvironment.editCortexDecision);
  const updatePolicy = useAtomCommand(projectEnvironment.updateCortexDecisionPolicy);
  const requestPush = useAtomCommand(projectEnvironment.requestCortexPush);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [commandDraft, setCommandDraft] = useState("");
  const [autoApproveRiskDraft, setAutoApproveRiskDraft] = useState<
    "none" | "low" | "medium" | null
  >(null);
  const [allowlistDraft, setAllowlistDraft] = useState<string | null>(null);
  const autoApproveRisk = autoApproveRiskDraft ?? decisions.policy.autoApproveRisk;
  const allowlist = allowlistDraft ?? decisions.policy.commandAllowlist.join("\n");

  const pending = decisions.decisions.filter((decision) => decision.status === "pending");
  const history = decisions.decisions.filter((decision) => decision.status !== "pending");

  const runDecision = async (decision: CortexDecision, action: "approve" | "deny" | "later") => {
    setError(null);
    setBusy(decision.decisionId);
    try {
      const result = await resolveDecision({
        environmentId,
        input: { projectId, decisionId: decision.decisionId, action },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        setError(
          cause instanceof Error ? cause.message : gt("The decision could not be recorded."),
        );
      }
    } finally {
      setBusy(null);
    }
  };

  const saveCommand = async (decision: CortexDecision) => {
    setError(null);
    setBusy(decision.decisionId);
    try {
      const result = await editDecision({
        environmentId,
        input: { projectId, decisionId: decision.decisionId, command: commandDraft },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const cause = squashAtomCommandFailure(result);
          setError(
            cause instanceof Error ? cause.message : gt("The command could not be updated."),
          );
        }
        return;
      }
      setEditingId(null);
      setCommandDraft("");
    } finally {
      setBusy(null);
    }
  };

  const savePolicy = async () => {
    setError(null);
    setBusy("policy");
    try {
      const result = await updatePolicy({
        environmentId,
        input: {
          projectId,
          policy: {
            autoApproveRisk,
            commandAllowlist: allowlist
              .split("\n")
              .map((prefix) => prefix.trim())
              .filter((prefix) => prefix.length > 0),
          },
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        setError(cause instanceof Error ? cause.message : gt("The policy could not be saved."));
        return;
      }
      setAutoApproveRiskDraft(null);
      setAllowlistDraft(null);
    } finally {
      setBusy(null);
    }
  };

  const requestGitPush = async () => {
    setError(null);
    setBusy("push");
    try {
      const result = await requestPush({ environmentId, input: { projectId } });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        setError(cause instanceof Error ? cause.message : gt("A push card could not be created."));
      }
    } finally {
      setBusy(null);
    }
  };

  if (!enabled) return null;

  return (
    <section className="shrink-0 border-b px-3 py-2 text-xs" aria-label={gt("Cortex decisions")}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{gt("Decision cards")}</span>
        {decisions.attention > 0 ? (
          <span className="rounded bg-warning/15 px-1.5 py-0.5 text-warning-foreground">
            {gt("{count, plural, one {# needs attention} other {# need attention}}", {
              count: decisions.attention,
            })}
          </span>
        ) : (
          <span className="text-muted-foreground">{gt("No blocking decisions")}</span>
        )}
        <span className="flex-1" />
        {canOperate ? (
          <button
            type="button"
            className="rounded border px-2 py-0.5 text-2xs hover:bg-muted disabled:opacity-50"
            disabled={busy !== null}
            onClick={() => void requestGitPush()}
          >
            {busy === "push" ? gt("Reading Git...") : gt("Review a Git push")}
          </button>
        ) : null}
      </div>
      <p className="mt-1 text-muted-foreground">
        {gt(
          "High and destructive actions never auto-approve. High-impact work pauses here after verification so you can review its diff and checks before it lands.",
        )}
      </p>
      {decisions.error ? <div className="mt-1 text-destructive">{decisions.error}</div> : null}
      {error ? <div className="mt-1 text-destructive">{error}</div> : null}

      {pending.length === 0 ? (
        <p className="mt-2 text-muted-foreground">{gt("Nothing is waiting for a decision.")}</p>
      ) : (
        <div className="mt-2 space-y-2">
          {pending.map((decision) => {
            const editing = decision.kind !== "landing" && editingId === decision.decisionId;
            const isBusy = busy === decision.decisionId;
            const isLanding = decision.kind === "landing";
            return (
              <article
                className="rounded border border-l-2 border-l-warning p-2"
                key={decision.decisionId}
                data-risk={decision.risk}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-2xs">{decision.decisionId}</span>
                  <span className={`text-2xs font-medium ${RISK_CLASS[decision.risk]}`}>
                    {decision.risk === "low"
                      ? gt("Low risk")
                      : decision.risk === "medium"
                        ? gt("Medium risk")
                        : decision.risk === "high"
                          ? gt("High risk")
                          : gt("Destructive")}
                  </span>
                  <span className="text-2xs text-muted-foreground">
                    {decision.kind === "git_push"
                      ? gt("Git push")
                      : isLanding
                        ? gt("Landing review")
                        : gt("Cortex attempt")}
                  </span>
                </div>
                <div className="mt-1 font-medium">{decision.title}</div>
                <div className="mt-0.5 text-muted-foreground">{decision.detail}</div>
                {decision.riskReasons.length > 0 ? (
                  <div className="mt-1 text-muted-foreground">
                    {gt("Why this risk")}: {decision.riskReasons.join(" · ")}
                  </div>
                ) : null}
                {isLanding ? (
                  <div className="mt-2 space-y-2">
                    <div>
                      <div className="font-medium">{gt("Verification")}</div>
                      <div className="text-muted-foreground">
                        {decision.verification?.state === "passed"
                          ? gt("Passed")
                          : decision.verification?.state === "failed"
                            ? gt("Failed")
                            : decision.verification?.state === "unavailable"
                              ? gt("Unavailable")
                              : gt("Not recorded")}
                        {decision.verification && decision.verification.failed.length > 0
                          ? ` · ${gt("Failed checks")}: ${decision.verification.failed.join(", ")}`
                          : ""}
                        {decision.verification && decision.verification.unavailable.length > 0
                          ? ` · ${gt("Unavailable checks")}: ${decision.verification.unavailable.join(", ")}`
                          : ""}
                      </div>
                    </div>
                    <details className="rounded border bg-muted/20" open>
                      <summary className="cursor-pointer px-2 py-1 font-medium">
                        {gt("Review diff")}
                      </summary>
                      <pre className="max-h-64 overflow-auto border-t p-2 font-mono text-2xs whitespace-pre-wrap break-all">
                        {decision.diff && decision.diff.length > 0
                          ? decision.diff
                          : gt("No file changes were recorded.")}
                      </pre>
                    </details>
                  </div>
                ) : editing ? (
                  <div className="mt-1 space-y-1">
                    <textarea
                      className="min-h-20 w-full rounded border bg-background p-1 font-mono text-2xs"
                      aria-label={gt("Exact command")}
                      value={commandDraft}
                      onChange={(event) => setCommandDraft(event.target.value)}
                    />
                    <div className="flex gap-2">
                      <button
                        type="button"
                        className="rounded border px-2 py-0.5 text-2xs hover:bg-muted disabled:opacity-50"
                        disabled={isBusy || commandDraft.trim().length === 0}
                        onClick={() => void saveCommand(decision)}
                      >
                        {isBusy ? gt("Saving...") : gt("Save command")}
                      </button>
                      <button
                        type="button"
                        className="rounded border px-2 py-0.5 text-2xs hover:bg-muted"
                        onClick={() => {
                          setEditingId(null);
                          setCommandDraft("");
                        }}
                      >
                        {gt("Cancel")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <pre className="mt-1 max-h-32 overflow-auto rounded bg-muted/40 p-1 font-mono text-2xs whitespace-pre-wrap break-all">
                    {decision.command}
                  </pre>
                )}
                {decision.staysLocal ? (
                  <div className="mt-1 text-muted-foreground">
                    {gt("What stays local")}: {decision.staysLocal}
                  </div>
                ) : null}
                {decision.pushRemote && decision.pushDestination ? (
                  <div className="mt-1 text-muted-foreground">
                    {gt("Destination")}: {decision.pushRemote} · {decision.pushDestination}
                  </div>
                ) : null}
                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="rounded border px-2 py-0.5 text-2xs hover:bg-muted disabled:opacity-50"
                    disabled={!canOperate || busy !== null}
                    onClick={() => void runDecision(decision, "approve")}
                  >
                    {isBusy ? gt("Working...") : isLanding ? gt("Approve and land") : gt("Approve")}
                  </button>
                  {isLanding ? null : (
                    <button
                      type="button"
                      className="rounded border px-2 py-0.5 text-2xs hover:bg-muted disabled:opacity-50"
                      disabled={!canOperate || busy !== null}
                      onClick={() => {
                        setEditingId(decision.decisionId);
                        setCommandDraft(decision.command);
                      }}
                    >
                      {gt("Edit")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="rounded border px-2 py-0.5 text-2xs hover:bg-muted disabled:opacity-50"
                    disabled={!canOperate || busy !== null}
                    onClick={() => void runDecision(decision, "later")}
                  >
                    {gt("Ask me later")}
                  </button>
                  <button
                    type="button"
                    className="rounded border px-2 py-0.5 text-2xs hover:bg-muted disabled:opacity-50"
                    disabled={!canOperate || busy !== null}
                    onClick={() => void runDecision(decision, "deny")}
                  >
                    {gt("Deny")}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <details className="mt-2" open={history.length > 0}>
        <summary className="cursor-pointer font-medium">
          {gt("Decision history ({count})", { count: history.length })}
        </summary>
        {history.length === 0 ? (
          <p className="mt-1 text-muted-foreground">{gt("No decisions recorded yet.")}</p>
        ) : (
          <ul className="mt-1 space-y-1">
            {history.map((decision) => (
              <li key={decision.decisionId} className="break-words">
                <span className="font-mono text-2xs">{decision.decisionId}</span>{" "}
                <span className="font-medium">{decision.title}</span> · {decision.status}
                {decision.resolutionNote ? (
                  <div className="text-muted-foreground">{decision.resolutionNote}</div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </details>

      <div className="mt-2 space-y-1 border-t pt-2">
        <div className="font-medium">{gt("Auto-approval policy")}</div>
        <label className="flex flex-wrap items-center gap-2">
          <span>{gt("Auto-approve up to")}</span>
          <select
            className="rounded border bg-background px-1 py-0.5"
            value={autoApproveRisk}
            disabled={!canOperate || busy !== null}
            onChange={(event) =>
              setAutoApproveRiskDraft(event.target.value as "none" | "low" | "medium")
            }
          >
            <option value="none">{gt("Never")}</option>
            <option value="low">{gt("Low risk")}</option>
            <option value="medium">{gt("Medium risk")}</option>
          </select>
        </label>
        <label className="block">
          <span>{gt("Command prefix allowlist (one per line)")}</span>
          <textarea
            className="mt-1 min-h-14 w-full rounded border bg-background p-1 font-mono text-2xs"
            value={allowlist}
            disabled={!canOperate || busy !== null}
            onChange={(event) => setAllowlistDraft(event.target.value)}
          />
        </label>
        <button
          type="button"
          className="rounded border px-2 py-0.5 text-2xs hover:bg-muted disabled:opacity-50"
          disabled={!canOperate || busy !== null}
          onClick={() => void savePolicy()}
        >
          {busy === "policy" ? gt("Saving...") : gt("Save policy")}
        </button>
      </div>
    </section>
  );
}
