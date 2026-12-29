// The sign-in every driver meets. The build decides the methods (password,
// email code); the V2 theme decides the look. The language switch saves the
// shell's own language.

import Constants from "expo-constants";
import { StatusBar } from "expo-status-bar";
import * as React from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  Text as NativeText,
  TextInput,
  View,
  type TextInputProps,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { createMobileClient, MobileStorageAdapter } from "@masarx/auth/mobile";

import { formatFieldOpsTemplate, getStrings, resolveLocaleCode } from "./i18n";
import { formatAuthErrorMessage } from "./mobile-auth-errors";
import {
  normalizeAuthEmail,
  normalizeAuthMethods,
  resolvePreferredAuthMethod,
  type AuthMethod,
} from "./mobile-auth-methods";
import { logDebugFailure } from "./mobile-debug";
import { openDriverSignup } from "./mobile-driver-signup";
import { FIELDOPS_NATIVE_E2E_TEST_IDS, fieldOpsSignInMethodTestId } from "./mobile-native-e2e-test-ids";
import type { MobileDisplayPolicy } from "./mobile-shell-display";
import { StatusText } from "./mobile-status-announcement";
import { toMobileV2SystemChrome, type MobileV2LocaleCode } from "./mobile-v2-display-prefs";
import { FxIcon } from "./mobile-v2-icon";
import { normalizeFieldOpsDigits } from "./mobile-v2-ops-helpers";
import { akText } from "./mobile-v2-account-kit";
import { FxButton, FxLtrText } from "./mobile-v2-primitives";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import { createFieldOpsText } from "./mobile-v2-text";
import { MobileV2ThemeProvider, useMobileV2Theme } from "./mobile-v2-theme-context";
import { MOBILE_V2_FONT_MONO, MOBILE_V2_FONT_SANS, MOBILE_V2_RADII, MOBILE_V2_TYPE_WEIGHTS } from "./mobile-v2-themes";
import { useReportMobileWebThemeColor } from "./mobile-web-theme-color";

// Auth refuses an emailed code for an address it does not know with one of these.
const UNKNOWN_ACCOUNT_CODES = ["otp_disabled", "signup_disabled", "user_not_found"];

const Text = createFieldOpsText(NativeText);

export interface SignInScreenProps {
  readonly appName: string;
  readonly client: { readonly auth: Pick<ReturnType<typeof createMobileClient>["auth"], "signInWithPassword" | "signInWithOtp" | "verifyOtp"> };
  readonly methods: string[];
  readonly driverSignupUrl: string | null;
  readonly storage: MobileStorageAdapter;
  readonly displayPolicy: MobileDisplayPolicy;
  readonly onLocaleChange: (locale: MobileV2LocaleCode) => void;
}

export function SignInScreen(props: SignInScreenProps): React.ReactElement {
  return (
    <MobileV2ThemeProvider storage={props.storage} displayPolicy={props.displayPolicy}>
      <SignInForm {...props} />
    </MobileV2ThemeProvider>
  );
}

function SignInForm({ appName, client, methods, driverSignupUrl, onLocaleChange }: SignInScreenProps): React.ReactElement {
  const { theme, themeKey, isHydrated, locale, direction, setLocale } = useMobileV2Theme();
  const strings = getStrings(resolveLocaleCode(locale));
  const insets = useSafeAreaInsets();
  const chrome = toMobileV2SystemChrome(themeKey);
  useReportMobileWebThemeColor(isHydrated ? chrome.webThemeColor : null);

  const availableMethods = React.useMemo(() => normalizeAuthMethods(methods), [methods]);
  const [method, setMethod] = React.useState<AuthMethod>(resolvePreferredAuthMethod(availableMethods));
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [otpCode, setOtpCode] = React.useState("");
  const [otpSent, setOtpSent] = React.useState(false);
  const [status, setStatus] = React.useState<"idle" | "loading">("idle");
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const isSubmittingRef = React.useRef(false);

  React.useEffect(() => {
    if (!availableMethods.includes(method)) setMethod(resolvePreferredAuthMethod(availableMethods));
  }, [availableMethods, method]);

  const normalizedEmail = normalizeAuthEmail(email);
  const loading = status === "loading";
  const canSubmit =
    !loading &&
    normalizedEmail.length > 0 &&
    (method !== "password" || password.trim().length > 0) &&
    (method !== "magic_link" || !otpSent || otpCode.trim().length > 0);

  const run = async (request: () => Promise<{ error: unknown }>, onSuccess?: () => void): Promise<void> => {
    if (isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setErrorMessage(null);
    setStatus("loading");
    try {
      const { error } = await request();
      if (error) throw error;
      onSuccess?.();
    } catch (error) {
      const message = formatAuthErrorMessage(error, strings);
      setErrorMessage(message);
      logDebugFailure("failed to authenticate", error);
      Alert.alert(strings.auth.signInFailed, message);
    } finally {
      isSubmittingRef.current = false;
      setStatus("idle");
    }
  };

  const sendCode = (): Promise<void> =>
    run(async () => {
      const { error } = await client.auth.signInWithOtp({ email: normalizedEmail, options: { shouldCreateUser: false } });
      // Same next step for every address: a failure here would tell a stranger who has an account.
      return { error: UNKNOWN_ACCOUNT_CODES.includes(error?.code ?? "") ? null : error };
    }, () => {
      setOtpCode("");
      setOtpSent(true);
    });

  const submitAction = (): void => {
    if (!canSubmit) return;
    if (method === "password") {
      void run(() => client.auth.signInWithPassword({ email: normalizedEmail, password }));
    } else if (!otpSent) {
      void sendCode();
    } else {
      void run(() => client.auth.verifyOtp({ email: normalizedEmail, token: otpCode.trim(), type: "email" }), () => {
        setOtpSent(false);
        setOtpCode("");
      });
    }
  };

  const switchLocale = (): void => {
    const next: MobileV2LocaleCode = resolveLocaleCode(locale) === "ar" ? "en-SA" : "ar-SA";
    // The message was written in the old language.
    setErrorMessage(null);
    setLocale(next);
    onLocaleChange(next);
  };

  const textAlign = direction === "rtl" ? "right" : "left";
  const muted = { color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS, fontSize: 14, lineHeight: 20, writingDirection: direction, textAlign } as const;
  // Emails, passwords and codes read left to right in both languages.
  const inputStyle: TextInputProps["style"] = {
    minHeight: 50,
    paddingHorizontal: 14,
    borderWidth: 1,
    borderRadius: MOBILE_V2_RADII.button,
    borderColor: theme.borderStrong,
    backgroundColor: theme.surface,
    color: theme.ink,
    fontSize: 16,
    fontFamily: MOBILE_V2_FONT_SANS,
    writingDirection: "ltr",
    textAlign,
  };
  const labelStyle = { ...akText(theme, direction).label, marginBottom: 8 } as const;
  const FormContainer: React.ElementType = Platform.OS === "web" ? "form" : View;

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: theme.bg }}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      testID={FIELDOPS_NATIVE_E2E_TEST_IDS.signInScreen}
    >
      <StatusBar style={chrome.statusBarStyle} />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          flexGrow: 1,
          width: "100%",
          maxWidth: 460,
          alignSelf: "center",
          paddingTop: insets.top + 24,
          paddingBottom: insets.bottom + 24,
          paddingHorizontal: 24,
          rowGap: 18,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <View
            accessible
            accessibilityRole="image"
            accessibilityLabel={strings.login.brandMark}
            style={{ width: 52, height: 52, borderRadius: 14, backgroundColor: theme.accent, alignItems: "center", justifyContent: "center" }}
          >
            {/* i18n-literal-ok: the brand mark */}
            <Text style={{ color: theme.accentInk, fontFamily: MOBILE_V2_FONT_MONO, fontSize: 24, fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold }}>M</Text>
          </View>
          <Pressable
            testID="fieldops-signin-language"
            accessibilityRole="button"
            accessibilityLabel={`${strings.login.otherLanguage} — ${strings.login.otherLanguageA11y}`}
            onPress={switchLocale}
            style={{ minHeight: MIN_TOUCH_TARGET_PX, flexDirection: "row", alignItems: "center", columnGap: 6, paddingHorizontal: 14, borderRadius: 999, borderWidth: 1, borderColor: theme.borderStrong, backgroundColor: theme.surface }}
          >
            <FxIcon name="globe" size={16} color={theme.ink} />
            <Text style={{ color: theme.ink, fontFamily: MOBILE_V2_FONT_SANS, fontSize: 14, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
              {strings.login.otherLanguage}
            </Text>
          </Pressable>
        </View>

        <View style={{ rowGap: 6 }}>
          <Text
            accessibilityRole="header"
            style={{ color: theme.ink, fontFamily: MOBILE_V2_FONT_SANS, fontSize: 28, lineHeight: 38, fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold, writingDirection: direction, textAlign }}
          >
            {strings.login.welcome}
          </Text>
          <Text style={{ ...muted, fontSize: 15 }}>
            {method === "magic_link" && otpSent
              ? formatFieldOpsTemplate(strings.auth.codeSent, { email: normalizedEmail }, locale)
              : strings.login.employeeSubtitle}
          </Text>
        </View>

        {availableMethods.length > 1 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {availableMethods.map((candidate) => (
              <Pressable
                key={candidate}
                accessibilityRole="button"
                accessibilityLabel={candidate === "password" ? strings.signIn.usePassword : strings.signIn.useEmailCode}
                accessibilityState={{ selected: candidate === method, disabled: loading }}
                testID={fieldOpsSignInMethodTestId(candidate)}
                disabled={loading}
                onPress={() => {
                  setMethod(candidate);
                  setOtpSent(false);
                  setOtpCode("");
                  setErrorMessage(null);
                }}
                style={{
                  minHeight: MIN_TOUCH_TARGET_PX,
                  flexGrow: 1,
                  alignItems: "center",
                  justifyContent: "center",
                  paddingHorizontal: 14,
                  borderRadius: MOBILE_V2_RADII.button,
                  borderWidth: 1,
                  borderColor: candidate === method ? theme.accent : theme.borderStrong,
                  backgroundColor: candidate === method ? theme.accentSoft : theme.surface,
                }}
              >
                <Text style={{ color: theme.ink, fontFamily: MOBILE_V2_FONT_SANS, fontSize: 14, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
                  {candidate === "password" ? strings.auth.passwordMethod : strings.auth.emailCodeMethod}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        <FormContainer
          style={{ display: "flex", flexDirection: "column", rowGap: 18, flexGrow: 1 }}
          {...(Platform.OS === "web"
            ? {
                onSubmit: (event: { preventDefault?: () => void }) => {
                  event.preventDefault?.();
                  submitAction();
                },
              }
            : {})}
        >
          <View>
            <Text style={labelStyle}>{strings.auth.emailPlaceholder}</Text>
            <TextInput
              accessibilityLabel={strings.auth.emailPlaceholder}
              testID={FIELDOPS_NATIVE_E2E_TEST_IDS.signInEmail}
              style={inputStyle}
              value={email}
              autoComplete={method === "password" ? "username" : "email"}
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              keyboardType="email-address"
              onChangeText={(nextEmail) => {
                setEmail(normalizeAuthEmail(nextEmail));
                setErrorMessage(null);
                // A code belongs to the address it was sent to.
                setOtpSent(false);
                setOtpCode("");
              }}
            />
          </View>

          {method === "password" ? (
            <View>
              <Text style={labelStyle}>{strings.auth.passwordPlaceholder}</Text>
              <TextInput
                accessibilityLabel={strings.auth.passwordPlaceholder}
                testID={FIELDOPS_NATIVE_E2E_TEST_IDS.signInPassword}
                style={inputStyle}
                value={password}
                secureTextEntry
                autoComplete="current-password"
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                onChangeText={(nextPassword) => {
                  setPassword(nextPassword);
                  setErrorMessage(null);
                }}
              />
            </View>
          ) : null}

          {method === "magic_link" && otpSent ? (
            <View>
              <Text style={labelStyle}>{strings.auth.codeLabel}</Text>
              <TextInput
                accessibilityLabel={strings.auth.codeLabel}
                testID={FIELDOPS_NATIVE_E2E_TEST_IDS.signInOtp}
                style={inputStyle}
                value={otpCode}
                keyboardType="number-pad"
                autoComplete="one-time-code"
                onChangeText={(nextCode) => {
                  setOtpCode(normalizeFieldOpsDigits(nextCode));
                  setErrorMessage(null);
                }}
              />
              <Pressable
                testID="fieldops-signin-resend"
                accessibilityRole="button"
                accessibilityState={{ disabled: loading }}
                disabled={loading}
                onPress={() => { void sendCode(); }}
                style={{ minHeight: MIN_TOUCH_TARGET_PX, justifyContent: "center", alignSelf: "flex-start" }}
              >
                <Text style={{ color: theme.accent, fontFamily: MOBILE_V2_FONT_SANS, fontSize: 14, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
                  {strings.login.resendCode}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {errorMessage ? <StatusText politeness="assertive" style={{ ...muted, color: theme.danger }}>{errorMessage}</StatusText> : null}
          {loading ? (
            <View style={{ flexDirection: "row", alignItems: "center", columnGap: 8 }}>
              <ActivityIndicator color={theme.accent} />
              <StatusText politeness="polite" style={muted}>{strings.auth.pleaseWait}</StatusText>
            </View>
          ) : null}

          <View style={{ flexGrow: 1 }} />
          <FxButton
            theme={theme}
            variant="primary"
            size="lg"
            full
            iconRight="chevron-right"
            disabled={!canSubmit}
            testID={FIELDOPS_NATIVE_E2E_TEST_IDS.signInSubmit}
            onPress={submitAction}
          >
            {loading
              ? strings.auth.working
              : method === "password"
                ? strings.auth.signIn
                : otpSent
                  ? strings.auth.verifyCode
                  : strings.auth.sendCode}
          </FxButton>
        </FormContainer>

        <View style={{ rowGap: 4 }}>
          {driverSignupUrl ? (
            <Pressable
              accessibilityRole="link"
              testID="fieldops-driver-signup"
              disabled={loading}
              accessibilityState={{ disabled: loading }}
              onPress={async () => {
                try {
                  await openDriverSignup(driverSignupUrl, Linking);
                } catch {
                  setErrorMessage(strings.auth.signupUnavailable);
                }
              }}
              style={{ minHeight: MIN_TOUCH_TARGET_PX, alignItems: "center", justifyContent: "center" }}
            >
              <Text style={{ color: theme.accent, fontFamily: MOBILE_V2_FONT_SANS, fontSize: 14, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold, textAlign: "center" }}>
                {strings.auth.signupBrowser}
              </Text>
            </Pressable>
          ) : null}
          <Text style={{ ...muted, fontSize: 12, lineHeight: 18, textAlign: "center" }}>
            {driverSignupUrl ? strings.auth.signupPending : strings.auth.signupUnavailable}
          </Text>
          <FxLtrText style={{ color: theme.muted, fontFamily: MOBILE_V2_FONT_MONO, fontSize: 12, textAlign: "center", marginTop: 8 }}>
            {/* i18n-literal-ok: brand casing normalization */}
            {[appName.replace(/\bFieldops\b/g, "FieldOps"), Constants.expoConfig?.version].filter(Boolean).join(" ")}
          </FxLtrText>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
