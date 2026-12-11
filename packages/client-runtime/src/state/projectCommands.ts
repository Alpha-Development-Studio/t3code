import { msg } from "gt-i18n";
import { type MarkedText, markedTextEnglish } from "../errors/translatable.ts";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type EnvironmentId,
  type ModelSelection,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  type ProjectReadFileResult,
  type RuntimeMode,
  type ScopedProjectRef,
  WS_METHODS,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  type EnvironmentRpcInput,
  type EnvironmentRpcSuccess,
  request,
  requestGuarded,
} from "../rpc/client.ts";
import type { EnvironmentProject } from "./models.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { createProject, deleteProject, updateProject } from "../operations/commands.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createFileMetadataAtoms } from "./fileMetadata.ts";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";

export type {
  CreateProjectInput,
  DeleteProjectInput,
  UpdateProjectInput,
} from "../operations/commands.ts";

export type OptimisticProjectFile = {
  readonly data: ProjectReadFileResult;
} & (
  | { readonly saved: false }
  | {
      readonly saved: true;
      /** Only this query's next successful answer can replace the saved contents. */
      readonly confirmingQuery: Atom.Atom<unknown>;
    }
);

export interface OptimisticProjectFileTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
}

function optimisticProjectFileKey(target: OptimisticProjectFileTarget): string {
  return JSON.stringify([target.environmentId, target.cwd, target.relativePath]);
}

function writtenFilePaths(
  input: EnvironmentRpcInput<typeof WS_METHODS.projectsWriteFile>,
  result: EnvironmentRpcSuccess<typeof WS_METHODS.projectsWriteFile>,
) {
  return new Set(
    [result.relativePath, input.relativePath].map((path) =>
      resolveWorkspaceFilePath(path, input.cwd),
    ),
  );
}

export class ScratchProjectNotLoadedError extends Schema.TaggedError<ScratchProjectNotLoadedError>()(
  "ScratchProjectNotLoadedError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg("The folder for threads without a project has not reached this device yet. Try again."),
    ];
  }
}

export function createProjectEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | SecureRandom.SecureRandom | R, E>,
  options: {
    readonly projectAtom: (ref: ScopedProjectRef) => Atom.Atom<EnvironmentProject | null>;
  },
) {
  const fileMetadata = createFileMetadataAtoms(runtime);
  const projectScheduler = createAtomCommandScheduler();
  const fileScheduler = createAtomCommandScheduler();
  const optimisticFileFamily = Atom.family((key: string) =>
    Atom.make<OptimisticProjectFile | null>(null).pipe(
      Atom.withLabel(`environment-data:projects:optimistic-file:${key}`),
    ),
  );
  const launchCortexAttemptThread = Effect.fn("ProjectCommands.launchCortexAttemptThread")(
    function* (input: {
      readonly projectId: ProjectId;
      readonly title: string;
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
    }) {
      const random = yield* SecureRandom.SecureRandom;
      const launched = yield* requestGuarded(ORCHESTRATION_V2_WS_METHODS.launchThread, {
        commandId: CommandId.make(yield* random.uuidV4()),
        creationSource: "web",
        projectId: input.projectId,
        title: input.title,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        // A dedicated checkout of the project's current commit, named by the server.
        workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
      });
      return { threadId: launched.threadId };
    },
  );
  const listCortexExecutions = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:projects:cortex-executions",
    tag: WS_METHODS.projectsCortexExecutions,
    staleTimeMs: 5_000,
    idleTtlMs: 5 * 60_000,
  });
  const cortexExecutionsLive = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:projects:cortex-executions-live",
    tag: WS_METHODS.projectsSubscribeCortexExecutions,
  });
  const listCortexAutopilots = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:projects:cortex-autopilots",
    tag: WS_METHODS.projectsCortexAutopilots,
    staleTimeMs: 5_000,
    idleTtlMs: 5 * 60_000,
  });
  const cortexAutopilotsLive = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:projects:cortex-autopilots-live",
    tag: WS_METHODS.projectsSubscribeCortexAutopilots,
  });
  const listCortexDecisions = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:projects:cortex-decisions",
    tag: WS_METHODS.projectsCortexDecisions,
    staleTimeMs: 5_000,
    idleTtlMs: 5 * 60_000,
  });
  const cortexDecisionsLive = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:projects:cortex-decisions-live",
    tag: WS_METHODS.projectsSubscribeCortexDecisions,
  });
  const readFile = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:projects:read-file",
    tag: WS_METHODS.projectsReadFile,
    staleTimeMs: 30_000,
    idleTtlMs: 5 * 60_000,
    onAnswer: (target, _value, registry): Effect.Effect<void> =>
      Effect.sync(() => {
        const atom = optimisticFileFamily(
          optimisticProjectFileKey({ environmentId: target.environmentId, ...target.input }),
        );
        const overlay = registry.get(atom);
        if (overlay?.saved && overlay.confirmingQuery === readFile(target))
          registry.set(atom, null);
      }),
    execute: (input) =>
      fileMetadata.seedAfterRead(
        request(WS_METHODS.projectsReadFile, input),
        (result, isCurrent) =>
          result.exists === false
            ? Effect.void
            : fileMetadata.rememberFile(input.cwd, result, isCurrent),
      ),
  });
  const projectConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: string; input: { projectId: string } }) =>
      JSON.stringify([environmentId, input.projectId]),
  };
  return {
    fileMetadata: fileMetadata.metadata,
    fileMetadataThread: fileMetadata.retainThread,
    invalidateFileMetadata: createEnvironmentCommand(runtime, {
      label: "environment-data:filesystem:invalidate-metadata",
      execute: (input: { paths: ReadonlyArray<string> }, registry, environmentId) =>
        Effect.forEach([...new Set(input.paths)], (path) =>
          fileMetadata
            .invalidate(path)
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => fileMetadata.refreshPath(environmentId, path, registry)),
              ),
            ),
        ),
    }),
    searchEntries: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:projects:search-entries",
      tag: WS_METHODS.projectsSearchEntries,
      staleTimeMs: 15_000,
      execute: (input) =>
        fileMetadata.seedAfterRead(
          request(WS_METHODS.projectsSearchEntries, input),
          (result, isCurrent) => fileMetadata.rememberEntries(input.cwd, result.entries, isCurrent),
        ),
    }),
    listEntries: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:projects:list-entries",
      tag: WS_METHODS.projectsListEntries,
      staleTimeMs: 30_000,
      idleTtlMs: 5 * 60_000,
      execute: (input) =>
        fileMetadata.seedAfterRead(
          request(WS_METHODS.projectsListEntries, input),
          (result, isCurrent) => fileMetadata.rememberEntries(input.cwd, result.entries, isCurrent),
        ),
    }),
    listIgnoredFiles: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:projects:list-ignored-files",
      tag: WS_METHODS.projectsListIgnoredFiles,
      staleTimeMs: 15_000,
    }),
    readFile,
    listCortexExecutions,
    cortexExecutionsLive,
    listCortexAutopilots,
    cortexAutopilotsLive,
    listCortexDecisions,
    cortexDecisionsLive,
    optimisticFile: (target: OptimisticProjectFileTarget) =>
      optimisticFileFamily(optimisticProjectFileKey(target)),
    create: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:project:create",
      execute: createProject,
      scheduler: projectScheduler,
      concurrency: projectConcurrency,
    }),
    update: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:project:update",
      execute: updateProject,
      scheduler: projectScheduler,
      concurrency: projectConcurrency,
    }),
    delete: createEnvironmentCommand(runtime, {
      label: "environment-data:commands:project:delete",
      execute: deleteProject,
      scheduler: projectScheduler,
      concurrency: projectConcurrency,
    }),
    // Finds or creates the environment's Scratch project and resolves once the
    // project is in the client store, since drafts key off its stored path.
    openScratch: createEnvironmentCommand(runtime, {
      label: "environment-data:projects:open-scratch",
      execute: (
        input: EnvironmentRpcInput<typeof WS_METHODS.projectsEnsureScratch>,
        registry,
        environmentId,
      ) =>
        request(WS_METHODS.projectsEnsureScratch, input).pipe(
          Effect.flatMap(({ projectId }) =>
            AtomRegistry.toStream(registry, options.projectAtom({ environmentId, projectId })).pipe(
              Stream.filter(Predicate.isNotNull),
              Stream.runHead,
              Effect.timeoutOption("10 seconds"),
              Effect.map(Option.flatten),
              Effect.flatMap(
                Option.match({
                  onSome: Effect.succeed,
                  onNone: () => Effect.fail(new ScratchProjectNotLoadedError({ projectId })),
                }),
              ),
            ),
          ),
        ),
      scheduler: projectScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    createNew: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:create-new",
      tag: WS_METHODS.projectsCreateNew,
      scheduler: projectScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    createFromThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:create-from-thread",
      tag: WS_METHODS.projectsCreateFromThread,
      scheduler: projectScheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    writeFile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:write-file",
      tag: WS_METHODS.projectsWriteFile,
      scheduler: fileScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.cwd, input.relativePath]),
      },
      execute: (input) =>
        requestGuarded(WS_METHODS.projectsWriteFile, input).pipe(
          Effect.tap((result) =>
            Effect.forEach(writtenFilePaths(input, result), fileMetadata.invalidate),
          ),
        ),
      onSuccess: ({ environmentId, input }, registry, result) =>
        Effect.sync(() => {
          for (const path of writtenFilePaths(input, result))
            fileMetadata.refreshPath(environmentId, path, registry);
        }),
    }),
    createCortexExecution: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:create-cortex-execution",
      tag: WS_METHODS.projectsCortexCreateExecution,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.projectId, input.taskKey]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() =>
          registry.refresh(
            listCortexExecutions({
              environmentId,
              input: { projectId: input.projectId },
            }),
          ),
        ),
    }),
    approveCortexExecution: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:approve-cortex-execution",
      tag: WS_METHODS.projectsCortexApproveExecution,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.projectId, input.attemptId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() =>
          registry.refresh(
            listCortexExecutions({
              environmentId,
              input: { projectId: input.projectId },
            }),
          ),
        ),
    }),
    startCortexExecution: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:start-cortex-execution",
      tag: WS_METHODS.projectsCortexStartExecution,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.projectId, input.attemptId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() =>
          registry.refresh(
            listCortexExecutions({
              environmentId,
              input: { projectId: input.projectId },
            }),
          ),
        ),
    }),
    launchCortexAttemptThread: createEnvironmentCommand(runtime, {
      label: "environment-data:projects:launch-cortex-attempt-thread",
      execute: launchCortexAttemptThread,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.projectId]),
      },
    }),
    reviewCortexAttempt: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:review-cortex-attempt",
      tag: WS_METHODS.reviewGetDiffPreview,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.cwd]),
      },
    }),
    cancelCortexExecution: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:cancel-cortex-execution",
      tag: WS_METHODS.projectsCortexCancelExecution,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.projectId, input.attemptId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() =>
          registry.refresh(
            listCortexExecutions({
              environmentId,
              input: { projectId: input.projectId },
            }),
          ),
        ),
    }),
    landCortexExecution: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:land-cortex-execution",
      tag: WS_METHODS.projectsCortexLandExecution,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.projectId, input.attemptId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() =>
          registry.refresh(
            listCortexExecutions({
              environmentId,
              input: { projectId: input.projectId },
            }),
          ),
        ),
    }),
    undoCortexExecution: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:undo-cortex-execution",
      tag: WS_METHODS.projectsCortexUndoExecution,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.projectId, input.attemptId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() =>
          registry.refresh(
            listCortexExecutions({
              environmentId,
              input: { projectId: input.projectId },
            }),
          ),
        ),
    }),
    resolveCortexDecision: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:resolve-cortex-decision",
      tag: WS_METHODS.projectsCortexResolveDecision,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.projectId, input.decisionId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(
            listCortexDecisions({
              environmentId,
              input: { projectId: input.projectId },
            }),
          );
          registry.refresh(
            listCortexExecutions({
              environmentId,
              input: { projectId: input.projectId },
            }),
          );
        }),
    }),
    startCortexAutopilot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:start-cortex-autopilot",
      tag: WS_METHODS.projectsCortexStartAutopilot,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.projectId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(
            listCortexAutopilots({ environmentId, input: { projectId: input.projectId } }),
          );
          registry.refresh(
            listCortexExecutions({ environmentId, input: { projectId: input.projectId } }),
          );
        }),
    }),
    pauseCortexAutopilot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:pause-cortex-autopilot",
      tag: WS_METHODS.projectsCortexPauseAutopilot,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.projectId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(
            listCortexAutopilots({ environmentId, input: { projectId: input.projectId } }),
          );
          registry.refresh(
            listCortexExecutions({ environmentId, input: { projectId: input.projectId } }),
          );
        }),
    }),
    resumeCortexAutopilot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:resume-cortex-autopilot",
      tag: WS_METHODS.projectsCortexResumeAutopilot,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.projectId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(
            listCortexAutopilots({ environmentId, input: { projectId: input.projectId } }),
          );
          registry.refresh(
            listCortexExecutions({ environmentId, input: { projectId: input.projectId } }),
          );
        }),
    }),
    stopCortexAutopilot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:stop-cortex-autopilot",
      tag: WS_METHODS.projectsCortexStopAutopilot,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.projectId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(
            listCortexAutopilots({ environmentId, input: { projectId: input.projectId } }),
          );
          registry.refresh(
            listCortexExecutions({ environmentId, input: { projectId: input.projectId } }),
          );
        }),
    }),
    editCortexDecision: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:edit-cortex-decision",
      tag: WS_METHODS.projectsCortexEditDecision,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.projectId, input.decisionId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(
            listCortexDecisions({
              environmentId,
              input: { projectId: input.projectId },
            }),
          );
          registry.refresh(
            listCortexExecutions({
              environmentId,
              input: { projectId: input.projectId },
            }),
          );
        }),
    }),
    updateCortexDecisionPolicy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:update-cortex-decision-policy",
      tag: WS_METHODS.projectsCortexUpdateDecisionPolicy,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.projectId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() =>
          registry.refresh(
            listCortexDecisions({
              environmentId,
              input: { projectId: input.projectId },
            }),
          ),
        ),
    }),
    requestCortexPush: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:projects:request-cortex-push",
      tag: WS_METHODS.projectsCortexRequestPush,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.projectId]),
      },
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() =>
          registry.refresh(
            listCortexDecisions({
              environmentId,
              input: { projectId: input.projectId },
            }),
          ),
        ),
    }),
  };
}
