import { type ReactElement, useState } from "react";
import type { ModelProviderCapability as Provider } from "../codex/config-service.js";
import type { ProviderUpdate } from "../codex/providers.js";

import { ConfigApiError, requestProviderUpdate, requestSnapshot } from "./api.js";
import { useAppData } from "./data.js";
import { ConfirmDialog, Sheet } from "./dialogs.js";
import { messageOf } from "./shared.js";
import { confirmDiscardChanges, notifyHaptic, useUnsavedChanges } from "./telegram.js";
import { Button, Field, Group, Hint, Notice, Row, RowButton, SectionLabel } from "./ui.js";

type ProviderSettingsPatch = Extract<ProviderUpdate, { action: "save" }>["settings"];

const kinds = [
  ["customGateway", "Custom gateway"],
  ["amazon-bedrock", "Amazon Bedrock"],
  ["amazon-bedrock-runtime", "Amazon Bedrock Runtime"],
  ["gcp", "Google Cloud"],
] as const;

type Dialog = { action: "default"; provider: Provider } | { action: "save"; provider?: Provider };

export function Providers(): ReactElement {
  const data = useAppData();
  const [dialog, setDialog] = useState<Dialog & { expectedVersion: string | null }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<{ tone: "success" | "warning"; text: string }>();
  const snapshot = data.snapshot;
  if (!snapshot) throw new Error("Providers need a loaded snapshot");
  const { modelProviders: providers, canChangeDefaultProvider } = snapshot.capabilities;
  const current = providers.find((p) => p.isDefault);
  const version = snapshot.version;
  function open(next?: Dialog): void {
    setError(undefined);
    setNotice(undefined);
    setDialog(next && { ...next, expectedVersion: version });
  }
  async function submit(
    action:
      | { action: "default"; providerId: string }
      | { action: "save"; settings: ProviderSettingsPatch },
  ): Promise<void> {
    if (!dialog || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await requestProviderUpdate({ ...action, expectedVersion: dialog.expectedVersion });
    } catch (reason) {
      notifyHaptic("error");
      if (reason instanceof ConfigApiError && reason.status === 409) {
        setError("Someone changed the settings. Reload this page before trying again.");
      } else setError(messageOf(reason));
      setBusy(false);
      return;
    }
    open();
    notifyHaptic("success");
    try {
      const updated = await requestSnapshot("GET");
      data.setSnapshot(updated);
      setNotice({ tone: "success", text: "Provider settings saved." });
    } catch {
      setNotice({ tone: "warning", text: "Saved. Reload the page to see the new settings." });
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {notice && (
        <Notice tone={notice.tone}>
          {notice.text}{" "}
          {snapshot.runtime.restartRequired && "Restart Codex below to apply changes."}
        </Notice>
      )}
      <Field
        label="Default provider"
        htmlFor="default-provider"
        hint={
          canChangeDefaultProvider
            ? "New conversations use this provider for everyone on this bot."
            : "Your organization manages the default provider."
        }
      >
        <select
          className="control control-select"
          id="default-provider"
          value={current?.id ?? ""}
          disabled={
            busy || !canChangeDefaultProvider || !providers.some((p) => p.allowed && !p.isDefault)
          }
          onChange={(event) => {
            const target = providers.find((p) => p.id === event.currentTarget.value);
            if (target) open({ action: "default", provider: target });
          }}
        >
          {!current && (
            <option value="" disabled>
              Choose a provider
            </option>
          )}
          {providers.map((p) => (
            <option key={p.id} value={p.id} disabled={!p.allowed}>
              {p.displayName}
            </option>
          ))}
        </select>
      </Field>
      <section className="section">
        <SectionLabel>Configured providers</SectionLabel>
        <Group>
          {providers.map((p) => {
            const props = {
              label: p.displayName,
              detail: p.baseUrl ?? p.id,
              value: p.isDefault ? "Default" : undefined,
            };
            return p.canEdit ? (
              <RowButton
                key={p.id}
                {...props}
                chevron
                disabled={busy}
                onClick={() => open({ action: "save", provider: p })}
              />
            ) : (
              <Row key={p.id} {...props} />
            );
          })}
          <RowButton
            tone="primary"
            label="Add provider"
            disabled={busy}
            onClick={() => open({ action: "save" })}
          />
        </Group>
        <Hint>After switching, use /new to start a conversation with the new provider.</Hint>
      </section>
      {dialog?.action === "default" && (
        <ConfirmDialog
          title="Switch default provider?"
          description="New conversations for all users will send messages and their context to this provider."
          facts={[
            ["Provider", dialog.provider.displayName],
            dialog.provider.baseUrl
              ? ["Endpoint", dialog.provider.baseUrl]
              : ["Provider ID", dialog.provider.id],
          ]}
          busy={busy}
          variant="primary"
          confirmLabel="Switch provider"
          error={error}
          onCancel={() => open()}
          onConfirm={() => void submit({ action: "default", providerId: dialog.provider.id })}
        />
      )}
      {dialog?.action === "save" && (
        <Editor
          provider={dialog.provider}
          providers={providers}
          busy={busy}
          error={error}
          close={() => open()}
          save={(settings) => void submit({ action: "save", settings })}
        />
      )}
    </>
  );
}

function Editor({
  provider,
  providers,
  busy,
  error,
  close,
  save,
}: {
  provider: Provider | undefined;
  providers: readonly Provider[];
  busy: boolean;
  error: string | undefined;
  close: () => void;
  save: (settings: ProviderSettingsPatch) => void;
}): ReactElement {
  const existing = provider?.settings;
  const initialKind =
    existing?.type === "customGateway" ? "customGateway" : (provider?.id ?? "customGateway");
  const [kind, setKind] = useState(initialKind);
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const changes = drafts[kind] ?? {};
  const initial: Record<string, string | null> =
    existing?.type === "customGateway"
      ? {
          name: provider?.displayName ?? "",
          baseUrl: provider?.baseUrl ?? "",
          envKey: existing.auth.mode === "environmentVariable" ? existing.auth.envKey : "",
        }
      : existing?.type === "bedrock" || existing?.type === "gcp"
        ? existing
        : {};
  const dirty = Object.keys(changes).length > 0;
  const hasDrafts = Object.values(drafts).some((draft) => Object.keys(draft).length > 0);
  useUnsavedChanges(hasDrafts);
  function dismiss(): void {
    if (busy) return;
    if (!hasDrafts) close();
    else
      void confirmDiscardChanges().then((ok) => {
        if (ok) close();
      });
  }
  const keyName = changes.envKey?.trim();
  const invalidKey = Boolean(keyName && !/^WIREBOT_PROVIDER_[A-Z0-9_]+$/.test(keyName));
  function input(key: string, label: string, hint?: string, placeholder?: string): ReactElement {
    return (
      <Field
        label={label}
        htmlFor={key}
        hint={hint}
        issue={
          key === "envKey" && invalidKey
            ? "Use a variable name starting with WIREBOT_PROVIDER_ and uppercase letters, digits or underscores."
            : undefined
        }
      >
        <input
          id={key}
          className="control"
          disabled={busy}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          type={key === "baseUrl" ? "url" : "text"}
          placeholder={placeholder}
          value={changes[key] ?? initial[key] ?? ""}
          onChange={(event) => {
            const next = { ...changes, [key]: event.currentTarget.value };
            if (next[key] === (initial[key] ?? "")) delete next[key];
            setDrafts((previous) => ({ ...previous, [kind]: next }));
          }}
        />
      </Field>
    );
  }
  const gateway = kind === "customGateway";
  const valid =
    !gateway ||
    (Boolean((changes.name ?? initial.name)?.trim()) &&
      Boolean((changes.baseUrl ?? initial.baseUrl)?.trim()));
  function write(): void {
    const patch = Object.fromEntries(
      Object.entries(changes).map(([field, value]) => [field, value.trim() || null]),
    );
    if (kind === "gcp") save({ type: "gcp", providerId: kind, ...patch });
    else if (kind === "amazon-bedrock" || kind === "amazon-bedrock-runtime")
      save({ type: "bedrock", providerId: kind, ...patch });
    else
      save({ type: "customGateway", ...(provider ? { providerId: provider.id } : {}), ...patch });
  }
  return (
    <Sheet
      title={provider ? "Edit provider" : "Add provider"}
      description={
        provider?.isDefault
          ? "Changes affect the default provider for everyone on this bot."
          : provider?.displayName
      }
      onClose={dismiss}
      footer={
        <Button stretched disabled={!valid || !dirty || invalidKey} loading={busy} onClick={write}>
          {provider?.isDefault ? "Save for everyone" : "Save provider"}
        </Button>
      }
    >
      <div className="stack">
        {!provider && (
          <Field label="Provider type" htmlFor="provider-type">
            <select
              id="provider-type"
              className="control control-select"
              value={kind}
              disabled={busy}
              onChange={(event) => {
                setKind(event.currentTarget.value);
              }}
            >
              {kinds
                .filter(([id]) => id === "customGateway" || !providers.some((p) => p.id === id))
                .map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
            </select>
          </Field>
        )}
        {gateway ? (
          <>
            {input("name", "Name", undefined, "My gateway")}
            {input(
              "baseUrl",
              "Base URL",
              "Use a trusted Responses API endpoint without credentials.",
              "https://gateway.example/v1",
            )}
            {input(
              "envKey",
              "Key variable",
              "Optional. Enter a WIREBOT_PROVIDER_ variable name from the host. Keep the key itself on the server.",
              "WIREBOT_PROVIDER_API_KEY",
            )}
          </>
        ) : kind === "gcp" ? (
          <>
            {input("projectId", "Project ID")}
            {input("location", "Location")}
            {input("credentialFile", "Credential file", "Enter a path on the Codex host.")}
          </>
        ) : (
          <>
            {input("region", "Region", undefined, "us-east-1")}
            {input("profile", "AWS profile")}
          </>
        )}
        {error && <Notice tone="error">{error}</Notice>}
      </div>
    </Sheet>
  );
}
