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
import { escapeSlackEntities } from "./format.js";
import type { SlackBlock, SlackButtonElement, SlackMessagingApi } from "./reply.js";

export type { SettingsAccess } from "../config-fields.js";

export const slackConfigActionPrefix = "wirebot_cfg";

/**
 * Wirebot's settings rendered as Slack blocks — the Slack counterpart of the
 * Mini App's settings screen. One message is edited in place: an overview
 * with a button per setting, and a picker per setting whose buttons apply
 * the change.
 */
export class SlackConfigUi {
  readonly #api: SlackMessagingApi;
  readonly #config: SettingsAccess;
  readonly #logger: Logger;

  public constructor(api: SlackMessagingApi, config: SettingsAccess, logger: Logger) {
    this.#api = api;
    this.#config = config;
    this.#logger = logger;
  }

  public async open(channel: string): Promise<void> {
    const snapshot = await this.#config.read();
    const { text, blocks } = overviewScreen(snapshot);
    await this.#api.postMessage({ channel, text, blocks });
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
        const { text, blocks } = pickerScreen(pickerModel(pickField));
        await this.#api.updateMessage({ channel, ts: messageTs, text, blocks });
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
    const { text, blocks } = overviewScreen(snapshot, status);
    await this.#api.updateMessage({ channel, ts: messageTs, text, blocks });
  }
}

function overviewScreen(
  snapshot: SettingsSnapshot,
  status?: string,
): { text: string; blocks: readonly SlackBlock[] } {
  const model = overviewModel(snapshot, status);
  const header = [
    `*${model.title}*`,
    ...(model.status === undefined ? [] : [escapeSlackEntities(model.status)]),
    ...model.fields.map((field) => `*${field.label}*: ${escapeSlackEntities(field.value)}`),
    ...model.warnings.map((warning) => escapeSlackEntities(warning)),
    `_${model.footer}_`,
  ].join("\n");
  const buttons = model.fields.map(
    (field, index): SlackButtonElement => ({
      type: "button",
      text: { type: "plain_text", text: field.label },
      action_id: `${slackConfigActionPrefix}_pick_${index}`,
      value: `pick:${field.key}`,
    }),
  );
  return {
    text: "Wirebot settings",
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: header.slice(0, 3_000) } },
      ...chunkButtons(buttons),
    ],
  };
}

function pickerScreen(model: ConfigPickerModel): { text: string; blocks: readonly SlackBlock[] } {
  const header = [
    `*${model.label}* — current: ${escapeSlackEntities(model.currentValue)}`,
    ...(model.note === undefined ? [] : [escapeSlackEntities(model.note)]),
  ].join("\n");
  const buttons = model.options.map(
    (option, index): SlackButtonElement => ({
      type: "button",
      text: { type: "plain_text", text: option.label.slice(0, 75) },
      action_id: `${slackConfigActionPrefix}_set_${index}`,
      value: `set:${model.field}:${option.encodedValue}`,
    }),
  );
  const back: SlackButtonElement = {
    type: "button",
    text: { type: "plain_text", text: "← Back" },
    action_id: `${slackConfigActionPrefix}_back`,
    value: "menu",
  };
  return {
    text: `Wirebot settings — ${model.label}`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: header.slice(0, 3_000) } },
      ...chunkButtons([...buttons, back]),
    ],
  };
}

/** Rows of buttons: Slack takes at most 25 in an `actions` block, and five show in a row. */
export function chunkButtons(buttons: readonly SlackButtonElement[]): SlackBlock[] {
  const blocks: SlackBlock[] = [];
  for (let index = 0; index < buttons.length; index += 5) {
    blocks.push({ type: "actions", elements: buttons.slice(index, index + 5) });
  }
  return blocks;
}
