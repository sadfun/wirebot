/**
 * The sheet that adds or edits one MCP server, in ACP's own shape: an HTTP
 * endpoint with headers, or a local command (stdio) with arguments and
 * environment. Headers, arguments and variables are edited as lines of text.
 * The server judges what is written, and each of its issues shows beside the
 * field it names.
 */
import { Trash2 } from "lucide-react";
import { type ReactElement, useMemo, useState } from "react";
import type { McpServerSetting } from "../core/settings-store.js";
import { ApiError } from "./api.js";
import { cn } from "./cn.js";
import { ExpandableTextarea, Sheet } from "./dialogs.js";
import { messageOf } from "./shared.js";
import { confirmDiscardChanges, useUnsavedChanges } from "./telegram.js";
import { Button, Field, Notice, Segmented } from "./ui.js";

type Kind = McpServerSetting["type"];
type NameValue = { name: string; value: string };

interface Draft {
  readonly type: Kind;
  readonly name: string;
  readonly url: string;
  readonly headers: string;
  readonly command: string;
  readonly args: string;
  readonly env: string;
}

type DraftText = Exclude<keyof Draft, "type">;

const kinds: readonly { readonly value: Kind; readonly label: string }[] = [
  { value: "http", label: "HTTP" },
  { value: "stdio", label: "Command" },
];

/** The draft's fields each kind shows; an issue about another one is shown apart. */
const fieldsOf: Readonly<Record<Kind, readonly (keyof Draft)[]>> = {
  http: ["type", "name", "url", "headers"],
  stdio: ["type", "name", "command", "args", "env"],
};

interface Issues {
  readonly byField: Readonly<Partial<Record<keyof Draft, string>>>;
  readonly general: readonly string[];
}

interface McpServerEditorProps {
  readonly server: McpServerSetting | undefined;
  /** Its place in the list that is saved, which the server's issues name. */
  readonly index: number;
  readonly busy: boolean;
  readonly error: unknown;
  readonly onClose: () => void;
  readonly onSave: (server: McpServerSetting) => void;
  readonly onRemove: (() => void) | undefined;
}

export function McpServerEditor(props: McpServerEditorProps): ReactElement {
  const initial = useMemo(() => draftOf(props.server), [props.server]);
  const [draft, setDraft] = useState(initial);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsavedChanges(dirty);
  const issues = issuesOf(props.error, props.index, draft.type);

  const close = (): void => {
    if (props.busy) return;
    if (!dirty) {
      props.onClose();
      return;
    }
    void confirmDiscardChanges().then((confirmed) => {
      if (confirmed) props.onClose();
    });
  };
  const update = (patch: Partial<Draft>): void => setDraft((current) => ({ ...current, ...patch }));
  const text = (key: DraftText, label: string, hint: string, placeholder: string): ReactElement => (
    <Field label={label} htmlFor={`mcp-${key}`} hint={hint} issue={issues.byField[key]}>
      <input
        id={`mcp-${key}`}
        className={cn("control", issues.byField[key] !== undefined && "control-error")}
        type={key === "url" ? "url" : "text"}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        placeholder={placeholder}
        disabled={props.busy}
        value={draft[key]}
        onChange={(event) => update({ [key]: event.currentTarget.value })}
      />
    </Field>
  );
  const lines = (
    key: DraftText,
    label: string,
    hint: string,
    placeholder: string,
  ): ReactElement => (
    <Field label={label} htmlFor={`mcp-${key}`} hint={hint} issue={issues.byField[key]}>
      <ExpandableTextarea
        id={`mcp-${key}`}
        label={label}
        className="control-mono"
        rows={3}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        placeholder={placeholder}
        disabled={props.busy}
        value={draft[key]}
        onValueChange={(value) => update({ [key]: value })}
      />
    </Field>
  );

  return (
    <Sheet
      title={props.server === undefined ? "Add MCP server" : "Edit MCP server"}
      description={props.server?.name}
      onClose={close}
      footer={
        <Button
          size="l"
          stretched
          loading={props.busy}
          disabled={!dirty}
          onClick={() => props.onSave(serverOf(draft))}
        >
          Save server
        </Button>
      }
    >
      <div className="stack">
        <Field label="Type" as="span" issue={issues.byField.type}>
          <Segmented
            aria-label="Type"
            options={kinds}
            value={draft.type}
            disabled={props.busy}
            onChange={(type) => update({ type })}
          />
        </Field>
        {text("name", "Name", "Wirebot sees its tools under this name.", "github")}
        {draft.type === "http" ? (
          <>
            {text(
              "url",
              "URL",
              "The server’s streamable HTTP endpoint.",
              "https://example.com/mcp",
            )}
            {lines(
              "headers",
              "Headers",
              "One per line, as Name: value.",
              "Authorization: Bearer …",
            )}
          </>
        ) : (
          <>
            {text(
              "command",
              "Command",
              "The program’s absolute path on the machine Wirebot runs on.",
              "/usr/local/bin/my-mcp-server",
            )}
            {lines("args", "Arguments", "One per line.", "--port\n8080")}
            {lines("env", "Environment", "One per line, as NAME=value.", "API_KEY=…")}
          </>
        )}
        {issues.general.map((message) => (
          <Notice key={message} tone="error">
            {message}
          </Notice>
        ))}
        {props.onRemove === undefined ? undefined : (
          <Button
            variant="danger"
            size="l"
            stretched
            disabled={props.busy}
            onClick={props.onRemove}
          >
            <Trash2 aria-hidden="true" />
            Remove server
          </Button>
        )}
      </div>
    </Sheet>
  );
}

function draftOf(server: McpServerSetting | undefined): Draft {
  const empty: Draft = {
    type: "http",
    name: "",
    url: "",
    headers: "",
    command: "",
    args: "",
    env: "",
  };
  if (server === undefined) return empty;
  if (server.type === "http") {
    return {
      ...empty,
      name: server.name,
      url: server.url,
      headers: pairLines(server.headers, ": "),
    };
  }
  return {
    ...empty,
    type: "stdio",
    name: server.name,
    command: server.command,
    args: server.args.join("\n"),
    env: pairLines(server.env, "="),
  };
}

function serverOf(draft: Draft): McpServerSetting {
  const name = draft.name.trim();
  if (draft.type === "http") {
    return { type: "http", name, url: draft.url.trim(), headers: parsePairs(draft.headers, ":") };
  }
  return {
    type: "stdio",
    name,
    command: draft.command.trim(),
    args: nonEmptyLines(draft.args),
    env: parsePairs(draft.env, "="),
  };
}

function pairLines(pairs: readonly NameValue[], separator: string): string {
  return pairs.map((pair) => `${pair.name}${separator}${pair.value}`).join("\n");
}

function nonEmptyLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** A line without the separator is a name with an empty value; the server judges both. */
function parsePairs(text: string, separator: string): NameValue[] {
  return nonEmptyLines(text).map((line) => {
    const at = line.indexOf(separator);
    if (at < 0) return { name: line, value: "" };
    return { name: line.slice(0, at).trim(), value: line.slice(at + separator.length).trim() };
  });
}

/**
 * Sorts the server's issues by the field they name. Paths read
 * `mcpServers.<index>.<field>[.<line>…]`, as the whole list was saved.
 */
function issuesOf(error: unknown, index: number, kind: Kind): Issues {
  if (error === undefined) return { byField: {}, general: [] };
  if (!(error instanceof ApiError) || error.issues === undefined || error.issues.length === 0) {
    return { byField: {}, general: [messageOf(error)] };
  }
  const prefix = `mcpServers.${index}.`;
  const byField: Partial<Record<keyof Draft, string>> = {};
  const general: string[] = [];
  for (const issue of error.issues) {
    const [field, line] = issue.path.startsWith(prefix)
      ? issue.path.slice(prefix.length).split(".")
      : [];
    const shown = fieldsOf[kind].find((candidate) => candidate === field);
    if (shown === undefined) general.push(issue.message);
    // One issue per field at a time; the next save reports any other.
    else
      byField[shown] ??=
        line === undefined ? issue.message : `Line ${Number(line) + 1}: ${issue.message}`;
  }
  return { byField, general };
}
