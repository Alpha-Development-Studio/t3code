import { createFileRoute } from "@tanstack/react-router";

import { UsageLimitsSettingsPage } from "../components/settings/UsageLimitsSettingsPage";

export const Route = createFileRoute("/_chat/settings/usage")({
  component: UsageLimitsSettingsPage,
});
