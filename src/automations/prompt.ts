/**
 * What a scheduled run tells the agent, and how its answer is read: the run
 * ends its reply with a small JSON object saying whether the user should hear
 * about it, which any agent can write.
 */
import { z } from "zod";
import { truncate } from "../shared/text.js";
import type { AutomationDefinition, AutomationRun } from "./types.js";

export const maximumResultLength = 20_000;

const resultSchema = z.object({
  notify: z.boolean(),
  title: z.string().trim().max(500).default(""),
  message: z.string().trim().max(maximumResultLength),
});

export type ScheduledResult = z.infer<typeof resultSchema>;

const resultContract =
  'End your reply with one JSON object and nothing after it: {"notify": true or false, "title": "a short title", "message": "what the user should know"}. Set notify to false when a heartbeat found nothing worth interrupting the user about, and never say that a suppressed result was shown to the user.';

export function scheduledPrompt(
  automation: AutomationDefinition,
  run: AutomationRun,
  memoryPath: string,
  now: Date,
): string {
  const envelope = automation.threadId === null ? "scheduled_run" : "heartbeat";
  // The envelope is structure for the model, not something Wirebot parses.
  return `<${envelope}>
<automation_id>${automation.id}</automation_id>
<run_id>${run.id}</run_id>
<name>${automation.name}</name>
<scheduled_for>${run.scheduledFor}</scheduled_for>
<current_time_iso>${now.toISOString()}</current_time_iso>
<memory_path>${memoryPath}</memory_path>
<instructions>
${automation.prompt}
</instructions>

Read the memory file before doing the work, and update it with concise durable context before finishing. This is an unattended run: do not ask the user questions or wait for approval. ${resultContract}
</${envelope}>`;
}

/**
 * The run's result: the last JSON object in its reply. A reply without one
 * is shown whole, since only an explicit `notify: false` may hide a result.
 */
export function parseScheduledResult(text: string): ScheduledResult {
  const trimmed = text.trim();
  let start = trimmed.lastIndexOf("{");
  while (start >= 0) {
    const candidate = trimmed.slice(start).replace(/\s*```\s*$/u, "");
    const parsed = resultSchema.safeParse(parseJson(candidate));
    if (parsed.success) return parsed.data;
    start = start === 0 ? -1 : trimmed.lastIndexOf("{", start - 1);
  }
  return {
    notify: true,
    title: "",
    message: truncate(trimmed || "Scheduled run completed without a result.", maximumResultLength),
  };
}

export function notificationText(title: string, message: string): string {
  return `⏱ ${title}\n\n${message}\n\nReply to this message to discuss it in your current session.`;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
