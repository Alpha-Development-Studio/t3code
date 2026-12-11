import { createContext, type ReactNode, use } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { UsageLimitsSettingsPage } from "./UsageLimitsSettingsPage";

const Destination = createContext("first");
const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({ scope: { kind: "environment", environmentIds: [use(Destination)] } }),
}));
vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  const connected = { connection: { phase: "connected" }, serverConfig: {} };
  return {
    environmentPresentations: {
      presentationsAtom: Atom.make(
        new Map([
          ["first", connected],
          ["second", connected],
        ]),
      ),
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => refresh }));
vi.mock("../usage/UsageLimits", () => ({ UsageLimitsSection: () => null }));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => children,
}));

function setup() {
  const first = Promise.withResolvers<{ _tag: "Failure" }>();
  const second = Promise.withResolvers<{ _tag: "Success" }>();
  refresh
    .mockReset()
    .mockImplementation(({ environmentId }) =>
      environmentId === "first" ? first.promise : second.promise,
    );
  return { first, second };
}

it("does not show the previous destination's refresh error or finish the new check early", async () => {
  const { first, second } = setup();
  const page = (id: string) => (
    <Destination value={id}>
      <UsageLimitsSettingsPage />
    </Destination>
  );
  await using screen = await render(page("first"));
  await screen.rerender(page("second"));
  await act(() => first.resolve({ _tag: "Failure" }));
  const refreshButton = screen.getByRole("button", { name: "Refresh limits" });
  await expect.element(refreshButton).toBeDisabled();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  await act(() => second.resolve({ _tag: "Success" }));
  await expect.element(refreshButton).toBeEnabled();
});
