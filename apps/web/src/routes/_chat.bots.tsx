import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts";
import { BotsPage, type BotsSearch } from "../components/bots/BotsPage";

export const Route = createFileRoute("/_chat/bots")({
  validateSearch: (raw: Record<string, unknown>): BotsSearch => ({
    ...(raw.cloud === true ? { cloud: true } : {}),
    ...(raw.create === true ? { create: true } : {}),
    ...(typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId.trim()) }
      : {}),
    ...(typeof raw.botId === "string" ? { botId: raw.botId } : {}),
  }),
  component: () => <BotsPage search={Route.useSearch()} />,
});
