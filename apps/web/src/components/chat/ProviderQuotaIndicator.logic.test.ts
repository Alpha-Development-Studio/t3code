import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveProviderQuotaIndicator } from "./ProviderQuotaIndicator.logic";

const checkedAt = "2026-11-19T12:00:00.000Z";
const now = Date.parse(checkedAt);

function makeProvider(instanceId: string, usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "2.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

function limits(
  windows: ServerProviderUsageLimits["windows"],
  unavailable?: ServerProviderUsageLimits["unavailable"],
): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows,
    ...(unavailable ? { unavailable } : {}),
  };
}

describe("resolveProviderQuotaIndicator", () => {
  it("uses the selected provider and the tightest window for its selected model", () => {
    const selected = makeProvider(
      "claude-primary",
      limits([
        {
          id: "session",
          kind: "session",
          label: "5-hour",
          modelIds: ["claude-sonnet-4"],
          usedPercent: 35,
          resetsAt: "2026-11-19T15:00:00.000Z",
        },
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 72,
          resetsAt: "2026-11-23T00:00:00.000Z",
        },
        {
          id: "opus-only",
          kind: "other",
          label: "Opus",
          modelIds: ["claude-opus-4"],
          usedPercent: 99,
          resetsAt: "2026-11-20T00:00:00.000Z",
        },
      ]),
    );
    const other = makeProvider(
      "claude-secondary",
      limits([
        {
          id: "session",
          kind: "session",
          label: "5-hour",
          usedPercent: 96,
        },
      ]),
    );

    const result = resolveProviderQuotaIndicator({
      providerInstanceId: selected.instanceId,
      providers: [selected, other],
      sources: [],
      modelId: "claude-sonnet-4",
      now,
    });

    expect(result?.kind).toBe("available");
    if (result?.kind !== "available") return;
    expect(result.provider.instanceId).toBe(selected.instanceId);
    expect(result.windows.map((window) => window.id)).toEqual(["session", "weekly"]);
    expect(result.remainingPercent).toBe(28);
  });

  it("does not reuse a quota window for a different model", () => {
    const provider = makeProvider(
      "claude",
      limits([
        {
          id: "opus",
          kind: "weekly",
          label: "Opus",
          modelIds: ["claude-opus-4"],
          usedPercent: 50,
        },
      ]),
    );

    const result = resolveProviderQuotaIndicator({
      providerInstanceId: provider.instanceId,
      providers: [provider],
      sources: [],
      modelId: "claude-sonnet-4",
      now,
    });

    expect(result).toMatchObject({ kind: "unavailable", reason: "model-not-covered" });
  });

  it("shows only windows that have not passed their reset time", () => {
    const provider = makeProvider(
      "claude",
      limits([
        {
          id: "expired",
          kind: "session",
          label: "5-hour",
          usedPercent: 100,
          resetsAt: "2026-11-19T11:59:59.000Z",
        },
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 40,
          resetsAt: "2026-11-23T00:00:00.000Z",
        },
      ]),
    );

    const result = resolveProviderQuotaIndicator({
      providerInstanceId: provider.instanceId,
      providers: [provider],
      sources: [],
      modelId: "claude-sonnet-4",
      now,
    });

    expect(result?.kind).toBe("available");
    if (result?.kind !== "available") return;
    expect(result.windows.map((window) => window.id)).toEqual(["weekly"]);
    expect(result.remainingPercent).toBe(60);
  });

  it("does not present stale windows after every applicable reset has passed", () => {
    const provider = makeProvider(
      "claude",
      limits([
        {
          id: "session",
          kind: "session",
          label: "5-hour",
          usedPercent: 100,
          resetsAt: "2026-11-19T11:59:59.000Z",
        },
      ]),
    );

    const result = resolveProviderQuotaIndicator({
      providerInstanceId: provider.instanceId,
      providers: [provider],
      sources: [],
      modelId: "claude-sonnet-4",
      now,
    });

    expect(result).toMatchObject({ kind: "unavailable", reason: "reset-passed" });
  });

  it("reports a zero monthly spend cap as a known limit", () => {
    const provider = makeProvider("claude", {
      checkedAt,
      windows: [],
      zeroSpendCap: true,
    });

    const result = resolveProviderQuotaIndicator({
      providerInstanceId: provider.instanceId,
      providers: [provider],
      sources: [],
      modelId: "claude-sonnet-4",
      now,
    });

    expect(result).toMatchObject({ kind: "zero-spend-cap" });
  });

  it("keeps provider probe failures explicit instead of showing the last known percentage", () => {
    const provider = makeProvider(
      "claude",
      limits(
        [
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 20,
          },
        ],
        { reason: "probeFailed", message: "Provider status could not be read." },
      ),
    );

    const result = resolveProviderQuotaIndicator({
      providerInstanceId: provider.instanceId,
      providers: [provider],
      sources: [],
      modelId: "claude-sonnet-4",
      now,
    });

    expect(result).toMatchObject({ kind: "unavailable", reason: "probe-failed" });
  });

  it("does not render unsupported providers or providers without quota data", () => {
    const unsupported = makeProvider("claude-unsupported", limits([], { reason: "unsupported" }));
    const noData = makeProvider("claude-no-data", limits([]));

    expect(
      resolveProviderQuotaIndicator({
        providerInstanceId: unsupported.instanceId,
        providers: [unsupported],
        sources: [],
        modelId: "claude-sonnet-4",
        now,
      }),
    ).toBeNull();
    expect(
      resolveProviderQuotaIndicator({
        providerInstanceId: noData.instanceId,
        providers: [noData],
        sources: [],
        modelId: "claude-sonnet-4",
        now,
      }),
    ).toMatchObject({ kind: "unavailable", reason: "no-limits" });
  });
});
