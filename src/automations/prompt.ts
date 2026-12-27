/**
 * What a scheduled run tells the agent. Its last message is posted in the
 * schedule's chat, unless it is the word for having nothing to say.
 */
import type { AutomationDefinition, AutomationRun } from "./types.js";

/** A run's whole last message when the person need hear nothing of it: then nothing is posted. */
export const nothingToSay = "NO_REPLY";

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

Read the memory file before doing the work, and update it with concise durable context before finishing. This is an unattended run: you cannot ask anyone a question or wait for approval. Wirebot posts your last message in the schedule's chat as it is (do not send it there yourself), with the files it names in \`<attach path="…"/>\` lines: an image you make goes too only when you save it in the workspace and attach it. When the run has nothing the person needs to hear, as when they asked to hear only of something that did not happen, make your last message exactly ${nothingToSay}, and nothing is posted.
</${envelope}>`;
}
