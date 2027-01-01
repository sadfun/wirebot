/** What the Access page says of whom a rule lets in, and the order it shows them in. */
import { type Known, ownWorkspace, type RuleKind } from "../core/access.js";
import type { MessengerAccess } from "./access.js";

const messengerNames: Readonly<Record<string, string>> = {
  telegram: "Telegram",
  slack: "Slack",
  discord: "Discord",
};

export function messengerName(messenger: string): string {
  return messengerNames[messenger] ?? messenger;
}

/** Those of a kind, over the ones a search finds. */
export const groupNames: Readonly<Record<RuleKind, string>> = {
  person: "People",
  chat: "Chats",
  channel: "Channels",
  server: "Servers",
  workspace: "Workspace",
};

/** Whether a rule of this kind lets in more people than anyone could name. */
export function isWide(kind: RuleKind): boolean {
  return kind === "server" || kind === "workspace";
}

export function nameOf({ name }: Known): string {
  return name === ownWorkspace ? "The whole workspace" : name;
}

/** Whom a rule lets in, and where. */
export function effectOf(kind: RuleKind, messenger: string): string {
  switch (kind) {
    case "person":
      return "Wherever they write to the bot";
    case "chat":
      return "Everyone in this chat";
    case "channel":
      return messenger === "discord"
        ? "Everyone in this channel and its threads"
        : "Everyone in this channel, guests too";
    case "server":
      return "Everyone on this server, in all its channels";
    case "workspace":
      return "Every full member, in all channels and direct chats";
  }
}

/** Those a rule is for, as the start of a sentence, and the verb after them. */
export function thoseIn(known: Known): string {
  if (known.kind === "person") return nameOf(known);
  return `Everyone ${known.kind === "server" ? "on" : "in"} ${nameOf(known)}`;
}

/** Who besides the owner may write to the bot. */
export function whoElse({ id, owner, rules }: MessengerAccess): string {
  const name = messengerName(id);
  if (rules.length === 0) {
    return owner === undefined
      ? `The bot answers nobody in ${name}.`
      : `The bot answers its owner alone in ${name}.`;
  }
  const has = (...kinds: readonly RuleKind[]): boolean =>
    rules.some(({ kind }) => kinds.includes(kind));
  const whom = [
    ...(has("workspace") ? ["every full member of the workspace"] : []),
    ...(has("person") ? ["the people below wherever they write to it"] : []),
    ...(has("chat", "channel", "server") ? ["everyone who writes to it in the places below"] : []),
  ];
  const answers = `the bot answers ${new Intl.ListFormat("en").format(whom)}.`;
  return owner === undefined ? `In ${name} ${answers}` : `Besides the owner, ${answers}`;
}

/** What to do when a search finds nobody, as each messenger's people and places come to be found. */
export function nothingFound(messenger: string, words: string): string {
  const start = words === "" ? "Nobody to suggest yet." : `Nothing found for “${words}”.`;
  switch (messenger) {
    case "telegram":
      return `${start} Telegram cannot search people: have them write to the bot once, and they appear here, or type their numeric ID. A group appears once the bot is in it.`;
    case "slack":
      return `${start} Type a name, an @handle, a #channel or a member ID. A private channel appears once the bot is in it.`;
    case "discord":
      return `${start} Type the start of a name, a channel, a server or an ID. Only servers the bot is on are searched.`;
    default:
      return start;
  }
}

/** How many are let in, for the list of settings pages. */
export function countOf(messengers: readonly MessengerAccess[]): string {
  const rules = messengers.flatMap((messenger) => messenger.rules);
  const people = rules.filter(({ kind }) => kind === "person").length;
  const places = rules.length - people;
  if (rules.length === 0) return "Only the owner";
  return [
    ...(people === 0 ? [] : [people === 1 ? "1 person" : `${people} people`]),
    ...(places === 0 ? [] : [places === 1 ? "1 place" : `${places} places`]),
  ].join(", ");
}

/** Place for place: a rule taken out and put back is where it was. */
export function inOrder<Shown extends Known>(
  rules: readonly Shown[],
  kinds: readonly RuleKind[],
): readonly Shown[] {
  return [...rules].sort(
    (left, right) =>
      kinds.indexOf(left.kind) - kinds.indexOf(right.kind) ||
      nameOf(left).localeCompare(nameOf(right), undefined, { numeric: true }) ||
      left.id.localeCompare(right.id),
  );
}

/** Two letters for someone without a picture: of the first two words of their name. */
export function initials(name: string): string {
  const words = name.split(/[\s._-]+/u).flatMap((word) => word.match(/[\p{L}\p{N}]/u) ?? []);
  return words.slice(0, 2).join("").toUpperCase() || "?";
}
