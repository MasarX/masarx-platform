import * as React from "react";
import { ActivityIndicator, ScrollView, Text as NativeText, View } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { StatusText } from "./mobile-status-announcement";
import {
  buildMobileV2DriverApplicationFollowUp,
  formatMobileV2DriverApplicationStatusCopy,
  isDriverApplicationRateLimitedError,
  readMobileV2DriverApplicationStatus,
  submitMobileV2DriverSignup,
  type MobileV2DriverApplicationFollowUp,
  type MobileV2DriverApplicationStatus,
  type MobileV2DriverSignupResult,
} from "./mobile-v2-driver-signup";
import {
  MobileV2SignupScreen,
  type MobileV2SignupRoleOption,
  type MobileV2SignupStep,
} from "./mobile-v2-signup-screen";
import { FxButton, FxCard, FxCol, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import {
  formatFieldOpsList,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  type FieldOpsStrings,
} from "./i18n";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2DriverSignupFlowProps = {
  readonly theme: MobileV2Theme;
  readonly signupEndpoint: string;
  readonly statusEndpoint: string;
  readonly anonKey: string;
  readonly origin: string;
  readonly locale?: string | null;
  readonly roleOptions: ReadonlyArray<MobileV2SignupRoleOption>;
  readonly onBack: () => void;
};

function resolveApplicationStatusLabel(
  status: string,
  copy: FieldOpsStrings["driverSignupFlow"],
): string {
  if (status === "pending") return copy.statusPending;
  if (status === "approved") return copy.statusApproved;
  if (status === "rejected") return copy.statusRejected;
  return status;
}

function resolveApplicationFollowUpTitle(
  status: MobileV2DriverApplicationStatus | null,
  followUp: MobileV2DriverApplicationFollowUp,
  copy: FieldOpsStrings["driverSignupFlow"],
): string {
  if (status?.status === "rejected") return copy.followUpRejected;
  if (status?.applicationState === "additional_documents_requested") {
    return copy.followUpDocumentsRequested;
  }
  if (status && status.status !== "approved" && status.reviewReason) {
    return copy.followUpReviewerNote;
  }
  return followUp.title;
}

export function MobileV2DriverSignupFlow(
  props: MobileV2DriverSignupFlowProps,
): React.ReactElement {
  const [step, setStep] = React.useState<MobileV2SignupStep>("phone");
  const [phone, setPhone] = React.useState("");
  const [otp, setOtp] = React.useState("");
  const [name, setName] = React.useState("");
  const [email, setEmail] = React.useState("");
  const [organizationName, setOrganizationName] = React.useState("");
  const [employeeId, setEmployeeId] = React.useState("");
  const [selectedRoleIds, setSelectedRoleIds] = React.useState<ReadonlyArray<string>>(() => {
    const first = props.roleOptions[0]?.id;
    return first ? [first] : [];
  });
  const [submitting, setSubmitting] = React.useState(false);
  const [checkingStatus, setCheckingStatus] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [signupResult, setSignupResult] = React.useState<MobileV2DriverSignupResult | null>(null);
  const [applicationStatus, setApplicationStatus] =
    React.useState<MobileV2DriverApplicationStatus | null>(null);
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const applicationFollowUp = buildMobileV2DriverApplicationFollowUp(applicationStatus, displayLocale);
  const locale = resolveLocaleCode(displayLocale);
  const strings = getStrings(locale);
  const copy = strings.driverSignupFlow;
  const writingDirection = resolveDirectionForLocale(locale);
  const textAlign = writingDirection === "rtl" ? ("right" as const) : ("left" as const);

  React.useEffect(() => {
    setSelectedRoleIds((current) => {
      const validIds = new Set(props.roleOptions.map((role) => role.id));
      const next = current.filter((id) => validIds.has(id));
      const first = props.roleOptions[0]?.id;
      return next.length || !first ? next : [first];
    });
  }, [props.roleOptions]);

  const handleToggleRole = React.useCallback((id: string) => {
    setSelectedRoleIds((current) =>
      current.includes(id)
        ? current.filter((item) => item !== id)
        : [...current, id],
    );
  }, []);

  const readStatus = React.useCallback(
    async (token: string): Promise<MobileV2DriverApplicationStatus> => {
      return readMobileV2DriverApplicationStatus({
        endpoint: props.statusEndpoint,
        anonKey: props.anonKey,
        origin: props.origin,
        token,
      });
    },
    [props.anonKey, props.origin, props.statusEndpoint],
  );

  const handleSubmit = async () => {
    setErrorMessage(null);
    if (step === "phone") {
      setStep("profile");
      return;
    }
    if (step !== "profile" || submitting) return;

    setSubmitting(true);
    try {
      const result = await submitMobileV2DriverSignup({
        endpoint: props.signupEndpoint,
        anonKey: props.anonKey,
        origin: props.origin,
        locale: displayLocale,
        draft: {
          email,
          fullName: name,
          phone,
          organizationName,
          employeeOrContractorId: employeeId,
          selectedRoleIds,
        },
      });
      setSignupResult(result);
      setStep("profile");
      if (result.applicationStatusToken) {
        try {
          setApplicationStatus(await readStatus(result.applicationStatusToken));
        } catch (statusError) {
          setApplicationStatus(null);
          if (isDriverApplicationRateLimitedError(statusError)) {
            setErrorMessage(copy.statusRateLimited);
          } else {
            setErrorMessage(copy.statusFailed);
          }
        }
      } else {
        setApplicationStatus(null);
      }
    } catch (error) {
      if (isDriverApplicationRateLimitedError(error)) {
        setErrorMessage(copy.statusRateLimited);
      } else {
        setErrorMessage(copy.submitFailed);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleCheckStatus = async () => {
    const token = signupResult?.applicationStatusToken;
    if (!token || checkingStatus || submitting) return;
    setCheckingStatus(true);
    setErrorMessage(null);
    try {
      setApplicationStatus(await readStatus(token));
    } catch (error) {
      if (isDriverApplicationRateLimitedError(error)) {
        setErrorMessage(copy.statusRateLimited);
      } else {
        setErrorMessage(copy.statusFailed);
      }
    } finally {
      setCheckingStatus(false);
    }
  };

  if (signupResult) {
    return (
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          flexGrow: 1,
          paddingStart: MOBILE_V2_SPACING["4xl"],
          paddingEnd: MOBILE_V2_SPACING["4xl"],
          paddingTop: MOBILE_V2_SPACING["6xl"],
          paddingBottom: MOBILE_V2_SPACING["6xl"],
          backgroundColor: props.theme.bg,
        }}
      >
        <FxCol gap={MOBILE_V2_SPACING["4xl"]}>
          <FxButton
            theme={props.theme}
            variant="ghost"
            size="sm"
            icon="arrow-left"
            onPress={props.onBack}
            accessibilityLabel={copy.backToSignIn}
          >
            {copy.backToSignIn}
          </FxButton>

          <FxCard theme={props.theme}>
            <FxCol gap={MOBILE_V2_SPACING["3xl"]}>
              <FxRow gap={12} align="center">
                <View
                  style={{
                    width: 36,
                    height: 36,
                    borderRadius: 10,
                    backgroundColor: props.theme.accentSoft,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <FxIcon name="check" size={18} color={props.theme.accent} stroke={2.5} />
                </View>
                <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      color: props.theme.ink,
                      fontSize: 18,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {copy.applicationSentTitle}
                  </Text>
                  <Text
                    style={{
                      color: props.theme.muted,
                      fontSize: 12,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {signupResult.deduped
                      ? copy.existingApplicationMatched
                      : signupResult.applicationStatusToken
                        ? copy.newApplicationCreated
                        : copy.applicationReceived}
                  </Text>
                </FxCol>
              </FxRow>

              <FxCol gap={8}>
                <Text
                  style={{
                    color: props.theme.muted,
                    fontSize: 11,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                    textAlign,
                  }}
                >
                  {copy.requestLabel}
                </Text>
                <FxLtrText
                  selectable
                  style={{
                    color: props.theme.ink,
                    fontSize: 12,
                    fontFamily: MOBILE_V2_FONT_MONO,
                    textAlign,
                  }}
                >
                  {signupResult.id}
                </FxLtrText>
              </FxCol>

              <FxCol gap={8}>
                <Text
                  style={{
                    color: props.theme.muted,
                    fontSize: 11,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                    textAlign,
                  }}
                >
                  {copy.applicationStatusLabel}
                </Text>
                <Text
                  style={{
                    color: props.theme.ink,
                    fontSize: 14,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                    textAlign,
                  }}
                >
                  {resolveApplicationStatusLabel(
                    applicationStatus?.status ?? signupResult.status,
                    copy,
                  )}
                </Text>
                <Text
                  style={{
                    color: props.theme.muted,
                    fontSize: 12,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                    textAlign,
                  }}
                >
                  {formatMobileV2DriverApplicationStatusCopy(applicationStatus, strings)}
                </Text>
              </FxCol>

              {applicationStatus?.status === "approved" ? (
                <FxCol gap={8}>
                  <Text
                    style={{
                      color: props.theme.muted,
                      fontSize: 11,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {copy.profileHandoffLabel}
                  </Text>
                  <Text
                    style={{
                      color: applicationStatus.profileHandoff.ready
                        ? props.theme.success
                        : props.theme.warning,
                      fontSize: 13,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {applicationStatus.profileHandoff.ready
                      ? copy.profileHandoffReady
                      : copy.profileHandoffWaiting}
                  </Text>
                  {applicationStatus.profileHandoff.participantProfileId ? (
                    <FxLtrText
                      selectable
                      style={{
                        color: props.theme.muted,
                        fontSize: 11,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        textAlign,
                      }}
                    >
                      {applicationStatus.profileHandoff.participantProfileId}
                    </FxLtrText>
                  ) : null}
                </FxCol>
              ) : null}

              {applicationFollowUp ? (
                <FxCol gap={8}>
                  <Text
                    style={{
                      color: props.theme.muted,
                      fontSize: 11,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {copy.applicationFollowUpLabel}
                  </Text>
                  <Text
                    style={{
                      color:
                        applicationFollowUp.tone === "danger"
                          ? props.theme.danger
                          : applicationFollowUp.tone === "warning"
                            ? props.theme.warning
                            : props.theme.ink,
                      fontSize: 13,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {resolveApplicationFollowUpTitle(
                      applicationStatus,
                      applicationFollowUp,
                      copy,
                    )}
                  </Text>
                  {applicationFollowUp.reason ? (
                    <Text
                      style={{
                        color: props.theme.muted,
                        fontSize: 12,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                        textAlign,
                      }}
                    >
                      {applicationFollowUp.reason}
                    </Text>
                  ) : null}
                  {applicationFollowUp.requestedDocuments.length ? (
                    <Text
                      selectable
                      style={{
                        color: props.theme.muted,
                        fontSize: 11,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        writingDirection,
                        textAlign,
                      }}
                    >
                      {formatFieldOpsList(applicationFollowUp.requestedDocuments, strings)}
                    </Text>
                  ) : null}
                </FxCol>
              ) : null}

              {errorMessage ? (
                <StatusText
                  politeness="assertive"
                  style={{
                    color: props.theme.danger,
                    fontSize: 12,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                    textAlign,
                  }}
                >
                  {errorMessage}
                </StatusText>
              ) : null}

              {signupResult.applicationStatusToken ? (
                <FxButton
                  theme={props.theme}
                  variant="primary"
                  size="lg"
                  full
                  iconRight="refresh"
                  disabled={checkingStatus || submitting}
                  onPress={handleCheckStatus}
                  accessibilityLabel={copy.checkStatusA11y}
                >
                  {checkingStatus || submitting ? copy.checkingStatus : copy.checkStatus}
                </FxButton>
              ) : null}
            </FxCol>
          </FxCard>
        </FxCol>
      </ScrollView>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: props.theme.bg }}>
      <View
        style={{
          paddingStart: MOBILE_V2_SPACING["4xl"],
          paddingEnd: MOBILE_V2_SPACING["4xl"],
          paddingTop: MOBILE_V2_SPACING["4xl"],
        }}
      >
        <FxButton
          theme={props.theme}
          variant="ghost"
          size="sm"
          icon="arrow-left"
          onPress={step === "phone" ? props.onBack : () => setStep("phone")}
          accessibilityLabel={
            step === "phone" ? copy.backToSignIn : copy.backToMobileNumberA11y
          }
        >
          {step === "phone" ? copy.backToSignIn : strings.shell.back}
        </FxButton>
      </View>
      <MobileV2SignupScreen
        theme={props.theme}
        locale={displayLocale}
        step={step}
        phone={phone}
        otp={otp}
        name={name}
        email={email}
        organizationName={organizationName}
        employeeId={employeeId}
        selectedRoleIds={selectedRoleIds}
        roleOptions={props.roleOptions}
        errorMessage={errorMessage}
        onPhoneChange={(next) => {
          setPhone(next);
          setErrorMessage(null);
        }}
        onOtpChange={setOtp}
        onNameChange={(next) => {
          setName(next);
          setErrorMessage(null);
        }}
        onEmailChange={(next) => {
          setEmail(next);
          setErrorMessage(null);
        }}
        onOrganizationNameChange={(next) => {
          setOrganizationName(next);
          setErrorMessage(null);
        }}
        onEmployeeIdChange={(next) => {
          setEmployeeId(next);
          setErrorMessage(null);
        }}
        onToggleRole={handleToggleRole}
        onBack={step === "phone" ? props.onBack : () => setStep("phone")}
        onSubmit={handleSubmit}
        requireEmail
        requireOrganizationName
        profileSubmitLabel={submitting ? copy.submitting : copy.submitApplication}
        profileSubmitAccessibilityLabel={copy.submitApplicationA11y}
        style={{ flex: 1 }}
      />
      {submitting ? (
        <View
          style={{
            position: "absolute",
            end: MOBILE_V2_SPACING["4xl"],
            bottom: MOBILE_V2_SPACING["4xl"],
            flexDirection: "row",
            alignItems: "center",
            gap: MOBILE_V2_SPACING.lg,
          }}
        >
          <ActivityIndicator color={props.theme.accent} />
          <Text
            style={{
              color: props.theme.muted,
              fontSize: 12,
              fontFamily: MOBILE_V2_FONT_SANS,
              writingDirection,
              textAlign,
            }}
          >
            {copy.savingApplication}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
