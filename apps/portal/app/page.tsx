import { Suspense } from "react";
import { redirect } from "next/navigation";
import { resolveUiDisplayTimeZone } from "../../../packages/ui/src/i18n";
import { portalPage } from "./_kit/portal-page";
import { Home } from "./_home/home";
import {
  AccountDetails,
  ConfiguredActions,
  ConfiguredWidgets,
} from "./_home/widgets";
import { dayPart } from "./_home/work";

export default portalPage(
  ({ me, navigation, locale, safeBasePath, t: translate, landingHref }) => {
    if (landingHref) redirect(landingHref);
    const t = (key: string, values?: Record<string, string | number>) =>
      translate(`portal.home.${key}`, values);
    const context = { me, navigation, basePath: safeBasePath ?? "", locale, t };
    const name =
      ((me?.user as { name?: string | null } | undefined)?.name ?? "")
        .trim()
        .split(/\s+/)[0] ?? "";
    const part = dayPart(new Date(), resolveUiDisplayTimeZone(me));
    return (
      <Home
        greeting={
          name ? t(`greeting.${part}Name`, { name }) : t(`greeting.${part}`)
        }
        actions={
          <Suspense fallback={null}>
            <ConfiguredActions {...context} />
          </Suspense>
        }
        widgets={
          <Suspense fallback={null}>
            <ConfiguredWidgets {...context} />
          </Suspense>
        }
        account={
          <Suspense fallback={null}>
            <AccountDetails {...context} />
          </Suspense>
        }
      />
    );
  },
);
