import {
  type CortexAutoApproveRisk,
  type CortexAutopilotSummary,
  type CortexAutopilotTaskStatus,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { useState } from "react";

import { useProjectCortexAutopilotsQuery } from "./projectFilesQueryState";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

interface CortexAutopilotControlsProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly enabled: boolean;
  readonly hasOpenTasks: boolean;
  readonly planValid: boolean;
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
}

type AutopilotAction = "start" | "pause" | "resume" | "stop";
type Translate = ReturnType<typeof useGT>;

const BUTTON_CLASS =
  "rounded border px-2 py-1 hover:bg-muted disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

function runStatusLabel(status: CortexAutopilotSummary["status"], gt: Translate) {
  switch (status) {
    case "running":
      return gt("Running");
    case "paused":
      return gt("Paused");
    case "interrupted":
      return gt("Interrupted");
    case "stopped":
      return gt("Stopped");
    case "completed":
      return gt("Completed");
    case "completed_with_blocks":
      return gt("Completed with blocked tasks");
  }
}

function taskStatusLabel(status: CortexAutopilotTaskStatus, gt: Translate) {
  switch (status) {
    case "pending":
      return gt("Ready");
    case "waiting_dependencies":
      return gt("Waiting on dependencies");
    case "awaiting_approval":
      return gt("Awaiting approval");
    case "approved":
      return gt("Approved");
    case "running":
      return gt("Running");
    case "verifying":
      return gt("Verifying");
    case "waiting_landing":
      return gt("Waiting to land");
    case "completed":
      return gt("Completed");
    case "blocked":
      return gt("Blocked");
    case "interrupted":
      return gt("Interrupted");
  }
}

export function CortexAutopilotControls({
  environmentId,
  projectId,
  enabled,
  hasOpenTasks,
  planValid,
  modelSelection,
  runtimeMode,
}: CortexAutopilotControlsProps) {
  const gt = useGT();
  const query = useProjectCortexAutopilotsQuery(environmentId, projectId, enabled);
  const canOperate = useAtomValue(
    projectEnvironment.startCortexAutopilot.permissionAtom(environmentId),
  );
  const start = useAtomCommand(projectEnvironment.startCortexAutopilot);
  const pause = useAtomCommand(projectEnvironment.pauseCortexAutopilot);
  const resume = useAtomCommand(projectEnvironment.resumeCortexAutopilot);
  const stop = useAtomCommand(projectEnvironment.stopCortexAutopilot);
  const [busy, setBusy] = useState<AutopilotAction | null>(null);
  const [tier, setTier] = useState<CortexAutoApproveRisk | null>(null);
  const tierLabels = {
    inherit: gt("Project policy"),
    none: gt("Allowlist only"),
    low: gt("Low risk"),
    medium: gt("Low and medium risk"),
  };
  const [actionError, setActionError] = useState<string | null>(null);
  const activeRun = query.runs.find(
    (run) => run.status === "running" || run.status === "paused" || run.status === "interrupted",
  );
  const displayedRun = activeRun ?? query.runs[0];
  const canStart =
    canOperate &&
    !query.isPending &&
    !query.error &&
    busy === null &&
    hasOpenTasks &&
    planValid &&
    modelSelection !== null;

  const requestAction = (action: AutopilotAction) => {
    if (action === "start") {
      if (modelSelection === null) return null;
      return start({
        environmentId,
        input: { projectId, modelSelection, runtimeMode, autoApproveRisk: tier },
      });
    }
    if (activeRun === undefined) return null;
    const input = { projectId, autopilotId: activeRun.autopilotId };
    const command = action === "pause" ? pause : action === "resume" ? resume : stop;
    return command({ environmentId, input });
  };

  const runAction = async (action: AutopilotAction) => {
    setActionError(null);
    setBusy(action);
    try {
      const result = await requestAction(action);
      if (action === "start" && result?._tag === "Success") setTier(null);
      if (result !== null && result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        setActionError(cause instanceof Error ? cause.message : gt("The autopilot action failed."));
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="shrink-0 border-b px-3 py-2 text-xs" aria-label={gt("Cortex autopilot")}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-medium">{gt("Autopilot")}</h3>
          <p className="text-muted-foreground">
            {modelSelection === null
              ? gt("Set a default project model before starting autopilot.")
              : gt("Worker model: {model} · {runtime}", {
                  model: modelSelection.model,
                  runtime: runtimeMode,
                })}
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {activeRun === undefined ? (
            <label className="flex flex-wrap items-center gap-1.5">
              {gt("Auto-approve risk")}
              <select
                className={`${BUTTON_CLASS} bg-background`}
                disabled={!canStart}
                value={tier ?? "inherit"}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setTier(value === "low" || value === "medium" || value === "none" ? value : null);
                }}
              >
                {Object.entries(tierLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {activeRun?.status === "running" ? (
            <button
              type="button"
              className={BUTTON_CLASS}
              disabled={!canOperate || busy !== null}
              onClick={() => void runAction("pause")}
            >
              {busy === "pause" ? gt("Pausing...") : gt("Pause")}
            </button>
          ) : null}
          {activeRun?.status === "paused" || activeRun?.status === "interrupted" ? (
            <button
              type="button"
              className={BUTTON_CLASS}
              disabled={!canOperate || busy !== null}
              onClick={() => void runAction("resume")}
            >
              {busy === "resume" ? gt("Resuming...") : gt("Resume")}
            </button>
          ) : null}
          {activeRun === undefined ? (
            <button
              type="button"
              className={BUTTON_CLASS}
              disabled={!canStart}
              onClick={() => void runAction("start")}
            >
              {busy === "start" ? gt("Starting...") : gt("Run eligible tasks")}
            </button>
          ) : (
            <button
              type="button"
              className={BUTTON_CLASS}
              disabled={!canOperate || busy !== null}
              onClick={() => void runAction("stop")}
            >
              {busy === "stop" ? gt("Stopping...") : gt("Stop")}
            </button>
          )}
        </div>
      </div>
      {canOperate ? null : (
        <p className="mt-1 text-muted-foreground">{gt("Read-only connection.")}</p>
      )}
      {planValid ? null : (
        <p className="mt-1 text-destructive">
          {gt("Fix the plan errors before starting autopilot.")}
        </p>
      )}
      {planValid && !hasOpenTasks ? (
        <p className="mt-1 text-muted-foreground">{gt("The plan has no open tasks.")}</p>
      ) : null}
      {query.isPending ? (
        <p className="mt-2" role="status">
          {gt("Loading autopilot status...")}
        </p>
      ) : null}
      {query.error ? (
        <div className="mt-2" role="alert">
          <p className="text-destructive">{query.error}</p>
          <button type="button" className={`mt-1 ${BUTTON_CLASS}`} onClick={query.refresh}>
            {gt("Retry")}
          </button>
        </div>
      ) : null}
      {actionError ? (
        <p className="mt-2 text-destructive" role="alert">
          {actionError}
        </p>
      ) : null}
      {!query.isPending && !query.error && displayedRun === undefined ? (
        <p className="mt-2 text-muted-foreground">{gt("No autopilot runs yet.")}</p>
      ) : null}
      {!query.isPending && !query.error && displayedRun !== undefined ? (
        <div className="mt-2 rounded border p-2" aria-live="polite">
          <div className="flex flex-wrap items-baseline justify-between gap-1">
            <p className="font-medium">
              {gt("Run status: {status}", { status: runStatusLabel(displayedRun.status, gt) })}
            </p>
            <p className="text-muted-foreground">
              {displayedRun.modelSelection.model} · {displayedRun.runtimeMode}
            </p>
          </div>
          <p className="text-muted-foreground">
            {gt("Auto-approve risk")}: {tierLabels[displayedRun.autoApproveRisk ?? "inherit"]}
          </p>
          {displayedRun.detail ? (
            <p className="mt-1 text-muted-foreground">{displayedRun.detail}</p>
          ) : null}
          <ul className="mt-2 max-h-36 space-y-1 overflow-auto" aria-label={gt("Autopilot tasks")}>
            {displayedRun.tasks.map((task) => (
              <li key={task.taskKey} className="flex flex-wrap justify-between gap-x-3 gap-y-0.5">
                <span className="min-w-0 break-words">
                  {task.taskKey}: {task.title}
                </span>
                <span className="shrink-0 text-muted-foreground">
                  {taskStatusLabel(task.status, gt)} ·{" "}
                  {gt("Attempts: {count}", { count: task.attemptCount })}
                  {task.blockedBy.length > 0
                    ? ` · ${gt("Blocked by {tasks}", { tasks: task.blockedBy.join(", ") })}`
                    : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
