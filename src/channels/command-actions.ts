/**
 * A command as a button carries it, `tx:<name>:<args>`: in Telegram's callback
 * data, a Slack button's value and a Discord button's custom_id. Wirebot's own
 * are `stop` and `continue` with a run's id, which fit Telegram's 64 bytes,
 * the least of the three.
 */
import type { InboundCommand } from "../core/channel.js";

export function encodeCommandAction({ name, args }: InboundCommand): string {
  return `tx:${name}:${args}`;
}

export function decodeCommandAction(value: string): InboundCommand | undefined {
  const [, name, args] = /^tx:([a-z][a-z0-9_]*):(.*)$/u.exec(value) ?? [];
  return name === undefined || args === undefined ? undefined : { name, args };
}
