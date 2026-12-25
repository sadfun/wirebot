/** A press on a control of a message of the bot's, as Slack tells of it. */
import type { SlackPlace } from "./api.js";

/** Subset of a Slack `block_actions` payload relevant to the connector. */
export interface SlackInteractivePayload {
  readonly type?: string;
  readonly user?: { readonly id?: string };
  readonly channel?: { readonly id?: string };
  readonly message?: Readonly<{
    ts?: string;
    thread_ts?: string;
    text?: string;
    blocks?: readonly unknown[];
  }>;
  readonly actions?: readonly Readonly<{
    action_id?: string;
    /** A button's. */
    value?: string;
    /** A menu's. */
    selected_option?: SelectedOption | null;
    text?: { readonly text?: string };
  }>[];
  /** What every control of the message holds now, by block and action. */
  readonly state?: {
    readonly values?: Readonly<
      Record<string, Readonly<Record<string, { selected_options?: readonly SelectedOption[] }>>>
    >;
  };
}

interface SelectedOption {
  readonly value?: string;
}

export interface SlackPress {
  readonly actionId: string;
  /** The value of the button pressed, or of the option picked in a menu. */
  readonly value: string;
  /** The words on the button. */
  readonly label: string;
  readonly userId: string;
  readonly place: SlackPlace;
  readonly message: Readonly<{ ts: string; text?: string; blocks?: readonly unknown[] }>;
  /** The values of the options ticked in the message. */
  readonly ticked: readonly string[];
}

export function readPress(payload: SlackInteractivePayload): SlackPress | undefined {
  const { type, user, channel, message, actions, state } = payload;
  const [action] = actions ?? [];
  if (type !== "block_actions" || action?.action_id === undefined) return undefined;
  if (user?.id === undefined || channel?.id === undefined || message?.ts === undefined) {
    return undefined;
  }
  return {
    actionId: action.action_id,
    value: action.value ?? action.selected_option?.value ?? "",
    label: action.text?.text ?? "",
    userId: user.id,
    place: { channel: channel.id, threadTs: message.thread_ts },
    message: { ...message, ts: message.ts },
    ticked: Object.values(state?.values ?? {})
      .flatMap((block) => Object.values(block))
      .flatMap((control) => control.selected_options ?? [])
      .flatMap((option) => (option.value === undefined ? [] : [option.value])),
  };
}
