/**
 * An agent's form as a chat asks it: one question after another. ACP carries
 * a form as a JSON schema of fields, and each agent says its own way that a
 * person may answer in their own words: Claude with a field `question_0_custom`
 * beside `question_0`, Codex with one marked `user_note`. Here a field and the
 * one beside it are one question; a form of an MCP server is asked field by field.
 */
import type {
  CreateElicitationRequest,
  ElicitationPropertySchema,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { known } from "../acp/known.js";
import type { ChoiceOption } from "../core/channel.js";
import type { Answer } from "../core/questions.js";

type FieldValue = string | number | boolean | string[];
type Content = Record<string, FieldValue>;
type FormRequest = Extract<CreateElicitationRequest, { mode: "form" }>;

export interface FormQuestion {
  /** A few words on what it is about. */
  readonly header: string | undefined;
  readonly text: string;
  readonly options: readonly ChoiceOption[];
  readonly multiple: boolean;
  /** The form is worth nothing without an answer. */
  readonly required: boolean;
  /** The answer is a secret: it stays out of the chat's record. */
  readonly secret: boolean;
  /** What the answer puts in the form, or what is wrong with it, for the person. */
  read(answer: Answer): { readonly content: Content } | { readonly problem: string };
}

export interface Form {
  /** What the form is for, where its questions do not say it themselves. */
  readonly message: string | undefined;
  readonly questions: readonly FormQuestion[];
}

/** The field beside another that takes the person's own words. */
interface Note {
  readonly key: string;
  /** What the field itself says when the answer is in the note alone. */
  readonly beside: Content;
}

type KnownField = Exclude<ReturnType<typeof field>, undefined>;

/** The form's questions; undefined for a form with a field no chat can ask. */
export function readForm(request: FormRequest): Form | undefined {
  const fields = Object.entries(request.requestedSchema.properties);
  const notes = notesOf(fields);
  const beside = new Set([...notes.values()].map((note) => note.key));
  const questions: FormQuestion[] = [];
  for (const [key, schema] of fields) {
    if (beside.has(key)) continue;
    const shown = field(schema);
    if (shown === undefined) return undefined;
    const required = request.requestedSchema.required?.includes(key) === true;
    questions.push(question(key, shown, notes.get(key), required, request.message));
  }
  // An agent's own questions say all there is to say; a server's message says who asks what for.
  const own = beside.size > 0 || codexMeta(request).delivery !== undefined;
  return { message: own ? undefined : request.message, questions };
}

/** The question of a form that Codex also wrote as a message of its own, working on meanwhile. */
export function askedInPassing(request: CreateElicitationRequest): boolean {
  return codexMeta(request).delivery === "async";
}

/** Each field that has one beside it for the person's own words. */
function notesOf(
  fields: readonly (readonly [string, ElicitationPropertySchema])[],
): ReadonlyMap<string, Note> {
  const keys = new Set(fields.map(([key]) => key));
  const notes = new Map<string, Note>();
  for (const [key, schema] of fields) {
    const { role, questionId } = codexMeta(schema);
    if (role === "user_note" && typeof questionId === "string" && keys.has(questionId)) {
      const asked = fields.find(([other]) => other === questionId)?.[1];
      const other = asked === undefined ? undefined : otherOption(asked);
      notes.set(questionId, { key, beside: other === undefined ? {} : { [questionId]: other } });
    } else if (/^question_\d+$/u.test(key) && keys.has(`${key}_custom`)) {
      notes.set(key, { key: `${key}_custom`, beside: {} });
    }
  }
  return notes;
}

function question(
  key: string,
  shown: KnownField,
  note: Note | undefined,
  required: boolean,
  message: string,
): FormQuestion {
  const { title, description } = shown;
  // Codex titles a field with the question and describes it with the header; Claude does the reverse,
  // and leaves the question of a form of one to the form's message.
  const codex = codexMeta(shown.property).isOther !== undefined;
  const text = codex ? title : note === undefined ? (title ?? key) : (description ?? message);
  const header = codex ? description : note === undefined ? undefined : title;
  const help = codex || note !== undefined ? undefined : description;
  const other = note === undefined ? undefined : otherOption(shown.property);
  const options = shown.options.filter((option) => option.id !== other);
  return {
    header,
    text: [text ?? key, help].filter(Boolean).join("\n\n"),
    options,
    multiple: shown.multiple,
    // Codex marks its questions required and takes a form without them all the same.
    required: required && note === undefined,
    secret: codexMeta(shown.property).isSecret === true,
    read: (answer) => {
      const picked = "picked" in answer ? answer.picked : named(answer.written, options, shown);
      if (picked !== undefined) return { content: { [key]: shown.value(picked) } };
      const written = "written" in answer ? answer.written.trim() : "";
      if (note !== undefined) return { content: { ...note.beside, [note.key]: written } };
      const value = shown.parse?.(written);
      if (value !== undefined) return { content: { [key]: value } };
      return { problem: shown.problem };
    },
  };
}

/** What fields of every type say of themselves. */
interface Described {
  readonly title?: string | null;
  readonly description?: string | null;
}

/** A field's type as a chat asks it: its options, what picking them means, and what may be written instead. */
function field(property: ElicitationPropertySchema) {
  const schema = known(property, "type");
  const { title, description }: Described = property as Described;
  const choice = (
    options: readonly ChoiceOption[],
    multiple: boolean,
    value: (picked: readonly string[]) => FieldValue,
    parse?: (written: string) => FieldValue | undefined,
  ) => ({
    property,
    title: title ?? undefined,
    description: description ?? undefined,
    options,
    multiple,
    value,
    parse,
    problem: "Pick one of the options, please.",
  });
  const first = (picked: readonly string[]): string => picked[0] ?? "";
  const number = (whole: boolean) => ({
    ...choice([], false, first, (written) => {
      const value = Number(written.replace(",", "."));
      return written.length > 0 && Number.isFinite(value) && (!whole || Number.isInteger(value))
        ? value
        : undefined;
    }),
    problem: whole ? "Write a whole number, please." : "Write a number, please.",
  });
  switch (schema.type) {
    case "string": {
      const options = optionsOf(schema.oneOf, schema.enum);
      return options.length > 0
        ? choice(options, false, first)
        : {
            ...choice([], false, first, (written) => written),
            problem: "Write an answer, please.",
          };
    }
    case "array": {
      const { items } = schema;
      const options = optionsOf(
        "anyOf" in items ? items.anyOf : undefined,
        "enum" in items ? items.enum : undefined,
      );
      return options.length > 0 ? choice(options, true, (picked) => [...picked]) : undefined;
    }
    case "boolean":
      return choice(
        [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
        false,
        (picked) => first(picked) === "yes",
      );
    case "number":
      return number(false);
    case "integer":
      return number(true);
    default:
      return undefined;
  }
}

interface TitledValue {
  readonly const: string;
  readonly title: string;
  readonly description?: string | null;
}

function optionsOf(titled: unknown, values: unknown): readonly ChoiceOption[] {
  if (Array.isArray(titled) && titled.length > 0) {
    return (titled as TitledValue[]).map((option) => ({
      id: option.const,
      label: option.title,
      ...(option.description == null ? {} : { description: option.description }),
    }));
  }
  return Array.isArray(values)
    ? (values as string[]).map((value) => ({ id: value, label: value }))
    : [];
}

/** The options a written answer names, all of it: one, or several with commas between where they may be. */
function named(
  written: string,
  options: readonly ChoiceOption[],
  { multiple }: KnownField,
): readonly string[] | undefined {
  if (options.length === 0) return undefined;
  const parts = multiple ? written.split(",") : [written];
  const picked = parts.map((part) => {
    const wanted = part.trim().toLowerCase();
    return options.find((option) => option.label.trim().toLowerCase() === wanted)?.id;
  });
  return picked.every((id) => id !== undefined) ? (picked as string[]) : undefined;
}

/** The option Codex's adapter adds for an answer that is none of the others: writing one says as much. */
const codexOther = "None of the above";

function otherOption(property: ElicitationPropertySchema): string | undefined {
  const schema = known(property, "type");
  if (schema.type !== "string" || codexMeta(schema).isOther !== true) return undefined;
  return schema.oneOf?.find((option) => option.const === codexOther)?.const;
}

/** What Codex's adapter says of a request or a field beside ACP. */
function codexMeta(value: object): Readonly<Record<string, unknown>> {
  const { _meta: meta } = value as { readonly _meta?: { readonly codex?: unknown } | null };
  const codex = meta?.codex;
  return typeof codex === "object" && codex !== null ? (codex as Record<string, unknown>) : {};
}
