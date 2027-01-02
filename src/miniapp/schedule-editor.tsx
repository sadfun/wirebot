/** The schedule editor: a draft, saved as a new schedule or over the one it was opened from, which it can delete too. */
import { Trash2 } from "lucide-react";
import { type ReactElement, useState } from "react";
import type { ManagedSchedule } from "../automations/schedules.js";
import { ApiError, call } from "./api.js";
import { useAppData } from "./data.js";
import { ConfirmDialog } from "./dialogs.js";
import { BottomBar, ContentHeader, Screen, ScreenBody, SubpageHeader } from "./layout.js";
import { navigate, type Route } from "./route.js";
import {
  draftOf,
  newDraft,
  type ScheduleDraft,
  sameTimes,
  taskProblem,
  timesOf,
  timesProblem,
} from "./schedule-draft.js";
import { ScheduleFields } from "./schedule-fields.js";
import { messageOf } from "./shared.js";
import {
  confirmDiscardChanges,
  notifyHaptic,
  useTelegramBackButton,
  useUnsavedChanges,
} from "./telegram.js";
import { Button, Notice } from "./ui.js";

export const schedulesRoute: Route = { tab: "schedules" };

interface ScheduleEditorProps {
  readonly schedule: ManagedSchedule | undefined;
  readonly desktop: boolean;
  readonly onSaved: (schedule: ManagedSchedule, created: boolean) => void;
  readonly onDeleted: (schedule: ManagedSchedule) => void;
}

/** What is written here, and the schedule as it was when that was begun, which it is saved over. */
interface Edit {
  readonly from: ManagedSchedule | undefined;
  readonly initial: ScheduleDraft;
  readonly draft: ScheduleDraft;
}

function editOf(from: ManagedSchedule | undefined): Edit {
  const initial = from === undefined ? newDraft() : draftOf(from);
  return { from, initial, draft: initial };
}

export function ScheduleEditor(props: ScheduleEditorProps): ReactElement {
  const existing = props.schedule;
  const { schedules } = useAppData();
  // Until something is written here, the schedule is shown as it is now, also when it changes in a chat.
  const [edit, setEdit] = useState<Edit>();
  const { from, initial, draft } = edit ?? editOf(existing);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [deleting, setDeleting] = useState(false);
  const [attempt] = useState(attemptKey);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsavedChanges(dirty);

  const cancel = (): void => {
    if (saving) return;
    if (!dirty) {
      navigate(schedulesRoute);
      return;
    }
    void confirmDiscardChanges("Discard this schedule draft?").then((confirmed) => {
      if (confirmed) navigate(schedulesRoute, { force: true });
    });
  };
  useTelegramBackButton(saving || deleting ? undefined : cancel);

  const change = (changes: Partial<ScheduleDraft>): void => {
    setError(undefined);
    setEdit({ from, initial, draft: { ...draft, ...changes } });
  };
  const submit = async (): Promise<void> => {
    if (saving) return;
    // Times left as they were are not sent, so what the schedule waits for stays as it is.
    const moved = from === undefined || !sameTimes(draft, initial);
    const problem = taskProblem(draft) ?? (moved ? timesProblem(draft) : undefined);
    if (problem !== undefined) {
      setError(problem);
      notifyHaptic("warning");
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      const values = {
        name: draft.name.trim(),
        prompt: draft.prompt.trim(),
        ...(moved ? timesOf(draft) : {}),
      };
      const schedule =
        from === undefined
          ? await call("createSchedule", { ...values, idempotency_key: attempt })
          : await call("updateSchedule", {
              id: from.id,
              ...values,
              expected_revision: from.revision,
            });
      notifyHaptic("success");
      // On a desktop the editor stays open, on what is saved now.
      setEdit(undefined);
      props.onSaved(schedule, from === undefined);
    } catch (saveError) {
      setError(messageOf(saveError));
      notifyHaptic("error");
      if (saveError instanceof ApiError && saveError.status === 409) {
        // Told that it changed since, the person may save what they wrote over it all the same.
        const now = (await schedules.load())?.find(({ id }) => id === from?.id);
        if (now !== undefined) setEdit({ ...editOf(now), draft });
      }
    } finally {
      setSaving(false);
    }
  };

  const deleteDialog =
    deleting && existing !== undefined ? (
      <DeleteDialog
        schedule={existing}
        onClose={() => setDeleting(false)}
        onDeleted={props.onDeleted}
      />
    ) : undefined;
  const fields = (
    <>
      {error === undefined ? undefined : <Notice tone="error">{error}</Notice>}
      {existing === undefined || existing.reason === null ? undefined : (
        <Notice tone="warning">
          {existing.status === "paused" ? "Paused" : "Waiting"}: {existing.reason}
        </Notice>
      )}
      <ScheduleFields
        draft={draft}
        schedule={existing}
        desktop={props.desktop}
        disabled={saving}
        onChange={change}
      />
    </>
  );

  if (props.desktop) {
    return (
      <>
        <ContentHeader
          crumbs={
            existing === undefined ? ["Schedules", "New schedule"] : ["Editing", existing.name]
          }
        >
          {existing === undefined ? undefined : (
            <Button variant="danger" size="s" disabled={saving} onClick={() => setDeleting(true)}>
              Delete
            </Button>
          )}
          <Button
            size="s"
            loading={saving}
            disabled={existing !== undefined && !dirty}
            onClick={() => void submit()}
          >
            {existing === undefined ? "Create" : "Save"}
          </Button>
        </ContentHeader>
        <main className="paneBody">
          <div className="pageColumn form">{fields}</div>
        </main>
        {deleteDialog}
      </>
    );
  }
  return (
    <Screen className="screen-subpage">
      <SubpageHeader
        back={{ label: "Schedules", route: schedulesRoute }}
        title={existing === undefined ? "New schedule" : "Edit schedule"}
        subtitle={existing?.kind === "heartbeat" ? "Heartbeat" : undefined}
      />
      <ScreenBody className="form screenBody-withBar">
        {fields}
        {existing === undefined ? undefined : (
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
      </ScreenBody>
      <BottomBar>
        <Button
          size="l"
          stretched
          loading={saving}
          disabled={existing !== undefined && !dirty}
          onClick={() => void submit()}
        >
          {existing === undefined ? "Create schedule" : "Save changes"}
        </Button>
      </BottomBar>
      {deleteDialog}
    </Screen>
  );
}

interface DeleteDialogProps {
  readonly schedule: ManagedSchedule;
  readonly onClose: () => void;
  readonly onDeleted: (schedule: ManagedSchedule) => void;
}

function DeleteDialog({ schedule, onClose, onDeleted }: DeleteDialogProps): ReactElement {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const remove = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await call("deleteSchedule", { id: schedule.id });
      notifyHaptic("success");
      onClose();
      onDeleted(schedule);
    } catch (removeError) {
      setError(messageOf(removeError));
      setBusy(false);
      notifyHaptic("error");
    }
  };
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
      onConfirm={() => void remove()}
    />
  );
}

/** One per opened editor: sending the same draft again makes no second schedule. */
function attemptKey(): string {
  return globalThis.crypto?.randomUUID?.() ?? `schedule-${Date.now()}-${Math.random()}`;
}
