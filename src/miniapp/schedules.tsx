/**
 * The Schedules tab: a row with a pause switch for every schedule of this
 * Wirebot, whichever chat it speaks in, and the editor. Desktop shows the
 * list beside the open editor; phones stack them as list and sub-page.
 */
import { CalendarClock, Clock, HeartPulse, Hourglass, MessageSquare, Plus } from "lucide-react";
import { type ReactElement, useState } from "react";
import { chatWords, inOrder } from "../automations/listing.js";
import type { ManagedSchedule } from "../automations/schedules.js";
import { call } from "./api.js";
import { cn } from "./cn.js";
import { useAppData } from "./data.js";
import { LoadingTab, Page, SplitView, useDesktop } from "./layout.js";
import { navigate, routeLink, useRoute } from "./route.js";
import { ScheduleEditor, schedulesPage } from "./schedule-editor.js";
import { messageOf, useAction, usePolled } from "./shared.js";
import { ButtonLink, Group, Hint, IconTile, Notice, Placeholder, Switch } from "./ui.js";

interface PageNotice {
  readonly tone: "success" | "error";
  readonly text: string;
}

export function SchedulesTab(): ReactElement {
  const route = useRoute();
  const desktop = useDesktop();
  const { schedules: resource } = useAppData();
  const { value: schedules, error, load, update } = resource;
  usePolled(resource);
  const [notice, setNotice] = useState<PageNotice>();
  const detail = route.detail;

  const keep = (schedule: ManagedSchedule): void =>
    update((current) => [...without(current, schedule), schedule]);

  const toggling = useAction(async (schedule: ManagedSchedule) => {
    const status = schedule.status === "active" ? "paused" : "active";
    try {
      const updated = await call("updateSchedule", {
        id: schedule.id,
        expected_revision: schedule.revision,
        status,
      });
      keep(updated);
      setNotice({
        tone: "success",
        text: status === "active" ? `“${schedule.name}” resumed.` : `“${schedule.name}” paused.`,
      });
    } catch (reason) {
      setNotice({ tone: "error", text: messageOf(reason) });
      // It may be another schedule by now, as the next try then finds it.
      void load();
      throw reason;
    }
  });
  const onSaved = (schedule: ManagedSchedule, created: boolean): void => {
    keep(schedule);
    setNotice({
      tone: "success",
      text: created ? `“${schedule.name}” scheduled.` : `“${schedule.name}” updated.`,
    });
    navigate(desktop ? { tab: "schedules", detail: schedule.id } : schedulesPage.route, {
      replace: true,
      force: true,
    });
  };
  const onDeleted = (schedule: ManagedSchedule): void => {
    update((current) => without(current, schedule));
    setNotice({ tone: "success", text: `“${schedule.name}” deleted.` });
    navigate(schedulesPage.route, { replace: true, force: true });
  };

  if (schedules === undefined) {
    return (
      <LoadingTab
        loading="Loading schedules"
        description="Reading your current scheduled runs…"
        error={error}
        failed="Couldn’t load schedules"
        onRetry={() => void load()}
      />
    );
  }

  const ordered = inOrder(schedules);
  const activeCount = ordered.filter((schedule) => schedule.status === "active").length;
  const summary =
    ordered.length === 0
      ? undefined
      : `${activeCount} active · ${ordered.length - activeCount} paused`;
  const opened = ordered.find((schedule) => schedule.id === detail);
  const noticeLine =
    notice === undefined ? undefined : <Notice tone={notice.tone}>{notice.text}</Notice>;
  const newRoute = { tab: "schedules", detail: "new" } as const;
  const newLink = (
    <ButtonLink size="s" {...routeLink(newRoute)}>
      <Plus aria-hidden="true" />
      New
    </ButtonLink>
  );
  const createLink = (
    <ButtonLink {...routeLink(newRoute)}>
      <Plus aria-hidden="true" />
      Create a schedule
    </ButtonLink>
  );
  const rows = ordered.map((schedule) => (
    <ScheduleRow
      key={schedule.id}
      schedule={schedule}
      selected={schedule === opened}
      busy={toggling.doing?.id === schedule.id}
      onToggle={() => void toggling.run(schedule)}
    />
  ));
  const editor =
    opened === undefined && detail !== "new" ? undefined : (
      <ScheduleEditor key={detail} schedule={opened} onSaved={onSaved} onDeleted={onDeleted} />
    );
  const missing = (
    <Placeholder
      icon={CalendarClock}
      header="Schedule not found"
      description="It may have been deleted."
    />
  );
  const empty = (
    <Placeholder
      className={desktop ? undefined : "placeholder-page"}
      icon={CalendarClock}
      header="Nothing scheduled yet"
      description="Create a task and Wirebot will run it even when the chat is quiet."
      action={createLink}
    />
  );

  if (desktop) {
    return (
      <SplitView
        wide
        header={
          <>
            <span className="listCol-summary">{summary}</span>
            {newLink}
          </>
        }
        list={
          <>
            {noticeLine}
            {rows.length === 0 ? (
              <Hint>
                Nothing scheduled yet. Create a task and Wirebot will run it even when the chat is
                quiet.
              </Hint>
            ) : (
              rows
            )}
          </>
        }
      >
        {editor ?? (
          <div className="paneBody">
            {detail !== undefined ? (
              missing
            ) : rows.length === 0 ? (
              empty
            ) : (
              <Placeholder
                icon={CalendarClock}
                header="Select a schedule"
                description="Open a schedule from the list to edit it, or create a new one."
                action={createLink}
              />
            )}
          </div>
        )}
      </SplitView>
    );
  }
  if (editor !== undefined) return editor;
  if (detail !== undefined) {
    return (
      <Page title="Schedule" back={schedulesPage}>
        {missing}
      </Page>
    );
  }
  return (
    <Page title="Schedules" subtitle={summary} action={newLink}>
      {noticeLine}
      {rows.length === 0 ? (
        empty
      ) : (
        <section className="section">
          <Group>{rows}</Group>
          <Hint>
            Tap a schedule to edit it. Switch it off to pause without losing the schedule.
          </Hint>
        </section>
      )}
    </Page>
  );
}

function without(
  schedules: readonly ManagedSchedule[] = [],
  { id }: ManagedSchedule,
): readonly ManagedSchedule[] {
  return schedules.filter((schedule) => schedule.id !== id);
}

interface ScheduleRowProps {
  readonly schedule: ManagedSchedule;
  readonly selected: boolean;
  readonly busy: boolean;
  readonly onToggle: () => void;
}

/** A list row whose copy opens the schedule, and whose switch pauses it. */
function ScheduleRow({ schedule, selected, busy, onToggle }: ScheduleRowProps): ReactElement {
  const desktop = useDesktop();
  const active = schedule.status === "active";
  return (
    <div
      className={cn("row row-schedule row-withIcon", !active && "row-paused")}
      aria-current={selected ? "page" : undefined}
    >
      <span className="row-before">
        <IconTile
          icon={schedule.kind === "heartbeat" ? HeartPulse : CalendarClock}
          tone={active ? (schedule.kind === "heartbeat" ? "coral" : "green") : "gray"}
        />
      </span>
      <a className="row-copy" {...routeLink({ tab: "schedules", detail: schedule.id })}>
        <span className="row-label">{schedule.name}</span>
        <span className="row-detail">{schedule.when}</span>
        <span className="row-meta">
          <MessageSquare aria-hidden="true" />
          <span>{chatWords(schedule)}</span>
        </span>
        <ScheduleState schedule={schedule} />
      </a>
      <Switch
        size={desktop ? "s" : "m"}
        checked={active}
        disabled={busy}
        aria-label={`${schedule.name}: ${active ? "active" : "paused"}`}
        onCheckedChange={onToggle}
      />
    </div>
  );
}

/** What it does now; nothing when it only waits for the one time its words tell. */
function ScheduleState({
  schedule,
}: {
  readonly schedule: ManagedSchedule;
}): ReactElement | undefined {
  const { status, running, reason, next_run_at: next } = schedule;
  if (!running && reason !== null) {
    return (
      <span className="row-meta row-reason">
        <Hourglass aria-hidden="true" />
        <span>
          {status === "paused" ? "Paused" : "Waiting"}: {reason}
        </span>
      </span>
    );
  }
  if (!running && status === "active" && schedule.run_at !== undefined) return undefined;
  return (
    <span className="row-meta">
      <Clock aria-hidden="true" />
      {running
        ? "Running now"
        : status === "paused"
          ? "Paused"
          : next === null
            ? "No future run"
            : `Next ${dayAndTime(next, schedule.time_zone)}`}
    </span>
  );
}

/** “today 14:00”, “Mon 09:00”, “Jan 5 09:00” on the schedule's clock, as its words tell its times. */
function dayAndTime(instant: string, timeZone: string): string {
  const date = new Date(instant);
  const now = new Date();
  const format = (moment: Date, options: Intl.DateTimeFormatOptions): string =>
    new Intl.DateTimeFormat(undefined, { ...options, timeZone }).format(moment);
  const time = format(date, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const day = (moment: Date): string => format(moment, { dateStyle: "short" });
  if (day(date) === day(now)) return `today ${time}`;
  if (date.getTime() - now.getTime() < 6 * 86_400_000) {
    return `${format(date, { weekday: "short" })} ${time}`;
  }
  const year = date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" as const };
  return `${format(date, { month: "short", day: "numeric", ...year })} ${time}`;
}
