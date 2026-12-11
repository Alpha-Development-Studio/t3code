import {
  type CortexAutoApproveRisk,
  type CortexDecision,
  type CortexDecisionAction,
  type CortexDecisionPolicy,
  CortexExecutionVerification,
  type CortexExecutionTaskSnapshot,
  ProjectCortexDecisionError as DecisionError,
  type ProjectCortexDecisionsResult,
  type ProjectCortexEditDecisionResult,
  type ProjectCortexRequestPushResult,
  type ProjectCortexResolveDecisionResult,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { cortexAttemptSummary } from "./CortexAttemptSummary.ts";
import * as CortexDecisionStore from "./CortexDecisionStore.ts";
import {
  assessCortexCommand,
  cortexDecisionAutoApproved,
  parseCortexPushCommand,
  publicCortexPushUrl,
  redactCortexSecrets,
  riskFromCommands,
} from "./CortexDecisionPolicy.ts";
import * as CortexExecutionStore from "./CortexExecutionStore.ts";
import * as CortexSuccessTransition from "./CortexSuccessTransition.ts";

const PUSH_TIMEOUT = "120 seconds";
const CORTEX_DIRTY_LIST_LIMIT = 20;
const encodeVerificationJson = Schema.encodeEffect(
  Schema.fromJsonString(CortexExecutionVerification),
);
const isDecisionError = Schema.is(DecisionError);

export class CortexDecisions extends Context.Service<
  CortexDecisions,
  {
    readonly list: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectCortexDecisionsResult, DecisionError>;
    readonly subscribe: (
      projectId: ProjectId,
    ) => Stream.Stream<ProjectCortexDecisionsResult, DecisionError>;
    readonly createAttemptDecision: (input: {
      readonly projectId: ProjectId;
      readonly autoApproveRisk?: CortexAutoApproveRisk | null;
      readonly attemptId: string;
      readonly task: CortexExecutionTaskSnapshot;
      readonly at: string;
    }) => Effect.Effect<CortexDecision | null, DecisionError>;
    readonly findPendingForAttempt: (
      projectId: ProjectId,
      attemptId: string,
    ) => Effect.Effect<CortexDecision | null, DecisionError>;
    readonly resolve: (input: {
      readonly projectId: ProjectId;
      readonly decisionId: string;
      readonly action: CortexDecisionAction;
      readonly actor: string;
      readonly note?: string;
      readonly at: string;
    }) => Effect.Effect<ProjectCortexResolveDecisionResult, DecisionError>;
    readonly editCommand: (input: {
      readonly projectId: ProjectId;
      readonly decisionId: string;
      readonly command: string;
    }) => Effect.Effect<ProjectCortexEditDecisionResult, DecisionError>;
    readonly updatePolicy: (input: {
      readonly projectId: ProjectId;
      readonly policy: CortexDecisionPolicy;
      readonly at: string;
    }) => Effect.Effect<CortexDecisionPolicy, DecisionError>;
    readonly requestPush: (input: {
      readonly projectId: ProjectId;
      readonly at: string;
    }) => Effect.Effect<ProjectCortexRequestPushResult, DecisionError>;
    /** Returns null for low-impact work, which still lands automatically. */
    readonly createLandingDecision: (input: {
      readonly projectId: ProjectId;
      readonly attemptId: string;
      readonly task: CortexExecutionTaskSnapshot;
      readonly at: string;
    }) => Effect.Effect<CortexDecision | null, DecisionError>;
    readonly findLatestLandingForAttempt: (
      projectId: ProjectId,
      attemptId: string,
    ) => Effect.Effect<CortexDecision | null, DecisionError>;
    /** Repairs decision cards and approved pushes left inconsistent by a previous process. */
    readonly reconcile: (at: string) => Effect.Effect<number>;
    readonly changes: PubSub.PubSub<void>;
  }
>()("t3/workspace/CortexDecisions") {}

const make = Effect.gen(function* () {
  const store = yield* CortexDecisionStore.CortexDecisionStore;
  const executionStore = yield* CortexExecutionStore.CortexExecutionStore;
  const projectService = yield* ProjectService.ProjectService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const landing = yield* CortexSuccessTransition.CortexSuccessTransition;

  const failure = (projectId: ProjectId, message: string, cause?: unknown) =>
    new DecisionError({
      projectId,
      message,
      ...(cause === undefined ? {} : { cause }),
    });

  const readProject = (projectId: ProjectId) =>
    projectService.getById(projectId).pipe(
      Effect.mapError((cause) =>
        failure(projectId, "Failed to read the Cortex project for a decision.", cause),
      ),
      Effect.flatMap((project) =>
        Effect.fromOption(project, () =>
          failure(projectId, "Cortex decision project was not found."),
        ),
      ),
    );

  const announce = Effect.all(
    [PubSub.publish(store.changes, undefined), PubSub.publish(executionStore.changes, undefined)],
    { discard: true },
  );

  const transactionError = (projectId: ProjectId, cause: unknown) =>
    isDecisionError(cause)
      ? cause
      : failure(projectId, "The Cortex decision transaction could not be committed.", cause);

  const runGit = (projectId: ProjectId, cwd: string, args: ReadonlyArray<string>) =>
    runner
      .run({
        command: "git",
        args: ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
        cwd,
        timeout: "30 seconds",
        maxOutputBytes: 1024 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(projectId, "Could not run Git for the Cortex decision.", cause),
        ),
      );

  const gitText = Effect.fn("CortexDecisions.gitText")(function* (
    projectId: ProjectId,
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    const result = yield* runGit(projectId, cwd, args);
    if (result.code !== 0 || result.timedOut) {
      return yield* failure(
        projectId,
        `Could not resolve the Git push target: ${result.stderr.trim() || "git failed"}`,
      );
    }
    return result.stdout.trim();
  });

  const list: CortexDecisions["Service"]["list"] = Effect.fn("CortexDecisions.list")(
    function* (projectId) {
      const [decisions, policy] = yield* Effect.all([
        store
          .listByProject(projectId)
          .pipe(
            Effect.mapError((cause) =>
              failure(projectId, "Failed to read Cortex decision cards.", cause),
            ),
          ),
        store
          .getPolicy(projectId)
          .pipe(
            Effect.mapError((cause) =>
              failure(projectId, "Failed to read the Cortex auto-approval policy.", cause),
            ),
          ),
      ]);
      return {
        decisions,
        attention: decisions.filter((decision) => decision.status === "pending").length,
        policy,
      };
    },
  );

  // Subscribe before the snapshot read so a change between the two cannot be lost.
  const subscribe: CortexDecisions["Service"]["subscribe"] = (projectId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(store.changes);
        const snapshot = list(projectId);
        return Stream.concat(
          Stream.fromEffect(snapshot),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => snapshot)),
        );
      }),
    );

  const createAttemptDecision: CortexDecisions["Service"]["createAttemptDecision"] = Effect.fn(
    "CortexDecisions.createAttemptDecision",
  )(function* (input) {
    if (input.task.verification.length === 0) return null;
    const command = input.task.verification.join("\n");
    const assessment = riskFromCommands(input.task.verification);
    const policy = yield* store
      .getPolicy(input.projectId)
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read the Cortex auto-approval policy.", cause),
        ),
      );
    const created = yield* store
      .create({
        projectId: input.projectId,
        attemptId: input.attemptId,
        kind: "attempt_run",
        risk: assessment.risk,
        riskReasons: assessment.reasons,
        title: `Run ${input.task.key}: ${input.task.title}?`,
        detail:
          "Cortex will run this task in an isolated worktree. The exact verification commands are shown; the worker can read the project folder.",
        command,
        staysLocal: "Uncommitted project files, attempt logs and checkpoints stay on this machine.",
        at: input.at,
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to create a Cortex attempt decision.", cause),
        ),
      );
    const effectivePolicy = {
      ...policy,
      autoApproveRisk: input.autoApproveRisk ?? policy.autoApproveRisk,
    };
    if (!cortexDecisionAutoApproved(effectivePolicy, created.risk, created.command)) {
      return created;
    }

    const resolved = yield* store
      .withTransaction(
        Effect.gen(function* () {
          yield* executionStore
            .decide({
              attemptId: input.attemptId,
              actor: "policy:auto-approval",
              approved: true,
              at: input.at,
              notify: false,
            })
            .pipe(
              Effect.mapError((cause) =>
                failure(input.projectId, "The auto-approved attempt could not be approved.", cause),
              ),
            );
          return yield* store
            .resolve({
              decisionId: created.decisionId,
              status: "approved",
              note: "Auto-approved by the configured policy.",
              at: input.at,
              notify: false,
            })
            .pipe(
              Effect.mapError((cause) =>
                failure(
                  input.projectId,
                  "The auto-approved decision could not be recorded.",
                  cause,
                ),
              ),
            );
        }),
      )
      .pipe(Effect.mapError((cause) => transactionError(input.projectId, cause)));
    yield* announce;
    return resolved;
  });

  const findPendingForAttempt: CortexDecisions["Service"]["findPendingForAttempt"] = (
    projectId,
    attemptId,
  ) =>
    store
      .findPendingForAttempt(attemptId)
      .pipe(
        Effect.mapError((cause) =>
          failure(projectId, "Failed to read the pending Cortex decision.", cause),
        ),
      );

  const findLatestLandingForAttempt: CortexDecisions["Service"]["findLatestLandingForAttempt"] = (
    projectId,
    attemptId,
  ) =>
    store
      .findLatestLanding(attemptId)
      .pipe(
        Effect.mapError((cause) =>
          failure(projectId, "Failed to read the Cortex landing decision.", cause),
        ),
      );

  // Only explicitly high-impact plan tasks pause for a landing review. Default impact tasks keep
  // the existing automatic landing path.
  const createLandingDecision: CortexDecisions["Service"]["createLandingDecision"] = Effect.fn(
    "CortexDecisions.createLandingDecision",
  )(function* (input) {
    if (input.task.impact < 4) return null;
    const existing = yield* findLatestLandingForAttempt(input.projectId, input.attemptId);
    if (
      existing !== null &&
      existing.status !== "denied" &&
      existing.status !== "deferred" &&
      existing.status !== "failed"
    )
      return existing;
    const review = yield* landing
      .review({ projectId: input.projectId, attemptId: input.attemptId, at: input.at })
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "The landing review could not be prepared.", cause),
        ),
      );
    const verificationJson = yield* encodeVerificationJson(review.verification).pipe(
      Effect.mapError((cause) =>
        failure(input.projectId, "The verification summary could not be stored.", cause),
      ),
    );
    return yield* store
      .create({
        projectId: input.projectId,
        attemptId: input.attemptId,
        kind: "landing",
        risk: "high",
        riskReasons: [
          `high-impact plan task (${input.task.impact}/5)`,
          "merges verified work into the project",
        ],
        title: `Land ${input.task.key}: ${input.task.title}?`,
        detail: `This task is impact ${input.task.impact}/5 and passed verification. Review the diff and verification summary before Cortex merges it.`,
        command: "land verified worktree",
        staysLocal:
          "The verified worktree, diff and attempt logs stay on this machine until you approve landing.",
        diff: redactCortexSecrets(review.diff),
        verificationJson,
        at: input.at,
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "The landing decision card could not be created.", cause),
        ),
      );
  });

  const readDecision = Effect.fn("CortexDecisions.readDecision")(function* (
    projectId: ProjectId,
    decisionId: string,
  ) {
    const decision = yield* store
      .get(decisionId)
      .pipe(
        Effect.mapError((cause) =>
          failure(projectId, "Failed to read the Cortex decision.", cause),
        ),
      );
    if (decision === null || decision.projectId !== projectId) {
      return yield* failure(projectId, "The Cortex decision was not found for this project.");
    }
    return decision;
  });

  const resolveAttempt = Effect.fn("CortexDecisions.resolveAttempt")(function* (input: {
    readonly projectId: ProjectId;
    readonly decision: CortexDecision;
    readonly action: CortexDecisionAction;
    readonly actor: string;
    readonly note?: string;
    readonly at: string;
  }) {
    if (input.decision.attemptId === null) {
      return yield* failure(input.projectId, "This attempt decision has no attempt.");
    }
    const attempt = yield* executionStore
      .get(input.decision.attemptId)
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read the Cortex execution attempt.", cause),
        ),
      );
    if (attempt === null || attempt.project_id !== input.projectId) {
      return yield* failure(input.projectId, "The Cortex execution attempt was not found.");
    }
    if (input.action === "later") {
      const decision = yield* store
        .resolve({
          decisionId: input.decision.decisionId,
          status: "deferred",
          note: input.note ?? "Asked to decide later.",
          at: input.at,
        })
        .pipe(
          Effect.mapError((cause) =>
            failure(input.projectId, "The Cortex decision could not be deferred.", cause),
          ),
        );
      return { decision };
    }
    const approved = input.action === "approve";
    const result = yield* store
      .withTransaction(
        Effect.gen(function* () {
          yield* executionStore
            .decide({
              attemptId: attempt.attempt_id,
              actor: input.actor,
              approved,
              at: input.at,
              notify: false,
            })
            .pipe(
              Effect.mapError((cause) =>
                failure(
                  input.projectId,
                  "The Cortex execution attempt is no longer awaiting a decision.",
                  cause,
                ),
              ),
            );
          const decision = yield* store
            .resolve({
              decisionId: input.decision.decisionId,
              status: approved ? "approved" : "denied",
              note:
                input.note ??
                (approved ? "Approved by a decision card." : "Denied by a decision card."),
              at: input.at,
              notify: false,
            })
            .pipe(
              Effect.mapError((cause) =>
                failure(input.projectId, "The Cortex decision could not be recorded.", cause),
              ),
            );
          const updated = yield* executionStore
            .get(attempt.attempt_id)
            .pipe(
              Effect.mapError((cause) =>
                failure(input.projectId, "Failed to read the Cortex execution attempt.", cause),
              ),
            );
          return {
            decision,
            ...(updated === null ? {} : { attempt: cortexAttemptSummary(updated) }),
          };
        }),
      )
      .pipe(Effect.mapError((cause) => transactionError(input.projectId, cause)));
    yield* announce;
    return result;
  });

  const resolvePush = Effect.fn("CortexDecisions.resolvePush")(function* (input: {
    readonly projectId: ProjectId;
    readonly decision: CortexDecision;
    readonly action: CortexDecisionAction;
    readonly note?: string;
    readonly at: string;
  }) {
    if (input.action === "later") {
      return {
        decision: yield* store
          .resolve({
            decisionId: input.decision.decisionId,
            status: "deferred",
            note: input.note ?? "Asked to decide later.",
            at: input.at,
          })
          .pipe(
            Effect.mapError((cause) =>
              failure(input.projectId, "The Cortex decision could not be deferred.", cause),
            ),
          ),
      };
    }
    if (input.action === "deny") {
      return {
        decision: yield* store
          .resolve({
            decisionId: input.decision.decisionId,
            status: "denied",
            note: input.note ?? "Denied by a decision card.",
            at: input.at,
          })
          .pipe(
            Effect.mapError((cause) =>
              failure(input.projectId, "The Cortex decision could not be denied.", cause),
            ),
          ),
      };
    }

    const project = yield* readProject(input.projectId);
    const target = yield* Effect.try({
      try: () => parseCortexPushCommand(input.decision.command),
      catch: (cause) =>
        failure(input.projectId, "The push card command is not a safe push command.", cause),
    });
    if (input.decision.pushRemote === null || target.remote !== input.decision.pushRemote) {
      return yield* failure(
        input.projectId,
        "The push command does not target the remote this card is bound to.",
      );
    }
    const currentDestination = yield* resolvePushDestination(
      input.projectId,
      project.workspaceRoot,
      target.remote,
    );
    if (
      input.decision.pushDestination === null ||
      currentDestination !== input.decision.pushDestination
    ) {
      return yield* failure(
        input.projectId,
        `The push destination for '${target.remote}' changed. Request a new push card for the current destination.`,
      );
    }

    const approved = yield* store
      .resolve({
        decisionId: input.decision.decisionId,
        status: "approved",
        note: input.note ?? "Approved; push started.",
        at: input.at,
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "The Cortex decision could not be approved.", cause),
        ),
      );
    const result = yield* runner
      .run({
        command: "git",
        args: target.args.slice(1),
        cwd: project.workspaceRoot,
        timeout: PUSH_TIMEOUT,
        maxOutputBytes: 256 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Could not start the approved Git push.", cause),
        ),
      );
    const output = redactCortexSecrets(`${result.stdout}${result.stderr}`.trimEnd()).trim();
    const ok = result.code === 0 && !result.timedOut;
    const decision = yield* store
      .markPushOutcome({
        decisionId: approved.decisionId,
        status: ok ? "executed" : "failed",
        note:
          output.length > 0
            ? output
            : ok
              ? "Git push completed."
              : "Git push failed without output.",
        at: input.at,
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "The Git push outcome could not be recorded.", cause),
        ),
      );
    return { decision };
  });

  const resolveLanding = Effect.fn("CortexDecisions.resolveLanding")(function* (input: {
    readonly projectId: ProjectId;
    readonly decision: CortexDecision;
    readonly action: CortexDecisionAction;
    readonly actor: string;
    readonly note?: string;
    readonly at: string;
  }) {
    if (input.decision.attemptId === null) {
      return yield* failure(input.projectId, "This landing decision has no attempt.");
    }
    const attempt = yield* executionStore
      .get(input.decision.attemptId)
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read the Cortex execution attempt.", cause),
        ),
      );
    if (attempt === null || attempt.project_id !== input.projectId) {
      return yield* failure(input.projectId, "The Cortex execution attempt was not found.");
    }
    if (attempt.status !== "verified") {
      return yield* failure(input.projectId, "Only a verified attempt can be landed.");
    }
    if (input.action === "later") {
      // A landing review must stay actionable. Deferring it would leave a card that the UI only
      // shows as history while the high-impact attempt is still waiting to be landed.
      return { decision: input.decision };
    }
    const approved = input.action === "approve";
    const resolved = yield* store
      .resolve({
        decisionId: input.decision.decisionId,
        status: approved ? "approved" : "denied",
        note:
          input.note ??
          (approved ? "Approved landing of verified work." : "Denied landing of verified work."),
        at: input.at,
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "The landing decision could not be recorded.", cause),
        ),
      );
    if (!approved) return { decision: resolved };
    if (attempt.landing_json !== null) {
      const decision = yield* store
        .reconcileStatus({
          decisionId: resolved.decisionId,
          status: "executed",
          note: "Landing was already complete.",
          at: input.at,
        })
        .pipe(
          Effect.mapError((cause) =>
            failure(input.projectId, "The landing outcome could not be recorded.", cause),
          ),
        );
      return { decision, attempt: cortexAttemptSummary(attempt) };
    }
    // A landing attempt that fails leaves the card approved: the diff was reviewed and
    // approved, and the attempt remains retryable through the normal landing recovery path.
    yield* landing
      .land({ projectId: input.projectId, attemptId: attempt.attempt_id, at: input.at })
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "The approved landing did not complete.", cause),
        ),
      );
    const decision = yield* store
      .reconcileStatus({
        decisionId: resolved.decisionId,
        status: "executed",
        note: "Landing completed after approval.",
        at: input.at,
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "The landing outcome could not be recorded.", cause),
        ),
      );
    const updated = yield* executionStore
      .get(attempt.attempt_id)
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read the Cortex execution attempt.", cause),
        ),
      );
    return {
      decision,
      ...(updated === null ? {} : { attempt: cortexAttemptSummary(updated) }),
    };
  });

  const resolve: CortexDecisions["Service"]["resolve"] = Effect.fn("CortexDecisions.resolve")(
    function* (input) {
      const decision = yield* readDecision(input.projectId, input.decisionId);
      if (decision.status !== "pending") {
        return yield* failure(
          input.projectId,
          `Decision ${decision.decisionId} is already ${decision.status}.`,
        );
      }
      if (decision.kind === "landing") {
        return yield* resolveLanding({ ...input, decision });
      }
      if (decision.kind === "attempt_run") {
        return yield* resolveAttempt({ ...input, decision });
      }
      return yield* resolvePush({ ...input, decision });
    },
  );

  const editCommand: CortexDecisions["Service"]["editCommand"] = Effect.fn(
    "CortexDecisions.editCommand",
  )(function* (input) {
    const decision = yield* readDecision(input.projectId, input.decisionId);
    if (decision.status !== "pending") {
      return yield* failure(input.projectId, "Only pending decisions can be edited.");
    }
    if (decision.kind === "landing") {
      return yield* failure(input.projectId, "Landing decision cards cannot be edited.");
    }
    const command = input.command.trim();
    if (command.length === 0) {
      return yield* failure(input.projectId, "The command cannot be empty.");
    }

    if (decision.kind === "attempt_run") {
      if (decision.attemptId === null) {
        return yield* failure(input.projectId, "This attempt decision has no attempt.");
      }
      const verification = command
        .split("\n")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      if (verification.length === 0) {
        return yield* failure(input.projectId, "The command cannot be empty.");
      }
      const attempt = yield* executionStore
        .get(decision.attemptId)
        .pipe(
          Effect.mapError((cause) =>
            failure(input.projectId, "Failed to read the Cortex execution attempt.", cause),
          ),
        );
      if (!attempt || attempt.project_id !== input.projectId) {
        return yield* failure(input.projectId, "The Cortex execution attempt was not found.");
      }
      if (attempt.status !== "awaiting_approval") {
        return yield* failure(
          input.projectId,
          "The Cortex execution attempt is no longer awaiting a decision.",
        );
      }
      const assessment = riskFromCommands(verification);
      const edited = yield* store
        .withTransaction(
          Effect.gen(function* () {
            yield* executionStore
              .updateAwaitingTask({
                attemptId: attempt.attempt_id,
                task: { ...attempt.task, verification },
                at: attempt.updated_at,
                notify: false,
              })
              .pipe(
                Effect.mapError((cause) =>
                  failure(
                    input.projectId,
                    "The attempt's verification commands could not be edited.",
                    cause,
                  ),
                ),
              );
            return yield* store
              .editCommand({
                decisionId: decision.decisionId,
                command,
                risk: assessment.risk,
                riskReasons: assessment.reasons,
                notify: false,
              })
              .pipe(
                Effect.mapError((cause) =>
                  failure(
                    input.projectId,
                    "The Cortex decision command could not be edited.",
                    cause,
                  ),
                ),
              );
          }),
        )
        .pipe(Effect.mapError((cause) => transactionError(input.projectId, cause)));
      yield* announce;
      const updated = yield* executionStore
        .get(attempt.attempt_id)
        .pipe(
          Effect.mapError((cause) =>
            failure(input.projectId, "Failed to read the Cortex execution attempt.", cause),
          ),
        );
      return {
        decision: edited,
        ...(updated === null ? {} : { attempt: cortexAttemptSummary(updated) }),
      };
    }

    const target = yield* Effect.try({
      try: () => parseCortexPushCommand(command),
      catch: (cause) =>
        failure(input.projectId, "The edited command is not a safe push command.", cause),
    });
    const originalTarget = yield* Effect.try({
      try: () => parseCortexPushCommand(decision.command),
      catch: (cause) =>
        failure(input.projectId, "The stored push command is not a safe push command.", cause),
    });
    if (decision.pushRemote !== null && target.remote !== decision.pushRemote) {
      return yield* failure(
        input.projectId,
        `This card is bound to '${decision.pushRemote}'. Request a new push card to target another remote.`,
      );
    }
    if (target.destination !== originalTarget.destination) {
      return yield* failure(
        input.projectId,
        `This card is bound to '${decision.pushDestination}'. Request a new push card to target another branch.`,
      );
    }
    const assessment = assessCortexCommand(command);
    const edited = yield* store
      .editCommand({
        decisionId: decision.decisionId,
        command,
        risk: assessment.risk,
        riskReasons: assessment.reasons,
        pushRemote: decision.pushRemote,
        pushDestination: decision.pushDestination,
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "The Cortex decision command could not be edited.", cause),
        ),
      );
    return { decision: edited };
  });

  const updatePolicy: CortexDecisions["Service"]["updatePolicy"] = Effect.fn(
    "CortexDecisions.updatePolicy",
  )(function* (input) {
    yield* readProject(input.projectId);
    const commandAllowlist = [
      ...new Set(input.policy.commandAllowlist.map((prefix) => prefix.trim()).filter(Boolean)),
    ].slice(0, 50);
    return yield* store
      .setPolicy({
        projectId: input.projectId,
        policy: {
          autoApproveRisk: input.policy.autoApproveRisk,
          commandAllowlist,
        },
        at: input.at,
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "The Cortex auto-approval policy could not be saved.", cause),
        ),
      );
  });

  const resolvePushDestination = Effect.fn("CortexDecisions.resolvePushDestination")(function* (
    projectId: ProjectId,
    cwd: string,
    remote: string,
  ) {
    const stdout = yield* gitText(projectId, cwd, ["remote", "get-url", "--push", "--all", remote]);
    const urls = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (urls.length === 0) {
      return yield* failure(projectId, `Remote '${remote}' has no push URL.`);
    }
    if (urls.length > 1) {
      return yield* failure(
        projectId,
        `Remote '${remote}' resolves to ${urls.length} push URLs, so a push card cannot name one destination. Configure exactly one push URL for it.`,
      );
    }
    return publicCortexPushUrl(urls[0]!);
  });

  const requestPush: CortexDecisions["Service"]["requestPush"] = Effect.fn(
    "CortexDecisions.requestPush",
  )(function* (input) {
    const project = yield* readProject(input.projectId);
    const cwd = project.workspaceRoot;
    const branch = yield* gitText(input.projectId, cwd, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "HEAD",
    ]);
    if (branch.length === 0) {
      return yield* failure(input.projectId, "Could not read the current Git branch.");
    }
    const head = yield* gitText(input.projectId, cwd, ["rev-parse", "--verify", "HEAD"]);
    const upstream = yield* gitText(input.projectId, cwd, [
      "for-each-ref",
      "--format=%(upstream:remotename) %(upstream:remoteref)",
      `refs/heads/${branch}`,
    ]);
    const fields = upstream.split(/\s+/).filter(Boolean);
    if (fields.length !== 2) {
      return yield* failure(
        input.projectId,
        "This branch has no unambiguous upstream. Set one in Git first so the push destination is clear.",
      );
    }
    const [remote, target] = fields as [string, string];
    if (!target.startsWith("refs/heads/")) {
      return yield* failure(
        input.projectId,
        "The upstream branch is not a local branch destination.",
      );
    }
    const destination = yield* resolvePushDestination(input.projectId, cwd, remote);
    const command = `git -c remote.${remote}.mirror=false push --no-follow-tags --recurse-submodules=no ${remote} ${head}:${target}`;
    const parsed = yield* Effect.try({
      try: () => parseCortexPushCommand(command),
      catch: (cause) =>
        failure(input.projectId, "The resolved push command failed safety validation.", cause),
    });
    if (parsed.remote !== remote) {
      return yield* failure(
        input.projectId,
        "The resolved push command does not target the resolved remote.",
      );
    }

    const trackingRef = `refs/remotes/${remote}/${target.slice("refs/heads/".length)}`;
    const counts = yield* gitText(input.projectId, cwd, [
      "rev-list",
      "--left-right",
      "--count",
      `${trackingRef}...HEAD`,
    ]).pipe(Effect.orElseSucceed(() => "0\t0"));
    const [behindText, aheadText] = counts.split(/\s+/);
    const behind = Number.parseInt(behindText ?? "0", 10) || 0;
    const ahead = Number.parseInt(aheadText ?? "0", 10) || 0;
    const status = yield* gitText(input.projectId, cwd, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ]).pipe(Effect.orElseSucceed(() => ""));
    const dirty = status
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const dirtyText =
      dirty.length === 0
        ? "No uncommitted paths."
        : `${dirty.length} uncommitted path(s) stay local and are not pushed: ${dirty
            .slice(0, CORTEX_DIRTY_LIST_LIMIT)
            .join(", ")}${dirty.length > CORTEX_DIRTY_LIST_LIMIT ? ", …" : ""}`;
    const lfs = yield* gitText(input.projectId, cwd, [
      "rev-parse",
      "--verify",
      "HEAD:.gitattributes",
    ]).pipe(Effect.orElseSucceed(() => ""));
    const detail = `${branch} is ${ahead} commit(s) ahead and ${behind} behind. Destination: ${remote} at ${destination}. ${dirtyText}${lfs.length > 0 ? " Git LFS attributes were detected; a blocked LFS budget will be reported by Git." : ""}`;

    const pending = yield* store
      .findPendingPush(input.projectId)
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "Failed to read the pending push card.", cause),
        ),
      );
    if (pending !== null) {
      const refreshed = yield* store
        .refreshPendingPush({
          decisionId: pending.decisionId,
          risk: "high",
          riskReasons: ["publishes commits to a remote"],
          detail,
          command,
          pushRemote: remote,
          pushDestination: destination,
        })
        .pipe(
          Effect.mapError((cause) =>
            failure(input.projectId, "The pending push card could not be refreshed.", cause),
          ),
        );
      return { decision: refreshed };
    }

    const decision = yield* store
      .create({
        projectId: input.projectId,
        kind: "git_push",
        risk: "high",
        riskReasons: ["publishes commits to a remote"],
        title: `Push ${branch} now?`,
        detail,
        command,
        staysLocal: `Only the specified commit is pushed to the specified branch. ${dirtyText} Cortex logs stay on this machine.`,
        pushRemote: remote,
        pushDestination: destination,
        at: input.at,
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(input.projectId, "The Git push card could not be created.", cause),
        ),
      );
    return { decision };
  });

  const reconcileAttemptCard = Effect.fn("CortexDecisions.reconcileAttemptCard")(function* (
    decision: CortexDecision,
    at: string,
  ) {
    if (decision.attemptId === null) {
      yield* store.reconcileStatus({
        decisionId: decision.decisionId,
        status: "failed",
        note: "The attempt for this card no longer exists.",
        at,
      });
      return 1;
    }
    const attempt = yield* executionStore.get(decision.attemptId);
    if (attempt === null || attempt.project_id !== decision.projectId) {
      yield* store.reconcileStatus({
        decisionId: decision.decisionId,
        status: "failed",
        note: "The attempt for this card no longer exists.",
        at,
      });
      return 1;
    }

    const approvedAttempt =
      attempt.status === "approved" ||
      attempt.status === "running" ||
      attempt.status === "verifying" ||
      attempt.status === "verified" ||
      attempt.status === "blocked" ||
      (attempt.status === "interrupted" && attempt.approval_by !== null);
    const deniedAttempt = attempt.status === "rejected";
    const diedBeforeApproval = attempt.status === "interrupted" && attempt.approval_by === null;

    if (decision.status === "pending" || decision.status === "deferred") {
      if (attempt.status === "awaiting_approval") return 0;
      if (deniedAttempt) {
        yield* store.reconcileStatus({
          decisionId: decision.decisionId,
          status: "denied",
          note: "Reconciled with the rejected attempt after startup.",
          at,
        });
        return 1;
      }
      if (diedBeforeApproval) {
        yield* store.reconcileStatus({
          decisionId: decision.decisionId,
          status: "failed",
          note: "The attempt was invalidated by a server restart before it was approved.",
          at,
        });
        return 1;
      }
      if (approvedAttempt) {
        yield* store.reconcileStatus({
          decisionId: decision.decisionId,
          status: "approved",
          note: "Reconciled with the approved attempt after startup.",
          at,
        });
        return 1;
      }
      return 0;
    }

    if (decision.status !== "approved" && decision.status !== "denied") return 0;
    const cardApproved = decision.status === "approved";
    if (attempt.status === "awaiting_approval") {
      yield* executionStore.decide({
        attemptId: attempt.attempt_id,
        actor: "policy:startup-reconciliation",
        approved: cardApproved,
        at,
      });
      return 1;
    }
    if (approvedAttempt && !cardApproved) {
      yield* store.reconcileStatus({
        decisionId: decision.decisionId,
        status: "approved",
        note: "Reconciled with the approved attempt after startup.",
        at,
      });
      return 1;
    }
    if (deniedAttempt && cardApproved) {
      yield* store.reconcileStatus({
        decisionId: decision.decisionId,
        status: "denied",
        note: "Reconciled with the rejected attempt after startup.",
        at,
      });
      return 1;
    }
    if (diedBeforeApproval && cardApproved) {
      yield* store.reconcileStatus({
        decisionId: decision.decisionId,
        status: "failed",
        note: "The attempt was interrupted before the approval was recorded. Request a new attempt.",
        at,
      });
      return 1;
    }
    return 0;
  });

  const reconcilePushCard = Effect.fn("CortexDecisions.reconcilePushCard")(function* (
    decision: CortexDecision,
    at: string,
  ) {
    if (decision.status !== "approved") return 0;
    const mark = (status: "executed" | "failed", note: string) =>
      store
        .markPushOutcome({ decisionId: decision.decisionId, status, note, at })
        .pipe(Effect.as(1));
    if (decision.pushRemote === null || decision.pushDestination === null) {
      return yield* mark("failed", "The push card has no bound remote or destination.");
    }
    const parsedTarget = yield* Effect.exit(
      Effect.try({
        try: () => parseCortexPushCommand(decision.command),
        catch: (cause) =>
          failure(decision.projectId, "The stored push command could not be validated.", cause),
      }),
    );
    if (Exit.isFailure(parsedTarget)) {
      return yield* mark("failed", "The stored push command could not be validated.");
    }
    const target = parsedTarget.value;
    if (target.remote !== decision.pushRemote) {
      return yield* mark(
        "failed",
        "The stored push command targets a different remote than the card.",
      );
    }
    const project = yield* Effect.exit(projectService.getById(decision.projectId));
    if (Exit.isFailure(project)) {
      return yield* mark("failed", "The project for this push card no longer exists.");
    }
    const projectOption = project.value;
    if (Option.isNone(projectOption)) {
      return yield* mark("failed", "The project for this push card no longer exists.");
    }
    const result = yield* Effect.exit(
      runner.run({
        command: "git",
        args: [
          "--no-optional-locks",
          "-c",
          "core.fsmonitor=false",
          "ls-remote",
          "--heads",
          target.remote,
          target.destination,
        ],
        cwd: projectOption.value.workspaceRoot,
        timeout: "30 seconds",
        maxOutputBytes: 1024 * 1024,
        outputMode: "truncate",
      }),
    );
    if (Exit.isFailure(result)) {
      return yield* mark(
        "failed",
        "The approved push outcome could not be confirmed after restart. Check the remote before retrying.",
      );
    }
    const output = result.value;
    if (output.code !== 0 || output.timedOut) {
      return yield* mark(
        "failed",
        "The approved push outcome could not be confirmed after restart. Check the remote before retrying.",
      );
    }
    const remoteCommit = output.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.endsWith(`\t${target.destination}`))
      .map((line) => line.split(/\s+/)[0]?.toLowerCase())
      .find((commit) => commit !== undefined);
    return yield* remoteCommit === target.commit.toLowerCase()
      ? mark("executed", "Push confirmed by startup reconciliation.")
      : mark(
          "failed",
          `The approved push did not reach ${target.remote}/${target.destination} before the restart.`,
        );
  });

  const reconcileLandingCard = Effect.fn("CortexDecisions.reconcileLandingCard")(function* (
    decision: CortexDecision,
    at: string,
  ) {
    if (
      decision.status !== "pending" &&
      decision.status !== "approved" &&
      decision.status !== "deferred"
    )
      return 0;
    if (decision.attemptId === null) {
      yield* store.reconcileStatus({
        decisionId: decision.decisionId,
        status: "failed",
        note: "The attempt for this landing card no longer exists.",
        at,
      });
      return 1;
    }
    const attempt = yield* executionStore.get(decision.attemptId);
    if (attempt === null || attempt.project_id !== decision.projectId) {
      yield* store.reconcileStatus({
        decisionId: decision.decisionId,
        status: "failed",
        note: "The attempt for this landing card no longer exists.",
        at,
      });
      return 1;
    }
    if (attempt.landing_json !== null) {
      yield* store.reconcileStatus({
        decisionId: decision.decisionId,
        status: "executed",
        note: "Landing was already complete.",
        at,
      });
      return 1;
    }
    if (attempt.status !== "verified") {
      yield* store.reconcileStatus({
        decisionId: decision.decisionId,
        status: "failed",
        note: "The attempt is no longer verified, so it cannot be landed.",
        at,
      });
      return 1;
    }
    if (decision.status === "deferred") {
      // Older releases deferred landing reviews, which removed the only action that could land
      // them. Reopen those cards so they remain reviewable instead of blocking forever.
      yield* store.reconcileStatus({
        decisionId: decision.decisionId,
        status: "pending",
        note: "Landing review reopened after being deferred.",
        at,
      });
      return 1;
    }
    if (decision.status === "approved") {
      // The review was approved; keep it approved so a failed landing can be retried.
      return 0;
    }
    if (attempt.landing_failure_json !== null) {
      yield* store.reconcileStatus({
        decisionId: decision.decisionId,
        status: "failed",
        note: "The landing review ended before landing.",
        at,
      });
      return 1;
    }
    return 0;
  });

  const reconcile: CortexDecisions["Service"]["reconcile"] = Effect.fn("CortexDecisions.reconcile")(
    function* (at) {
      const listed = yield* Effect.exit(store.listAll());
      if (Exit.isFailure(listed)) {
        yield* Effect.logWarning("Cortex decision reconciliation could not read its cards.", {
          cause: listed.cause,
        });
        return 0;
      }
      let recovered = 0;
      for (const decision of listed.value) {
        const outcome = yield* Effect.exit(
          decision.kind === "landing"
            ? reconcileLandingCard(decision, at)
            : decision.kind === "attempt_run"
              ? reconcileAttemptCard(decision, at)
              : reconcilePushCard(decision, at),
        );
        if (Exit.isSuccess(outcome)) {
          recovered += outcome.value;
        } else {
          yield* Effect.logWarning("Cortex decision reconciliation skipped a card.", {
            decisionId: decision.decisionId,
            cause: outcome.cause,
          });
        }
      }
      return recovered;
    },
  );

  return CortexDecisions.of({
    list,
    subscribe,
    createAttemptDecision,
    findPendingForAttempt,
    findLatestLandingForAttempt,
    createLandingDecision,
    resolve,
    editCommand,
    updatePolicy,
    requestPush,
    reconcile,
    changes: store.changes,
  });
});

export const layer = Layer.effect(CortexDecisions, make);
