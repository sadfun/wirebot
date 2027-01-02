/**
 * Presentational primitives shared by every screen: buttons, grouped lists
 * and rows, icon tiles and avatars, form fields, the segmented control,
 * chips, switches, and small status elements. Layout density (phone vs.
 * desktop) comes from the stylesheet.
 */
import * as SwitchPrimitive from "@radix-ui/react-switch";
import {
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Copy,
  LoaderCircle,
  type LucideIcon,
  Search,
  TriangleAlert,
} from "lucide-react";
import {
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  forwardRef,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactElement,
  type ReactNode,
  useState,
} from "react";
import { cn } from "./cn.js";
import { providerMarks } from "./provider-marks.js";
import { messageOf } from "./shared.js";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: "primary" | "secondary" | "plain" | "destructive" | "danger";
  readonly size?: "s" | "m" | "l";
  readonly stretched?: boolean;
  readonly loading?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { className, variant, size, stretched, loading, children, disabled, type, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type ?? "button"}
      className={cn(
        "btn",
        `btn-${variant ?? "primary"}`,
        `btn-${size ?? "m"}`,
        stretched && "btn-stretched",
        className,
      )}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading ? <LoaderCircle className="btn-spinner" aria-hidden="true" /> : undefined}
      {children}
    </button>
  );
});

/** A link styled as a button, for actions that navigate. */
export function ButtonLink({
  className,
  variant,
  size,
  children,
  ...props
}: AnchorHTMLAttributes<HTMLAnchorElement> & {
  readonly variant?: "primary" | "secondary";
  readonly size?: "s" | "m" | "l";
}): ReactElement {
  return (
    <a
      className={cn("btn", `btn-${variant ?? "primary"}`, `btn-${size ?? "m"}`, className)}
      {...props}
    >
      {children}
    </a>
  );
}

/** A grouped list card; rows separate themselves with inset rules. */
export function Group({
  className,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement>): ReactElement {
  return (
    <div className={cn("group", className)} {...props}>
      {children}
    </div>
  );
}

export type Tone = "blue" | "violet" | "amber" | "green" | "coral" | "teal" | "gray";

/** A small rounded square with a tinted icon, leading a row. */
export function IconTile({
  icon: Icon,
  tone,
  className,
}: {
  readonly icon: LucideIcon;
  readonly tone: Tone;
  readonly className?: string;
}): ReactElement {
  return (
    <span className={cn("tile", `tone-${tone}`, className)} aria-hidden="true">
      <Icon />
    </span>
  );
}

const avatarTones: readonly Tone[] = ["blue", "violet", "amber", "green", "coral", "teal"];

/**
 * A provider's mark, or its monogram for one without: the monogram's tint follows
 * the provider's id, so it is the same on every page.
 */
export function Avatar({
  id,
  name,
  size,
  className,
}: {
  readonly id: string;
  readonly name: string;
  readonly size?: "m" | "l";
  readonly className?: string;
}): ReactElement {
  const Mark = providerMarks[id];
  if (Mark !== undefined) {
    return (
      <span className={cn("avatar", "avatar-mark", size === "l" && "avatar-l")} aria-hidden="true">
        <Mark />
      </span>
    );
  }
  let sum = 0;
  for (const character of id) sum += character.charCodeAt(0);
  const tone = avatarTones[sum % avatarTones.length] ?? "blue";
  return (
    <span
      className={cn("avatar", `tone-${tone}`, size === "l" && "avatar-l", className)}
      aria-hidden="true"
    >
      {monogram(name)}
    </span>
  );
}

/** Two letters, since providers' names often share the first one. */
function monogram(name: string): string {
  const letters = [...name.replace(/[^\p{L}\p{N}]/gu, "")];
  return `${(letters[0] ?? "?").toUpperCase()}${(letters[1] ?? "").toLowerCase()}`;
}

interface RowContentProps {
  readonly label: ReactNode;
  readonly detail?: ReactNode | undefined;
  readonly value?: ReactNode | undefined;
  readonly before?: ReactNode | undefined;
  readonly after?: ReactNode | undefined;
  readonly chevron?: boolean | undefined;
  readonly tone?: "default" | "primary" | "muted" | "danger" | undefined;
}

function RowContent(props: RowContentProps): ReactElement {
  return (
    <>
      {props.before === undefined ? undefined : <span className="row-before">{props.before}</span>}
      <span className="row-copy">
        <span className="row-label">{props.label}</span>
        {props.detail === undefined ? undefined : (
          <span className="row-detail">{props.detail}</span>
        )}
      </span>
      {props.value === undefined ? undefined : <span className="row-value">{props.value}</span>}
      {props.after}
      {props.chevron === true ? (
        <ChevronRight className="row-chevron" aria-hidden="true" />
      ) : undefined}
    </>
  );
}

function rowClass(props: RowContentProps, interactive: boolean, className?: string): string {
  return cn(
    "row",
    interactive && "row-interactive",
    props.before !== undefined && "row-withIcon",
    props.tone && `row-${props.tone}`,
    className,
  );
}

type RowLinkProps = RowContentProps &
  Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "children" | "value"> & { readonly href: string };

/** A tappable list row that navigates. */
export function RowLink({
  label,
  detail,
  value,
  before,
  after,
  chevron,
  tone,
  className,
  ...props
}: RowLinkProps): ReactElement {
  const content = { label, detail, value, before, after, chevron, tone };
  return (
    <a className={rowClass(content, true, className)} {...props}>
      <RowContent {...content} />
    </a>
  );
}

type RowButtonProps = RowContentProps &
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "value">;

/** A tappable list row that performs an action. */
export const RowButton = forwardRef<HTMLButtonElement, RowButtonProps>(function RowButton(
  { label, detail, value, before, after, chevron, tone, className, type, ...props },
  ref,
) {
  const content = { label, detail, value, before, after, chevron, tone };
  return (
    <button
      ref={ref}
      type={type ?? "button"}
      className={rowClass(content, true, className)}
      {...props}
    >
      <RowContent {...content} />
    </button>
  );
});

/** A static list row (for example a status line). */
export function Row({
  label,
  detail,
  value,
  before,
  after,
  chevron: _chevron,
  tone,
  className,
  ...props
}: RowContentProps & Omit<HTMLAttributes<HTMLDivElement>, "children">): ReactElement {
  const content = { label, detail, value, before, after, tone };
  return (
    <div className={rowClass(content, false, className)} {...props}>
      <RowContent {...content} />
    </div>
  );
}

interface SwitchProps {
  readonly id?: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly size?: "m" | "s";
  readonly onCheckedChange: (checked: boolean) => void;
  readonly "aria-label"?: string;
}

export function Switch(props: SwitchProps): ReactElement {
  return (
    <SwitchPrimitive.Root
      id={props.id}
      checked={props.checked}
      disabled={props.disabled === true}
      onCheckedChange={props.onCheckedChange}
      aria-label={props["aria-label"]}
      className={cn("switch", props.size === "s" && "switch-s")}
    >
      <SwitchPrimitive.Thumb className="switch-thumb" />
    </SwitchPrimitive.Root>
  );
}

interface ToggleRowProps {
  readonly id: string;
  readonly label: ReactNode;
  readonly detail?: ReactNode;
  readonly before?: ReactNode;
  readonly error?: boolean;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly onChange: (checked: boolean) => void;
}

/** A list row whose action is a switch; the label is the switch's label. */
export function ToggleRow(props: ToggleRowProps): ReactElement {
  return (
    <div className={cn("row row-toggle", props.before !== undefined && "row-withIcon")}>
      {props.before === undefined ? undefined : <span className="row-before">{props.before}</span>}
      <label className="row-copy" htmlFor={props.id}>
        <span className="row-label">{props.label}</span>
        {props.detail === undefined ? undefined : (
          <span className={cn("row-detail", props.error && "text-danger")}>{props.detail}</span>
        )}
      </label>
      {props.busy ? <Spinner /> : undefined}
      <Switch
        id={props.id}
        checked={props.checked}
        disabled={props.disabled === true || props.busy === true}
        onCheckedChange={props.onChange}
      />
    </div>
  );
}

export function Badge({
  tone,
  children,
}: {
  readonly tone?: "neutral" | "accent" | "success" | "warning" | "danger";
  readonly children: ReactNode;
}): ReactElement {
  return <span className={cn("badge", `badge-${tone ?? "neutral"}`)}>{children}</span>;
}

/** A short state with a colored dot: "Signed in", "Paused"… */
export function StatusPill({
  tone,
  children,
}: {
  readonly tone: "success" | "warning" | "danger" | "neutral";
  readonly children: ReactNode;
}): ReactElement {
  return (
    <span className={cn("statusPill", `statusPill-${tone}`)}>
      <span className="statusPill-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

/** A command to send the bot, which a tap copies. */
export function CommandChip({ command }: { readonly command: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    void navigator.clipboard
      ?.writeText(command)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1_600);
      })
      .catch(() => undefined);
  };
  const Icon = copied ? Check : Copy;
  return (
    <button
      type="button"
      className="commandChip"
      aria-label={`Copy ${command}`}
      title="Copy"
      onClick={copy}
    >
      <code>{command}</code>
      <Icon aria-hidden="true" />
    </button>
  );
}

interface FieldProps {
  readonly label: ReactNode;
  readonly htmlFor?: string | undefined;
  /** Rendered as a label element only when the control can be labelled. */
  readonly as?: "label" | "span";
  readonly hint?: ReactNode;
  readonly issue?: string | undefined;
  readonly className?: string;
  readonly children: ReactNode;
}

/** A labelled control with a hint below it. */
export function Field(props: FieldProps): ReactElement {
  return (
    <div className={cn("field", props.className)}>
      {props.as === "span" || props.htmlFor === undefined ? (
        <span className="field-label">{props.label}</span>
      ) : (
        <label className="field-label" htmlFor={props.htmlFor}>
          {props.label}
        </label>
      )}
      {props.children}
      {props.issue !== undefined ? (
        <div className="field-hint field-issue" role="alert">
          {props.issue}
        </div>
      ) : props.hint === undefined ? undefined : (
        <div className="field-hint">{props.hint}</div>
      )}
    </div>
  );
}

interface ChoiceOption<Value extends string> {
  readonly value: Value;
  readonly label: string;
}

interface SegmentedProps<Value extends string> {
  readonly options: readonly ChoiceOption<Value>[];
  readonly value: Value;
  readonly disabled?: boolean;
  readonly "aria-label"?: string;
  readonly onChange: (value: Value) => void;
}

/** Equal segments with a thumb that slides to the chosen one. */
export function Segmented<Value extends string>(props: SegmentedProps<Value>): ReactElement {
  const count = props.options.length;
  const index = props.options.findIndex((option) => option.value === props.value);
  return (
    <fieldset
      className="segmented"
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
    >
      {props["aria-label"] === undefined ? undefined : (
        <legend className="srOnly">{props["aria-label"]}</legend>
      )}
      {index < 0 ? undefined : (
        <span
          className="segmented-thumb"
          aria-hidden="true"
          style={{
            width: `calc((100% - 6px) / ${count})`,
            transform: `translateX(${index * 100}%)`,
          }}
        />
      )}
      {props.options.map((option) => {
        const selected = option.value === props.value;
        return (
          <button
            key={option.value}
            type="button"
            className={cn("segmented-item", selected && "segmented-selected")}
            aria-pressed={selected}
            disabled={props.disabled}
            onClick={() => props.onChange(option.value)}
          >
            {option.label}
          </button>
        );
      })}
    </fieldset>
  );
}

/** Wrapping pills, one of which is chosen. */
export function Chips<Value extends string>(props: SegmentedProps<Value>): ReactElement {
  return (
    <fieldset className="chips">
      {props["aria-label"] === undefined ? undefined : (
        <legend className="srOnly">{props["aria-label"]}</legend>
      )}
      {props.options.map((option) => {
        const selected = option.value === props.value;
        return (
          <button
            key={option.value}
            type="button"
            className={cn("chip", selected && "chip-selected")}
            aria-pressed={selected}
            disabled={props.disabled}
            onClick={() => props.onChange(option.value)}
          >
            {option.label}
          </button>
        );
      })}
    </fieldset>
  );
}

export function SearchField(props: InputHTMLAttributes<HTMLInputElement>): ReactElement {
  const { className, ...rest } = props;
  return (
    <div className={cn("search", className)}>
      <Search className="search-icon" aria-hidden="true" />
      <input type="search" className="search-input" autoComplete="off" {...rest} />
    </div>
  );
}

interface SectionLabelProps {
  readonly children: ReactNode;
  readonly action?: ReactNode;
}

/** A small caption above a group, optionally with a trailing action. */
export function SectionLabel({ children, action }: SectionLabelProps): ReactElement {
  return (
    <div className="sectionLabel">
      <span>{children}</span>
      {action}
    </div>
  );
}

export function Hint({
  className,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement>): ReactElement {
  return (
    <div className={cn("hint", className)} {...props}>
      {children}
    </div>
  );
}

interface NoticeProps {
  readonly tone: "success" | "warning" | "error";
  readonly children: ReactNode;
}

/** A one-line status message shown at the top of a screen. */
export function Notice({ tone, children }: NoticeProps): ReactElement {
  const Icon = tone === "success" ? CircleCheck : tone === "warning" ? TriangleAlert : CircleAlert;
  return (
    <div className={`notice notice-${tone}`} role={tone === "error" ? "alert" : "status"}>
      <Icon className="notice-icon" aria-hidden="true" />
      <span>{children}</span>
    </div>
  );
}

/** Why something asked of Wirebot did not work, if it did not. */
export function Failure({ error }: { readonly error: unknown }): ReactElement | undefined {
  return error === undefined ? undefined : <Notice tone="error">{messageOf(error)}</Notice>;
}

interface BannerProps extends HTMLAttributes<HTMLDivElement> {
  readonly header: ReactNode;
  readonly subheader?: ReactNode;
}

export function Banner({
  header,
  subheader,
  className,
  children,
  ...props
}: BannerProps): ReactElement {
  return (
    <div className={cn("banner", className)} role="alert" {...props}>
      <CircleAlert className="banner-icon" aria-hidden="true" />
      <div className="banner-copy">
        <div className="banner-header">{header}</div>
        {subheader === undefined ? undefined : <div className="banner-body">{subheader}</div>}
        {children === undefined ? undefined : <div className="banner-actions">{children}</div>}
      </div>
    </div>
  );
}

interface PlaceholderProps extends HTMLAttributes<HTMLDivElement> {
  readonly header: ReactNode;
  readonly icon?: LucideIcon;
  readonly description?: ReactNode;
  readonly action?: ReactNode;
}

/** A centered empty or waiting state: an icon, a line, a sentence, an action. */
export function Placeholder({
  header,
  icon: Icon,
  description,
  action,
  className,
  children,
  ...props
}: PlaceholderProps): ReactElement {
  return (
    <div className={cn("placeholder", className)} {...props}>
      {Icon === undefined ? undefined : (
        <span className="placeholder-icon" aria-hidden="true">
          <Icon />
        </span>
      )}
      {children}
      <div className="placeholder-header">{header}</div>
      {description === undefined ? undefined : (
        <div className="placeholder-description">{description}</div>
      )}
      {action === undefined ? undefined : <div className="placeholder-action">{action}</div>}
    </div>
  );
}

interface SpinnerProps extends HTMLAttributes<SVGSVGElement> {
  readonly size?: "m" | "l";
}

export function Spinner({ size = "m", className, ...props }: SpinnerProps): ReactElement {
  return (
    <LoaderCircle
      className={cn("spinner", size === "l" && "spinner-l", className)}
      aria-label="Loading"
      {...props}
    />
  );
}

export interface LoadingStateProps {
  readonly loading: string;
  readonly description?: string;
  /** Why it did not come, if it did not, and what to say then. */
  readonly error: unknown;
  readonly failed: string;
  readonly onRetry: () => void;
}

/** Something on its way, or that did not come, in the middle of the screen. */
export function LoadingState(props: LoadingStateProps): ReactElement {
  return (
    <div className="loadingState">
      {props.error === undefined ? (
        <Placeholder header={props.loading} description={props.description}>
          <Spinner size="l" />
        </Placeholder>
      ) : (
        <Placeholder
          icon={CircleAlert}
          className="placeholder-error"
          header={props.failed}
          description={messageOf(props.error)}
          action={
            <Button variant="secondary" onClick={props.onRetry}>
              Try again
            </Button>
          }
        />
      )}
    </div>
  );
}

export function Caption({
  className,
  children,
  ...props
}: HTMLAttributes<HTMLSpanElement>): ReactElement {
  return (
    <span className={cn("caption", className)} {...props}>
      {children}
    </span>
  );
}
