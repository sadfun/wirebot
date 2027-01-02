/**
 * `/model`: the chat's agent and model. A model of the chat's agent changes
 * its session's model; another agent's takes the chat there, where it goes on
 * knowing all that was said.
 */
import { selectValues } from "../acp/options.js";
import type { Agents } from "../agents/registry.js";
import type { Conversations } from "../conversation/service.js";
import { askChoice, type InboundMessage, type Suggestion } from "./channel.js";
import { commandText } from "./command-text.js";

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
        `I don't know the model “${args.trim()}”. Send ${commandText(message.address, "model")} to choose from a list.`,
      );
    }
    return;
  }
  // The chat's own provider by its name: which model of it is the question.
  const own = models.filter((model) => model.agent === chatAgent);
  const isOpen = choice.model === undefined && choice.agent === chatAgent;
  const picked = isOpen ? await ask(message, own) : choice;
  if (picked !== undefined) await apply(conversations, message, picked);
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
    `Switched this chat to ${outcome.agentName}${model === undefined ? "" : ` (${model.name})`}.`,
  );
}

/** The models a typed `/model` may mean, the chat's own provider's first. */
export async function modelSuggestions(
  conversations: Conversations,
  agents: Agents,
  conversationKey: string,
  typed: string,
): Promise<readonly Suggestion[]> {
  const chatAgent = conversations.agentOf(conversationKey);
  const models = await catalog(conversations, agents, conversationKey, chatAgent);
  const words = typed.toLowerCase().split(/\s+/u).filter(Boolean);
  return models
    .map((model) => ({
      own: model.agent === chatAgent,
      label: labelOf(model),
      value: `${model.agent} ${model.value}`,
    }))
    .filter(({ label, value }) => {
      const text = `${label} ${value}`.toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .toSorted((left, right) => Number(right.own) - Number(left.own))
    .map(({ label, value }) => ({ label, value }));
}

function labelOf(model: Model): string {
  return `${model.current ? "✓ " : ""}${model.agentName} · ${model.name}`;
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
      current: choice.agent === chatAgent && value.value === choice.value,
    }));
  });
}

async function ask(message: InboundMessage, models: readonly Model[]): Promise<Choice | undefined> {
  if (models.length === 0) {
    await message.responder.sendText("No provider offers a model to choose right now.");
    return undefined;
  }
  const picked = await askChoice(message.responder, {
    prompt: "Which model should this chat use?",
    options: models.map((model, index) => ({ id: String(index), label: labelOf(model) })),
    command: commandText(message.address, "model"),
  });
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
