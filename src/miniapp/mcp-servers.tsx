/**
 * The MCP servers page: the servers every agent gets in every chat session,
 * beside Wirebot's own tools, with add, edit and remove. The list is saved
 * whole, so the server judges it as one (each name once, "wirebot" its own)
 * and the editor shows its refusal beside the field it names.
 */
import { Globe, Plus, SquareTerminal } from "lucide-react";
import { type ReactElement, useState } from "react";
import type { McpServerSetting } from "../core/settings-store.js";
import { call } from "./api.js";
import { useAppData } from "./data.js";
import { ConfirmDialog } from "./dialogs.js";
import { McpServerEditor } from "./mcp-editor.js";
import { useAction } from "./shared.js";
import { Group, Hint, IconTile, Notice, RowButton } from "./ui.js";

/** What is open over the list: the editor (with no index for a new server) or a removal. */
type Open =
  | { readonly kind: "edit"; readonly index: number | undefined }
  | { readonly kind: "remove"; readonly index: number };

/** The list as it is to be, and what the page then says. */
interface Change {
  readonly mcpServers: McpServerSetting[];
  readonly done: string;
}

export function McpServers({
  servers,
}: {
  readonly servers: readonly McpServerSetting[];
}): ReactElement {
  const data = useAppData();
  const [open, setOpen] = useState<Open>();
  const [notice, setNotice] = useState<string>();

  /** Saves the whole list; the open editor or dialog closes once the server takes it. */
  const { busy, error, run, clear } = useAction(async ({ mcpServers, done }: Change) => {
    const view = await call("updateSettings", { mcpServers });
    data.settings.update(() => view);
    setNotice(done);
    setOpen(undefined);
  });
  const show = (next: Open | undefined): void => {
    setOpen(next);
    clear();
  };
  const write = (index: number | undefined, server: McpServerSetting): void => {
    void run(
      index === undefined
        ? { mcpServers: [...servers, server], done: `${server.name} added.` }
        : { mcpServers: servers.with(index, server), done: `${server.name} saved.` },
    );
  };
  const remove = (index: number): void => {
    const name = servers[index]?.name ?? "The server";
    void run({ mcpServers: servers.toSpliced(index, 1), done: `${name} removed.` });
  };

  const editor = (index: number | undefined): ReactElement => (
    <McpServerEditor
      server={index === undefined ? undefined : servers[index]}
      index={index ?? servers.length}
      busy={busy}
      error={error}
      onClose={() => show(undefined)}
      onSave={(server) => write(index, server)}
      onRemove={index === undefined ? undefined : () => show({ kind: "remove", index })}
    />
  );

  return (
    <section className="section">
      {notice === undefined ? undefined : <Notice tone="success">{notice}</Notice>}
      <Group>
        {servers.map((server, index) => (
          <RowButton
            key={server.name}
            before={
              <IconTile
                icon={server.type === "http" ? Globe : SquareTerminal}
                tone={server.type === "http" ? "blue" : "gray"}
              />
            }
            label={server.name}
            detail={
              <span className="mono">{server.type === "http" ? server.url : server.command}</span>
            }
            className="row-oneLine"
            chevron
            disabled={busy}
            onClick={() => {
              setNotice(undefined);
              show({ kind: "edit", index });
            }}
          />
        ))}
        <RowButton
          tone="primary"
          before={<IconTile icon={Plus} tone="blue" />}
          label="Add MCP server"
          disabled={busy}
          onClick={() => {
            setNotice(undefined);
            show({ kind: "edit", index: undefined });
          }}
        />
      </Group>
      <Hint>
        Wirebot gets these servers in every chat session, with every provider, beside its own tools.
        Open chats take up a change at once, or as soon as they finish what they are working on.
      </Hint>
      {open?.kind === "edit" ? editor(open.index) : undefined}
      {open?.kind === "remove" ? (
        <ConfirmDialog
          title={`Remove ${servers[open.index]?.name ?? "this server"}?`}
          description="Wirebot stops getting its tools, in open chats too."
          error={error}
          busy={busy}
          confirmLabel="Remove"
          onCancel={() => show(undefined)}
          onConfirm={() => remove(open.index)}
        />
      ) : undefined}
    </section>
  );
}
