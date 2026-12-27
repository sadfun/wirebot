/**
 * The ids of a message to the bot in its messenger's own field names, given
 * to the agent beside it, so that it reaches the chat through that API.
 */
import type { MessageContext } from "../core/channel.js";
import { capitalize } from "../shared/text.js";

/** An id by the API's name for it; one with no value, such as a DM's guild, is left out. */
type NamedId = readonly [name: string, value: string | number | null | undefined];

/** `<messenger>.ids`: "Slack ids of this message: team=T1, channel=C1, ts=1.2, user=U1." */
export function nativeIds(
  messenger: "telegram" | "slack" | "discord",
  ids: readonly NamedId[],
  after = "",
): MessageContext {
  const named = ids.flatMap(([name, value]) =>
    value === undefined || value === null ? [] : [`${name}=${value}`],
  );
  return {
    [`${messenger}.ids`]: `${capitalize(messenger)} ids of this message: ${named.join(", ")}${after}.`,
  };
}
