/**
 * Wirebot's settings as a Slack message, the counterpart of the web app's
 * settings screen: an overview with a button per setting, and a picker per
 * setting whose buttons apply the change. The owner alone sees it, and its
 * buttons work once: an agent, which writes in the chat as the bot, can
 * neither read nor change it, and no menu of its own making works.
 */
import type { SettingsSnapshot } from "../../agents/settings.js";
import { trimInsertionOrdered } from "../../shared/collections.js";
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import {
  applyConfigValue,
  type ConfigPickerModel,
  findField,
  overviewModel,
  pickerModel,
  type SettingsAccess,
} from "../config-fields.js";
import { answeredAtUrl, type SlackApi, type SlackBody, type SlackPlace } from "./api.js";
import { buttonRows, label, type SlackButton, section } from "./blocks.js";
import { escapeSlackEntities } from "./format.js";
import type { SlackPress } from "./interaction.js";
import { cutToBytes, sectionByteLimit } from "./limits.js";

export type { SettingsAccess } from "../config-fields.js";

export const slackConfigActionPrefix = "wirebot_cfg";

/** How many screens may wait for a press, the latest shown. */
const openScreens = 20;

export class SlackConfigUi {
  readonly #api: SlackApi;
  readonly #config: SettingsAccess;
  readonly #logger: Logger;
  /** The key each screen's buttons carry, until one of them is pressed. */
  readonly #keys = new Set<string>();

  public constructor(api: SlackApi, config: SettingsAccess, logger: Logger) {
    this.#api = api;
    this.#config = config;
    this.#logger = logger;
  }

  public async open(place: SlackPlace, userId: string): Promise<void> {
    const snapshot = await this.#config.read();
    await this.#api.postEphemeral(place, userId, overviewScreen(snapshot, this.newKey()));
  }

  /** Take a press; false when its menu is none that waits for one: this Wirebot did not show it, or it was pressed. */
  public async press({ value, place, userId, responseUrl }: SlackPress): Promise<boolean> {
    const [, key = "", action = ""] = /^([^:]+):(.*)$/u.exec(value) ?? [];
    if (!this.#keys.delete(key)) return false;
    const screen = await this.screenAfter(action).catch((error: unknown): SlackBody => {
      this.#logger.warn("Slack config action failed", { error: errorMessage(error) });
      const text = escapeSlackEntities(`⚠️ ${errorMessage(error)}`);
      return { text, blocks: [section(text)] };
    });
    if (await answeredAtUrl(responseUrl, screen, true)) return true;
    await this.#api.postEphemeral(place, userId, screen);
    return true;
  }

  private async screenAfter(action: string): Promise<SlackBody> {
    const snapshot = await this.#config.read();
    const picked = findField(snapshot, /^pick:([^:]+)$/u.exec(action)?.[1]);
    if (picked !== undefined) return pickerScreen(pickerModel(picked), this.newKey());
    const [, field, value] = /^set:([^:]+):(.*)$/u.exec(action) ?? [];
    if (field === undefined || value === undefined) return overviewScreen(snapshot, this.newKey());
    const status = await applyConfigValue(this.#config, field, value);
    return overviewScreen(await this.#config.read(), this.newKey(), status);
  }

  private newKey(): string {
    const key = crypto.randomUUID();
    this.#keys.add(key);
    trimInsertionOrdered(this.#keys, openScreens);
    return key;
  }
}

function overviewScreen(snapshot: SettingsSnapshot, key: string, status?: string): SlackBody {
  const model = overviewModel(snapshot, status);
  const header = [
    `*${model.title}*`,
    ...(model.status === undefined ? [] : [escapeSlackEntities(model.status)]),
    ...model.fields.map((field) => `*${field.label}*: ${escapeSlackEntities(field.value)}`),
    ...model.warnings.map((warning) => escapeSlackEntities(warning)),
    `_${model.footer}_`,
  ].join("\n");
  const buttons = model.fields.map(
    (field, index): SlackButton => ({
      type: "button",
      text: label(field.label),
      action_id: `${slackConfigActionPrefix}_pick_${index}`,
      value: `${key}:pick:${field.key}`,
    }),
  );
  return {
    text: "Wirebot settings",
    blocks: [section(cutToBytes(header, sectionByteLimit)), ...buttonRows(buttons)],
  };
}

function pickerScreen(model: ConfigPickerModel, key: string): SlackBody {
  const header = [
    `*${model.label}* — current: ${escapeSlackEntities(model.currentValue)}`,
    ...(model.note === undefined ? [] : [escapeSlackEntities(model.note)]),
  ].join("\n");
  const buttons = model.options.map(
    (option, index): SlackButton => ({
      type: "button",
      text: label(option.label),
      action_id: `${slackConfigActionPrefix}_set_${index}`,
      value: `${key}:set:${model.field}:${option.encodedValue}`,
    }),
  );
  const back: SlackButton = {
    type: "button",
    text: label("← Back"),
    action_id: `${slackConfigActionPrefix}_back`,
    value: `${key}:menu`,
  };
  return {
    text: `Wirebot settings — ${model.label}`,
    blocks: [section(cutToBytes(header, sectionByteLimit)), ...buttonRows([...buttons, back])],
  };
}
