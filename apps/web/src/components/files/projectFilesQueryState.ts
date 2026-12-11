import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { msg } from "gt-react";
import {
  type CortexExecutionAttemptSummary,
  type CortexAutopilotSummary,
  type CortexDecision,
  type CortexDecisionPolicy,
  type EnvironmentId,
  type ProjectCortexDecisionsResult,
  type ProjectCortexExecutionsResult,
  type ProjectCortexAutopilotsResult,
  type ProjectId,
  type ProjectListEntriesResult,
  ProjectReadFileError,
  type ProjectReadFileResult,
  T3_PROJECT_FILE_NAME,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

import { m, type MessageResolver } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { projectEnvironment } from "~/state/projects";
import { useProjectPathSearch } from "~/state/queries";
import { revisionedQuery } from "~/state/revisionedQuery";

const EMPTY_PROJECT_FILE_PATH = "";
const EMPTY_PROJECT_ENTRIES_QUERY_ATOM = Atom.make(
  AsyncResult.initial<ProjectListEntriesResult, never>(false),
);
const EMPTY_PROJECT_FILE_QUERY_ATOM = Atom.make(
  AsyncResult.initial<ProjectReadFileResult, never>(false),
).pipe(Atom.withLabel("project-file-query:empty"));
const EMPTY_CORTEX_EXECUTIONS_QUERY_ATOM = Atom.make(
  AsyncResult.initial<ProjectCortexExecutionsResult, never>(false),
).pipe(Atom.withLabel("project-cortex-executions-query:empty"));
const EMPTY_CORTEX_AUTOPILOTS_QUERY_ATOM = Atom.make(
  AsyncResult.initial<ProjectCortexAutopilotsResult, never>(false),
).pipe(Atom.withLabel("project-cortex-autopilots-query:empty"));
const EMPTY_CORTEX_DECISIONS_QUERY_ATOM = Atom.make(
  AsyncResult.initial<ProjectCortexDecisionsResult, never>(false),
).pipe(Atom.withLabel("project-cortex-decisions-query:empty"));
const EMPTY_CORTEX_ATTEMPTS: ReadonlyArray<CortexExecutionAttemptSummary> = [];
const EMPTY_CORTEX_AUTOPILOT_RUNS: ReadonlyArray<CortexAutopilotSummary> = [];
const EMPTY_CORTEX_DECISIONS: ReadonlyArray<CortexDecision> = [];
const EMPTY_CORTEX_DECISION_POLICY: CortexDecisionPolicy = {
  autoApproveRisk: "none",
  commandAllowlist: [],
};
export function optimisticFileAtom(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
) {
  return projectEnvironment.optimisticFile({ environmentId, cwd, relativePath });
}

// Dirty contents must survive a closed preview, including failed or unauthorized saves.
const unsavedFileMounts = new Map<ReturnType<typeof optimisticFileAtom>, () => void>();

function releaseUnsavedFile(atom: ReturnType<typeof optimisticFileAtom>): void {
  const unmount = unsavedFileMounts.get(atom);
  unsavedFileMounts.delete(atom);
  unmount?.();
}

interface ProjectQueryState<A> {
  readonly data: A | null;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly refresh: () => void;
}

interface ProjectFileQueryState extends ProjectQueryState<ProjectReadFileResult> {
  readonly readError: ProjectReadFileError | null;
  readonly isNotFile: boolean;
  readonly isFile: boolean;
}

function getProjectEntriesQueryAtom(
  environmentId: EnvironmentId,
  cwd: string,
  directoryPath?: string,
) {
  return projectEnvironment.listEntries({
    environmentId,
    input: { cwd, ...(directoryPath !== undefined ? { directoryPath } : {}) },
  });
}

export function getProjectFileQueryAtom(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string | null,
) {
  return projectEnvironment.readFile({
    environmentId,
    input: {
      cwd,
      relativePath: relativePath ?? EMPTY_PROJECT_FILE_PATH,
      ...(relativePath === T3_PROJECT_FILE_NAME ? { allowMissing: true } : {}),
    },
  });
}

export function useProjectCortexExecutionsQuery(
  environmentId: EnvironmentId,
  projectId: ProjectId | undefined,
  enabled = true,
  resolve: MessageResolver = m,
) {
  const fileAccess = useFilesystemReadAccess(environmentId, resolve);
  const canQuery = enabled && projectId !== undefined && fileAccess.canReadFiles;
  // The server streams a fresh snapshot after each attempt transition. The one-shot query stays
  // as a fallback, so a manual refresh still produces a snapshot when the stream is unavailable.
  const liveAtom = canQuery
    ? projectEnvironment.cortexExecutionsLive({ environmentId, input: { projectId } })
    : EMPTY_CORTEX_EXECUTIONS_QUERY_ATOM;
  const fallbackAtom = canQuery
    ? projectEnvironment.listCortexExecutions({ environmentId, input: { projectId } })
    : EMPTY_CORTEX_EXECUTIONS_QUERY_ATOM;
  const liveResult = useAtomValue(liveAtom);
  const fallbackResult = useAtomValue(fallbackAtom);
  const refreshLiveAtom = useAtomRefresh(liveAtom);
  const refreshFallbackAtom = useAtomRefresh(fallbackAtom);
  const liveData = AsyncResult.getOrElse(liveResult, () => null);
  const data = liveData ?? AsyncResult.getOrElse(fallbackResult, () => null);
  return {
    attempts: data?.attempts ?? EMPTY_CORTEX_ATTEMPTS,
    error:
      !enabled || projectId === undefined || fileAccess.isPending
        ? null
        : canQuery
          ? (errorMessage(failureCause(liveResult), resolve) ??
            errorMessage(failureCause(fallbackResult), resolve))
          : (fileAccess.error ?? resolve(msg("This connection cannot read host files."))),
    isPending:
      enabled &&
      projectId !== undefined &&
      (fileAccess.isPending ||
        (data === null && (liveResult._tag === "Initial" || fallbackResult._tag === "Initial"))),
    refresh: () => {
      refreshLiveAtom();
      refreshFallbackAtom();
    },
  };
}

export function useProjectCortexAutopilotsQuery(
  environmentId: EnvironmentId,
  projectId: ProjectId | undefined,
  enabled = true,
  resolve: MessageResolver = m,
) {
  const fileAccess = useFilesystemReadAccess(environmentId, resolve);
  const canQuery = enabled && projectId !== undefined && fileAccess.canReadFiles;
  const liveAtom = canQuery
    ? projectEnvironment.cortexAutopilotsLive({ environmentId, input: { projectId } })
    : EMPTY_CORTEX_AUTOPILOTS_QUERY_ATOM;
  const fallbackAtom = canQuery
    ? projectEnvironment.listCortexAutopilots({ environmentId, input: { projectId } })
    : EMPTY_CORTEX_AUTOPILOTS_QUERY_ATOM;
  const liveResult = useAtomValue(liveAtom);
  const fallbackResult = useAtomValue(fallbackAtom);
  const refreshLiveAtom = useAtomRefresh(liveAtom);
  const refreshFallbackAtom = useAtomRefresh(fallbackAtom);
  const liveData = AsyncResult.getOrElse(liveResult, () => null);
  const data = liveData ?? AsyncResult.getOrElse(fallbackResult, () => null);
  return {
    runs: data?.runs ?? EMPTY_CORTEX_AUTOPILOT_RUNS,
    error:
      !enabled || projectId === undefined || fileAccess.isPending
        ? null
        : canQuery
          ? (errorMessage(failureCause(liveResult), resolve) ??
            errorMessage(failureCause(fallbackResult), resolve))
          : (fileAccess.error ?? resolve(msg("This connection cannot read host files."))),
    isPending:
      enabled &&
      projectId !== undefined &&
      (fileAccess.isPending ||
        (data === null && (liveResult._tag === "Initial" || fallbackResult._tag === "Initial"))),
    refresh: () => {
      refreshLiveAtom();
      refreshFallbackAtom();
    },
  };
}

export function useProjectCortexDecisionsQuery(
  environmentId: EnvironmentId,
  projectId: ProjectId | undefined,
  enabled = true,
  resolve: MessageResolver = m,
) {
  const fileAccess = useFilesystemReadAccess(environmentId, resolve);
  const canQuery = enabled && projectId !== undefined && fileAccess.canReadFiles;
  const liveAtom = canQuery
    ? projectEnvironment.cortexDecisionsLive({ environmentId, input: { projectId } })
    : EMPTY_CORTEX_DECISIONS_QUERY_ATOM;
  const fallbackAtom = canQuery
    ? projectEnvironment.listCortexDecisions({ environmentId, input: { projectId } })
    : EMPTY_CORTEX_DECISIONS_QUERY_ATOM;
  const liveResult = useAtomValue(liveAtom);
  const fallbackResult = useAtomValue(fallbackAtom);
  const refreshLiveAtom = useAtomRefresh(liveAtom);
  const refreshFallbackAtom = useAtomRefresh(fallbackAtom);
  const liveData = AsyncResult.getOrElse(liveResult, () => null);
  const data = liveData ?? AsyncResult.getOrElse(fallbackResult, () => null);
  return {
    decisions: data?.decisions ?? EMPTY_CORTEX_DECISIONS,
    attention: data?.attention ?? 0,
    policy: data?.policy ?? EMPTY_CORTEX_DECISION_POLICY,
    error:
      !enabled || projectId === undefined || fileAccess.isPending
        ? null
        : canQuery
          ? (errorMessage(failureCause(liveResult), resolve) ??
            errorMessage(failureCause(fallbackResult), resolve))
          : (fileAccess.error ?? resolve(msg("This connection cannot read host files."))),
    isPending:
      enabled &&
      projectId !== undefined &&
      (fileAccess.isPending ||
        (data === null && (liveResult._tag === "Initial" || fallbackResult._tag === "Initial"))),
    refresh: () => {
      refreshLiveAtom();
      refreshFallbackAtom();
    },
  };
}

export function setProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
): void {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  if (!unsavedFileMounts.has(atom)) {
    unsavedFileMounts.set(atom, appAtomRegistry.mount(atom));
  }
  appAtomRegistry.set(atom, {
    saved: false,
    data: {
      relativePath,
      contents,
      byteLength: new TextEncoder().encode(contents).byteLength,
      truncated: false,
    },
  });
}

export function getOptimisticProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): ProjectReadFileResult | null {
  return appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath))?.data ?? null;
}

export function getProjectFileContents(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): string | undefined {
  const optimistic = getOptimisticProjectFileQueryData(environmentId, cwd, relativePath);
  if (optimistic) return optimistic.contents;
  const result = appAtomRegistry.get(getProjectFileQueryAtom(environmentId, cwd, relativePath));
  const data = Option.getOrUndefined(AsyncResult.value(result));
  return data?.exists === false ? undefined : data?.contents;
}

export function getUnsavedProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): ProjectReadFileResult | null {
  const optimistic = appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath));
  return !optimistic?.saved ? (optimistic?.data ?? null) : null;
}

export function confirmProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
): boolean {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  const optimisticFile = appAtomRegistry.get(atom);
  if (optimisticFile?.data.contents !== contents) return false;

  const queryAtom = getProjectFileQueryAtom(environmentId, cwd, relativePath);
  appAtomRegistry.set(atom, {
    ...optimisticFile,
    saved: true,
    confirmingQuery: queryAtom,
  });
  releaseUnsavedFile(atom);
  appAtomRegistry.refresh(queryAtom);
  return true;
}

export function resolveProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string | null,
  data: ProjectReadFileResult | null,
): ProjectReadFileResult | null {
  if (relativePath === null) return data;
  return appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath))?.data ?? data;
}

export function clearProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): void {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  appAtomRegistry.set(atom, null);
  releaseUnsavedFile(atom);
}

function failureCause<A>(result: AsyncResult.AsyncResult<A, unknown>): unknown {
  return result._tag === "Failure" ? Cause.squash(result.cause) : null;
}

function errorMessage(cause: unknown, resolve: MessageResolver): string | null {
  if (cause === null) return null;
  return thrownErrorMessage(cause, resolve) ?? resolve(msg("Workspace query failed."));
}

const isProjectReadFileError = Schema.is(ProjectReadFileError);

/** `revision` is the workspace mutation id; a new one refetches the listing. */
export function useProjectEntriesQuery(
  environmentId: EnvironmentId,
  cwd: string,
  directoryPath?: string,
  revision?: string | null,
  resolve: MessageResolver = m,
): ProjectQueryState<ProjectListEntriesResult> {
  const fileAccess = useFilesystemReadAccess(environmentId, resolve);
  const { canReadFiles } = fileAccess;
  const atom = canReadFiles
    ? getProjectEntriesQueryAtom(environmentId, cwd, directoryPath)
    : EMPTY_PROJECT_ENTRIES_QUERY_ATOM;
  const result = useAtomValue(revisionedQuery(atom, canReadFiles ? revision : undefined));
  const refreshAtom = useAtomRefresh(atom);
  const refresh = () => refreshAtom();
  return {
    data: AsyncResult.getOrElse(result, () => null),
    error: fileAccess.isPending
      ? null
      : canReadFiles
        ? errorMessage(failureCause(result), resolve)
        : (fileAccess.error ?? resolve(msg("This connection cannot read host files."))),
    isPending: fileAccess.isPending || result.waiting,
    refresh,
  };
}

/** Empty queries return frecency-ranked files without transferring the full workspace listing. */
export function useProjectFilePickerQuery(
  environmentId: EnvironmentId,
  cwd: string,
  query: string,
  limit: number,
  options?: { readonly imageOnly?: boolean },
  resolve: MessageResolver = m,
) {
  const search = useProjectPathSearch(
    {
      environmentId,
      cwd,
      query,
      kind: "file",
      ...(options?.imageOnly ? { imageOnly: true } : {}),
    },
    limit,
    { allowEmptyQuery: true },
    resolve,
  );

  return {
    entries: search.isPending ? [] : search.entries,
    error: search.error,
    isPending: search.isPending,
    matchedQuery: search.searchedQuery,
  };
}

export function useProjectFileQuery(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string | null,
  enabled = true,
  resolve: MessageResolver = m,
): ProjectFileQueryState {
  // Read media-like paths too; a failed read is how folders with those names are detected.
  const fileAccess = useFilesystemReadAccess(environmentId, resolve);
  const { canReadFiles } = fileAccess;
  const isQueryEnabled = enabled;
  const atom =
    enabled && canReadFiles
      ? getProjectFileQueryAtom(environmentId, cwd, relativePath)
      : EMPTY_PROJECT_FILE_QUERY_ATOM;
  const result = useAtomValue(atom);
  const refreshAtom = useAtomRefresh(atom);
  const refresh = () => refreshAtom();
  const readData = AsyncResult.getOrElse(result, () => null);
  const isMissing = readData?.exists === false;
  const optimisticResult = useAtomValue(
    optimisticFileAtom(environmentId, cwd, relativePath ?? EMPTY_PROJECT_FILE_PATH),
  );
  const optimisticFile = relativePath === null ? null : optimisticResult;
  const cause = failureCause(result);
  const readError = isProjectReadFileError(cause) ? cause : null;
  const data = canReadFiles ? (optimisticFile?.data ?? (isMissing ? null : readData)) : null;
  const isNotFile = readError?.failure === "path_not_file";

  return {
    data,
    error:
      !isQueryEnabled || fileAccess.isPending
        ? null
        : canReadFiles
          ? isMissing && !optimisticFile
            ? resolve(msg("''{path}'' does not exist.", { path: relativePath }))
            : errorMessage(cause, resolve)
          : (fileAccess.error ?? resolve(msg("This connection cannot read host files."))),
    isPending: isQueryEnabled && (fileAccess.isPending || result.waiting),
    readError,
    isNotFile,
    // A folder error overrides cached contents retained across failed refreshes.
    isFile: !isNotFile && (data !== null || readError?.failure === "binary_file"),
    refresh,
  };
}
