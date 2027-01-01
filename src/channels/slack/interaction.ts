/** A press on a control of a message of the bot's, as Slack tells of it. */
import type { SlackPlace } from "./api.js";
import { slackConfigActionPrefix } from "./config-ui.js";
import { isQuestionAction } from "./question-blocks.js";

/** The `action_id` of the buttons that run a command, such as a reply's Stop. */
export const commandActionPrefix = "wirebot_cmd";
/** The `action_id` of a button that opens a page, which Slack opens itself: its press asks for nothing. */
export const linkAction = "wirebot_link";

/** Subset of a Slack `block_actions` payload relevant to the connector. */
export interface SlackInteractivePayload {
  readonly type?: string;
  readonly user?: { readonly id?: string };
  readonly channel?: { readonly id?: string };
  /** Where the control stands: all Slack tells of a message that one person alone sees. */
  readonly container?: Readonly<{ message_ts?: string; thread_ts?: string }>;
  readonly message?: Readonly<{
    ts?: string;
    thread_ts?: string;
    text?: string;
    blocks?: readonly unknown[];
  }>;
  /** Where the press may be answered. */
  readonly response_url?: string;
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
  /** Where the press may be answered, for its person alone. */
  readonly responseUrl: string | undefined;
}

/** Whether an interaction is a press of one of Wirebot's own controls. */
export function isWirebots({ type, actions = [] }: SlackInteractivePayload): boolean {
  return type === "block_actions" && actions.some(({ action_id: id = "" }) => isWirebotAction(id));
}

/** Whether a control is one of Wirebot's own: a question's, the settings', one that runs a command or opens a page. */
function isWirebotAction(actionId: string): boolean {
  return (
    isQuestionAction(actionId) ||
    actionId.startsWith(slackConfigActionPrefix) ||
    actionId.startsWith(commandActionPrefix) ||
    actionId === linkAction
  );
}

export function readPress(payload: SlackInteractivePayload): SlackPress | undefined {
  const { type, user, channel, container, message, actions, state } = payload;
  const [action] = actions ?? [];
  if (type !== "block_actions" || action?.action_id === undefined) return undefined;
  const ts = message?.ts ?? container?.message_ts;
  if (user?.id === undefined || channel?.id === undefined || ts === undefined) return undefined;
  return {
    actionId: action.action_id,
    value: action.value ?? action.selected_option?.value ?? "",
    label: action.text?.text ?? "",
    userId: user.id,
    place: { channel: channel.id, threadTs: message?.thread_ts ?? container?.thread_ts },
    message: { ...message, ts },
    ticked: Object.values(state?.values ?? {})
      .flatMap((block) => Object.values(block))
      .flatMap((control) => control.selected_options ?? [])
      .flatMap((option) => (option.value === undefined ? [] : [option.value])),
    responseUrl: payload.response_url,
  };
}
