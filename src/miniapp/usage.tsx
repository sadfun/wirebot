/**
 * The Usage tab: each agent's quota pools and their meters (a five-hour
 * window, a weekly one, a balance…) as the agent reports them. What a meter
 * measures is the agent's to say, so nothing here assumes a particular window
 * or unit. Usage is asked for while the tab is open, and every minute.
 */
import type { QuotaMeter, QuotaPool } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { Gauge, RotateCw } from "lucide-react";
import { type ReactElement, useState } from "react";
import { cn } from "./cn.js";
import type { AgentUsage } from "./controller.js";
import { useAppData } from "./data.js";
import { ContentHeader, PageTitle, Screen, ScreenBody, TabBar, useDesktop } from "./layout.js";
import { useRoute } from "./route.js";
import { isDefined, messageOf, usePolled } from "./shared.js";
import { Avatar, Badge, Button, Hint, LoadingState, Placeholder } from "./ui.js";

type Level = "healthy" | "medium" | "low";

export function UsageTab(): ReactElement {
  const route = useRoute();
  const desktop = useDesktop();
  const { usage } = useAppData();
  usePolled(usage);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = (): void => {
    setRefreshing(true);
    void usage.load().finally(() => setRefreshing(false));
  };
  const checked =
    usage.at === undefined
      ? undefined
      : `Updated ${new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(usage.at)}`;
  const refreshButton = (
    <Button
      variant="secondary"
      size="s"
      className="btn-icon"
      aria-label="Refresh usage"
      title="Refresh"
      disabled={refreshing}
      onClick={refresh}
    >
      <RotateCw className={cn(refreshing && "spin")} aria-hidden="true" />
    </Button>
  );
  const body =
    usage.value === undefined ? (
      <LoadingState
        header={usage.error === undefined ? "Checking usage" : "Usage unavailable"}
        description="Asking each provider for its limits…"
        error={usage.error}
        onRetry={refresh}
      />
    ) : (
      <>
        {usage.value.length === 0 ? (
          <Placeholder
            icon={Gauge}
            header="No providers"
            description="Wirebot runs no providers."
          />
        ) : (
          <div className="usageGrid">
            {usage.value.map((agent) => (
              <AgentCard key={agent.id} agent={agent} />
            ))}
          </div>
        )}
        {usage.error === undefined ? undefined : (
          <Hint className="text-danger">{`Could not refresh: ${messageOf(usage.error)}`}</Hint>
        )}
        <Hint>As each provider reports it, checked every minute while this page is open.</Hint>
      </>
    );

  if (desktop) {
    return (
      <>
        <ContentHeader crumbs={["Usage"]}>
          {checked === undefined ? undefined : (
            <span className="contentHeader-status">{checked}</span>
          )}
          {refreshButton}
        </ContentHeader>
        <main className="paneBody">
          <div className="pageColumn pageColumn-wide stack">{body}</div>
        </main>
      </>
    );
  }
  return (
    <Screen>
      <PageTitle
        title="Usage"
        subtitle={checked ?? "Each provider’s limits"}
        action={refreshButton}
      />
      <ScreenBody className="stack">{body}</ScreenBody>
      <TabBar route={route} />
    </Screen>
  );
}

function AgentCard({ agent }: { readonly agent: AgentUsage }): ReactElement {
  const note =
    agent.error ?? (agent.pools.length === 0 ? "This provider reports no usage." : undefined);
  return (
    <section className="usageCard" aria-label={`${agent.name} usage`}>
      <header className="usageCard-head">
        <Avatar id={agent.id} name={agent.name} />
        <div className="usageCard-title">
          <strong>{agent.name}</strong>
          {note === undefined ? undefined : (
            <span className={cn(agent.error !== undefined && "text-danger")}>{note}</span>
          )}
        </div>
      </header>
      {agent.pools.map((pool) => (
        <div key={pool.poolId} className="usagePool">
          {showsPoolHeader(agent, pool) ? (
            <div className="usagePool-head">
              <span>{pool.label ?? "Usage"}</span>
              {poolStateLabel(pool) === undefined ? undefined : (
                <Badge tone="danger">{poolStateLabel(pool)}</Badge>
              )}
            </div>
          ) : undefined}
          {pool.description ? <p className="usagePool-note">{pool.description}</p> : undefined}
          {pool.meters.map((meter) => (
            <Meter key={meter.meterId} meter={meter} />
          ))}
        </div>
      ))}
    </section>
  );
}

function Meter({ meter }: { readonly meter: QuotaMeter }): ReactElement {
  const label = meter.label ?? meter.meterId;
  const percent = meter.usedPercent ?? undefined;
  const level = meterLevel(meter);
  const amount = amountText(meter);
  const reset = resetText(meter.resetsAt ?? undefined);
  const foot = [percent === undefined ? undefined : amount, reset].filter(isDefined);
  return (
    <div className="meter">
      <div className="meter-head">
        <span className="meter-name">{label}</span>
        {percent === undefined ? (
          <span className={`meter-value meter-${level}`}>{amount ?? statusLabel(meter)}</span>
        ) : (
          <span className={`meter-value meter-${level}`}>
            {percentText(percent)}
            <small>% used</small>
          </span>
        )}
      </div>
      {percent === undefined ? undefined : (
        <div
          className="meter-track"
          role="progressbar"
          aria-label={`${label} used`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(clampPercent(percent))}
        >
          <span
            className={`meter-fill meter-${level}`}
            style={{ width: `${Math.max(clampPercent(percent), 1.5)}%` }}
          />
        </div>
      )}
      {foot.length === 0 ? undefined : (
        <div className="meter-foot">
          {foot.map((part) => (
            <span key={part}>{part}</span>
          ))}
        </div>
      )}
    </div>
  );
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
  if (percent > 0 && percent < 1) return "<1";
  return String(Math.round(percent));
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

/** "Resets in 2 h 18 min" within a day, else the day and time. */
function resetText(resetsAt: string | undefined): string | undefined {
  if (resetsAt === undefined) return undefined;
  const date = new Date(resetsAt);
  if (Number.isNaN(date.getTime())) return undefined;
  const minutes = Math.round((date.getTime() - Date.now()) / 60_000);
  if (minutes <= 0) return "Resets now";
  if (minutes < 60) return `Resets in ${minutes} min`;
  if (minutes < 24 * 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest === 0 ? `Resets in ${hours} h` : `Resets in ${hours} h ${rest} min`;
  }
  const day = new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
  return `Resets ${day}`;
}
