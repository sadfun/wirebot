/** `automation_update`: the tool every chat session gets to manage the chat's scheduled runs. */
import { z } from "zod";
import { sessionKey } from "../conversation/session.js";
import { type WirebotTool, wirebotTool } from "../mcp/server.js";
import type { ScheduledRunsEngine } from "./engine.js";
import { automationOperationSchema } from "./operations.js";

const description = `Manage Wirebot scheduled runs. Use this whenever the user asks to schedule, repeat, monitor, remind, follow up later, list schedules, pause, resume, change, or delete a scheduled task. Use kind "heartbeat" to revisit this same session; use "cron" for a fresh session on every run. Nobody reads a run's reply: it tells people what it has to with send_message, in this chat or in the chats its prompt names (put their ids from chats in the prompt). Wirebot accepts a bounded RFC 5545 RRULE subset: MINUTELY with INTERVAL; HOURLY with optional BYMINUTE; DAILY or WEEKLY with optional BYMINUTE, BYHOUR, and BYDAY; plus UNTIL, and WKST for WEEKLY. Use one line, no DTSTART, and keep BY lists small. The rule counts from start_at, the next minute when omitted: "in two hours" is a start_at two hours from now. For a single run, give start_at on a whole minute and end the rule there: FREQ=DAILY;UNTIL=<the same instant>. A schedule that has run its last time is paused: to run it again, update it with status "active", a new start_at, and an rrule whose UNTIL is not past. New schedules and unfiltered lists bind to the current conversation; an existing schedule explicitly identified by id can be viewed, updated, or deleted from any conversation owned by the same user. Do not invent owners or session ids.`;

export function automationTool(engine: ScheduledRunsEngine): WirebotTool {
  return wirebotTool({
    name: "automation_update",
    description,
    inputSchema: z.strictObject({ operation: automationOperationSchema }),
    chatOnly: true,
    execute: async (input, session) => {
      const { owner, deliveryTarget } = session.invocation;
      if (owner === undefined) throw new Error("Scheduled runs need a user to belong to.");
      return await engine.manage(input.operation, {
        owner,
        conversation: {
          provider: session.origin.connector,
          resource: "conversation",
          id: session.origin.conversationKey,
        },
        deliveryTarget,
        session: sessionKey(session.ref),
      });
    },
  });
}
