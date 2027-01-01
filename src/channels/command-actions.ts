/**
 * Shared `tx:<name>:<args>` codec for command action buttons. The payload
 * rides in each channel's opaque button value (Telegram callback data, Slack
 * button value, Discord custom_id); channel-specific size limits stay at the
 * call sites.
 */

/**
 * The commands a button may run. An agent can post a button with any payload
 * as the bot, for the owner to press: it gets nothing else done in their name.
 */
const buttonCommands: ReadonlySet<string> = new Set(["stop", "continue"]);

export function encodeCommandAction(name: string, args: string): string {
  // What the decoder would not take back, such as control characters, is refused here.
  if (!buttonCommands.has(name) || [...args].some((character) => character.charCodeAt(0) < 32)) {
    throw new Error("Provider command action is not safe for a button payload");
  }
  return `tx:${name}:${args}`;
}

/** The command a button runs; undefined for a payload that is none of Wirebot's. */
export function decodeCommandAction(
  value: string,
): Readonly<{ name: string; args: string }> | undefined {
  const [, name, args] = /^tx:([a-z]+):(.*)$/u.exec(value) ?? [];
  if (name === undefined || args === undefined || !buttonCommands.has(name)) return undefined;
  return { name, args };
}
