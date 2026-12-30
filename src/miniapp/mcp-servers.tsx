/**
 * The MCP servers page: the servers every agent gets in every chat session,
 * beside Wirebot's own tools, with add, edit and remove. The list is saved
 * whole, so the server judges it as one (each name once, "wirebot" its own)
 * and the editor shows its refusal beside the field it names.
 */
import { Globe, Plus, SquareTerminal } from "lucide-react";
import { type ReactElement, useState } from "react";
import type { McpServerSetting } from "../core/settings-store.js";
import { requestSettingsUpdate } from "./api.js";
import { useAppData } from "./data.js";
import { ConfirmDialog } from "./dialogs.js";
import { McpServerEditor } from "./mcp-editor.js";
import { messageOf } from "./shared.js";
import { notifyHaptic } from "./telegram.js";
import { Group, Hint, IconTile, Notice, RowButton } from "./ui.js";

/** What is open over the list: the editor (with no index for a new server) or a removal. */
type Open =
  | { readonly kind: "edit"; readonly index: number | undefined }
  | { readonly kind: "remove"; readonly index: number };

export function McpServers({
  servers,
}: {
  readonly servers: readonly McpServerSetting[];
}): ReactElement {
  const data = useAppData();
  const [open, setOpen] = useState<Open>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState<string>();

  const show = (next: Open | undefined): void => {
    setOpen(next);
    setError(undefined);
  };
  /** Saves the whole list; the open editor or dialog closes once the server takes it. */
  const save = async (next: readonly McpServerSetting[], done: string): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      data.setSettings(await requestSettingsUpdate({ mcpServers: next }));
      notifyHaptic("success");
      setNotice(done);
      setOpen(undefined);
    } catch (reason) {
      setError(reason);
      notifyHaptic("error");
    } finally {
      setBusy(false);
    }
  };
  const write = (index: number | undefined, server: McpServerSetting): void => {
    const next =
      index === undefined
        ? [...servers, server]
        : servers.map((entry, position) => (position === index ? server : entry));
    void save(next, index === undefined ? `${server.name} added.` : `${server.name} saved.`);
  };
  const remove = (index: number): void => {
    const name = servers[index]?.name ?? "The server";
    void save(
      servers.filter((_entry, position) => position !== index),
      `${name} removed.`,
    );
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
            before={<McpServerIcon server={server} />}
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
          error={error === undefined ? undefined : messageOf(error)}
          busy={busy}
          confirmLabel="Remove"
          onCancel={() => show(undefined)}
          onConfirm={() => remove(open.index)}
        />
      ) : undefined}
    </section>
  );
}

export function McpServerIcon({ server }: { readonly server: McpServerSetting }): ReactElement {
  return server.type === "http" ? (
    <IconTile icon={Globe} tone="blue" />
  ) : (
    <IconTile icon={SquareTerminal} tone="gray" />
  );
}
