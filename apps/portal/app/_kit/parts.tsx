import * as React from "react";
import Link from "next/link";
import { cn } from "../../../../packages/ui/src/utils";
import { Icon, type IconName } from "./icons";

const ring =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent focus-visible:ring-offset-2 focus-visible:ring-offset-ui-paper";

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

const toneClasses: Record<Tone, string> = {
  neutral: "bg-ui-highlight text-ui-muted",
  info: "bg-ui-info-soft text-ui-info-soft-ink",
  success: "bg-ui-success-soft text-ui-success-soft-ink",
  warning: "bg-ui-warning-soft text-ui-warning-soft-ink",
  danger: "bg-ui-danger-soft text-ui-danger-soft-ink",
};

/** Status chip: always words, colour only supports them. */
export function Chip({ tone = "neutral", className, children }: { tone?: Tone; className?: string; children: React.ReactNode }) {
  return (
    <span className={cn("inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-xs font-medium", toneClasses[tone], className)}>
      {children}
    </span>
  );
}

const buttonKinds = {
  main: "bg-ui-action text-ui-action-ink hover:bg-ui-action-hover",
  line: "border border-ui-border-strong bg-ui-surface text-ui-ink hover:bg-ui-highlight",
  quiet: "text-ui-ink hover:bg-ui-highlight",
  danger: "bg-ui-danger text-ui-danger-ink hover:opacity-90",
} as const;

export type ButtonKind = keyof typeof buttonKinds;

export function buttonClasses(kind: ButtonKind = "line", size: "sm" | "md" = "md") {
  return cn(
    "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-[var(--ui-radius-control)] text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50",
    size === "sm" ? "min-h-[44px] px-3 md:min-h-[32px]" : "min-h-[44px] px-4 md:min-h-[38px]",
    ring,
    buttonKinds[kind]
  );
}

type ActionProps = { kind?: ButtonKind; size?: "sm" | "md"; icon?: IconName };

/** Use one `main` action per screen. */
export const ActionButton = React.forwardRef<
  HTMLButtonElement,
  ActionProps & React.ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean }
>(function ActionButton({ kind, size, icon, busy, disabled, className, children, ...props }, ref) {
  return (
    <button ref={ref} type="button" className={cn(buttonClasses(kind, size), className)} disabled={disabled || busy} aria-busy={busy || undefined} {...props}>
      {busy ? (
        <span aria-hidden className="h-4 w-4 rounded-full border-2 border-current border-r-transparent motion-safe:animate-spin" />
      ) : icon ? (
        <Icon name={icon} />
      ) : null}
      {children}
    </button>
  );
});

export function ActionLink({ kind, size, icon, className, children, ...props }: ActionProps & React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return (
    <Link className={cn(buttonClasses(kind, size), "no-underline", className)} {...props}>
      {icon ? <Icon name={icon} /> : null}
      {children}
    </Link>
  );
}

/** Page title row: back, title, status, actions. The title is the menu word or the record's own name. */
export function PageHead({
  title,
  sub,
  status,
  actions,
  back,
}: {
  title: React.ReactNode;
  sub?: React.ReactNode;
  status?: React.ReactNode;
  actions?: React.ReactNode;
  back?: { href: string; label: string };
}) {
  return (
    <div className="flex min-h-[40px] flex-wrap items-center gap-x-3 gap-y-2">
      {back ? (
        <Link href={back.href} aria-label={back.label} title={back.label} className={cn("-me-1.5 -ms-3 inline-flex h-11 w-11 items-center justify-center rounded-[var(--ui-radius-control)] text-ui-ink hover:bg-ui-highlight md:-me-1 md:-ms-2 md:h-9 md:w-9", ring)}>
          <Icon name="back" size={18} />
        </Link>
      ) : null}
      <div className="min-w-0 flex-1 basis-48">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="min-w-0 break-words text-[22px] font-semibold leading-tight text-ui-ink md:text-2xl">{title}</h1>
          {status}
        </div>
        {sub ? <div className="mt-0.5 text-[13px] text-ui-subtle">{sub}</div> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2 max-md:w-full max-md:[&>*]:flex-1">{actions}</div> : null}
    </div>
  );
}

/** Every Portal screen sits in one of these: same spacing on every page. */
export function Screen({ children, narrow, ...props }: { children: React.ReactNode; narrow?: boolean } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div {...props} className={cn("flex flex-col gap-4 text-sm text-ui-ink", narrow && "mx-auto w-full max-w-3xl", props.className)}>
      {children}
    </div>
  );
}

export function Card({ title, actions, children, flush, className, ...props }: { title?: React.ReactNode; actions?: React.ReactNode; flush?: boolean } & Omit<React.HTMLAttributes<HTMLElement>, "title">) {
  return (
    <section {...props} className={cn("rounded-2xl border border-ui-border bg-ui-surface", !flush && "p-4", className)}>
      {title || actions ? (
        <div className={cn("flex min-h-[24px] flex-wrap items-center gap-2", flush ? "px-4 pb-2 pt-4" : "mb-3")}>
          {title ? <h2 className="min-w-0 flex-1 text-[15px] font-semibold">{title}</h2> : null}
          {actions}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** Label and value pairs. Values that are IDs, times or amounts are isolated so they read correctly in Arabic. */
export function Facts({ items, className }: { items: { label: React.ReactNode; value: React.ReactNode; mono?: boolean }[]; className?: string }) {
  return (
    <dl className={cn("divide-y divide-ui-border/60", className)}>
      {items.map((item, index) => (
        <div key={index} className="flex gap-3 py-2">
          <dt className="w-28 shrink-0 text-ui-subtle md:w-32">{item.label}</dt>
          <dd className={cn("min-w-0 break-words", item.mono && "font-mono text-[13px] tabular-nums")}>
            <bdi>{item.value}</bdi>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Main column with a side column that drops below it on small screens. */
export function Split({ main, side }: { main: React.ReactNode; side: React.ReactNode }) {
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
      <div className="flex min-w-0 flex-col gap-4">{main}</div>
      <div className="flex min-w-0 flex-col gap-4">{side}</div>
    </div>
  );
}

/** IDs, versions and raw data go here, closed, never in the page itself. */
export function Technical({ label, children, ...props }: { label: string } & Omit<React.DetailsHTMLAttributes<HTMLDetailsElement>, "className">) {
  return (
    <details {...props} className="rounded-2xl border border-ui-border bg-ui-surface">
      <summary className={cn("flex min-h-[44px] cursor-pointer items-center px-4 font-medium text-ui-muted", ring)}>{label}</summary>
      <div className="border-t border-ui-border px-4 pb-3 pt-1">{children}</div>
    </details>
  );
}

export function Notice({ tone = "info", icon = "alert", children, actions, ...props }: { tone?: Tone; icon?: IconName; actions?: React.ReactNode } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div {...props} className={cn("flex flex-wrap items-center gap-3 rounded-2xl px-4 py-3", toneClasses[tone], props.className)}>
      <Icon name={icon} size={18} />
      <div className="min-w-0 flex-1 basis-48">{children}</div>
      {actions}
    </div>
  );
}

/** Short facts on one line. Each keeps its own direction, so the order also reads right in Arabic. */
export function Joined({ parts }: { parts: unknown[] }) {
  return parts.filter(Boolean).map((part, index) => (
    <React.Fragment key={index}>
      {index ? " · " : null}
      <bdi>{String(part)}</bdi>
    </React.Fragment>
  ));
}

/** A grey bar where words will be. Hidden from screen readers: say "loading" once on the box around it. */
export function Pulse({ className, style }: { className?: string; style?: React.CSSProperties }) {
  return <span aria-hidden style={style} className={cn("block rounded bg-ui-highlight motion-safe:animate-pulse", className)} />;
}

/** The rows of a list before they arrive, as tall as the real ones so nothing jumps. */
export function LoadingRows({ rows = 8 }: { rows?: number }) {
  return (
    <div aria-hidden>
      <div className="h-9 border-b border-ui-border bg-ui-highlight/60 max-md:hidden" />
      {Array.from({ length: rows }, (_, row) => (
        <div key={row} className="flex h-[73px] items-center gap-6 border-b border-ui-border/70 px-4 md:h-11">
          <Pulse className="h-3 max-md:hidden md:w-28" />
          <div className="flex flex-1 flex-col gap-3">
            <Pulse className="h-3" style={{ width: `${62 - ((row * 13) % 30)}%` }} />
            <Pulse className="h-3 md:hidden" style={{ width: `${40 - ((row * 7) % 15)}%` }} />
          </div>
          <Pulse className="h-5 w-20 rounded-full" />
        </div>
      ))}
    </div>
  );
}

/** Nothing to show, said plainly, with the one thing to do next. */
export function Blank({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 px-4 py-12 text-center text-ui-muted">
      <div>{children}</div>
      {action}
    </div>
  );
}

/** Label above, field, then help or an error the field points at. */
export function Field({ label, hint, error, optional, children, htmlFor, className }: { label: React.ReactNode; hint?: React.ReactNode; error?: React.ReactNode; optional?: React.ReactNode; htmlFor: string; className?: string; children: React.ReactElement<Record<string, unknown>> }) {
  const noteId = `${htmlFor}-note`;
  const note = error ?? hint;
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <label htmlFor={htmlFor} className="font-medium">
        {label}
        {/* The space keeps the last Arabic letter from joining the next word. */}
        {optional ? <> <span className="ms-0.5 font-normal text-ui-subtle">{optional}</span></> : null}
      </label>
      {React.cloneElement(children, { id: htmlFor, "aria-describedby": note ? noteId : undefined, "aria-invalid": error ? true : undefined })}
      {note ? (
        <p id={noteId} role={error ? "alert" : undefined} className={cn("text-[13px]", error ? "text-ui-danger" : "text-ui-subtle")}>
          {note}
        </p>
      ) : null}
    </div>
  );
}

export const fieldClasses = cn(
  "min-h-[44px] w-full rounded-[var(--ui-radius-control)] border border-ui-border-field bg-ui-surface px-3 text-base text-ui-ink placeholder:text-ui-subtle aria-[invalid=true]:border-ui-danger disabled:opacity-60 md:text-sm",
  ring
);

/** One radio drawn as a card. Give every card of a group the same `name` and put them in a fieldset with a legend. */
export function Choice({ label, hint, className, ...props }: { label: React.ReactNode; hint?: React.ReactNode } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "type">) {
  return (
    <label
      className={cn(
        "flex min-h-[44px] cursor-pointer items-start gap-3 rounded-[var(--ui-radius-control)] border border-ui-border-strong bg-ui-surface px-3 py-2.5 hover:bg-ui-highlight",
        "has-[:checked]:border-ui-accent has-[:checked]:bg-ui-accent-soft has-[:checked]:text-ui-accent-soft-ink",
        "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ui-accent has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-ui-paper",
        "has-[:disabled]:cursor-not-allowed has-[:disabled]:bg-ui-highlight has-[:disabled]:text-ui-muted",
        className
      )}
    >
      <input type="radio" className="mt-0.5 h-4 w-4 shrink-0 accent-[rgb(var(--ui-accent))] focus:outline-none" {...props} />
      <span className="min-w-0">
        <span className="block font-medium">{label}</span>
        {hint ? <span className="mt-0.5 block text-[13px] opacity-90">{hint}</span> : null}
      </span>
    </label>
  );
}
