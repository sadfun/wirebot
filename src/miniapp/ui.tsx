/**
 * Presentational primitives shared by every screen: buttons, grouped lists
 * and rows, icon tiles and avatars, form fields, the segmented control,
 * chips, switches, and small status elements. Layout density (phone vs.
 * desktop) comes from the stylesheet.
 */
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
  type CSSProperties,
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

interface RowContent {
  readonly label: ReactNode;
  readonly detail?: ReactNode | undefined;
  readonly value?: ReactNode | undefined;
  readonly before?: ReactNode | undefined;
  readonly after?: ReactNode | undefined;
  readonly chevron?: boolean | undefined;
  readonly tone?: "primary" | "muted" | undefined;
  readonly className?: string | undefined;
}

/** What makes an element a list row, from what the row shows and what else the element takes. */
function rowProps<Props extends RowContent>(props: Props, isInteractive = false) {
  const { label, detail, value, before, after, chevron, tone, className, ...element } = props;
  return {
    ...element,
    className: cn(
      "row",
      isInteractive && "row-interactive",
      before !== undefined && "row-withIcon",
      tone && `row-${tone}`,
      className,
    ),
    children: (
      <>
        {before === undefined ? undefined : <span className="row-before">{before}</span>}
        <span className="row-copy">
          <span className="row-label">{label}</span>
          {detail === undefined ? undefined : <span className="row-detail">{detail}</span>}
        </span>
        {value === undefined ? undefined : <span className="row-value">{value}</span>}
        {after}
        {chevron ? <ChevronRight className="row-chevron" aria-hidden="true" /> : undefined}
      </>
    ),
  };
}

type RowLinkProps = RowContent &
  Omit<AnchorHTMLAttributes<HTMLAnchorElement>, keyof RowContent | "children">;

/** A tappable list row that navigates. */
export function RowLink(props: RowLinkProps): ReactElement {
  return <a {...rowProps(props, true)} />;
}

type RowButtonProps = RowContent &
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, keyof RowContent | "children">;

/** A tappable list row that performs an action. */
export const RowButton = forwardRef<HTMLButtonElement, RowButtonProps>(
  function RowButton(props, ref) {
    return <button ref={ref} type="button" {...rowProps(props, true)} />;
  },
);

/** A static list row (for example a status line). */
export function Row(props: RowContent): ReactElement {
  return <div {...rowProps(props)} />;
}

interface SwitchProps {
  readonly id?: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly "aria-label"?: string;
}

export function Switch({ checked, onChange, ...button }: SwitchProps): ReactElement {
  return (
    <button
      {...button}
      type="button"
      className="switch"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
    />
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
    <div className={cn("row", props.before !== undefined && "row-withIcon")}>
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
        onChange={props.onChange}
      />
    </div>
  );
}

interface BadgeProps {
  readonly tone?: "neutral" | "accent" | "success" | "warning" | "danger";
  /** Tells how something is now, behind a dot: "Signed in". */
  readonly state?: boolean;
  readonly children: ReactNode;
}

export function Badge({ tone = "neutral", state, children }: BadgeProps): ReactElement {
  return <span className={cn("badge", state && "badge-state", `tone-${tone}`)}>{children}</span>;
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
  /** The control it is the label of; none when there are several. */
  readonly htmlFor?: string | undefined;
  readonly hint?: ReactNode;
  readonly issue?: string | undefined;
  readonly className?: string;
  readonly children: ReactNode;
}

/** A labelled control with a hint below it. */
export function Field(props: FieldProps): ReactElement {
  return (
    <div className={cn("field", props.className)}>
      {props.htmlFor === undefined ? (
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

export interface ChoiceOption<Value extends string> {
  readonly value: Value;
  readonly label: string;
  /** What it is called where its label is short for it. */
  readonly name?: string;
}

interface ChoicesProps<Value extends string> {
  readonly className: string;
  /** What is chosen here, for who cannot see it. */
  readonly label: string;
  readonly options: readonly ChoiceOption<Value>[];
  readonly chosen: readonly Value[];
  readonly disabled?: boolean | undefined;
  readonly style?: CSSProperties;
  readonly onPick: (value: Value) => void;
}

/** Buttons beside each other, of which one is chosen, or several. */
export function Choices<Value extends string>(props: ChoicesProps<Value>): ReactElement {
  return (
    <fieldset className={props.className} style={props.style}>
      <legend className="srOnly">{props.label}</legend>
      {props.options.map(({ value, label, name }) => (
        <button
          key={value}
          type="button"
          aria-pressed={props.chosen.includes(value)}
          aria-label={name}
          disabled={props.disabled}
          onClick={() => props.onPick(value)}
        >
          {label}
        </button>
      ))}
    </fieldset>
  );
}

interface SegmentedProps<Value extends string> {
  readonly label: string;
  readonly options: readonly ChoiceOption<Value>[];
  readonly value: Value;
  readonly disabled?: boolean;
  readonly onChange: (value: Value) => void;
}

/** Equal segments with a thumb that slides to the chosen one. */
export function Segmented<Value extends string>(props: SegmentedProps<Value>): ReactElement {
  const { label, options, value, disabled, onChange } = props;
  const at = options.findIndex((option) => option.value === value);
  return (
    <Choices
      className="segmented"
      style={{ "--count": options.length, "--at": at } as CSSProperties}
      chosen={[value]}
      onPick={onChange}
      {...{ label, options, disabled }}
    />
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

const noticeIcons = { success: CircleCheck, warning: TriangleAlert, danger: CircleAlert };

interface NoticeProps {
  readonly tone: keyof typeof noticeIcons;
  readonly children: ReactNode;
}

/** A one-line status message shown at the top of a screen. */
export function Notice({ tone, children }: NoticeProps): ReactElement {
  const Icon = noticeIcons[tone];
  return (
    <div className={`notice tone-${tone}`} role={tone === "danger" ? "alert" : "status"}>
      <Icon aria-hidden="true" />
      <span>{children}</span>
    </div>
  );
}

/** Why something asked of Wirebot did not work, if it did not. */
export function Failure({ error }: { readonly error: unknown }): ReactElement | undefined {
  return error === undefined ? undefined : <Notice tone="danger">{messageOf(error)}</Notice>;
}

interface BannerProps {
  readonly header: string;
  readonly reason: string;
}

/** What could not be shown, in its place, and why. */
export function Banner({ header, reason }: BannerProps): ReactElement {
  return (
    <div className="notice notice-large banner tone-danger" role="alert">
      <CircleAlert aria-hidden="true" />
      <div>
        <strong>{header}</strong>
        {reason}
      </div>
    </div>
  );
}

interface PlaceholderProps extends HTMLAttributes<HTMLDivElement> {
  readonly header: ReactNode;
  readonly icon?: LucideIcon;
  readonly tone?: "accent" | "danger";
  readonly description?: ReactNode;
  readonly action?: ReactNode;
}

/** A centered empty or waiting state: an icon, a line, a sentence, an action. */
export function Placeholder({
  header,
  icon: Icon,
  tone = "accent",
  description,
  action,
  className,
  children,
  ...props
}: PlaceholderProps): ReactElement {
  return (
    <div className={cn("placeholder", className)} {...props}>
      {Icon === undefined ? undefined : (
        <span className={`placeholder-icon tone-${tone}`} aria-hidden="true">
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
          tone="danger"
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
