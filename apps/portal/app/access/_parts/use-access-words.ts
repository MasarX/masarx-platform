"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import type { Level } from "./access-model";

const readable = (key: string) => {
  const words = key.replace(/[_.]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Plain words for areas, permissions, roles and levels. A name the product does not know yet is shown as readable words. */
export function useAccessWords() {
  const t = useTranslations("portal.settings.access");
  return React.useMemo(() => {
    const thing = (key: string) =>
      t.has(`things.${key}`) ? t(`things.${key}`) : readable(key);
    const action = (key: string) =>
      t.has(`actions.${key}`) ? t(`actions.${key}`) : readable(key);
    return {
      thing,
      action,
      area: (key: string) => t(`areas.${key}`),
      level: (level: Level) => t(`levels.${level}`),
      permission: (permission: string) => {
        const [first = "", ...rest] = permission.split(".");
        return t("permission", {
          thing: thing(first),
          action: action(rest.join("_")),
        });
      },
      /** A role keeps the name its organization gave it; only untouched standard roles are translated. */
      role: (key: string, name?: string | null) => {
        const stored = name?.trim() || readable(key);
        const standard =
          stored.toLowerCase() === key.replace(/_/g, " ").toLowerCase();
        return standard && t.has(`roles.${key}`) ? t(`roles.${key}`) : stored;
      },
      scope: (type: string | null | undefined, name?: string | null) => {
        const known =
          type && t.has(`scopes.${type}`)
            ? t(`scopes.${type}`)
            : type
              ? readable(type)
              : "";
        // The name of the organization already says it is the whole organization.
        if (type === "tenant" && name) return name;
        return name ? t("scopeNamed", { scope: known, name }) : known;
      },
    };
  }, [t]);
}
