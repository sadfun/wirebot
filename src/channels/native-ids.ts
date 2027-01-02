/**
 * The ids of a message to the bot, or of a chat, in its messenger's own field
 * names, given to the agent, so that it reaches the chat through that API.
 */
import type { MessageContext } from "../core/channel.js";
import { capitalize } from "../shared/text.js";

/** An id by the API's name for it; one with no value, such as a DM's guild, is left out. */
export type NamedId = readonly [name: string, value: string | number | null | undefined];

/** `<messenger>.ids`: "Slack ids of this message: team=T1, channel=C1, ts=1.2, user=U1." */
export function nativeIds(
  messenger: "telegram" | "slack" | "discord",
  ids: readonly NamedId[],
  after = "",
): MessageContext {
  return {
    [`${messenger}.ids`]: `${capitalize(messenger)} ids of this message: ${idList(ids)}${after}.`,
  };
}

/** No connector writes to a chat whose key is not one of its own. */
export function notItsOwn(chat: string): never {
  throw new Error(`${chat} is no chat of this messenger's`);
}

/** The ids as an agent reads them: "channel=C1, thread_ts=1.2". */
export function idList(ids: readonly NamedId[]): string {
  return ids
    .flatMap(([name, value]) => (value === undefined || value === null ? [] : [`${name}=${value}`]))
    .join(", ");
}
