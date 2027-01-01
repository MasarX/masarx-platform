import * as React from "react";
import { AppState, Linking, Platform, ScrollView } from "react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import { hasCapability, resolveCapabilitySet, type UiMe } from "@masarx/api";
import { canWriteOperations, type EntitlementSummary } from "@masarx/api/mobile";
import { resolveDirectionForLocale, resolveLocaleCode, type FieldOpsStrings } from "./i18n";
import { StatusText } from "./mobile-status-announcement";
import { FxButton, FxCol } from "./mobile-v2-primitives";
import { MOBILE_V2_SPACING, MOBILE_V2_TYPE_SIZES, type MobileV2Theme } from "./mobile-v2-themes";

function billingDestination(configured?: string) {
  // The deployment supplies a Portal route. No credentials, parameters or redirects.
  if (!configured || !/^https:\/\/[^\s/?#@\\]+\/(?:[\w-]+\/)*billing\/?$/i.test(configured)) return null;
  try {
    const url = new URL(configured);
    return url.hostname && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

type Props = {
  me: UiMe;
  readSummary: (organization: string) => Promise<EntitlementSummary>;
  onSignOut: () => Promise<void>;
  configuredUrl?: string;
  theme: MobileV2Theme;
  strings: FieldOpsStrings;
  children: React.ReactNode;
};

/** Mounted only after the authenticated user, offline scope and V2 policy agree. */
export function FieldOpsRecovery({ me, readSummary, onSignOut, configuredUrl, theme, strings, children }: Props) {
  const org = me.org?.id;
  // A request started before backgrounding cannot authorize the next foreground session.
  const [foreground, setForeground] = React.useState({ active: AppState.currentState === "active" || AppState.currentState == null, visit: 0 });
  React.useEffect(() => {
    const subscription = AppState.addEventListener("change", state => {
      setForeground(previous => ({ active: state === "active", visit: previous.visit + 1 }));
    });
    const focus = () => setForeground(previous => ({ active: true, visit: previous.visit + 1 }));
    if (Platform.OS === "web") window.addEventListener("focus", focus);
    return () => {
      subscription.remove();
      if (Platform.OS === "web") window.removeEventListener("focus", focus);
    };
  }, []);
  const query = useQuery({
    queryKey: ["ui", "entitlement", me.user.id, org, me.access_scope?.scope_type, me.access_scope?.scope_id, foreground.visit],
    enabled: foreground.active,
    queryFn: async () => {
      if (!org) throw new Error("missing_organization");
      const summary = await readSummary(org);
      if (summary.organization_id !== org) throw new Error("organization_mismatch");
      return summary.state;
    },
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
    networkMode: "always",
  });
  const signOut = useMutation({ mutationFn: onSignOut, retry: false, networkMode: "always" });
  const [opening, setOpening] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const pending = !foreground.active || query.isPending || query.fetchStatus !== "idle";
  const state = !pending && query.isSuccess && query.isFetchedAfterMount ? query.data : null;
  if (state === "healthy") return <>{children}</>;

  const copy = strings.billing;
  const blocked = !canWriteOperations(state);
  const scope = me.access_scope?.scope_type;
  const allowed = resolveCapabilitySet(me.capabilities);
  const manager = (scope === "tenant" || scope === "platform")
    && hasCapability(allowed, "saas_billing.read") && hasCapability(allowed, "saas_billing.write");
  const destination = state && manager ? billingDestination(configuredUrl) : null;
  const direction = resolveDirectionForLocale(resolveLocaleCode(strings.listFormat.locale));
  const textStyle = { color: theme.ink, fontSize: MOBILE_V2_TYPE_SIZES.body, writingDirection: direction };

  async function openBilling() {
    if (!destination || opening) return;
    setOpening(true);
    setFailed(false);
    try {
      if (!await Linking.canOpenURL(destination)) throw new Error("unavailable");
      await Linking.openURL(destination);
    } catch {
      setFailed(true);
    } finally {
      setOpening(false);
    }
  }

  const notice = (
    <FxCol gap={MOBILE_V2_SPACING.xl} style={{ direction, backgroundColor: theme.surface, padding: MOBILE_V2_SPACING["4xl"] }}>
      <StatusText style={textStyle} politeness={query.isError ? "assertive" : "polite"}>
        {pending ? strings.session.bootstrapping : state ? copy[state] : copy.failed}
      </StatusText>
      {!pending && (
        <>
          {destination && (
            <FxButton theme={theme} disabled={opening} onPress={() => void openBilling()}>{copy.open}</FxButton>
          )}
          {failed || (manager && state && !destination) ? (
            <StatusText style={textStyle} politeness="assertive">{copy.openFailed}</StatusText>
          ) : !destination && blocked ? <StatusText style={textStyle} politeness="polite">{copy.contact}</StatusText> : null}
          {blocked && (
            <FxButton theme={theme} variant="ghost" disabled={query.isFetching || signOut.isPending} onPress={() => void query.refetch()}>
              {copy.retry}
            </FxButton>
          )}
        </>
      )}
      {blocked && (
        <FxButton theme={theme} variant="ghost" disabled={signOut.isPending} onPress={() => signOut.mutate()}>
          {strings.more.signOut}
        </FxButton>
      )}
      {signOut.isError && <StatusText style={textStyle} politeness="assertive">{strings.confirm.signOutFailedMessage}</StatusText>}
    </FxCol>
  );
  if (!blocked) return <>{notice}{children}</>;
  return (
    <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: "center", backgroundColor: theme.bg }}>
      {notice}
    </ScrollView>
  );
}
