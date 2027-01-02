/** `/config` where there is no web app to open: which setting to change, and then to what. */
import type { AgentSettings, SettingField } from "../agents/settings.js";
import { askChoice, type InboundMessage } from "./channel.js";
import { commandText } from "./command-text.js";

/** More would push the settings themselves off the screen. */
const mostProblems = 3;
/** The option beside a setting's values, which go by their index. */
const backId = "back";

export async function settingsCommand(
  settings: AgentSettings,
  { address, responder }: InboundMessage,
): Promise<void> {
  const command = commandText(address, "config");
  for (;;) {
    const field = await askField(settings, responder, command);
    if (field === undefined) return;
    const picked = await askChoice(responder, {
      prompt: [`**${nameOf(field)}** — current: ${field.value}`, field.description ?? ""]
        .filter(Boolean)
        .join("\n\n"),
      options: [
        ...field.choices.map(({ value, label }, index) => ({
          id: String(index),
          label: `${value === field.selected ? "✓ " : ""}${label}`,
        })),
        { id: backId, label: "← Back" },
      ],
      command,
    });
    if (picked === backId) continue;
    const choice = field.choices[Number(picked)];
    if (choice === undefined) return;
    await settings.set(field.key, choice.value);
    await responder.sendText(
      `✅ Saved. New chats start with it. Send ${command} to change another setting.`,
    );
    return;
  }
}

/** The setting the person picks; undefined when they leave all as they are. */
async function askField(
  settings: AgentSettings,
  responder: InboundMessage["responder"],
  command: string,
): Promise<SettingField | undefined> {
  const { fields, problems } = await settings.read();
  const picked = await responder.ask({
    prompt: [
      "**Wirebot settings**",
      ...problems.slice(0, mostProblems).map((problem) => `⚠️ ${problem}`),
      "Everyone using this Wirebot shares these settings. A chat's /model changes only that chat.",
    ].join("\n\n"),
    options: fields.map((field, index) => ({
      id: String(index),
      label: nameOf(field),
      description: field.value,
    })),
    skippable: true,
    command,
  });
  return fields[Number(picked?.[0])];
}

/** A setting's name on its own in a chat, where no heading says whose it is. */
function nameOf({ agent, label }: SettingField): string {
  return agent === undefined ? label : `${agent.name}: ${label}`;
}
