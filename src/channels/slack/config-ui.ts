/**
 * Wirebot's settings as a Slack message, the counterpart of the Mini App's
 * settings screen. It is edited in place: an overview with a button per
 * setting, and a picker per setting whose buttons apply the change.
 */
import type { SettingsSnapshot } from "../../agents/settings.js";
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
import type { SlackApi, SlackBody } from "./api.js";
import { buttonRows, label, type SlackButton, section } from "./blocks.js";
import { escapeSlackEntities } from "./format.js";
import { cutToBytes, sectionByteLimit } from "./limits.js";

export type { SettingsAccess } from "../config-fields.js";

export const slackConfigActionPrefix = "wirebot_cfg";

export class SlackConfigUi {
  readonly #api: SlackApi;
  readonly #config: SettingsAccess;
  readonly #logger: Logger;

  public constructor(api: SlackApi, config: SettingsAccess, logger: Logger) {
    this.#api = api;
    this.#config = config;
    this.#logger = logger;
  }

  public async open(channel: string): Promise<void> {
    const snapshot = await this.#config.read();
    await this.#api.postMessage({ channel, threadTs: undefined }, overviewScreen(snapshot));
  }

  public async handleAction(value: string, channel: string, messageTs: string): Promise<void> {
    try {
      if (value === "menu") {
        await this.showOverview(channel, messageTs, undefined);
        return;
      }
      const pick = /^pick:([^:]+)$/u.exec(value);
      const pickField = findField(await this.#config.read(), pick?.[1]);
      if (pickField !== undefined) {
        await this.#api.updateMessage(channel, messageTs, pickerScreen(pickerModel(pickField)));
        return;
      }
      const set = /^set:([^:]+):(.*)$/u.exec(value);
      if (set?.[1] !== undefined && set[2] !== undefined) {
        const status = await applyConfigValue(this.#config, set[1], set[2]);
        await this.showOverview(channel, messageTs, status);
      }
    } catch (error) {
      this.#logger.warn("Slack config action failed", { error: errorMessage(error) });
      await this.showOverview(channel, messageTs, `⚠️ ${errorMessage(error)}`).catch(
        () => undefined,
      );
    }
  }

  private async showOverview(
    channel: string,
    messageTs: string,
    status: string | undefined,
  ): Promise<void> {
    const snapshot = await this.#config.read();
    await this.#api.updateMessage(channel, messageTs, overviewScreen(snapshot, status));
  }
}

function overviewScreen(snapshot: SettingsSnapshot, status?: string): SlackBody {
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
      value: `pick:${field.key}`,
    }),
  );
  return {
    text: "Wirebot settings",
    blocks: [section(cutToBytes(header, sectionByteLimit)), ...buttonRows(buttons)],
  };
}

function pickerScreen(model: ConfigPickerModel): SlackBody {
  const header = [
    `*${model.label}* — current: ${escapeSlackEntities(model.currentValue)}`,
    ...(model.note === undefined ? [] : [escapeSlackEntities(model.note)]),
  ].join("\n");
  const buttons = model.options.map(
    (option, index): SlackButton => ({
      type: "button",
      text: label(option.label),
      action_id: `${slackConfigActionPrefix}_set_${index}`,
      value: `set:${model.field}:${option.encodedValue}`,
    }),
  );
  const back: SlackButton = {
    type: "button",
    text: label("← Back"),
    action_id: `${slackConfigActionPrefix}_back`,
    value: "menu",
  };
  return {
    text: `Wirebot settings — ${model.label}`,
    blocks: [section(cutToBytes(header, sectionByteLimit)), ...buttonRows([...buttons, back])],
  };
}
