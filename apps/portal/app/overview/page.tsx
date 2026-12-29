import { portalPage } from "../_kit/portal-page";
import { Home } from "../_home/home";
import {
  AccountDetails,
  ConfiguredActions,
  ConfiguredWidgets,
} from "../_home/widgets";
import { dayPart } from "../_home/work";
import { resolveUiDisplayTimeZone } from "../../../../packages/ui/src/i18n";
import { createUiServerClient } from "@masarx/api/server";
import type { UiOnboardingReadiness } from "@masarx/api";
import { ActivationChecklist } from "../_home/activation-checklist";

export default portalPage(
  async ({ me, navigation, locale, safeBasePath, t: translate }) => {
    const t = (key: string, values?: Record<string, string | number>) =>
      translate(`portal.home.${key}`, values);
    const context = { me, navigation, basePath: safeBasePath ?? "", locale, t };
    const name =
      ((me?.user as { name?: string | null } | undefined)?.name ?? "")
        .trim()
        .split(/\s+/)[0] ?? "";
    const part = dayPart(new Date(), resolveUiDisplayTimeZone(me));
    let readiness: UiOnboardingReadiness | null = null;
    let readinessUnavailable = false;
    const scopeType = me?.access_scope?.scope_type ?? null;
    const scopeId = me?.access_scope?.scope_id ?? null;
    const readinessScopeId = scopeId ?? me?.org?.id ?? null;
    if (
      scopeType &&
      scopeType !== "platform" &&
      scopeType !== "global" &&
      readinessScopeId
    ) {
      try {
        readiness = await createUiServerClient().onboardingReadiness(
          scopeType,
          readinessScopeId,
        );
        readinessUnavailable = !readiness;
      } catch {
        readinessUnavailable = true;
      }
    }
    return (
      <Home
        greeting={
          name ? t(`greeting.${part}Name`, { name }) : t(`greeting.${part}`)
        }
        actions={<ConfiguredActions {...context} />}
        widgets={<ConfiguredWidgets {...context} />}
        account={<AccountDetails {...context} />}
        activation={
          <ActivationChecklist
            readiness={readiness}
            unavailable={readinessUnavailable}
          />
        }
      />
    );
  },
);
