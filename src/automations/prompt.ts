/**
 * What a scheduled run tells the agent. Nobody reads its reply: what it has
 * to tell anyone, it sends with `send_message`, to its own chat or wherever
 * its instructions say.
 */
import type { AutomationDefinition, AutomationRun } from "./types.js";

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
<chat>${automation.conversation.id}</chat>
<instructions>
${automation.prompt}
</instructions>

Read the memory file before doing the work, and update it with concise durable context before finishing. This is an unattended run: nobody reads your reply, and you cannot ask anyone a question or wait for approval. To tell anyone anything, send it with the wirebot MCP server's send_message tool: to the chat this schedule belongs to (its id is in <chat>), unless the instructions name other chats or people, which the chats tool lists. Send what the instructions ask for; when they ask to hear only of something and it did not happen, send nothing.
</${envelope}>`;
}
