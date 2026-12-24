"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { focusRingClasses } from "./form-classes";
import { createUiTranslator, resolveUiLocale } from "./i18n";
import {
  isActivePath,
  type NavigationItem,
  type NavigationSection,
} from "./navigation";
import { normalizePath } from "./navigation-paths";
import { formatReferenceValue } from "./resource-utils";
import { useUiNavigation } from "./ui-navigation-context";
import {
  isTrustedUrl,
  resolveSafeAppBasePath,
  resolveSafeHref,
} from "./url-guard";
import { cn } from "./utils";

type BreadcrumbMatch = {
  section: NavigationSection;
  trail: NavigationItem[];
  tail: Array<{ label: string; href: string | null }>;
} | null;

type BreadcrumbSegment = {
  key: string;
  label: string;
  href: string | null;
  isCurrent: boolean;
};

export type BreadcrumbsProps = {
  appBasePath?: string;
  navigationSections?: NavigationSection[];
  className?: string;
  testIdPrefix?: string | null;
  "data-testid"?: string;
};

const BREADCRUMB_SEGMENT_KEYS = new Set([
  "new",
  "edit",
  "invite",
  "request",
  "manage",
  "install",
  "publish",
  "decide",
]);

function buildBreadcrumbTrail({
  sections,
  pathname,
  basePath,
  resolveTailLabel,
}: {
  sections: NavigationSection[];
  pathname: string;
  basePath?: string;
  resolveTailLabel: (label: string) => string;
}): BreadcrumbMatch {
  const safeBasePath = resolveSafeAppBasePath(basePath ?? "");
  const matches: Array<{
    score: number;
    section: NavigationSection;
    trail: NavigationItem[];
    path: string;
  }> = [];
  const normalizedBasePath = safeBasePath ?? undefined;
  const normalizedPathname = normalizePath(pathname, normalizedBasePath);

  const walk = ({
    section,
    items,
    trail,
  }: {
    section: NavigationSection;
    items: NavigationItem[];
    trail: NavigationItem[];
  }) => {
    for (const item of items) {
      const hasLabel = Boolean(item.label?.trim());
      const nextTrail = hasLabel ? [...trail, item] : trail;
      if (
        item.href &&
        isActivePath(normalizedPathname, item.href, normalizedBasePath)
      ) {
        const path = normalizePath(item.href, normalizedBasePath);
        matches.push({ score: path.length, section, trail: nextTrail, path });
      }
      if (Array.isArray(item.items) && item.items.length > 0) {
        walk({ section, items: item.items, trail: nextTrail });
      }
    }
  };

  for (const section of sections) {
    walk({ section, items: section.items, trail: [] });
  }

  const best = matches.sort((left, right) => right.score - left.score)[0];
  if (!best) return null;

  const parts = normalizedPathname.startsWith(`${best.path}/`)
    ? normalizedPathname.slice(best.path.length + 1).split("/").filter(Boolean)
    : [];
  let path = best.path;
  const tail = parts.map((part, index) => {
    path += `/${part}`;
    let label = part;
    try {
      label = decodeURIComponent(part);
    } catch {
      /* Keep malformed route text escaped. */
    }
    return {
      label: resolveTailLabel(label),
      href:
        index === parts.length - 1
          ? null
          : resolveSafeHref(normalizedBasePath ?? "", path),
    };
  });

  return { section: best.section, trail: best.trail, tail };
}

function buildSegments(match: Exclude<BreadcrumbMatch, null>): BreadcrumbSegment[] {
  const crumbs = match.trail.filter((item) => item.label?.trim());
  if (crumbs.length === 0) return [];

  const segments: BreadcrumbSegment[] = [];
  if (match.section.label?.trim()) {
    segments.push({
      key: `section:${match.section.id}`,
      label: match.section.label,
      href: null,
      isCurrent: false,
    });
  }

  crumbs.forEach((crumb, index) => {
    const isCurrent = index === crumbs.length - 1 && match.tail.length === 0;
    const href =
      !isCurrent && crumb.href && isTrustedUrl(crumb.href) ? crumb.href : null;
    segments.push({
      key: `item:${crumb.id}:${index}`,
      label: crumb.label,
      href,
      isCurrent,
    });
  });

  match.tail.forEach((segment, index) => {
    const isCurrent = index === match.tail.length - 1;
    const href =
      !isCurrent && segment.href && isTrustedUrl(segment.href)
        ? segment.href
        : null;
    segments.push({
      key: `tail:${index}:${segment.label}`,
      label: segment.label,
      href,
      isCurrent,
    });
  });

  return segments;
}

export function Breadcrumbs({
  appBasePath,
  navigationSections,
  className,
  testIdPrefix,
  "data-testid": dataTestId,
}: BreadcrumbsProps = {}) {
  const locale = resolveUiLocale();
  const t = React.useMemo(() => createUiTranslator("ui.breadcrumbs", { locale }), [locale]);
  const navigation = useUiNavigation();
  const pathname = usePathname();

  const sections = navigationSections ?? navigation?.sections ?? [];
  const basePath = appBasePath ?? navigation?.basePath;

  const segments = React.useMemo<BreadcrumbSegment[]>(() => {
    if (!pathname || sections.length === 0) return [];
    const resolveTailLabel = (rawLabel: string) => {
      const normalizedKey = rawLabel.trim().toLowerCase();
      if (BREADCRUMB_SEGMENT_KEYS.has(normalizedKey)) {
        const key = `segments.${normalizedKey}`;
        if (typeof t.has !== "function" || t.has(key)) {
          return t(key);
        }
      }
      return formatReferenceValue(rawLabel);
    };
    const match = buildBreadcrumbTrail({ sections, pathname, basePath, resolveTailLabel });
    return match ? buildSegments(match) : [];
  }, [basePath, pathname, sections, t]);

  if (segments.length === 0) return null;

  const navTestId =
    dataTestId ??
    (testIdPrefix ? `${testIdPrefix}-breadcrumb` : "app-shell-breadcrumbs");
  const itemTestIdPrefix = testIdPrefix ? `${testIdPrefix}-breadcrumb` : null;

  return (
    <nav
      aria-label={t("ariaLabel")}
      data-testid={navTestId}
      className={className}
    >
      <ol className="flex flex-wrap items-center gap-1 text-xs font-medium text-ui-muted">
        {segments.map((segment, index) => (
          <li key={segment.key} className="flex min-w-0 items-center gap-1">
            {index > 0 ? (
              // The slash is not directional, so it stays unmirrored in RTL.
              <span
                aria-hidden="true"
                className="select-none px-1 text-ui-muted/60"
              >
                /
              </span>
            ) : null}
            {segment.href ? (
              <Link
                href={segment.href}
                className={cn(
                  "max-w-[220px] truncate rounded-sm transition hover:text-ui-ink",
                  focusRingClasses
                )}
                data-testid={
                  itemTestIdPrefix ? `${itemTestIdPrefix}-${index}` : undefined
                }
                dir="auto"
              >
                {segment.label}
              </Link>
            ) : (
              <span
                aria-current={segment.isCurrent ? "page" : undefined}
                className={cn(
                  "max-w-[220px] truncate",
                  segment.isCurrent && "text-ui-ink"
                )}
                data-testid={
                  itemTestIdPrefix ? `${itemTestIdPrefix}-${index}` : undefined
                }
                dir="auto"
              >
                {segment.label}
              </span>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}
