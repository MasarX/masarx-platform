"use client";

import { useTranslations } from "next-intl";
import { cn, Dropdown, DropdownContent, DropdownItem, DropdownTrigger, useTheme } from "@masarx/ui/client";
import { Icon } from "../_kit";

const THEMES = ["system", "light", "dark", "hivis"] as const;

export const barButton =
  "inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--ui-radius-control)] text-ui-ink hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent lg:h-9 lg:w-9";

export function ThemeMenu({ className }: { className?: string }) {
  const t = useTranslations("portal.frame.theme");
  const { theme, setTheme } = useTheme();
  return (
    <Dropdown>
      <DropdownTrigger asChild>
        <button type="button" className={cn(barButton, className)} aria-label={t("label")} title={t("label")} data-testid="portal-theme-open">
          <Icon name="moon" size={18} />
        </button>
      </DropdownTrigger>
      <DropdownContent align="end">
        {THEMES.map((mode) => (
          <DropdownItem key={mode} role="menuitemradio" aria-checked={theme === mode} className="min-h-[44px] justify-between gap-3 md:min-h-[36px]" onSelect={() => setTheme(mode)}>
            {t(mode)}
            {theme === mode ? <Icon name="check" /> : null}
          </DropdownItem>
        ))}
      </DropdownContent>
    </Dropdown>
  );
}
