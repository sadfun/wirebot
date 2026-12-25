/** The tools a session hands tasks to other agents with: which agents there are, handing over, following and stopping. */
import { z } from "zod";
import { type WirebotTool, wirebotTool } from "../mcp/server.js";
import type { Delegations } from "./delegation.js";
import { chatId } from "./messaging.js";

const taskId = z.string().trim().min(1).max(64).describe("A task's id from delegate_task.");

export function delegationTools(
  delegations: Delegations,
  agents: readonly { readonly id: string; readonly name: string }[],
): readonly WirebotTool[] {
  const agentIds = agents.map((agent) => agent.id) as [string, ...string[]];
  return [
    wirebotTool({
      name: "agents",
      description:
        "The agents delegate_task can hand a task to, whether each is signed in, whether each can take a read_only task here, and the options a task can set for each (model, effort…): each option's values, and the value a task starts with unless it sets one.",
      inputSchema: z.strictObject({}),
      execute: async () => ({ agents: await delegations.catalog() }),
    }),
    wirebotTool({
      name: "delegate_task",
      description: `Hand a task to an agent: ${agents.map((agent) => `${agent.id} (${agent.name})`).join(", ")}. It runs as a session of its own, out of the person's sight, with every tool that agent has (files, commands, its MCP servers), in the person's settings for that agent. Use it for another agent, or for yours on another model or effort; for work your own model can do as it is, use your own subagents instead. The task sees only \`task\`, not this conversation, so say everything it needs. This returns at once with the task's id. When the task ends, its last message comes back to you as a message in this chat, so go on or end your turn meanwhile, and tell the person then what matters of it: they see nothing of the task but its permission requests.`,
      inputSchema: z.strictObject({
        agent: z.enum(agentIds),
        task: z
          .string()
          .trim()
          .min(1)
          .max(50_000)
          .describe("Everything the task needs: it does not see your context."),
        title: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe("A few words naming the task."),
        model: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("A model the agents tool lists; the person's for that agent when omitted."),
        options: z
          .record(z.string().trim().min(1).max(100), z.union([z.string().max(200), z.boolean()]))
          .optional()
          .describe(
            "Other options by id or category, such as thought_level, with values the agents tool lists.",
          ),
        read_only: z
          .boolean()
          .optional()
          .describe(
            "Keep it from changing anything, as for a review or a question, where the agent can (the agents tool says).",
          ),
        start_in_chat: chatId
          .optional()
          .describe(
            "Only when the person says outright that they want to watch the task work, or to talk to its agent themselves. Usually they do not: asking what another agent thinks, or for its review or help, is not that, so leave this out. A chat's id from chats, this one's or another's: the task then runs in a new topic (Telegram) or thread (Slack, Discord) opened there, where the person sees it and can go on with it.",
          ),
      }),
      execute: async (input, session) =>
        await delegations.start(session, {
          agent: input.agent,
          task: input.task,
          title: input.title,
          model: input.model,
          options: input.options,
          readOnly: input.read_only,
          startInChat: input.start_in_chat,
        }),
    }),
    wirebotTool({
      name: "task_status",
      description:
        "A task handed over in this chat: whether it is working, done, stopped or failed, the chat opened for it if any, and its last message once it has ended. Its end comes to you by itself; read this only when you need it sooner.",
      inputSchema: z.strictObject({ task_id: taskId }),
      execute: async (input, session) => delegations.status(session, input.task_id),
    }),
    wirebotTool({
      name: "task_cancel",
      description:
        "Stop a task handed over in this chat. A chat opened for it stays, for the person to go on in.",
      inputSchema: z.strictObject({ task_id: taskId }),
      execute: async (input, session) => await delegations.cancel(session, input.task_id),
    }),
  ];
}
