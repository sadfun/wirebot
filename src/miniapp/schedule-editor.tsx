/** The schedule editor: a draft, saved as a new schedule or over the one it was opened from, which it can delete too. */
import { CalendarClock, Trash2 } from "lucide-react";
import { type ReactElement, useRef, useState } from "react";
import type { ManagedSchedule } from "../automations/schedules.js";
import { call } from "./api.js";
import { useAppData } from "./data.js";
import { ConfirmDialog } from "./dialogs.js";
import { Page, useDesktop } from "./layout.js";
import { navigate } from "./route.js";
import {
  changesOf,
  draftOf,
  newDraft,
  type ScheduleDraft,
  taskProblem,
  timesOf,
  timesProblem,
} from "./schedule-draft.js";
import { ScheduleFields } from "./schedule-fields.js";
import { useAction } from "./shared.js";
import { discardDraft, isAnythingUnsaved, notifyHaptic, useUnsavedChanges } from "./telegram.js";
import { Button, Failure, Notice, Placeholder } from "./ui.js";

/** The list, which the editor lies under. */
export const schedulesPage = { label: "Schedules", route: { tab: "schedules" } } as const;

interface ScheduleEditorProps {
  /** As it is now. None for a new one, and for one that is over, was deleted or never was. */
  readonly schedule: ManagedSchedule | undefined;
  readonly isNew: boolean;
  readonly onSaved: (schedule: ManagedSchedule, created: boolean) => void;
  readonly onDeleted: (schedule: ManagedSchedule) => void;
}

/** What the person wrote here, and the schedule as it was when they began, which it is saved over. */
interface Edit {
  readonly from: ManagedSchedule | undefined;
  readonly written: Partial<ScheduleDraft>;
  /** What the next save does, once one was refused because the schedule had changed. */
  readonly warning?: Error;
}

export function ScheduleEditor({ schedule, isNew, ...props }: ScheduleEditorProps): ReactElement {
  const { schedules } = useAppData();
  const desktop = useDesktop();
  const [blank] = useState(newDraft);
  const [edit, setEdit] = useState<Edit>();
  // One that ended or was deleted is shown as it was last, to who is still writing.
  const last = useRef(schedule);
  last.current = schedule ?? last.current;
  const existing = last.current;
  const { from, written } = edit ?? { from: existing, written: {} };
  const saved = existing === undefined ? blank : draftOf(existing, blank);
  // What the person did not write is as it is now, also when it changes in a chat.
  const draft = { ...saved, ...written };
  const { name: _, prompt: __, ...times } = written;
  const dirty = edit !== undefined;
  // Times left as they were are not sent, so what the schedule waits for stays as it is.
  const moved = isNew || Object.keys(times).length > 0;
  const [problem, setProblem] = useState<string>();
  const [deleting, setDeleting] = useState(false);
  // One per opened editor: sending the same draft again makes no second schedule.
  const [attempt] = useState(() => crypto.randomUUID());
  const {
    busy: saving,
    error,
    run: save,
    clear,
  } = useAction(async () => {
    const values = {
      name: draft.name.trim(),
      prompt: draft.prompt.trim(),
      ...(moved ? timesOf(draft) : {}),
    };
    try {
      const kept =
        from === undefined
          ? await call("createSchedule", { ...values, idempotency_key: attempt })
          : await call("updateSchedule", {
              id: from.id,
              ...values,
              expected_revision: from.revision,
            });
      // On a desktop the editor stays open, on what is saved now.
      setEdit(undefined);
      props.onSaved(kept, isNew);
    } catch (reason) {
      // The schedule may be another by now, which needs a second word, or gone, which the editor shows.
      const now = (await schedules.load())?.find(({ id }) => id === from?.id);
      if (now === undefined || now.revision === from?.revision) throw reason;
      const warning = new Error(
        "This schedule was changed meanwhile. Save again to put your changes over it.",
      );
      setEdit({ from: now, written, warning });
      throw warning;
    }
  });
  useUnsavedChanges(dirty);

  const cancel = (): void => {
    const leave = (): void => navigate(schedulesPage.route, { force: true });
    void discardDraft(dirty, leave, "Discard this schedule draft?");
  };

  const change = (changes: Partial<ScheduleDraft>): void => {
    setProblem(undefined);
    clear();
    const left = changesOf({ ...written, ...changes }, saved);
    setEdit(Object.keys(left).length === 0 ? undefined : { ...edit, from, written: left });
  };
  const submit = (): void => {
    const found = taskProblem(draft) ?? (moved ? timesProblem(draft) : undefined);
    setProblem(found);
    if (found === undefined) void save();
    else notifyHaptic("warning");
  };

  const isGone = schedule === undefined && !isNew;
  // The full-screen editor may hold text that the edit does not have yet.
  if (isGone && !isAnythingUnsaved()) return <ScheduleNotFound />;
  const canSave = isNew || (dirty && !isGone);
  return (
    <>
      <Page
        title={isNew ? "New schedule" : "Edit schedule"}
        subtitle={existing?.kind === "heartbeat" ? "Heartbeat" : undefined}
        crumbs={existing === undefined ? undefined : ["Editing", existing.name]}
        back={schedulesPage}
        onBack={cancel}
        busy={saving || deleting}
        action={
          desktop ? (
            <>
              {schedule === undefined ? undefined : (
                <Button
                  variant="danger"
                  size="s"
                  disabled={saving}
                  onClick={() => setDeleting(true)}
                >
                  Delete
                </Button>
              )}
              <Button size="s" loading={saving} disabled={!canSave} onClick={submit}>
                {isNew ? "Create" : "Save"}
              </Button>
            </>
          ) : undefined
        }
        bottomBar={
          <Button size="l" stretched loading={saving} disabled={!canSave} onClick={submit}>
            {isNew ? "Create schedule" : "Save changes"}
          </Button>
        }
        body="form"
      >
        {problem === undefined ? undefined : <Notice tone="danger">{problem}</Notice>}
        {isGone ? (
          <Notice tone="danger">
            This schedule has ended or was deleted, so it cannot be saved. You can still copy what
            you wrote.
          </Notice>
        ) : (
          <Failure error={saving ? undefined : (error ?? edit?.warning)} />
        )}
        {schedule === undefined || schedule.reason === null ? undefined : (
          <Notice tone="warning">
            {schedule.status === "paused" ? "Paused" : "Waiting"}: {schedule.reason}
          </Notice>
        )}
        <ScheduleFields draft={draft} schedule={existing} disabled={saving} onChange={change} />
        {schedule === undefined || desktop ? undefined : (
          <Button
            variant="danger"
            size="l"
            stretched
            className="deleteButton"
            disabled={saving}
            onClick={() => setDeleting(true)}
          >
            <Trash2 aria-hidden="true" />
            Delete schedule
          </Button>
        )}
      </Page>
      {deleting && existing !== undefined ? (
        <DeleteDialog
          schedule={existing}
          onClose={() => setDeleting(false)}
          onDeleted={props.onDeleted}
        />
      ) : undefined}
    </>
  );
}

function ScheduleNotFound(): ReactElement {
  const desktop = useDesktop();
  const missing = (
    <Placeholder
      icon={CalendarClock}
      header="Schedule not found"
      description="It may have been deleted."
    />
  );
  if (desktop) return <div className="paneBody">{missing}</div>;
  return (
    <Page title="Schedule" back={schedulesPage}>
      {missing}
    </Page>
  );
}

interface DeleteDialogProps {
  readonly schedule: ManagedSchedule;
  readonly onClose: () => void;
  readonly onDeleted: (schedule: ManagedSchedule) => void;
}

function DeleteDialog({ schedule, onClose, onDeleted }: DeleteDialogProps): ReactElement {
  const { busy, error, run } = useAction(async () => {
    await call("deleteSchedule", { id: schedule.id });
    onClose();
    onDeleted(schedule);
  });
  return (
    <ConfirmDialog
      title={`Delete “${schedule.name}”?`}
      description="This permanently removes the schedule and its retained run history. It cannot be undone."
      error={error}
      busy={busy}
      confirmLabel="Delete schedule"
      onCancel={() => {
        if (!busy) onClose();
      }}
      onConfirm={() => void run()}
    />
  );
}
