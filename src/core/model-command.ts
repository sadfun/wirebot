/**
 * `/model`: the chat's agent and model. A model of the chat's agent changes
 * its session's model; another agent's moves the chat to a new session
 * there, which can read what was said here before.
 */
import { selectValues } from "../acp/options.js";
import type { Agents } from "../agents/registry.js";
import type { Conversations } from "../conversation/service.js";
import type { InboundMessage } from "./channel.js";
import { commandText } from "./commands.js";

interface Model {
  readonly agent: string;
  readonly agentName: string;
  readonly value: string;
  readonly name: string;
  readonly current: boolean;
}

interface Choice {
  readonly agent: string;
  readonly model: Model | undefined;
}

export async function modelCommand(
  conversations: Conversations,
  agents: Agents,
  message: InboundMessage,
  args: string,
): Promise<void> {
  const key = message.address.key;
  const chatAgent = conversations.agentOf(key);
  const models = await catalog(conversations, agents, key, chatAgent);
  const choice =
    args.trim().length === 0 ? await ask(message, models) : resolve(agents, models, args);
  if (choice === undefined) {
    if (args.trim().length > 0) {
      await message.responder.sendText(
        `I don't know the model “${args.trim()}”. Send ${commandText(message.address.channel, "model")} to choose from a list.`,
      );
    }
    return;
  }
  if (choice.model === undefined && choice.agent === chatAgent) {
    const picked = await ask(
      message,
      models.filter((model) => model.agent === chatAgent),
    );
    if (picked !== undefined) await apply(conversations, message, picked);
    return;
  }
  await apply(conversations, message, choice);
}

async function apply(
  conversations: Conversations,
  message: InboundMessage,
  choice: Choice,
): Promise<void> {
  const outcome = await conversations.chooseModel(
    { conversationKey: message.address.key, connector: message.address.channel },
    choice.agent,
    choice.model?.value,
  );
  const model = choice.model;
  if (outcome.kind === "changed") {
    await message.responder.sendText(`Using ${model?.name ?? "the default model"} in this chat.`);
    return;
  }
  await message.responder.sendText(
    `Switched this chat to ${outcome.agentName}${model === undefined ? "" : ` (${model.name})`}. It starts a fresh session but can read what was said here before. Send ${commandText(message.address.channel, "back")} to return.`,
  );
}

async function catalog(
  conversations: Conversations,
  agents: Agents,
  conversationKey: string,
  chatAgent: string,
): Promise<readonly Model[]> {
  const choices = await Promise.all(
    agents
      .list()
      .map(
        async (agent) =>
          await conversations.modelChoice(conversationKey, agent.id).catch(() => undefined),
      ),
  );
  return choices.flatMap((choice) => {
    const option = choice?.option;
    if (choice === undefined || option === undefined) return [];
    return selectValues(option).map((value) => ({
      agent: choice.agent,
      agentName: choice.agentName,
      value: value.value,
      name: value.name,
      current: choice.agent === chatAgent && value.value === option.currentValue,
    }));
  });
}

async function ask(message: InboundMessage, models: readonly Model[]): Promise<Choice | undefined> {
  if (models.length === 0) {
    await message.responder.sendText("No agent offers a model to choose right now.");
    return undefined;
  }
  const picked = await message.responder.askChoice(
    "Which model should this chat use?",
    models.map((model, index) => ({
      id: String(index),
      label: `${model.current ? "✓ " : ""}${model.agentName} · ${model.name}`,
    })),
  );
  const model = models[Number(picked)];
  return model === undefined ? undefined : { agent: model.agent, model };
}

/** `claude`, `claude opus`, `opus` or a model's id, matched without case. */
function resolve(agents: Agents, models: readonly Model[], args: string): Choice | undefined {
  const [first = "", ...rest] = args.trim().toLowerCase().split(/\s+/u);
  const agent = agents.lookup(first);
  const wanted = agent === undefined ? [first, ...rest].join(" ") : rest.join(" ");
  if (agent !== undefined && wanted.length === 0) return { agent: agent.id, model: undefined };
  const matches = models.filter(
    (model) =>
      (agent === undefined || model.agent === agent.id) &&
      (model.value.toLowerCase() === wanted || model.name.toLowerCase() === wanted),
  );
  const [model] = matches;
  return matches.length === 1 && model !== undefined ? { agent: model.agent, model } : undefined;
}
