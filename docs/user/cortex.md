# Work from a Cortex plan

AlphaCode can turn tasks in `.cortex/plan.md` into verified, isolated work. Open the file from
the project file browser in web or desktop, request an eligible task, and select a worker model.
A decision card is created before the task runs; your approval policy can approve eligible commands
automatically. The task runs in its own Git worktree. AlphaCode runs the plan's checks there and lands
changes only after verification; impact 4 or 5 tasks also need a landing review. Autopilot can run
eligible tasks one at a time; see below.

## Plan format

Write one checklist item per task. The text before `::` is its title; the text after it is the
worker's prompt. Indented metadata is optional:

```md
# Plan

- [x] P0 Add the data layer
- [ ] P1 Add the project endpoint :: Implement the endpoint and its contract tests.
      deps: P0
      verify: pnpm test --filter server
      type: coding
      impact: 3
      selfcheck: true
      changes: true
```

`deps` names tasks that must be checked off first. `verify` may appear more than once. `type`
can be `coding`, `research`, `review`, `diagnosis`, `refactor`, or `general`. `impact` is from 1
to 5. `selfcheck` asks the worker to report changed files and test results; `changes` requires at
least one changed file. `crossreview: true` requires an independent model review before
verification can pass. Invalid or ambiguous plans cannot start a task.

## Review and recovery

Verification commands run on the AlphaCode server in the task worktree. Tasks require a Git project. A
secrets scan covers changed staged and working files; unreadable or oversized
files block verification. Research tasks need a URL in the worker's final response. All required
checks must complete, and at least one decisive check must pass.

To restrict where workers can land changes, commit `.cortex/file-policy.json` in the project
before starting the attempt. For example:

```json
{ "allow": ["src/", "tests/", "README.md"], "deny": ["src/generated/"] }
```

Use exact repository-relative paths, with a trailing `/` for a directory and its contents, not
globs. An omitted or empty `allow` permits all paths not denied. Denials take precedence and
ignore case. Both sides of a rename are checked. Workers cannot change the policy itself; an
invalid policy blocks verification. This is a verification rule, not a filesystem sandbox.

Blocked, rejected, and interrupted attempts can be retried with their failure context. A verified
low-impact task lands automatically. For high-impact work, review its diff and verification card
before approving the landing. A landed task can be undone while the project has not changed since
that landing. A separate Git push card publishes only its named commit and branch; uncommitted
files stay in the project.

This workflow uses AlphaCode's providers and model selection, not the CortexHD control room.
Provider-reported limits are available in Settings > Usage limits
and in the chat header for the active provider when supported. Cortex's budget policies and quota-driven
router are not part of this workflow. Mobile shows a read-only plan preview with autopilot and
review status. Starting, pausing, and deciding tasks and autopilot runs is available in web and
desktop.

## Cross-model review

Set `crossreview: true` to require a second model's verdict before the task can pass verification.
After the worker finishes, AlphaCode delegates the patch and verification context to a review
agent in a child thread on the same worktree. The agent runs in plan mode with approvals required.
The worker's model is not eligible, even under another provider label. An automatic model
selection such as Devin's Adaptive does not identify an independent model. Among equally ready
and independent candidates, Cortex prefers a [Devin review agent](./providers-acp.md#use-an-installed-devin-agent)
over a general agent. It does not send reviews to Codemap or Summarizer.

A request for changes blocks the attempt. So does an unavailable independent model, a timeout,
or an invalid verdict. Open the attempt card to see the verdict and findings or follow the link to
the reviewer's thread.

## Autopilot

Autopilot runs a plan's eligible tasks one at a time. Start it from the plan preview. It uses the
project's default model and runtime mode, and it never switches models during a run.

- Choose **Project policy** to use the project's current approval tier for each task, or select a
  tier for this run only. **Low risk** and **Low and medium risk** let eligible verification
  commands proceed without a click. **Allowlist only** disables tier-based approval but still
  honors the project's command allowlist. Commands classified as high-risk, destructive, or
  unparseable always wait for your decision. The tier checks declared commands, not the contents
  of scripts they invoke: use automatic approval only in projects you trust. It does not change
  the worker's runtime permissions or approve landings or pushes.
- Only one task runs at a time. The next task starts after the previous attempt has finished and
  any landing is saved. A landed task is checked off in the plan, which unlocks tasks that depend on
  it.
- A task gets at most two attempts. A blocked or interrupted attempt is retried once with its failure
  context. A cancelled, rejected, or undone attempt is not retried automatically.
  Tasks that depend on a task that never lands do not start, and the run completes with blocked
  tasks.
- The run pauses when the selected model is unavailable or out of provider-reported quota, when a
  verified task cannot land, when a landed task is not checked off, when another
  Cortex attempt in the project is active, or when the plan changes under the run. Fix the cause,
  then resume.
- Pause lets a running task finish and starts nothing new. Stop cancels a running task or rejects
  one that awaits a decision.
- A server restart marks the run interrupted. It does not resume by itself; resume it after
  checking the attempts.
- A run completes when every task has landed or is checked off. It completes with blocked tasks when
  no other task can run.

Mobile shows autopilot and review status read-only. Starting and controlling runs is web and desktop
only.
