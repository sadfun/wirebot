/**
 * The Schedules tab: a row with a pause switch for every schedule of this
 * Wirebot, whichever chat it speaks in, and the editor. Desktop shows the
 * list beside the open editor; phones stack them as list and sub-page.
 */
import { CalendarClock, Clock, HeartPulse, Hourglass, MessageSquare, Plus } from "lucide-react";
import { type ReactElement, useState } from "react";
import { chatWords, inOrder } from "../automations/listing.js";
import type { ManagedSchedule } from "../automations/schedules.js";
import { requestUpdateSchedule } from "./api.js";
import { cn } from "./cn.js";
import { useAppData, useWorkspaces } from "./data.js";
import {
  ListColHeader,
  PageTitle,
  Screen,
  ScreenBody,
  SplitView,
  SubpageHeader,
  TabBar,
  useDesktop,
} from "./layout.js";
import { navigate, routeLink, useRoute } from "./route.js";
import { ScheduleEditor, schedulesRoute } from "./schedule-editor.js";
import { messageOf } from "./shared.js";
import { notifyHaptic } from "./telegram.js";
import {
  ButtonLink,
  Group,
  Hint,
  IconTile,
  LoadingState,
  Notice,
  Placeholder,
  Switch,
} from "./ui.js";

interface PageNotice {
  readonly tone: "success" | "error";
  readonly text: string;
}

export function SchedulesTab(): ReactElement {
  const route = useRoute();
  const desktop = useDesktop();
  const data = useAppData();
  // A schedule speaks in the chat it is made from, and another workspace's bot has none with the person.
  const { isOwn: canCreate } = useWorkspaces();
  const [notice, setNotice] = useState<PageNotice>();
  const [busyId, setBusyId] = useState<string>();
  const schedules = data.schedules;
  const detail = route.detail;

  const toggleStatus = async (schedule: ManagedSchedule): Promise<void> => {
    if (busyId !== undefined) return;
    const status = schedule.status === "active" ? "paused" : "active";
    setBusyId(schedule.id);
    try {
      const updated = await requestUpdateSchedule(schedule.id, {
        expected_revision: schedule.revision,
        status,
      });
      data.updateSchedules((current) =>
        current.map((item) => (item.id === updated.id ? updated : item)),
      );
      notifyHaptic("success");
      setNotice({
        tone: "success",
        text: status === "active" ? `“${schedule.name}” resumed.` : `“${schedule.name}” paused.`,
      });
    } catch (error) {
      setNotice({ tone: "error", text: messageOf(error) });
      notifyHaptic("error");
    } finally {
      setBusyId(undefined);
    }
  };
  const onSaved = (schedule: ManagedSchedule, created: boolean): void => {
    data.updateSchedules((current) =>
      current.some((item) => item.id === schedule.id)
        ? current.map((item) => (item.id === schedule.id ? schedule : item))
        : [...current, schedule],
    );
    setNotice({
      tone: "success",
      text: created ? `“${schedule.name}” scheduled.` : `“${schedule.name}” updated.`,
    });
    navigate(desktop ? { tab: "schedules", detail: schedule.id } : schedulesRoute, {
      replace: true,
      force: true,
    });
  };
  const onDeleted = (schedule: ManagedSchedule): void => {
    data.updateSchedules((current) => current.filter((item) => item.id !== schedule.id));
    setNotice({ tone: "success", text: `“${schedule.name}” deleted.` });
    navigate(schedulesRoute, { replace: true, force: true });
  };

  if (schedules === undefined) {
    const loading = (
      <LoadingState
        header={data.schedulesError === undefined ? "Loading schedules" : "Couldn’t load schedules"}
        description="Reading your current scheduled runs…"
        error={data.schedulesError}
        onRetry={data.reloadSchedules}
      />
    );
    if (desktop) return loading;
    return (
      <Screen>
        {loading}
        <TabBar route={route} />
      </Screen>
    );
  }

  const ordered = inOrder(schedules);
  const activeCount = ordered.filter((schedule) => schedule.status === "active").length;
  const summary =
    ordered.length === 0
      ? undefined
      : `${activeCount} active · ${ordered.length - activeCount} paused`;
  // The page of a new one may still be in the history of a workspace opened before.
  const creating = canCreate && detail === "new";
  const editing =
    detail === undefined || detail === "new"
      ? undefined
      : ordered.find((schedule) => schedule.id === detail);
  const noticeLine =
    notice === undefined ? undefined : <Notice tone={notice.tone}>{notice.text}</Notice>;
  const newLink = canCreate ? (
    <ButtonLink size="s" {...routeLink({ tab: "schedules", detail: "new" })}>
      <Plus aria-hidden="true" />
      New
    </ButtonLink>
  ) : undefined;
  const createLink = canCreate ? (
    <ButtonLink {...routeLink({ tab: "schedules", detail: "new" })}>
      <Plus aria-hidden="true" />
      Create a schedule
    </ButtonLink>
  ) : undefined;
  const howToCreate = canCreate
    ? "Create a task and Wirebot will run it even when the chat is quiet."
    : "Ask this workspace’s own bot to make one.";

  if (desktop) {
    return (
      <SplitView
        wide
        list={
          <>
            <ListColHeader>
              <span className="listCol-summary">{summary}</span>
              {newLink}
            </ListColHeader>
            <div className="listCol-body">
              {noticeLine}
              {ordered.length === 0 ? (
                <Hint>Nothing scheduled yet. {howToCreate}</Hint>
              ) : (
                ordered.map((schedule) => (
                  <ScheduleItem
                    key={schedule.id}
                    schedule={schedule}
                    selected={detail === schedule.id}
                    busy={busyId === schedule.id}
                    compact
                    onToggle={() => void toggleStatus(schedule)}
                  />
                ))
              )}
            </div>
          </>
        }
      >
        {creating ? (
          <ScheduleEditor
            key="new"
            schedule={undefined}
            desktop
            onSaved={onSaved}
            onDeleted={onDeleted}
          />
        ) : editing !== undefined ? (
          <ScheduleEditor
            key={editing.id}
            schedule={editing}
            desktop
            onSaved={onSaved}
            onDeleted={onDeleted}
          />
        ) : detail !== undefined ? (
          <div className="paneBody">
            <Placeholder
              icon={CalendarClock}
              header="Schedule not found"
              description="It may have been deleted."
            />
          </div>
        ) : (
          <div className="paneBody">
            <Placeholder
              icon={CalendarClock}
              header={ordered.length === 0 ? "Nothing scheduled yet" : "Select a schedule"}
              description={
                ordered.length === 0
                  ? howToCreate
                  : `Open a schedule from the list to edit it. ${howToCreate}`
              }
              action={createLink}
            />
          </div>
        )}
      </SplitView>
    );
  }

  if (creating || editing !== undefined) {
    return (
      <ScheduleEditor
        key={editing?.id ?? "new"}
        schedule={editing}
        desktop={false}
        onSaved={onSaved}
        onDeleted={onDeleted}
      />
    );
  }
  if (detail !== undefined) {
    return (
      <Screen className="screen-subpage">
        <SubpageHeader back={{ label: "Schedules", route: schedulesRoute }} title="Schedule" />
        <ScreenBody>
          <Placeholder
            icon={CalendarClock}
            header="Schedule not found"
            description="It may have been deleted."
          />
        </ScreenBody>
      </Screen>
    );
  }
  return (
    <Screen>
      <PageTitle title="Schedules" subtitle={summary} action={newLink} />
      <ScreenBody className="stack">
        {noticeLine}
        {ordered.length === 0 ? (
          <Placeholder
            className="placeholder-page"
            icon={CalendarClock}
            header="Nothing scheduled yet"
            description={howToCreate}
            action={createLink}
          />
        ) : (
          <section className="section">
            <Group>
              {ordered.map((schedule) => (
                <ScheduleItem
                  key={schedule.id}
                  schedule={schedule}
                  selected={false}
                  busy={busyId === schedule.id}
                  onToggle={() => void toggleStatus(schedule)}
                />
              ))}
            </Group>
            <Hint>
              Tap a schedule to edit it. Switch it off to pause without losing the schedule.
            </Hint>
          </section>
        )}
      </ScreenBody>
      <TabBar route={route} />
    </Screen>
  );
}

interface ScheduleItemProps {
  readonly schedule: ManagedSchedule;
  readonly selected: boolean;
  readonly busy: boolean;
  readonly compact?: boolean;
  readonly onToggle: () => void;
}

function ScheduleItem({
  schedule,
  selected,
  busy,
  compact,
  onToggle,
}: ScheduleItemProps): ReactElement {
  const active = schedule.status === "active";
  return (
    <div
      className={cn(
        "row row-schedule row-withIcon",
        !active && "row-paused",
        compact && "schedItem",
        selected && "schedItem-selected",
      )}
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
        size={compact ? "s" : "m"}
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
