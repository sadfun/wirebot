/** The tools a session hands tasks to other agents with: which agents there are, handing over, writing to a task, following and stopping it. */
import { z } from "zod";
import type { Agents } from "../agents/registry.js";
import { type WirebotTool, wirebotTool } from "../mcp/server.js";
import type { Delegations } from "./delegation.js";
import { recordFormat } from "./transcript.js";

const taskId = z.string().trim().min(1).max(64).describe("A task's id from delegate_task.");

export function delegationTools(delegations: Delegations, agents: Agents): readonly WirebotTool[] {
  const agentIds = agents.list().map((agent) => agent.id) as [string, ...string[]];
  return [
    wirebotTool({
      name: "agents",
      description:
        "The agents delegate_task can hand a task to, whether each is signed in, and what a task can set for each: its modes (how much it may do on its own: only those that allow no more than yours) and its other options (model, effort…), with the values a task starts with unless it sets others.",
      inputSchema: z.strictObject({}),
      execute: async (_input, session) => ({ agents: await delegations.catalog(session) }),
    }),
    wirebotTool({
      name: "delegate_task",
      description: `Hand a task to an agent: ${agents
        .list()
        .map((agent) => `${agent.id} (${agent.name})`)
        .join(
          ", ",
        )}. It runs as a session of its own, out of the person's sight, with every tool that agent has (files, commands, its MCP servers). Use it for another agent, or for yours on another model or effort; for work your own model can do as it is, use your own subagents instead. The task sees only \`task\`, not this conversation, so say everything it needs. This returns at once. When the task ends, its last message comes to you as a message in this chat: do not wait for it or poll it, go on with other work, and end your turn when none is left. Then tell the person what matters of it: they see nothing of the task but its questions. To write to a task again, while it works or after, give its \`task_id\`: it goes on in the same session, with all it knows.`,
      inputSchema: z
        .strictObject({
          agent: z.enum(agentIds).optional().describe("Needed for a new task."),
          task: z
            .string()
            .trim()
            .min(1)
            .max(120_000)
            .describe(
              "Everything the task needs: it does not see your context. With task_id, your next message to it.",
            ),
          task_id: taskId
            .optional()
            .describe("Write to this task instead of starting one; leave out everything but task."),
          title: z.string().trim().min(1).optional().describe("A few words naming the task."),
          model: z
            .string()
            .trim()
            .min(1)
            .max(200)
            .optional()
            .describe("A model the agents tool lists; the person's for that agent when omitted."),
          mode: z
            .string()
            .trim()
            .min(1)
            .max(100)
            .optional()
            .describe(
              "A mode the agents tool lists for the agent; the person's for that agent when omitted, or the next that allows no more than yours.",
            ),
          read_only: z
            .boolean()
            .optional()
            .describe(
              "true when the task has nothing to change, as for a review, a question or a second opinion: it reads and runs what it likes, but the system lets it change no file, not even with sudo, except temporary ones. Any agent takes such a task, in any of its modes. What you hand over is always so when you are read-only yourself. Works in Wirebot's Docker image; elsewhere choose a mode.",
            ),
          options: z
            .record(z.string().trim().min(1).max(100), z.union([z.string().max(200), z.boolean()]))
            .optional()
            .describe(
              "Other options by id or category, such as thought_level, with values the agents tool lists.",
            ),
          start_in_chat: z
            .string()
            .trim()
            .min(1)
            .max(200)
            .optional()
            .describe(
              "Only when the person says outright that they want to watch the task work, or to talk to its agent themselves. Usually they do not: asking what another agent thinks, or for its review or help, is not that, so leave this out. A chat on this messenger, by the id its API gives it (Telegram's chat_id, a Slack or Discord channel id), this one's or another's: the task then runs in a new topic (Telegram) or thread (Slack, Discord) opened there, where the person sees it and can go on with it.",
            ),
        })
        .refine((input) => (input.agent === undefined) !== (input.task_id === undefined), {
          message: "Name the agent of a new task, or the task_id of one to write to, not both.",
        }),
      execute: async (input, session) => {
        if (input.task_id !== undefined) {
          return await delegations.followUp(session, input.task_id, input.task);
        }
        return await delegations.begin(session, {
          agent: input.agent ?? "",
          task: input.task,
          title: input.title,
          model: input.model,
          mode: input.mode,
          readOnly: input.read_only,
          options: input.options,
          startInChat: input.start_in_chat,
        });
      },
    }),
    wirebotTool({
      name: "task_status",
      description: `Without task_id, the tasks handed over in this chat: all that work, and the latest that have ended. With one, that task: whether it is working, done, stopped or failed, when that work began, its latest steps while it works, each with when it began, and its whole last message once it has ended. Its end comes to you by itself: read this when the person asks how far it is, or to see what a stopped task had said. All that was said in the task up to this call, with the work of each turn that has ended, is in the file its \`record\` names: ${recordFormat}.`,
      inputSchema: z.strictObject({ task_id: taskId.optional() }),
      execute: async (input, session) =>
        input.task_id === undefined
          ? delegations.list(session)
          : delegations.status(session, input.task_id),
    }),
    wirebotTool({
      name: "task_cancel",
      description:
        "Stop a task handed over in this chat, and what it handed on. It can be written to again afterwards.",
      inputSchema: z.strictObject({ task_id: taskId }),
      execute: async (input, session) => await delegations.cancel(session, input.task_id),
    }),
  ];
}
