/** `automation_update`: the tool every chat session gets to manage Wirebot's scheduled runs. */
import { z } from "zod";
import { type LiveSession, sessionKey } from "../conversation/session.js";
import { type WirebotTool, wirebotTool } from "../mcp/server.js";
import { truncate } from "../shared/text.js";
import { type AutomationOperation, automationOperationSchema } from "./operations.js";
import type { ManagedSchedule, ScheduleBinding, Schedules } from "./schedules.js";

/** How much of a prompt the list shows: viewing one schedule shows it whole. */
const listedPrompt = 300;

const description = `Manage Wirebot scheduled runs. Use this whenever the user asks to schedule, repeat, monitor, remind, follow up later, list schedules, pause, resume, change, or delete a scheduled task. Use kind "heartbeat" to revisit this same session; use "cron" for a fresh session on every run. A run's last message is posted in this chat; a run with nothing to tell posts nothing. A cron run knows only its prompt and this chat's ids: put in the prompt the messenger's ids of any other chat or person it reads or writes, which it reaches through the messenger's own API.
For a single run, such as "in two hours", give run_at. It leaves the list once its own turn has ended; one that failed stays, paused, with the reason, and runs again when you give it a new run_at. What a task it handed over brings back is posted after, a failure too, and does not keep it on the list.
For repeated runs, give rrule: one RFC 5545 line, no DTSTART, with FREQ from MINUTELY to YEARLY and any of INTERVAL, COUNT, UNTIL, BYMINUTE, BYHOUR, BYDAY, BYMONTHDAY, BYMONTH, BYSETPOS, WKST. The rule counts from start_at. A schedule whose rule has ended is paused: to run it again, update it with status "active" and a start_at or rrule with runs to come.
The schedules are common to everyone who uses this Wirebot: view without an id lists those of every chat, with long prompts cut short (view one by its id for all of it), and any of them can be changed, paused or deleted by its id. A new schedule speaks in the current chat. Change or delete one of another chat only when the user means that one.`;

export function automationTool(schedules: Schedules): WirebotTool {
  return wirebotTool({
    name: "automation_update",
    description,
    inputSchema: z.strictObject({ operation: automationOperationSchema }),
    execute: async (input, session) => await manage(schedules, input.operation, session),
  });
}

async function manage(
  schedules: Schedules,
  operation: AutomationOperation,
  session: LiveSession,
): Promise<unknown> {
  const { owner: person, deliveryTarget } = session.invocation;
  if (person === undefined) throw new Error("Scheduled runs need a user to belong to.");
  await schedules.requireAllowed(person, deliveryTarget);
  switch (operation.mode) {
    case "view": {
      if (operation.id !== undefined) return schedules.find(operation.id);
      return { schedules: schedules.list().map((each) => listed(each, session)) };
    }
    case "create": {
      const { mode: _, kind, ...input } = operation;
      // A hidden task's session is no chat's: revisited from the person's chat, it would be two.
      if (kind === "heartbeat" && session.invocation.personChat !== undefined) {
        throw new Error(
          'A task that works out of sight cannot revisit its own session: use kind "cron".',
        );
      }
      const continued = kind === "heartbeat" ? { session: sessionKey(session.ref) } : {};
      return { created: schedules.create(input, { ...here(session), ...continued }) };
    }
    case "update": {
      const { mode: _, id, ...changes } = operation;
      return { updated: schedules.update(id, changes) };
    }
    case "delete":
      schedules.delete(operation.id);
      return { deleted: operation.id };
  }
}

/** A new schedule is the asking person's, and speaks in the chat they asked in. */
function here(session: LiveSession): ScheduleBinding {
  const { owner, deliveryTarget } = session.invocation;
  if (owner === undefined || deliveryTarget === undefined) {
    throw new Error("Wirebot cannot write to this chat, so it can have no schedules.");
  }
  const conversation = {
    provider: session.origin.connector,
    resource: "conversation",
    id: personChat(session),
  } as const;
  return { owner, conversation, deliveryTarget };
}

function listed(schedule: ManagedSchedule, session: LiveSession): unknown {
  return {
    ...schedule,
    prompt: truncate(schedule.prompt, listedPrompt),
    ...(schedule.chat.id === personChat(session) ? { current_chat: true } : {}),
  };
}

/** The chat a session works in for the person: its own, or the one its hidden task was handed over in. */
function personChat(session: LiveSession): string {
  return session.invocation.personChat ?? session.origin.conversationKey;
}
