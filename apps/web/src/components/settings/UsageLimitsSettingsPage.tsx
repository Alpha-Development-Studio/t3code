import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import type { EnvironmentId, UsageProviderKind } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { T, useGT } from "gt-react";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { UsageLimitsSection } from "../usage/UsageLimits";
import { SettingsPageContainer } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

const NO_HIDDEN_PROVIDERS: ReadonlySet<UsageProviderKind> = new Set();

export function UsageLimitsSettingsPage() {
  const { scope } = useSettingsScope();
  const selectedEnvironmentIds = scope.kind === "all" ? null : new Set(scope.environmentIds);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const selectedPresentations = [...presentations].filter(
    ([environmentId]) =>
      selectedEnvironmentIds === null || selectedEnvironmentIds.has(environmentId),
  );
  const connectedEnvironmentIds = selectedPresentations
    .flatMap(([environmentId, presentation]) =>
      presentation.connection.phase === "connected" && presentation.serverConfig !== null
        ? [environmentId]
        : [],
    )
    .sort();
  return (
    <ScopedUsageLimits
      key={JSON.stringify(connectedEnvironmentIds)}
      connectedEnvironmentIds={connectedEnvironmentIds}
      selectedEnvironmentIds={selectedEnvironmentIds}
      noSelectedEnvironments={selectedPresentations.length === 0}
    />
  );
}

function ScopedUsageLimits({
  connectedEnvironmentIds,
  selectedEnvironmentIds,
  noSelectedEnvironments,
}: {
  connectedEnvironmentIds: readonly EnvironmentId[];
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  noSelectedEnvironments: boolean;
}) {
  const gt = useGT();
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [lastCheck, setLastCheck] = useState<{ now: number; error: string | null } | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const refreshingRef = useRef(false);

  const refreshLimits = async (automatic: boolean) => {
    if (refreshingRef.current || connectedEnvironmentIds.length === 0) return;
    refreshingRef.current = true;
    let error: string | null = null;
    try {
      const results = await Promise.all(
        connectedEnvironmentIds.map((environmentId) =>
          refreshUsageLimits(
            environmentId,
            () => refreshProviders({ environmentId, input: {} }),
            automatic,
          ),
        ),
      );
      if (results.some((result) => result?._tag === "Failure")) {
        error = gt(
          "Some provider limits could not be refreshed. Showing the latest reported data.",
        );
      }
    } catch {
      error = gt("Could not refresh provider limits. Showing the latest reported data.");
    } finally {
      refreshingRef.current = false;
    }
    setLastCheck({ now: Date.now(), error });
  };

  const autoRefreshLimits = useEffectEvent(() => {
    void refreshLimits(true);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- request the external quota snapshot on mount for this set of connected destinations
  useEffect(() => {
    autoRefreshLimits();
  }, []);

  const onRefresh = async () => {
    if (refreshingRef.current) return;
    setIsRefreshing(true);
    try {
      await refreshLimits(false);
    } finally {
      setIsRefreshing(false);
    }
  };

  const busy = isRefreshing || (connectedEnvironmentIds.length > 0 && lastCheck === null);

  return (
    <SettingsPageContainer width="wide">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-sm text-muted-foreground">
          <T>Provider-reported limits only. AlphaCode does not estimate missing quota data.</T>
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void onRefresh()}
          aria-label={gt("Refresh limits")}
          aria-busy={busy}
          disabled={busy || connectedEnvironmentIds.length === 0}
        >
          <RefreshIcon size="sm" refreshing={busy} />
          <T>Refresh limits</T>
        </Button>
      </div>

      {busy ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Checking provider limits...</T>
        </p>
      ) : null}
      {!isRefreshing && lastCheck?.error ? (
        <p role="alert" className="text-sm text-warning">
          {lastCheck.error}
        </p>
      ) : null}
      {noSelectedEnvironments ? (
        <p className="text-sm text-muted-foreground">
          {selectedEnvironmentIds === null
            ? gt("Connect an environment to see provider limits.")
            : gt("No environments are included in this settings scope.")}
        </p>
      ) : connectedEnvironmentIds.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>Reconnect an environment in this scope to see provider limits.</T>
        </p>
      ) : lastCheck !== null ? (
        <UsageLimitsSection
          selectedEnvironmentIds={selectedEnvironmentIds}
          hiddenProviders={NO_HIDDEN_PROVIDERS}
          now={lastCheck.now}
        />
      ) : null}
    </SettingsPageContainer>
  );
}
