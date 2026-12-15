/** The tools a session hands tasks to other agents with: which agents there are, handing over, following and stopping. */
import { z } from "zod";
import { type WirebotTool, wirebotTool } from "../mcp/server.js";
import type { Delegations } from "./delegation.js";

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
      description: `Hand a task to an agent: ${agents.map((agent) => `${agent.id} (${agent.name})`).join(", ")}. It runs as a session of its own with every tool that agent has (files, commands, its MCP servers), in the person's settings for that agent. Use it for another agent, or for yours on another model or effort; for work your own model can do as it is, use your own subagents instead. The task sees only \`task\`, not this conversation, so say everything it needs. This returns at once with the task's id. When the task ends, its last message comes back to you as a message in this chat, so go on or end your turn meanwhile. Where the messenger has room, the task runs in a chat of its own beside this one (a Telegram topic, a Slack or Discord thread), where the person follows it, answers its questions and can go on with it; otherwise it runs in this chat.`,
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
          .describe("A few words naming the task, for its chat's title."),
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
      }),
      execute: async (input, session) =>
        await delegations.start(session, {
          agent: input.agent,
          task: input.task,
          title: input.title,
          model: input.model,
          options: input.options,
          readOnly: input.read_only,
        }),
    }),
    wirebotTool({
      name: "task_status",
      description:
        "A task handed over in this chat: whether it is working, done, stopped or failed, where it runs, and its last message once it has ended. Its end comes to you by itself; read this only when you need it sooner.",
      inputSchema: z.strictObject({ task_id: taskId }),
      execute: async (input, session) => delegations.status(session, input.task_id),
    }),
    wirebotTool({
      name: "task_cancel",
      description:
        "Stop a task handed over in this chat. Its chat stays, for the person to go on in.",
      inputSchema: z.strictObject({ task_id: taskId }),
      execute: async (input, session) => await delegations.cancel(session, input.task_id),
    }),
  ];
}
