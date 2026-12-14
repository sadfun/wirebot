/**
 * Usage as each agent reports it: its quota pools and their meters (a
 * five-hour window, a weekly one, a balance…), as a card on the phone
 * Settings home and compactly in the desktop rail. What a meter measures is
 * the agent's to say, so nothing here assumes a particular window or unit.
 * Polling lives in the app data provider.
 */
import type { QuotaMeter, QuotaPool } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { Fragment, type ReactElement } from "react";
import { cn } from "./cn.js";
import type { AgentUsage } from "./controller.js";
import { useAppData } from "./data.js";
import { isDefined } from "./shared.js";
import { Group, Hint, Row, SectionLabel, Spinner } from "./ui.js";

type Level = "healthy" | "medium" | "low";

function RefreshLink(): ReactElement {
  const { usage } = useAppData();
  return (
    <button
      type="button"
      className="linkButton"
      disabled={usage.refreshing}
      aria-label="Refresh usage"
      onClick={() => void usage.refresh()}
    >
      {usage.refreshing ? "Refreshing…" : "Refresh"}
    </button>
  );
}

/** The Usage card on the phone Settings home: a group per agent. */
export function UsageCard(): ReactElement {
  const { usage } = useAppData();
  return (
    <section className="section">
      <SectionLabel action={<RefreshLink />}>Usage</SectionLabel>
      {usage.value === undefined ? (
        <Group aria-live="polite">
          {usage.error === undefined ? (
            <div className="usage-status">
              <Spinner />
              <span>Checking usage…</span>
            </div>
          ) : (
            <div className="usage-status" role="status">
              <strong>Usage unavailable</strong>
              <span>{usage.error}</span>
            </div>
          )}
        </Group>
      ) : (
        usage.value.map((agent) => (
          <Group key={agent.id} aria-label={`${agent.name} usage`}>
            <Row label={agent.name} detail={agentNote(agent)} />
            {agent.pools.map((pool) => (
              <Fragment key={pool.poolId}>
                {showsPoolHeader(agent, pool) ? (
                  <Row
                    tone="muted"
                    label={pool.label ?? "Usage"}
                    detail={pool.description ?? undefined}
                    value={poolStateLabel(pool)}
                  />
                ) : undefined}
                {pool.meters.map((meter) => (
                  <UsageMeter key={meter.meterId} meter={meter} />
                ))}
              </Fragment>
            ))}
          </Group>
        ))
      )}
      {usage.value !== undefined && usage.error !== undefined ? (
        <Hint className="hint-error">{`Could not refresh: ${usage.error}`}</Hint>
      ) : undefined}
    </section>
  );
}

/** The compact usage block in the desktop rail footer. */
export function UsageRail(): ReactElement {
  const { usage } = useAppData();
  return (
    <div className="railUsage">
      <div className="railUsage-head">
        <span className="railUsage-label">Usage</span>
        <RefreshLink />
      </div>
      {usage.value === undefined ? (
        <div className="railUsage-note">{usage.error ?? "Checking usage…"}</div>
      ) : (
        usage.value.map((agent) => <AgentUsageRail key={agent.id} agent={agent} />)
      )}
      {usage.value !== undefined && usage.error !== undefined ? (
        <div className="railUsage-note railUsage-error">{`Could not refresh: ${usage.error}`}</div>
      ) : undefined}
    </div>
  );
}

function AgentUsageRail({ agent }: { readonly agent: AgentUsage }): ReactElement {
  const note = agentNote(agent);
  return (
    <>
      <span className="railUsage-label">{agent.name}</span>
      {note === undefined ? undefined : (
        <div className={cn("railUsage-note", agent.error !== undefined && "railUsage-error")}>
          {note}
        </div>
      )}
      {agent.pools.map((pool) => (
        <Fragment key={pool.poolId}>
          {showsPoolHeader(agent, pool) ? (
            <div className="railUsage-note">
              {[pool.label ?? "Usage", poolStateLabel(pool), pool.description]
                .filter((part) => isDefined(part ?? undefined))
                .join(" · ")}
            </div>
          ) : undefined}
          {pool.meters.map((meter) => (
            <UsageMeter key={meter.meterId} meter={meter} compact />
          ))}
        </Fragment>
      ))}
    </>
  );
}

function UsageMeter({
  meter,
  compact,
}: {
  readonly meter: QuotaMeter;
  readonly compact?: boolean;
}): ReactElement {
  const label = meter.label ?? meter.meterId;
  const percent = meter.usedPercent ?? undefined;
  const level = meterLevel(meter);
  const amount = amountText(meter);
  const reset = formatResetTime(meter.resetsAt ?? undefined, compact === true);
  const headline = percent === undefined ? (amount ?? statusLabel(meter)) : percentText(percent);
  const details = [percent === undefined ? undefined : amount, reset].filter(isDefined);
  return (
    <div className={cn("usage-window", compact && "usage-compact")}>
      <div className="usage-head">
        <span className="usage-name">{label}</span>
        {headline === undefined ? undefined : (
          <span className={`usage-remaining usage-${level}`}>{headline}</span>
        )}
      </div>
      {percent === undefined ? undefined : (
        <div
          className="usage-track"
          role="progressbar"
          aria-label={`${label} used`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(clampPercent(percent))}
        >
          <span
            className={`usage-fill usage-${level}`}
            style={{ width: `${clampPercent(percent)}%` }}
          />
        </div>
      )}
      {details.length === 0 ? undefined : (
        <div className="usage-reset">{details.join(compact ? " " : " · ")}</div>
      )}
    </div>
  );
}

function agentNote(agent: AgentUsage): string | undefined {
  if (agent.error !== undefined) return agent.error;
  return agent.pools.length === 0 ? "No usage reported." : undefined;
}

/** A lone pool with nothing to add needs no header: its meters say it all. */
function showsPoolHeader(agent: AgentUsage, pool: QuotaPool): boolean {
  return (
    agent.pools.length > 1 ||
    pool.meters.length === 0 ||
    Boolean(pool.description) ||
    poolStateLabel(pool) !== undefined
  );
}

function poolStateLabel(pool: QuotaPool): string | undefined {
  // ACP: a state the client does not know reads as unavailable; none means unknown.
  if (pool.state == null || pool.state === "available") return undefined;
  return pool.state === "exhausted" ? "Exhausted" : "Unavailable";
}

/** The agent's own judgement wins; the thresholds only fill in when it gives none. */
function meterLevel(meter: QuotaMeter): Level {
  if (meter.status === "exceeded") return "low";
  if (meter.status === "warning") return "medium";
  if (meter.status === "ok") return "healthy";
  const percent = meter.usedPercent ?? 0;
  return percent >= 80 ? "low" : percent >= 50 ? "medium" : "healthy";
}

function statusLabel(meter: QuotaMeter): string | undefined {
  if (meter.status === "exceeded") return "Limit reached";
  if (meter.status === "warning") return "Near limit";
  return undefined;
}

function clampPercent(percent: number): number {
  return Math.max(0, Math.min(100, percent));
}

function percentText(percent: number): string {
  if (percent > 0 && percent < 1) return "<1% used";
  return `${Math.round(percent)}% used`;
}

function amountText(meter: QuotaMeter): string | undefined {
  const unit = meter.unit ?? undefined;
  if (meter.used != null && meter.limit != null) {
    return `${formatAmount(meter.used, unit)} of ${formatAmount(meter.limit, unit)}`;
  }
  if (meter.remaining != null) return `${formatAmount(meter.remaining, unit)} left`;
  if (meter.used != null) return `${formatAmount(meter.used, unit)} used`;
  return undefined;
}

/** ACP's units are an ISO 4217 code (`USD`) or a lowercase word (`requests`). */
function formatAmount(value: number, unit: string | undefined): string {
  if (unit !== undefined && /^[A-Z]{3}$/u.test(unit)) {
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency: unit }).format(value);
    } catch {
      return `${value} ${unit}`;
    }
  }
  const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);
  return unit === undefined ? number : `${number} ${unit}`;
}

function formatResetTime(resetsAt: string | undefined, compact: boolean): string | undefined {
  if (resetsAt === undefined) return undefined;
  const date = new Date(resetsAt);
  if (Number.isNaN(date.getTime())) return undefined;
  const separator = compact ? " " : " · ";
  const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(
    date,
  );
  if (date.toDateString() === new Date().toDateString()) return `Resets today${separator}${time}`;
  const day = new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    ...(compact ? {} : { month: "short" as const, day: "numeric" as const }),
  }).format(date);
  return `Resets ${day}${separator}${time}`;
}
