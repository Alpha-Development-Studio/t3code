import {
  PROVIDER_DISPLAY_NAMES,
  type ProviderInstanceId,
  type ServerProvider,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { CircleAlertIcon, GaugeIcon } from "lucide-react";
import { useGT, useLocale, useMessages } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { resolveProviderQuotaIndicator } from "./ProviderQuotaIndicator.logic";

const EMPTY_PROVIDERS: readonly ServerProvider[] = [];
const EMPTY_USAGE_LIMIT_SOURCES: UsageLimitSourceSnapshots = [];

export function ProviderQuotaIndicator({
  providerInstanceId,
  providers,
  sources,
  modelId,
  className,
}: {
  readonly providerInstanceId?: ProviderInstanceId | null | undefined;
  readonly providers?: readonly ServerProvider[] | undefined;
  readonly sources?: UsageLimitSourceSnapshots | undefined;
  readonly modelId?: string | null | undefined;
  readonly className?: string;
}) {
  const resolvedProviderInstanceId = providerInstanceId ?? null;
  const resolvedProviders = providers ?? EMPTY_PROVIDERS;
  const resolvedSources = sources ?? EMPTY_USAGE_LIMIT_SOURCES;
  const resolvedModelId = modelId ?? null;
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const quota = resolveProviderQuotaIndicator({
    providerInstanceId: resolvedProviderInstanceId,
    providers: resolvedProviders,
    sources: resolvedSources,
    modelId: resolvedModelId,
    now,
  });
  if (quota === null) return null;

  const providerLabel =
    quota.provider.displayName?.trim() || PROVIDER_DISPLAY_NAMES[quota.provider.driver];
  const modelLabel = resolvedModelId ? formatModelSlugName(resolvedModelId) : null;
  const value =
    quota.kind === "available"
      ? gt("{left}% left", { left: quota.remainingPercent })
      : quota.kind === "zero-spend-cap"
        ? gt("$0 cap")
        : gt("Unavailable");
  const compactValue =
    quota.kind === "available"
      ? `${quota.remainingPercent}%`
      : quota.kind === "zero-spend-cap"
        ? gt("$0 cap")
        : gt("Unavailable");
  const accessibleLabel =
    quota.kind === "available"
      ? gt("{provider}: {left}% quota left", {
          provider: providerLabel,
          left: quota.remainingPercent,
        })
      : quota.kind === "zero-spend-cap"
        ? gt("{provider}: $0 monthly spend cap", { provider: providerLabel })
        : gt("Usage limits unavailable for {provider}", { provider: providerLabel });
  const tone =
    quota.kind === "unavailable"
      ? "text-warning"
      : quota.kind === "zero-spend-cap"
        ? "text-error"
        : quota.remainingPercent <= 10
          ? "text-error"
          : quota.remainingPercent <= 20
            ? "text-warning"
            : "text-muted-foreground";
  const checkedAt =
    quota.limits === undefined
      ? null
      : new Intl.DateTimeFormat(locale, {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(Date.parse(quota.limits.checkedAt));
  const unavailableMessage =
    quota.kind === "zero-spend-cap"
      ? gt("This account reports a $0 monthly spending cap.")
      : quota.kind !== "unavailable"
        ? null
        : quota.reason === "model-not-covered"
          ? gt("No reported limit applies to this model.")
          : quota.reason === "reset-passed"
            ? gt("The reported limit has reset. Refresh to check the current balance.")
            : quota.limits === undefined
              ? gt("No quota is linked to this provider account.")
              : (limitsNotice(quota.limits, messages) ?? gt("No provider limits were reported."));

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            aria-label={accessibleLabel}
            className={cn("shrink-0", className)}
          />
        }
      >
        {quota.kind === "available" ? (
          <GaugeIcon className="size-3.5 shrink-0" aria-hidden />
        ) : (
          <CircleAlertIcon className="size-3.5 shrink-0" aria-hidden />
        )}
        <span className={cn("hidden tabular-nums sm:inline", tone)}>{value}</span>
        <span className={cn("tabular-nums sm:hidden", tone)}>{compactValue}</span>
      </PopoverTrigger>
      <PopoverPopup width="md" align="end" padding="compact">
        <div className="flex flex-col gap-3">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-medium">{providerLabel}</h2>
            {modelLabel ? (
              <p className="truncate text-xs text-muted-foreground">{modelLabel}</p>
            ) : null}
          </div>
          {quota.kind === "available" ? (
            <div className="flex flex-col gap-3">
              {quota.windows.map((window) => {
                const remaining = remainingPercent(window);
                const windowTone =
                  remaining <= 10
                    ? { bar: "bg-error", text: "text-error" }
                    : remaining <= 20
                      ? { bar: "bg-warning", text: "text-warning" }
                      : { bar: "bg-muted-foreground", text: "text-foreground" };
                const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
                return (
                  <div key={window.id} className="flex flex-col gap-1.5">
                    <div className="flex min-w-0 items-baseline justify-between gap-3 text-xs">
                      <span className="min-w-0 truncate">{window.label}</span>
                      <span className={cn("shrink-0 tabular-nums", windowTone.text)}>
                        {gt("{left}% left", {
                          left: Math.round(remaining),
                        })}
                      </span>
                    </div>
                    <div
                      role="meter"
                      aria-label={gt("{label} quota remaining", { label: window.label })}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(remaining)}
                      aria-valuetext={gt("{left}% left", { left: Math.round(remaining) })}
                      className="h-1 overflow-hidden rounded-full bg-muted"
                    >
                      <span
                        className={cn("block h-full rounded-full", windowTone.bar)}
                        style={{ width: `${remaining}%` }}
                      />
                    </div>
                    {window.resetsAt && Number.isFinite(resetsAt) && resetsAt > now ? (
                      <p className="text-2xs text-muted-foreground">
                        {gt("Resets in {duration} · {time}", {
                          duration: formatDuration(resetsAt - now, messages),
                          time: formatUpcomingTimestamp(
                            window.resetsAt,
                            timestampFormat,
                            now,
                            undefined,
                            messages,
                          ),
                        })}
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <p role="status" className="text-xs text-muted-foreground">
              {unavailableMessage}
            </p>
          )}
          {checkedAt ? (
            <p className="text-2xs text-muted-foreground">
              {gt("Last checked {time}", { time: checkedAt })}
            </p>
          ) : null}
          <Link
            to="/settings/usage"
            className="inline-flex min-h-8 items-center rounded-md text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {gt("Manage usage limits")}
          </Link>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
