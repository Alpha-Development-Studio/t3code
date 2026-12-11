import { FileDiff, type FileDiffMetadata } from "@pierre/diffs/react";
import type {
  EnvironmentId,
  ReviewDiffPreviewResult,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useState } from "react";

import { useRenderedAppearance } from "~/hooks/useTheme";
import { getRenderablePatch, resolveDiffThemeName, resolveFileDiffPath } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";

interface CortexAttemptReviewProps {
  environmentId: EnvironmentId;
  attemptId: string;
  worktreePath: string;
  baselineHead: string;
}

interface ChangedFile {
  readonly path: string;
  readonly previousPath: string | null;
  readonly additions: number;
  readonly deletions: number;
}

/**
 * `branch-range` diffs the merge base against the working tree, so it already includes the
 * HEAD-relative `working-tree` source. Prefer the cumulative source per path; summing or
 * rendering both double-counts local and untracked changes.
 */
function sourcePriority(source: ReviewDiffPreviewSource): number {
  if (source.kind === "branch-range") return 0;
  if (source.kind === "working-tree") return 1;
  return 2;
}

function orderReviewSources(
  sources: ReadonlyArray<ReviewDiffPreviewSource>,
): ReadonlyArray<ReviewDiffPreviewSource> {
  return [...sources].sort((left, right) => sourcePriority(left) - sourcePriority(right));
}

/** One entry per path, using the most complete source's counts. */
function mergeChangedFiles(
  sources: ReadonlyArray<ReviewDiffPreviewSource>,
): ReadonlyArray<ChangedFile> {
  const byPath = new Map<string, ChangedFile>();
  for (const source of orderReviewSources(sources)) {
    for (const file of source.files ?? []) {
      const existing = byPath.get(file.path);
      if (existing) {
        if (existing.previousPath === null && file.previousPath !== null) {
          byPath.set(file.path, { ...existing, previousPath: file.previousPath });
        }
        continue;
      }
      byPath.set(file.path, {
        path: file.path,
        previousPath: file.previousPath ?? null,
        additions: file.additions,
        deletions: file.deletions,
      });
    }
  }
  return [...byPath.values()];
}

interface RenderedFile {
  readonly path: string;
  readonly key: string;
  readonly fileDiff: FileDiffMetadata;
}

type ReviewStatus = "idle" | "loading" | "ready" | "error";

export function CortexAttemptReview({
  environmentId,
  attemptId,
  worktreePath,
  baselineHead,
}: CortexAttemptReviewProps) {
  const gt = useGT();
  const appearance = useRenderedAppearance();
  const reviewCortexAttempt = useAtomCommand(projectEnvironment.reviewCortexAttempt);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<ReviewStatus>("idle");
  const [preview, setPreview] = useState<ReviewDiffPreviewResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  const reviewSources = orderReviewSources(preview?.sources ?? []);
  const changedFiles = mergeChangedFiles(reviewSources);
  const renderedByPath = new Map<string, RenderedFile>();
  for (const source of reviewSources) {
    const patch = getRenderablePatch(
      source.diff,
      `cortex-attempt:${attemptId}:${source.diffHash}`,
      { compactPartialHunkOffsets: true },
    );
    if (patch?.kind !== "files") continue;
    for (const fileDiff of patch.files) {
      const path = resolveFileDiffPath(fileDiff);
      if (renderedByPath.has(path)) continue;
      renderedByPath.set(path, {
        path,
        key: fileDiff.cacheKey ?? `${source.id}:${path}`,
        fileDiff,
      });
    }
  }
  const renderedFiles = [...renderedByPath.values()];
  const activePath = selectedPath ?? changedFiles[0]?.path ?? null;
  const activeStat = changedFiles.find((file) => file.path === activePath) ?? null;
  const activeFiles = renderedFiles.filter(
    (file) => file.path === activePath || (activeStat?.previousPath ?? null) === file.path,
  );
  const truncated =
    preview?.incomplete === true || preview?.sources.some((source) => source.truncated) === true;

  const load = () => {
    setStatus("loading");
    setError(null);
    void reviewCortexAttempt({
      environmentId,
      input: { cwd: worktreePath, baseRef: baselineHead },
    })
      .then((result) => {
        if (result._tag === "Failure") {
          if (isAtomCommandInterrupted(result)) return;
          const cause = squashAtomCommandFailure(result);
          setError(
            cause instanceof Error ? cause.message : gt("Could not load this attempt's changes."),
          );
          setStatus("error");
          return;
        }
        setPreview(result.value);
        setSelectedPath(null);
        setStatus("ready");
      })
      .catch((cause: unknown) => {
        setError(
          cause instanceof Error ? cause.message : gt("Could not load this attempt's changes."),
        );
        setStatus("error");
      });
  };

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    if (status === "idle") load();
  };

  return (
    <div className="space-y-1">
      <button
        type="button"
        aria-expanded={open}
        className="rounded border px-2 py-0.5 text-2xs hover:bg-muted disabled:opacity-50"
        onClick={toggle}
      >
        {open ? gt("Hide changes") : gt("Review changes")}
      </button>
      {open ? (
        <div className="space-y-2 rounded border p-2 text-2xs">
          <div className="text-muted-foreground">
            {gt("Compared with baseline {baseline}", { baseline: baselineHead.slice(0, 7) })}
          </div>
          {status === "loading" ? <div>{gt("Loading changes...")}</div> : null}
          {status === "error" && error ? <div className="text-destructive">{error}</div> : null}
          {status === "ready" && changedFiles.length === 0 ? (
            <div>
              {truncated
                ? gt("The diff was truncated; some changes may be missing.")
                : gt("This attempt did not change any files.")}
            </div>
          ) : null}
          {status === "ready" && changedFiles.length > 0 ? (
            <>
              <ul className="max-h-48 space-y-0.5 overflow-auto" aria-label={gt("Changed files")}>
                {changedFiles.map((file) => (
                  <li key={file.path}>
                    <button
                      type="button"
                      aria-pressed={file.path === activePath}
                      className={`flex w-full flex-wrap items-center gap-2 rounded px-1 py-0.5 text-left hover:bg-muted ${
                        file.path === activePath ? "bg-muted" : ""
                      }`}
                      onClick={() => setSelectedPath(file.path)}
                    >
                      <span className="break-all font-mono">{file.path}</span>
                      <span className="text-diff-addition">+{file.additions}</span>
                      <span className="text-diff-deletion">-{file.deletions}</span>
                    </button>
                  </li>
                ))}
              </ul>
              {truncated ? (
                <div className="text-muted-foreground">
                  {gt("The diff was truncated; some changes may be missing.")}
                </div>
              ) : null}
              <div className="max-h-96 overflow-auto rounded border">
                {activeFiles.length > 0 ? (
                  <DiffWorkerPoolProvider>
                    {activeFiles.map((file) => (
                      <FileDiff
                        key={file.key}
                        fileDiff={file.fileDiff}
                        options={{
                          collapsed: false,
                          diffStyle: "unified",
                          theme: resolveDiffThemeName(appearance),
                          preferredHighlighter: PREFERRED_HIGHLIGHTER,
                        }}
                      />
                    ))}
                  </DiffWorkerPoolProvider>
                ) : (
                  <div className="p-2 text-muted-foreground">
                    {gt("No diff is available for this file.")}
                  </div>
                )}
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
