import { EnvironmentId, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { page } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import type { EnvironmentPresentation } from "../../state/environments";
import { BotCreator } from "./BotCreator";

const state = vi.hoisted(() => ({ save: vi.fn(), granted: true }));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => state.save) as never,
}));
vi.mock(import("../../state/session"), () => ({
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => state.granted,
}));
vi.mock(import("../../state/entities"), () => ({
  useProjects: (() => [
    { id: "project-1", environmentId: "other", title: "Other" },
    { id: "project-2", environmentId: "lab", title: "Project" },
  ]) as never,
}));
vi.mock(import("../../hooks/useSettings"), () => ({
  useEnvironmentSettings: (() => DEFAULT_SERVER_SETTINGS) as never,
}));
vi.mock(import("../../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  const providers = Atom.make([
    {
      instanceId: "codex",
      driver: "codex",
      installed: true,
      enabled: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: [{ slug: "demo", name: "Demo" }],
    },
  ]);
  return {
    EMPTY_SERVER_PROVIDERS: [],
    serverEnvironment: { providersValueAtom: () => providers, upsertScheduledTask: {} } as never,
  };
});

it("filters hosted templates without carrying a hidden selection or native data into Devin", async () => {
  await using _screen = await render(<BotCreator cloud bots={[]} onClose={() => {}} />);
  const search = page.getByRole("searchbox");
  const handoff = page.getByRole("link", { name: "Continue in Devin" });
  await expect.element(handoff).toHaveAttribute("href", "https://app.devin.ai/bots/create");
  await search.fill("Code Health");
  await expect
    .element(handoff)
    .toHaveAttribute("href", "https://app.devin.ai/bots/start?template=lead-code-quality-engineer");
  await search.fill("Workflow Importer");
  await expect
    .element(handoff)
    .toHaveAttribute("href", "https://app.devin.ai/bots/start?template=lead-workflow-importer");
  await search.fill("DevinDash");
  await expect.element(handoff).toHaveAttribute("href", "https://app.devin.ai/bots/templates");
  await search.fill("not-in-the-catalog");
  await expect.element(handoff).not.toBeInTheDocument();
});

it("saves an on-demand bot on the selected server and checks the grant again at submit", async () => {
  state.granted = true;
  state.save.mockReset().mockResolvedValue({ _tag: "Success", value: { task: { id: "bot-1" } } });
  const created = vi.fn();
  const environment = {
    environmentId: EnvironmentId.make("lab"),
    label: "Lab",
    connection: { phase: "connected" },
    serverConfig: { environment: { capabilities: { nativeBots: true } } },
  } as EnvironmentPresentation;
  await using _screen = await render(
    <BotCreator
      cloud={false}
      environment={environment}
      bots={[]}
      onClose={() => {}}
      onCreated={created}
    />,
  );
  await page.getByRole("searchbox").fill("QA Engineer");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Checkout QA");
  await page.getByRole("textbox", { name: "Instructions" }).fill("Verify the checkout flow.");
  state.granted = false;
  await page.getByRole("button", { name: "Create bot" }).click();
  expect(state.save).not.toHaveBeenCalled();
  state.granted = true;
  await page.getByRole("button", { name: "Create bot" }).click();
  expect(created).toHaveBeenCalledWith("bot-1");
  expect(state.save).toHaveBeenCalledWith({
    environmentId: "lab",
    input: expect.objectContaining({
      botTemplate: "qa-engineer",
      title: "Checkout QA",
      prompt: "Verify the checkout flow.",
      projectId: "project-2",
      modelSelection: { instanceId: "codex", model: "demo" },
      enabled: false,
      runtimeMode: "approval-required",
      threadMode: "continue",
    }),
  });
});
