/**
 * From the Mini App to a browser: a link that signs one in. It is shown here
 * and not sent to the chat, where the agents would read it.
 */
import { Copy, ExternalLink } from "lucide-react";
import { type ReactElement, useState } from "react";
import { requestBrowserLink } from "./api.js";
import { Sheet } from "./dialogs.js";
import { messageOf, useAsync } from "./shared.js";
import { notifyHaptic, webApp } from "./telegram.js";
import { Button, Field, IconTile, Notice, RowButton } from "./ui.js";

export function OpenInBrowser(): ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <>
      <RowButton
        before={<IconTile icon={ExternalLink} tone="gray" />}
        label="Open in a browser"
        detail="On this device or on another"
        chevron
        onClick={() => setOpen(true)}
      />
      {open ? <BrowserLink onClose={() => setOpen(false)} /> : undefined}
    </>
  );
}

function BrowserLink({ onClose }: { readonly onClose: () => void }): ReactElement {
  const link = useAsync(requestBrowserLink, []);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string>();
  const address = link.value;
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(address ?? "");
      setCopied(true);
      notifyHaptic("success");
    } catch {
      setError("Telegram does not let this page copy. Select the link and copy it yourself.");
    }
  };
  const open = (): void => {
    try {
      webApp?.openLink(address ?? "");
      // It is used up now.
      onClose();
    } catch (openError) {
      setError(messageOf(openError));
    }
  };
  const problem = error ?? link.error;
  return (
    <Sheet
      title="Open in a browser"
      description="This link signs a browser in as you. It works once, within 5 minutes: give it to nobody."
      onClose={onClose}
      footer={
        <div className="sheet-actions">
          <Button
            variant="secondary"
            size="l"
            disabled={address === undefined}
            onClick={() => void copy()}
          >
            <Copy aria-hidden="true" />
            {copied ? "Copied" : "Copy link"}
          </Button>
          <Button
            size="l"
            loading={address === undefined && link.error === undefined}
            disabled={address === undefined}
            onClick={open}
          >
            Open
          </Button>
        </div>
      }
    >
      <div className="form">
        {problem === undefined ? undefined : <Notice tone="error">{problem}</Notice>}
        <Field label="Link" htmlFor="browser-link">
          <input
            id="browser-link"
            className="control control-mono"
            readOnly
            placeholder="Making a link…"
            value={address ?? ""}
            onFocus={(event) => event.currentTarget.select()}
          />
        </Field>
      </div>
    </Sheet>
  );
}
