/**
 * Modal chrome shared by every overlay: the scroll-lock/Escape/BackButton
 * hook, the confirm dialog, the generic sheet, and the full-screen text
 * editors behind every multiline input.
 */
import { Check, Maximize2, X } from "lucide-react";
import {
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
  type TextareaHTMLAttributes,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { cn } from "./cn.js";
import { messageOf } from "./shared.js";
import { discardDraft, useLayer, useUnsavedChanges } from "./telegram.js";
import { Button } from "./ui.js";

/**
 * Overlay chrome: locks body scroll while mounted, and closes on Escape or
 * the Telegram BackButton. Without `onClose`, as while a mutation is in
 * flight, the overlay stays.
 */
function useModalChrome(onClose: (() => void) | undefined): void {
  const close = useLayer(onClose);
  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);
}

interface OverlayProps extends HTMLAttributes<HTMLElement> {
  readonly isSheet?: boolean;
  readonly onClose: (() => void) | undefined;
}

/** A panel over the page, which a press beside it closes too. */
function Overlay({ isSheet, onClose, ...panel }: OverlayProps): ReactElement {
  useModalChrome(onClose);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the backdrop dismisses on click; Escape is handled while the panel is open.
    <div
      className={cn("overlay", isSheet && "overlay-sheet")}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose?.();
      }}
    >
      <section role="dialog" aria-modal="true" {...panel} />
    </div>
  );
}

interface ConfirmDialogProps {
  readonly title: string;
  readonly description: string;
  readonly error?: unknown;
  readonly busy: boolean;
  readonly confirmLabel: string;
  readonly variant?: "primary" | "destructive";
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

export function ConfirmDialog(props: ConfirmDialogProps): ReactElement {
  const id = useId();
  return (
    <Overlay
      className="modal"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-description`}
      onClose={props.busy ? undefined : props.onCancel}
    >
      <h2 id={`${id}-title`} className="title">
        {props.title}
      </h2>
      <p id={`${id}-description`} className="modal-description">
        {props.description}
      </p>
      {props.error === undefined ? undefined : (
        <div className="caption modal-error" role="alert">
          {messageOf(props.error)}
        </div>
      )}
      <div className="modal-actions">
        <Button variant="secondary" disabled={props.busy} onClick={props.onCancel}>
          Cancel
        </Button>
        <Button
          variant={props.variant ?? "destructive"}
          loading={props.busy}
          autoFocus
          onClick={props.onConfirm}
        >
          {props.confirmLabel}
        </Button>
      </div>
    </Overlay>
  );
}

interface SheetProps {
  readonly title: string;
  readonly description?: ReactNode;
  readonly footer?: ReactNode;
  readonly className?: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}

/** A dismissable panel: a bottom sheet on phones, a centered card on desktop. */
export function Sheet(props: SheetProps): ReactElement {
  const titleId = useId();
  return (
    <Overlay
      isSheet
      className={cn("stack sheet", props.className)}
      aria-labelledby={titleId}
      onClose={props.onClose}
    >
      <span className="sheet-grabber" aria-hidden="true" />
      <header className="sheet-header">
        <div className="stack sheet-heading">
          <strong id={titleId} className="title">
            {props.title}
          </strong>
          {props.description === undefined ? undefined : (
            <span className="caption">{props.description}</span>
          )}
        </div>
        <button
          type="button"
          className="tile tone-neutral sheet-close"
          aria-label="Close"
          onClick={props.onClose}
        >
          <X aria-hidden="true" />
        </button>
      </header>
      <div className="sheet-body">{props.children}</div>
      {props.footer === undefined ? undefined : (
        <footer className="sheet-footer">{props.footer}</footer>
      )}
    </Overlay>
  );
}

interface ExpandableTextareaProps
  extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "onChange" | "value"> {
  readonly label: string;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
}

export function ExpandableTextarea({
  label,
  value,
  onValueChange,
  className,
  disabled,
  id,
  rows,
  ...textareaProps
}: ExpandableTextareaProps): ReactElement {
  /** The text as it was when its full-screen editor was opened; undefined while that is not open. */
  const [expanded, setExpanded] = useState<string>();
  return (
    <>
      <div className="expandable">
        <textarea
          {...textareaProps}
          id={id}
          className={cn("control control-textarea", className)}
          value={value}
          rows={rows}
          disabled={disabled}
          onChange={(event) => onValueChange(event.currentTarget.value)}
        />
        <button
          type="button"
          className="tile tone-neutral expandable-button"
          aria-label={`Edit ${label} full screen`}
          title="Edit full screen"
          disabled={disabled}
          onClick={() => {
            // Whoever holds the text learns that it is being written from now on.
            onValueChange(value);
            setExpanded(value);
          }}
        >
          <Maximize2 aria-hidden="true" />
        </button>
      </div>
      {expanded === undefined ? undefined : (
        <FullscreenTextEditor
          label={label}
          initialValue={expanded}
          textareaProps={textareaProps}
          onApply={(nextValue) => {
            onValueChange(nextValue);
            setExpanded(undefined);
          }}
          onCancel={() => setExpanded(undefined)}
        />
      )}
    </>
  );
}

interface FullscreenTextEditorProps {
  readonly label: string;
  readonly initialValue: string;
  readonly textareaProps: Omit<
    TextareaHTMLAttributes<HTMLTextAreaElement>,
    "className" | "disabled" | "id" | "onChange" | "rows" | "value"
  >;
  readonly onApply: (value: string) => void;
  readonly onCancel: () => void;
}

function FullscreenTextEditor(props: FullscreenTextEditorProps): ReactElement {
  const [value, setValue] = useState(props.initialValue);
  const textareaId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const dirty = value !== props.initialValue;
  useUnsavedChanges(dirty);

  const close = (): void =>
    void discardDraft(dirty, props.onCancel, `Discard changes to ${props.label}?`);
  useModalChrome(close);

  useEffect(() => {
    const textarea = textareaRef.current;
    textarea?.focus();
    textarea?.setSelectionRange(props.initialValue.length, props.initialValue.length);
  }, [props.initialValue.length]);

  return (
    <section
      className="editor"
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${textareaId}-title`}
    >
      <header className="editor-header">
        <Button variant="plain" size="s" className="editor-close" onClick={close}>
          <X aria-hidden="true" />
          <span className="editor-closeLabel">Cancel</span>
        </Button>
        <div className="stack editor-heading">
          <strong id={`${textareaId}-title`} className="oneLine">
            {props.label}
          </strong>
          <span className="caption">{dirty ? "Draft not applied" : "Editing draft"}</span>
        </div>
        <Button size="s" className="editor-apply" onClick={() => props.onApply(value)}>
          <Check aria-hidden="true" />
          Apply
        </Button>
      </header>
      <div className="editor-body">
        <textarea
          {...props.textareaProps}
          ref={textareaRef}
          id={textareaId}
          className="editor-textarea"
          value={value}
          onChange={(event) => setValue(event.currentTarget.value)}
        />
      </div>
      <footer className="editor-footer">
        <span className="caption">
          {value.length.toLocaleString()}
          {props.textareaProps.maxLength === undefined
            ? " characters"
            : ` / ${Number(props.textareaProps.maxLength).toLocaleString()}`}
        </span>
        <span className="caption">
          Apply returns this draft to the form. Save the form to persist it.
        </span>
      </footer>
    </section>
  );
}
