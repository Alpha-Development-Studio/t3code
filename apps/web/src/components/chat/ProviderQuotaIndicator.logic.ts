import type {
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import {
  collectProviderUsageLimits,
  hasProviderUsageLimits,
  remainingPercent,
} from "@t3tools/shared/usageLimits";

export type ProviderQuotaIndicatorState =
  | {
      readonly kind: "available";
      readonly provider: ServerProvider;
      readonly limits: ServerProviderUsageLimits;
      readonly windows: readonly ServerProviderUsageWindow[];
      readonly remainingPercent: number;
    }
  | {
      readonly kind: "zero-spend-cap";
      readonly provider: ServerProvider;
      readonly limits: ServerProviderUsageLimits;
    }
  | {
      readonly kind: "unavailable";
      readonly provider: ServerProvider;
      readonly limits: ServerProviderUsageLimits | undefined;
      readonly reason: "probe-failed" | "no-limits" | "model-not-covered" | "reset-passed";
    };

export function resolveProviderQuotaIndicator(input: {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly modelId: string | null;
  readonly now: number;
}): ProviderQuotaIndicatorState | null {
  const { providerInstanceId, providers, sources, modelId, now } = input;
  if (providerInstanceId === null) return null;

  const provider = providers.find((candidate) => candidate.instanceId === providerInstanceId);
  if (provider === undefined) return null;

  const report = collectProviderUsageLimits(providerInstanceId, providers, sources, now);
  const limits =
    report?.accounts.find((account) => account.instanceId === providerInstanceId)?.limits ??
    provider.usageLimits;
  if (limits?.unavailable?.reason === "unsupported") return null;

  if (limits?.unavailable?.reason === "probeFailed") {
    return { kind: "unavailable", provider, limits, reason: "probe-failed" };
  }
  if (limits === undefined) {
    return hasProviderUsageLimits(provider.driver, providers, sources)
      ? { kind: "unavailable", provider, limits, reason: "no-limits" }
      : null;
  }
  if (limits.zeroSpendCap === true && limits.windows.length === 0) {
    return { kind: "zero-spend-cap", provider, limits };
  }

  const modelWindows = limits.windows.filter((window) => {
    if (window.modelIds !== undefined && (modelId === null || !window.modelIds.includes(modelId))) {
      return false;
    }
    if (
      window.providerIds !== undefined &&
      (modelId === null || !window.providerIds.includes(modelId.split("/")[0] ?? ""))
    ) {
      return false;
    }
    return true;
  });
  if (modelWindows.length === 0) {
    return {
      kind: "unavailable",
      provider,
      limits,
      reason: limits.windows.length === 0 ? "no-limits" : "model-not-covered",
    };
  }

  const currentWindows = modelWindows.filter((window) => {
    if (window.resetsAt === undefined) return true;
    const resetsAt = Date.parse(window.resetsAt);
    return !Number.isFinite(resetsAt) || resetsAt > now;
  });
  if (currentWindows.length === 0) {
    return { kind: "unavailable", provider, limits, reason: "reset-passed" };
  }

  return {
    kind: "available",
    provider,
    limits,
    windows: currentWindows,
    remainingPercent: Math.min(...currentWindows.map(remainingPercent)),
  };
}
