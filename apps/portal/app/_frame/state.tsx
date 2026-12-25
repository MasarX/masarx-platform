import * as React from "react";
import { Icon, type IconName } from "../_kit";

/** One plain sentence, what to do next, and the button for it. Used when a whole page has nothing else to show. */
export function PageState({ icon, title, children, actions, ...props }: { icon: IconName; title: string; actions?: React.ReactNode } & React.HTMLAttributes<HTMLElement>) {
  return (
    <section {...props} className="mx-auto mt-6 flex w-full max-w-lg lg:mt-14 flex-col items-center gap-3 rounded-2xl border border-ui-border bg-ui-surface px-6 py-12 text-center text-sm text-ui-ink">
      <Icon name={icon} size={32} className="text-ui-subtle" />
      <h1 className="text-lg font-semibold">{title}</h1>
      <div className="text-ui-muted">{children}</div>
      {actions ? <div className="mt-2 flex flex-wrap justify-center gap-2">{actions}</div> : null}
    </section>
  );
}
