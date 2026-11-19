import { DEFAULT_THEMES, preloadHighlighter } from "@pierre/diffs";
import {
  type CortexExecutionAttemptSummary,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ProjectReadFileResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { StrictMode, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import appCss from "~/index.css?inline";
import { isMacPlatform } from "~/lib/utils";
import {
  createWorkspaceFocusController,
  startWorkspaceFocus,
  workspaceAreaProps,
} from "~/lib/workspaceFocus";

const scopes = vi.hoisted(() => ({ orchestration: true }));
const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  optimistic: null as ProjectReadFileResult | null,
  cortexExecutions: [] as CortexExecutionAttemptSummary[],
  writeFile: vi.fn(),
  cortexRefresh: vi.fn(),
  openInEditor: vi.fn(),
  approveExecution: vi.fn(),
  launchThread: vi.fn(),
  startExecution: vi.fn(),
  cancelExecution: vi.fn(),
  assetUrl: { _tag: "Loading" } as import("~/assets/assetUrls").AssetUrlState,
  mintUrl: vi.fn<() => Promise<string | null>>(),
  browserAssetMints: 0,
  openedBrowserUrls: [] as string[],
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, _command: unknown, request: unknown) =>
    state.writeFile(request)) as never,
}));
vi.mock(import("~/state/session"), async (original) => {
  const { AuthOrchestrationOperateScope } = await import("@t3tools/contracts");
  return {
    ...(await original()),
    readEnvironmentScope: () => true,
    useEnvironmentScope: ((_environmentId: unknown, scope: string) =>
      scope !== AuthOrchestrationOperateScope || scopes.orchestration) as never,
  };
});
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
// The fake environment has no default model; Cortex Start needs one to launch its thread.
vi.mock(import("@t3tools/shared/projectSettings"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    resolveProjectSettings: ((...args: Parameters<typeof actual.resolveProjectSettings>) => {
      const resolved = actual.resolveProjectSettings(...args);
      return {
        ...resolved,
        settings: {
          ...resolved.settings,
          defaultModelSelection: resolved.settings.defaultModelSelection ?? {
            instanceId: "test-instance",
            model: "test-model",
          },
        },
      };
    }) as never,
  };
});
const navigate = vi.hoisted(() => vi.fn());
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useRouter: (() => ({ navigate })) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly label?: string }) =>
    command.label === "environment-data:projects:approve-cortex-execution"
      ? state.approveExecution
      : command.label === "environment-data:projects:cancel-cortex-execution"
        ? state.cancelExecution
        : command.label === "environment-data:projects:start-cortex-execution"
          ? state.startExecution
          : command.label === "environment-data:projects:launch-cortex-attempt-thread"
            ? state.launchThread
            : command.label === "environment-data:shell:open-in-editor"
              ? state.openInEditor
              : state.writeFile) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("~/hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () => ({ resolvedTheme: "dark" }) as never,
}));
vi.mock(import("~/hooks/useWorkspaceMutationRefresh"), () => ({
  useWorkspaceMutationRefresh: vi.fn(),
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: () => state.mintUrl,
  useAssetUrlState: () => state.assetUrl,
}));
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  usePreviewAvailable: () => true,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://environment.test",
}));
vi.mock(import("~/state/assets"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  // Like the real query family, a minted URL stays cached until the atom is refreshed.
  const createUrl = Atom.family((_key: string) =>
    Atom.make(
      Effect.sync(() => ({
        relativeUrl: `/api/assets/mint-${++state.browserAssetMints}/page.html`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      })),
    ).pipe(Atom.keepAlive),
  );
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: ((target: { input: { resource: { path: string } } }) =>
        createUrl(target.input.resource.path)) as never,
    },
  };
});
vi.mock(import("~/browser/openFileInPreview"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    openFileInPreview: (async (input: Parameters<typeof actual.openFileInPreview>[0]) => {
      const result = await input.createAssetUrl({
        environmentId: input.threadRef.environmentId,
        input: {
          resource: {
            _tag: "workspace-file",
            threadId: input.threadRef.threadId,
            path: input.filePath,
          },
        },
      });
      if (result._tag === "Success") state.openedBrowserUrls.push(result.value.relativeUrl);
      return AsyncResult.success(undefined);
    }) as never,
  };
});
// The Word engine compiles a large WebAssembly bundle; these tests only need the URL it loads.
vi.mock(import("./OfficeFilePreview"), () => ({
  OfficeFilePreview: ({ src }: { src: string }) => <div data-testid="office-preview">{src}</div>,
}));
vi.mock(import("./FileBreadcrumbs"), () => ({ FileBreadcrumbs: () => <></> }));
vi.mock(import("./FileBrowserPanel"), () => ({
  default: () => (
    <div role="tree">
      <button type="button" role="treeitem" data-item-path="src/">
        src
      </button>
      <button type="button" role="treeitem" data-item-path="server.ts">
        server.ts
      </button>
    </div>
  ),
}));
vi.mock(import("../DiffWorkerPoolProvider"), () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock(import("./projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: () => ({
    data: state.file,
    error: null,
    isPending: false,
    readError: null,
    isNotFile: false,
    isFile: true,
    refresh: vi.fn(),
  }),
  getOptimisticProjectFileQueryData: () => state.optimistic,
  getUnsavedProjectFileQueryData: () => null,
  setProjectFileQueryData: (
    _environmentId: EnvironmentId,
    _cwd: string,
    relativePath: string,
    contents: string,
  ) => {
    state.optimistic = { relativePath, contents, truncated: false, byteLength: contents.length };
  },
  useProjectCortexExecutionsQuery: () => ({
    attempts: state.cortexExecutions,
    error: null,
    isPending: false,
    refresh: state.cortexRefresh,
  }),
  confirmProjectFileQueryData: () => true,
}));

import FilePreviewPanel from "./FilePreviewPanel";

const environmentId = EnvironmentId.make("markdown-preview-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
function setup() {
  const keys = ["t3code.fileExplorerOpen", "t3code.renderMarkdown"];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, "false");
  localStorage.setItem(keys[1]!, "true");
  state.file = null;
  state.optimistic = null;
  state.cortexExecutions = [];
  scopes.orchestration = true;
  state.assetUrl = { _tag: "Loading" };
  state.openedBrowserUrls = [];
  let mints = 0;
  state.mintUrl.mockReset().mockImplementation(async () => `/assets/report.docx?mint=${++mints}`);
  state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.approveExecution.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.cortexRefresh.mockReset();
  state.openInEditor.mockReset().mockResolvedValue(AsyncResult.success({}));
  navigate.mockReset();
  state.cancelExecution.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.launchThread
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ threadId: ThreadId.make("launched-thread") }));
  state.startExecution.mockReset().mockResolvedValue(AsyncResult.success({}));
  return {
    [Symbol.dispose]() {
      for (const [index, key] of keys.entries()) {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
  };
}

function markdownPreview(truncated: boolean, contents = "- [ ] Keep the rest of this file\n") {
  state.file = {
    relativePath: "tasks.md",
    contents,
    byteLength: truncated ? 1_200_000 : contents.length,
    truncated,
  };
  return filePreview("tasks.md");
}

function filePreview(
  relativePath: string,
  workspaceMutationId: string | null = null,
  projectId?: ProjectId,
) {
  return (
    <FilePreviewPanel
      environmentId={environmentId}
      cwd="/workspace"
      projectName="Project"
      projectId={projectId}
      relativePath={relativePath}
      threadRef={threadRef}
      composerDraftTarget={threadRef}
      keybindings={[]}
      availableEditors={["file-manager"]}
      openInShortcutEnabled={false}
      revealLine={null}
      revealRequestId={0}
      onOpenFile={vi.fn()}
      onNavigateFolder={vi.fn()}
      folderTrail={undefined}
      onPendingChange={vi.fn()}
      selectedFilePending={false}
      workspaceMutationId={workspaceMutationId}
    />
  );
}

function documentPreview(workspaceMutationId: string, fileRevision: string) {
  state.file = null;
  state.assetUrl = {
    _tag: "Success",
    url: "/assets/report.docx",
    expiresAt: Number.MAX_SAFE_INTEGER,
    fileRevision,
  };
  return filePreview("report.docx", workspaceMutationId);
}

function deepActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

describe("source file focus", () => {
  it("hands panel focus to the file's editor, which owns mod+f", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const panel = () => (
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>
    );
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(panel());
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await screen.rerender(panel());
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("x");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("xconst server"));

    (deepActiveElement() as HTMLElement).blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));

    const findField = deepActiveElement() as HTMLInputElement;
    await userEvent.keyboard("server");
    findField.blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    const editor = deepActiveElement() as HTMLElement;
    await userEvent.keyboard("ab");
    await vi.waitFor(() => expect(editor.textContent).toContain("xabconst server"));
    expect(findField.value).toBe("server");
    editorHasFocus();
  });

  it("focuses the editor when a file row is clicked or activated with Enter", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await using screen = await render(
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")} style={{ width: 900 }}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>,
    );
    using _focus = {
      [Symbol.dispose]: startWorkspaceFocus({ subscribe: () => () => {} } as never),
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    // The explorer measures its parent row; a wrapper without a box would cap it at the minimum.
    await expect
      .element(screen.getByRole("separator", { name: "Resize file explorer" }))
      .toHaveAttribute("aria-valuemax", "560");
    const folderRow = screen.getByRole("treeitem", { name: "src" });
    const fileRow = screen.getByRole("treeitem", { name: "server.ts" });

    (folderRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(folderRow.element());

    await userEvent.click(fileRow);
    await vi.waitFor(editorHasFocus);

    (fileRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(editorHasFocus);
  });
});

describe("source file scroll", () => {
  it("returns a file tab to where it was scrolled after another file was shown", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const sourceFile = (relativePath: string, lines: number) => {
      const contents = Array.from({ length: lines }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      // The app mounts under StrictMode, whose remount must not wipe the saved offset.
      return (
        <StrictMode>
          <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
            {filePreview(relativePath)}
          </div>
        </StrictMode>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(sourceFile("a.ts", 2000));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
    scroller()!.scrollTop = 4200;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));

    await screen.rerender(sourceFile("b.ts", 1500));
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(0));
    await screen.rerender(sourceFile("a.ts", 2000));

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
  });
});

describe("rendered Markdown task saves", () => {
  it("keeps a truncated read read-only without queuing a replacement", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(true));
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(true);
    expect(checkbox.readOnly).toBe(true);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(checkbox.checked).toBe(false);
    expect(state.optimistic).toBeNull();
    expect(state.writeFile).not.toHaveBeenCalled();
  });

  it("still toggles and saves tasks from a complete read", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(false));
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(false);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "tasks.md",
        contents: "- [x] Keep the rest of this file\n",
      },
    });
  });
});

describe("Cortex plan execution", () => {
  it("shows an awaiting attempt and approves it", async () => {
    using _settings = setup();
    const projectId = ProjectId.make("project:cortex");
    state.file = {
      relativePath: ".cortex/plan.md",
      contents: "# Cortex plan\n",
      byteLength: 14,
      truncated: false,
      cortexPlan: {
        tasks: [
          {
            key: "P1",
            title: "Example",
            prompt: "Example",
            dependsOn: [],
            verification: [],
            taskType: "coding",
            impact: 3,
            selfCheck: false,
            requireChanges: false,
            crossReview: false,
          },
        ],
        completed: [],
        warnings: [],
        validationError: null,
      },
    };
    state.cortexExecutions = [
      {
        attemptId: "attempt-1",
        taskKey: "P1",
        status: "awaiting_approval",
        threadId: null,
        worktreePath: null,
        approvalBy: null,
        approvalAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    await using screen = await render(filePreview(".cortex/plan.md", null, projectId));
    await userEvent.click(screen.getByText(/Cortex plan preview/));
    await expect
      .element(screen.getByText("Status: awaiting approval", { exact: true }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));

    expect(state.approveExecution).toHaveBeenCalledWith({
      environmentId,
      input: { projectId, attemptId: "attempt-1" },
    });
  });

  it("rejects an awaiting attempt through the decision path", async () => {
    using _settings = setup();
    const projectId = ProjectId.make("project:cortex");
    state.file = {
      relativePath: ".cortex/plan.md",
      contents: "# Cortex plan\n",
      byteLength: 14,
      truncated: false,
      cortexPlan: {
        tasks: [
          {
            key: "P1",
            title: "Example",
            prompt: "Example",
            dependsOn: [],
            verification: [],
            taskType: "coding",
            impact: 3,
            selfCheck: false,
            requireChanges: false,
            crossReview: false,
          },
        ],
        completed: [],
        warnings: [],
        validationError: null,
      },
    };
    state.cortexExecutions = [
      {
        attemptId: "attempt-1",
        taskKey: "P1",
        status: "awaiting_approval",
        threadId: null,
        worktreePath: null,
        approvalBy: null,
        approvalAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    await using screen = await render(filePreview(".cortex/plan.md", null, projectId));
    await userEvent.click(screen.getByText(/Cortex plan preview/));
    await userEvent.click(screen.getByRole("button", { name: "Reject" }));

    expect(state.approveExecution).toHaveBeenCalledWith({
      environmentId,
      input: { projectId, attemptId: "attempt-1", approved: false },
    });
  });

  it("shows who decided an attempt and when", async () => {
    using _settings = setup();
    const projectId = ProjectId.make("project:cortex");
    state.file = {
      relativePath: ".cortex/plan.md",
      contents: "# Cortex plan\n",
      byteLength: 14,
      truncated: false,
      cortexPlan: {
        tasks: [
          {
            key: "P1",
            title: "Example",
            prompt: "Example",
            dependsOn: [],
            verification: [],
            taskType: "coding",
            impact: 3,
            selfCheck: false,
            requireChanges: false,
            crossReview: false,
          },
        ],
        completed: [],
        warnings: [],
        validationError: null,
      },
    };
    state.cortexExecutions = [
      {
        attemptId: "attempt-1",
        taskKey: "P1",
        status: "approved",
        threadId: null,
        worktreePath: null,
        approvalBy: "owner",
        approvalAt: "2026-01-01T00:04:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:04:00.000Z",
      },
    ];

    await using screen = await render(filePreview(".cortex/plan.md", null, projectId));
    await userEvent.click(screen.getByText(/Cortex plan preview/));

    await expect.element(screen.getByText(/Decided by owner/)).toBeVisible();
    expect(
      screen.container.querySelector('time[datetime="2026-01-01T00:04:00.000Z"]'),
    ).not.toBeNull();
  });

  it("shows the failed check, command and output on a blocked attempt", async () => {
    using _settings = setup();
    const projectId = ProjectId.make("project:cortex");
    state.file = {
      relativePath: ".cortex/plan.md",
      contents: "# Cortex plan\n",
      byteLength: 14,
      truncated: false,
      cortexPlan: {
        tasks: [
          {
            key: "P1",
            title: "Example",
            prompt: "Example",
            dependsOn: [],
            verification: ["pnpm test"],
            taskType: "coding",
            impact: 3,
            selfCheck: false,
            requireChanges: false,
            crossReview: false,
          },
        ],
        completed: [],
        warnings: [],
        validationError: null,
      },
    };
    state.cortexExecutions = [
      {
        attemptId: "attempt-1",
        taskKey: "P1",
        status: "blocked",
        threadId: "thread-1",
        worktreePath: "/workspace/.worktrees/p1",
        approvalBy: "owner",
        approvalAt: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
        verification: {
          state: "failed",
          failed: ["command:1"],
          unavailable: [],
          commandFailures: [
            {
              check: "command:1",
              command: "pnpm test",
              exitCode: 1,
              timedOut: false,
              output: "1 failing",
            },
          ],
        },
      },
    ];

    await using screen = await render(filePreview(".cortex/plan.md", null, projectId));
    await userEvent.click(screen.getByText(/Cortex plan preview/));

    await expect.element(screen.getByText("Verification failures", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("pnpm test", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Exit code: 1", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("1 failing", { exact: true })).toBeVisible();
  });

  it("links the attempt's thread and reveals its worktree", async () => {
    using _settings = setup();
    const projectId = ProjectId.make("project:cortex");
    state.file = {
      relativePath: ".cortex/plan.md",
      contents: "# Cortex plan\n",
      byteLength: 14,
      truncated: false,
      cortexPlan: {
        tasks: [
          {
            key: "P1",
            title: "Example",
            prompt: "Example",
            dependsOn: [],
            verification: [],
            taskType: "coding",
            impact: 3,
            selfCheck: false,
            requireChanges: false,
            crossReview: false,
          },
        ],
        completed: [],
        warnings: [],
        validationError: null,
      },
    };
    state.cortexExecutions = [
      {
        attemptId: "attempt-1",
        taskKey: "P1",
        status: "running",
        threadId: "thread-1",
        worktreePath: "/workspace/.worktrees/p1",
        approvalBy: "owner",
        approvalAt: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
      },
    ];

    await using screen = await render(filePreview(".cortex/plan.md", null, projectId));
    await userEvent.click(screen.getByText(/Cortex plan preview/));

    await userEvent.click(screen.getByRole("button", { name: "Open thread" }));
    expect(navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: ThreadId.make("thread-1") },
    });

    await userEvent.click(screen.getByRole("button", { name: "/workspace/.worktrees/p1" }));
    expect(state.openInEditor).toHaveBeenCalledWith({
      environmentId,
      input: { cwd: "/workspace/.worktrees/p1", editor: "file-manager" },
    });
  });

  it("leaves the worktree path as plain text without the orchestration scope", async () => {
    using _settings = setup();
    scopes.orchestration = false;
    const projectId = ProjectId.make("project:cortex");
    state.file = {
      relativePath: ".cortex/plan.md",
      contents: "# Cortex plan\n",
      byteLength: 14,
      truncated: false,
      cortexPlan: {
        tasks: [
          {
            key: "P1",
            title: "Example",
            prompt: "Example",
            dependsOn: [],
            verification: [],
            taskType: "coding",
            impact: 3,
            selfCheck: false,
            requireChanges: false,
            crossReview: false,
          },
        ],
        completed: [],
        warnings: [],
        validationError: null,
      },
    };
    state.cortexExecutions = [
      {
        attemptId: "attempt-1",
        taskKey: "P1",
        status: "running",
        threadId: "thread-1",
        worktreePath: "/workspace/.worktrees/p1",
        approvalBy: "owner",
        approvalAt: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
      },
    ];

    await using screen = await render(filePreview(".cortex/plan.md", null, projectId));
    await userEvent.click(screen.getByText(/Cortex plan preview/));

    const worktreePath = screen.getByText("/workspace/.worktrees/p1");
    await expect.element(worktreePath).toBeVisible();
    expect(worktreePath.element().tagName).toBe("SPAN");
    expect(state.openInEditor).not.toHaveBeenCalled();
  });

  it("polls the attempt list while an attempt is active", async () => {
    using _settings = setup();
    using _timers = fakeTimers();
    const projectId = ProjectId.make("project:cortex");
    state.file = {
      relativePath: ".cortex/plan.md",
      contents: "# Cortex plan\n",
      byteLength: 14,
      truncated: false,
      cortexPlan: {
        tasks: [
          {
            key: "P1",
            title: "Example",
            prompt: "Example",
            dependsOn: [],
            verification: [],
            taskType: "coding",
            impact: 3,
            selfCheck: false,
            requireChanges: false,
            crossReview: false,
          },
        ],
        completed: [],
        warnings: [],
        validationError: null,
      },
    };
    state.cortexExecutions = [
      {
        attemptId: "attempt-1",
        taskKey: "P1",
        status: "verifying",
        threadId: "thread-1",
        worktreePath: "/workspace/.worktrees/p1",
        approvalBy: "owner",
        approvalAt: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
      },
    ];

    await using screen = await render(filePreview(".cortex/plan.md", null, projectId));
    await userEvent.click(screen.getByText(/Cortex plan preview/));

    expect(state.cortexRefresh).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(state.cortexRefresh).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(state.cortexRefresh).toHaveBeenCalledTimes(2);
  });

  it("starts an approved attempt in a dedicated worktree thread", async () => {
    using _settings = setup();
    const projectId = ProjectId.make("project:cortex");
    state.file = {
      relativePath: ".cortex/plan.md",
      contents: "# Cortex plan\n",
      byteLength: 14,
      truncated: false,
      cortexPlan: {
        tasks: [
          {
            key: "P1",
            title: "Example",
            prompt: "Example",
            dependsOn: [],
            verification: [],
            taskType: "coding",
            impact: 3,
            selfCheck: false,
            requireChanges: false,
            crossReview: false,
          },
        ],
        completed: [],
        warnings: [],
        validationError: null,
      },
    };
    state.cortexExecutions = [
      {
        attemptId: "attempt-1",
        taskKey: "P1",
        status: "approved",
        threadId: null,
        worktreePath: null,
        approvalBy: "owner",
        approvalAt: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
      },
    ];

    await using screen = await render(filePreview(".cortex/plan.md", null, projectId));
    await userEvent.click(screen.getByText(/Cortex plan preview/));
    await userEvent.click(screen.getByRole("button", { name: "Start" }));

    expect(state.launchThread).toHaveBeenCalledOnce();
    expect(state.startExecution).toHaveBeenCalledWith({
      environmentId,
      input: { projectId, attemptId: "attempt-1", threadId: ThreadId.make("launched-thread") },
    });
  });

  it("cancels a running attempt", async () => {
    using _settings = setup();
    const projectId = ProjectId.make("project:cortex");
    state.file = {
      relativePath: ".cortex/plan.md",
      contents: "# Cortex plan\n",
      byteLength: 14,
      truncated: false,
      cortexPlan: {
        tasks: [
          {
            key: "P1",
            title: "Example",
            prompt: "Example",
            dependsOn: [],
            verification: [],
            taskType: "coding",
            impact: 3,
            selfCheck: false,
            requireChanges: false,
            crossReview: false,
          },
        ],
        completed: [],
        warnings: [],
        validationError: null,
      },
    };
    state.cortexExecutions = [
      {
        attemptId: "attempt-1",
        taskKey: "P1",
        status: "running",
        threadId: "thread-1",
        worktreePath: "/workspace/.worktrees/p1",
        approvalBy: "owner",
        approvalAt: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
      },
    ];

    await using screen = await render(filePreview(".cortex/plan.md", null, projectId));
    await userEvent.click(screen.getByText(/Cortex plan preview/));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(state.cancelExecution).toHaveBeenCalledWith({
      environmentId,
      input: { projectId, attemptId: "attempt-1" },
    });
  });

  it("shows the end reason of a cancelled attempt", async () => {
    using _settings = setup();
    const projectId = ProjectId.make("project:cortex");
    state.file = {
      relativePath: ".cortex/plan.md",
      contents: "# Cortex plan\n",
      byteLength: 14,
      truncated: false,
      cortexPlan: {
        tasks: [
          {
            key: "P1",
            title: "Example",
            prompt: "Example",
            dependsOn: [],
            verification: [],
            taskType: "coding",
            impact: 3,
            selfCheck: false,
            requireChanges: false,
            crossReview: false,
          },
        ],
        completed: [],
        warnings: [],
        validationError: null,
      },
    };
    state.cortexExecutions = [
      {
        attemptId: "attempt-1",
        taskKey: "P1",
        status: "interrupted",
        threadId: "thread-1",
        worktreePath: "/workspace/.worktrees/p1",
        approvalBy: "owner",
        approvalAt: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
        endReason: "cancelled",
      },
    ];

    await using screen = await render(filePreview(".cortex/plan.md", null, projectId));
    await userEvent.click(screen.getByText(/Cortex plan preview/));

    await expect.element(screen.getByText(/Ended/)).toHaveTextContent("Ended: cancelled");
  });
});

describe("workspace document previews", () => {
  it("keeps an unchanged document loaded when another workspace change lands", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    await screen.rerender(documentPreview("mutation-2", "revision-1"));

    expect(state.mintUrl, "an unchanged document re-minted its URL").toHaveBeenCalledOnce();
    expect(screen.container.contains(loaded), "an unchanged document was remounted").toBe(true);
  });

  it("keeps an unchanged document mounted while its revision check reloads", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    state.assetUrl = { _tag: "Loading" };
    await screen.rerender(filePreview("report.docx", "mutation-1"));
    await screen.rerender(documentPreview("mutation-1", "revision-1"));

    expect(
      state.mintUrl,
      "a reloading revision check re-minted the document URL",
    ).toHaveBeenCalledOnce();
    expect(
      screen.container.contains(loaded),
      "a reloading revision check remounted the document",
    ).toBe(true);
  });

  it("reloads the document when its URL can no longer be minted", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    state.assetUrl = { _tag: "Failure" };
    await screen.rerender(filePreview("report.docx", "mutation-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });

  it("loads the new bytes when the document itself changes", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    await screen.rerender(documentPreview("mutation-2", "revision-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });
});

describe("open file in preview browser", () => {
  it("mints a fresh asset URL on every click so the browser cannot reuse cached bytes", async () => {
    using _settings = setup();
    state.file = {
      relativePath: "page.html",
      contents: "<h1>page</h1>",
      byteLength: 13,
      truncated: false,
    };
    await using screen = await render(filePreview("page.html"));
    const button = screen.getByRole("button", { name: "Open file in preview browser" });

    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(1));
    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(2));

    expect(state.openedBrowserUrls[1], "the second click reused the first signed URL").not.toBe(
      state.openedBrowserUrls[0],
    );
  });
});

describe("rendered Markdown select all", () => {
  it("selects only the rendered file, including after a task toggle", async () => {
    using _settings = setup();
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {markdownPreview(false, "- [ ] Task item\n\nRendered file body.\n")}
      </>,
    );
    const expectFileOnlySelection = async () => {
      await userEvent.keyboard(
        isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
      );
      const selection = window.getSelection()?.toString() ?? "";
      expect(selection).toContain("Rendered file body.");
      expect(selection).not.toContain("Transcript text from the chat thread.");
    };

    await userEvent.click(screen.getByText("Rendered file body."));
    await expectFileOnlySelection();
    // A toggled checkbox keeps focus on an input inside the preview.
    await userEvent.click(screen.getByRole("checkbox"));
    await expectFileOnlySelection();
  });
});
