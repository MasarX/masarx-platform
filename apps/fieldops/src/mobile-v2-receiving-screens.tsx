// The two receiving screens: what is coming to this warehouse, and the scanner
// for one transfer or trip with the parcels still missing.

import * as React from "react";
import { Pressable, TextInput, View } from "react-native";
import { useCameraPermissions } from "expo-camera";

import { receivingRefusalText } from "./mobile-receiving-refusal";
import { StatusText } from "./mobile-status-announcement";
import {
  HkBar,
  HkEmpty,
  HkFigure,
  HkLabel,
  HkList,
  HkNote,
  HkPills,
  HkRow,
  HkScreen,
  HkText,
  HkTile,
  hkInput,
  hkSoft,
  hkText,
  useHkLocale,
  type HkTone,
} from "./mobile-v2-hub-kit";
import type { MobileV2IconName } from "./mobile-v2-icon";
import { normalizeMobileV2LoaderBarcodeInput } from "./mobile-v2-loader-scan-input";
import { FxButton, FxChip } from "./mobile-v2-primitives";
import type { QueuedReceivingScan, ReceivingDetail, ReceivingPiece, ReceivingSource } from "./mobile-v2-receiving-rpc";
import { FxBarcodeCamera, FxBarcodeSketch, FxViewfinder } from "./mobile-v2-viewfinder";
import { MOBILE_V2_RADII, type MobileV2Theme } from "./mobile-v2-themes";

/** Rows drawn at once; a long list says how many more there are. */
const SHOWN = 100;

export interface ReceivingAnswer {
  readonly id: number;
  readonly tone: HkTone;
  readonly icon: MobileV2IconName;
  readonly message: string;
}

function RefusedScans(props: {
  readonly theme: MobileV2Theme;
  readonly locale: string;
  readonly scans: ReadonlyArray<QueuedReceivingScan>;
}): React.ReactElement | null {
  const { strings } = useHkLocale(props.locale);
  if (props.scans.length === 0) return null;
  return (
    <>
      <HkLabel theme={props.theme} tone="danger">{strings.receiving.refusedHeading}</HkLabel>
      <HkList theme={props.theme}>
        {props.scans.slice(0, SHOWN).map((scan) => (
          <HkRow
            key={scan.id}
            theme={props.theme}
            lead={<HkTile theme={props.theme} icon="alert" tone="danger" />}
            title={scan.code}
            code
            sub={scan.refusal === null ? strings.loaderScan.failedScan : receivingRefusalText(scan.refusal, strings)}
          />
        ))}
      </HkList>
    </>
  );
}

export function MobileV2ReceivingListScreen(props: {
  readonly theme: MobileV2Theme;
  readonly locale: string;
  readonly sources: ReadonlyArray<ReceivingSource>;
  /** True when the list is the copy kept on this phone. */
  readonly saved: boolean;
  readonly queued: ReadonlyArray<QueuedReceivingScan>;
  readonly onOpen: (source: ReceivingSource) => void;
}): React.ReactElement {
  const { theme, sources } = props;
  const { strings, num, fill, pair } = useHkLocale(props.locale);
  const copy = strings.receiving;
  return (
    <HkScreen theme={theme} locale={props.locale}>
      {props.saved ? <HkNote theme={theme} tone="warning" icon="wifi-off">{copy.savedList}</HkNote> : null}
      {sources.length === 0 ? <HkEmpty theme={theme} icon="package" title={copy.emptyTitle} body={copy.emptyBody} /> : (
        <HkList theme={theme}>
          {sources.map((source) => {
            const waiting = props.queued.filter((s) => s.sourceId === source.id && s.state === "waiting").length;
            const kind = source.type === "transfer" ? copy.kindTransfer : copy.kindTrip;
            return (
              <HkRow
                key={`${source.type}:${source.id}`}
                theme={theme}
                lead={<HkTile theme={theme} icon={source.type === "transfer" ? "package" : "truck"} />}
                title={source.code}
                code
                sub={pair(kind, source.origin === null ? "" : fill(strings.loaderHub.originFrom, { hub: source.origin }))}
                below={!source.ready ? <FxChip theme={theme} tone="warning" dense>{copy.checkSealFirst}</FxChip>
                  : waiting > 0 ? <FxChip theme={theme} tone="warning" dense>{`${copy.waitingChip} ${num(waiting)}`}</FxChip>
                    : undefined}
                right={(
                  <FxChip theme={theme} tone={source.received === source.expected ? "success" : "neutral"} dense mono dir="ltr">
                    {`${num(source.received)}/${num(source.expected)}`}
                  </FxChip>
                )}
                chevron
                onPress={() => props.onOpen(source)}
                accessibilityLabel={fill(copy.openA11y, {
                  code: source.code, received: num(source.received), expected: num(source.expected),
                })}
              />
            );
          })}
        </HkList>
      )}
      <RefusedScans theme={theme} locale={props.locale} scans={props.queued.filter((s) => s.state === "refused")} />
    </HkScreen>
  );
}

export function MobileV2ReceivingScanScreen(props: {
  readonly theme: MobileV2Theme;
  readonly locale: string;
  readonly detail: ReceivingDetail;
  readonly saved: boolean;
  readonly online: boolean;
  /** The scans of this transfer or trip that are still in the outbox. */
  readonly queued: ReadonlyArray<QueuedReceivingScan>;
  readonly answers: ReadonlyArray<ReceivingAnswer>;
  readonly busy: boolean;
  readonly onCode: (code: string) => void;
  /** The showcase scans the next parcel here; the live app opens the camera. */
  readonly onSampleScan?: () => void;
  readonly onUndo: (piece: ReceivingPiece) => void;
  readonly onFinish: () => void;
}): React.ReactElement {
  const { theme, detail } = props;
  const { strings, num, fill, direction } = useHkLocale(props.locale);
  const copy = strings.receiving;
  const text = hkText(theme);
  const [showScanned, setShowScanned] = React.useState(false);
  const [scanning, setScanning] = React.useState(false);
  const [cameraRefused, setCameraRefused] = React.useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const [typed, setTyped] = React.useState("");
  const input = React.useRef<TextInput>(null);

  if (detail.stage !== "open") {
    return (
      <HkScreen theme={theme} locale={props.locale}>
        <HkEmpty
          theme={theme}
          icon={detail.stage === "closed" ? "check" : "alert"}
          title={detail.stage === "closed" ? fill(copy.finished, { code: detail.code }) : copy.checkSealFirst}
        />
        <RefusedScans theme={theme} locale={props.locale} scans={props.queued.filter((s) => s.state === "refused")} />
      </HkScreen>
    );
  }

  const openCamera = async (): Promise<void> => {
    if (props.onSampleScan !== undefined) {
      props.onSampleScan();
      return;
    }
    const allowed = permission?.granted === true || (await requestPermission()).granted === true;
    setCameraRefused(!allowed);
    setScanning(allowed);
  };
  const submitTyped = (value: string): void => {
    const code = normalizeMobileV2LoaderBarcodeInput(value);
    if (code === "") return;
    props.onCode(code);
    setTyped("");
    // A handheld scanner can send Enter before the last change; keep the field empty and ready.
    input.current?.clear();
  };

  const waitingCodes = new Set(props.queued.filter((s) => s.state === "waiting").map((s) => s.code.toUpperCase()));
  const isWaiting = (p: ReceivingPiece): boolean => !p.received && waitingCodes.has(p.barcode.toUpperCase());
  const received = detail.pieces.filter((p) => p.received);
  const left = detail.pieces.filter((p) => !p.received && !isWaiting(p));
  const scanned = [
    ...detail.pieces.filter(isWaiting),
    ...[...received].sort((a, b) => (b.receivedAt ?? "").localeCompare(a.receivedAt ?? "")),
  ];
  const shown = showScanned ? scanned : left;
  const blocked = waitingCodes.size > 0
    ? fill(copy.waitingNote, { count: num(waitingCodes.size) })
    : props.online ? null : copy.offlineFinish;

  return (
    <HkScreen
      theme={theme}
      locale={props.locale}
      keyboardShouldPersistTaps="always"
      footer={(
        <>
          {blocked === null ? null : <HkText style={text.sub}>{blocked}</HkText>}
          <FxButton
            theme={theme}
            variant={left.length === 0 ? "primary" : "soft"}
            full
            size="lg"
            icon="check"
            disabled={blocked !== null || props.busy}
            onPress={props.onFinish}
          >
            {copy.finish}
          </FxButton>
        </>
      )}
    >
      {props.saved ? <HkNote theme={theme} tone="warning" icon="wifi-off">{copy.savedList}</HkNote> : null}
      <HkFigure theme={theme} label={copy.received} value={num(received.length)} total={num(detail.pieces.length)}>
        <HkBar theme={theme} pct={detail.pieces.length === 0 ? 0 : (received.length / detail.pieces.length) * 100} />
      </HkFigure>

      {props.answers.map((answer) => (
        <View
          key={answer.id}
          style={{
            backgroundColor: hkSoft(theme, answer.tone).soft, borderRadius: MOBILE_V2_RADII.button, paddingHorizontal: 12, paddingVertical: 12,
          }}
        >
          <StatusText
            politeness={answer.tone === "danger" ? "assertive" : "polite"}
            style={{ ...text.title, color: hkSoft(theme, answer.tone).ink, writingDirection: direction }}
          >
            {answer.message}
          </StatusText>
        </View>
      ))}

      {scanning ? (
        <>
          <FxBarcodeCamera theme={theme} onBarcode={submitTyped} />
          <FxButton theme={theme} variant="soft" full size="md" icon="x" onPress={() => setScanning(false)}>
            {strings.pod.stopScanning}
          </FxButton>
        </>
      ) : (
        <Pressable
          onPress={() => { void openCamera(); }}
          accessibilityRole="button"
          accessibilityLabel={strings.loaderScan.simulateScan}
        >
          <FxViewfinder theme={theme} hint={strings.loaderScan.tapToScan}><FxBarcodeSketch /></FxViewfinder>
        </Pressable>
      )}
      {cameraRefused ? (
        <StatusText politeness="assertive" style={{ ...text.sub, color: theme.danger, writingDirection: direction }}>
          {strings.pod.cameraPermissionRequired}
        </StatusText>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "stretch", columnGap: 8 }}>
        <TextInput
          ref={input}
          value={typed}
          onChangeText={setTyped}
          onSubmitEditing={(event) => submitTyped(event.nativeEvent.text)}
          placeholder={strings.loaderScan.barcodePlaceholder}
          placeholderTextColor={theme.muted}
          autoCapitalize="characters"
          autoCorrect={false}
          returnKeyType="done"
          blurOnSubmit={false}
          accessibilityLabel={strings.loaderScan.barcodeInput}
          style={{ ...hkInput(theme, typed === "" ? direction : "ltr"), flex: 1 }}
        />
        <FxButton
          theme={theme}
          variant="soft"
          disabled={normalizeMobileV2LoaderBarcodeInput(typed) === ""}
          onPress={() => submitTyped(typed)}
        >
          {copy.addScan}
        </FxButton>
      </View>

      <HkPills
        theme={theme}
        items={[
          { key: "left", label: fill(strings.loaderManifestScreen.pendingChip, { count: num(left.length) }), active: !showScanned, onPress: () => setShowScanned(false) },
          { key: "scanned", label: fill(copy.scanned, { count: num(scanned.length) }), active: showScanned, onPress: () => setShowScanned(true) },
        ]}
      />
      {shown.length === 0 ? (
        <HkEmpty theme={theme} icon={showScanned ? "package" : "check"} title={showScanned ? copy.noneScanned : copy.noneLeft} />
      ) : (
        <HkList theme={theme}>
          {shown.slice(0, SHOWN).map((p) => (
            <HkRow
              key={p.id}
              theme={theme}
              lead={<HkTile theme={theme} icon={p.received ? "check" : "package"} tone={p.received ? "success" : "neutral"} />}
              title={p.barcode}
              code
              sub={p.boxTotal > 1 ? fill(copy.boxOf, { number: num(p.boxNumber), total: num(p.boxTotal) }) : undefined}
              badge={p.cold ? <FxChip theme={theme} tone="info" dense>{strings.loaderManifestScreen.coldChip}</FxChip> : undefined}
              right={isWaiting(p) ? <FxChip theme={theme} tone="warning" dense>{copy.waitingChip}</FxChip>
                : p.received && p.undoKey !== null ? (
                  <FxButton
                    theme={theme}
                    variant="soft"
                    disabled={props.busy || !props.online}
                    onPress={() => props.onUndo(p)}
                    accessibilityLabel={fill(copy.undoA11y, { code: p.barcode })}
                  >
                    {strings.loaderScan.undo}
                  </FxButton>
                ) : undefined}
            />
          ))}
          {shown.length > SHOWN ? (
            <HkRow theme={theme} title={fill(copy.moreMissing, { count: num(shown.length - SHOWN) })} titleTone="muted" />
          ) : null}
        </HkList>
      )}
      <RefusedScans theme={theme} locale={props.locale} scans={props.queued.filter((s) => s.state === "refused")} />
    </HkScreen>
  );
}
