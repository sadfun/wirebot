/**
 * A list row that picks one of several values: a bottom sheet of the
 * choices on phones, a menu anchored to the row on desktop. It replaces the
 * platform select, whose look differs on every system Telegram runs on.
 */
import { Check, ChevronsUpDown } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "./cn.js";
import { Sheet } from "./dialogs.js";
import { useDesktop } from "./layout.js";
import { RowButton, Spinner } from "./ui.js";

export interface PickerOption {
  readonly value: string;
  readonly label: string;
}

interface ChoiceRowProps {
  readonly label: string;
  readonly description?: string | undefined;
  readonly before?: ReactNode;
  readonly options: readonly PickerOption[];
  readonly value: string | undefined;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly error?: string | undefined;
  readonly onChange: (value: string) => void;
}

export function ChoiceRow(props: ChoiceRowProps): ReactElement {
  const desktop = useDesktop();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const current = props.options.find((option) => option.value === props.value)?.label;
  const pick = (value: string): void => {
    setOpen(false);
    if (value !== props.value) props.onChange(value);
  };
  const list = (
    <OptionList options={props.options} value={props.value} label={props.label} onPick={pick} />
  );
  return (
    <>
      <RowButton
        ref={anchor}
        before={props.before}
        label={props.label}
        detail={
          props.error === undefined ? undefined : <span className="text-danger">{props.error}</span>
        }
        value={props.busy ? <Spinner /> : (current ?? "Choose…")}
        after={<ChevronsUpDown className="row-chevron" aria-hidden="true" />}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={props.disabled}
        onClick={() => setOpen(true)}
      />
      {!open ? undefined : desktop && anchor.current !== null ? (
        <Menu anchor={anchor.current} onClose={() => setOpen(false)}>
          {list}
        </Menu>
      ) : (
        <Sheet
          title={props.label}
          description={props.description}
          className="sheet-picker"
          onClose={() => setOpen(false)}
        >
          {list}
        </Sheet>
      )}
    </>
  );
}

interface OptionListProps {
  readonly options: readonly PickerOption[];
  readonly value: string | undefined;
  readonly label: string;
  readonly onPick: (value: string) => void;
}

/** The choices as a listbox; arrows move between them and the chosen one has focus first. */
function OptionList(props: OptionListProps): ReactElement {
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // After the menu has its place, or the sheet is visible: a hidden element takes no focus.
    const frame = window.requestAnimationFrame(() => {
      const list = listRef.current;
      const selected = list?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
      (selected ?? list?.querySelector<HTMLButtonElement>("button"))?.focus({
        preventScroll: true,
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);
  const move = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const buttons = [...(listRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowDown" ? index + 1 : index - 1;
    buttons[(next + buttons.length) % buttons.length]?.focus();
  };
  return (
    <div
      ref={listRef}
      className="options"
      role="listbox"
      aria-label={props.label}
      tabIndex={-1}
      onKeyDown={move}
    >
      {props.options.map((option) => {
        const selected = option.value === props.value;
        return (
          <button
            key={option.value}
            type="button"
            role="option"
            aria-selected={selected}
            className={cn("option", selected && "option-selected")}
            onClick={() => props.onPick(option.value)}
          >
            <span className="option-label">{option.label}</span>
            {selected ? <Check className="option-check" aria-hidden="true" /> : undefined}
          </button>
        );
      })}
    </div>
  );
}

const menuGap = 6;
const menuMaxHeight = 340;

/** A popover under (or over) its anchor's trailing edge; outside clicks, Escape and scrolling close it. */
function Menu({
  anchor,
  onClose,
  children,
}: {
  readonly anchor: HTMLElement;
  readonly onClose: () => void;
  readonly children: ReactNode;
}): ReactElement {
  const menuRef = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" });
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    const rect = anchor.getBoundingClientRect();
    const height = Math.min(menuRef.current?.scrollHeight ?? menuMaxHeight, menuMaxHeight);
    const width = Math.min(Math.max(rect.width * 0.55, 240), 340);
    const below = window.innerHeight - rect.bottom - menuGap;
    const top = below >= height ? rect.bottom + menuGap : Math.max(8, rect.top - menuGap - height);
    setStyle({ top, left: Math.max(8, rect.right - width), width });
  }, [anchor]);

  useEffect(() => {
    const close = (): void => onCloseRef.current();
    const onPointer = (event: MouseEvent): void => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !anchor.contains(target)) close();
    };
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") {
        close();
        anchor.focus();
      }
    };
    const onScroll = (event: Event): void => {
      if (!menuRef.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [anchor]);

  return createPortal(
    <div ref={menuRef} className="menu" style={style}>
      {children}
    </div>,
    document.body,
  );
}
