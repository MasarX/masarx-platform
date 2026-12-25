// Load list: the parcels each stop needs, what is still left, and the next scan.
// A stop with everything loaded folds to one line.

import * as React from "react";
import { type StyleProp, type ViewStyle } from "react-native";

import { formatFieldOpsTemplate, selectFieldOpsPluralForm, type FieldOpsStrings } from "./i18n";
import {
  HkEmpty,
  HkLabel,
  HkList,
  HkPills,
  HkRow,
  HkScreen,
  HkTile,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxButton, FxChip } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

export interface MobileV2LoaderManifestParcel {
  readonly id: string;
  /** The number shown to the loader; defaults to `id`. */
  readonly code?: string;
  readonly sku?: string;
  readonly destStopId: string;
  /** Group heading. Groups keep the server's order when it is set. */
  readonly stopLabel?: string;
  readonly size?: string;
  /** Null when no weight is recorded. */
  readonly weightKg: number | null;
  readonly cold: boolean;
  readonly scanned: boolean;
  readonly missing?: boolean;
}

export interface MobileV2LoaderManifestScreenProps {
  readonly theme: MobileV2Theme;
  readonly parcels: ReadonlyArray<MobileV2LoaderManifestParcel>;
  /** Marks a pending parcel missing, or takes the mark back. */
  readonly onToggleMissing?: (parcel: MobileV2LoaderManifestParcel) => void;
  readonly onScanNext?: () => void;
  readonly isMarking?: boolean;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

interface ManifestGroup {
  readonly stopId: string;
  readonly items: ReadonlyArray<MobileV2LoaderManifestParcel>;
  readonly weightKg: number;
  readonly scannedCount: number;
}

function groupByDest(
  parcels: ReadonlyArray<MobileV2LoaderManifestParcel>,
): ReadonlyArray<ManifestGroup> {
  const map = new Map<string, MobileV2LoaderManifestParcel[]>();
  for (const p of parcels) {
    const arr = map.get(p.destStopId);
    if (arr === undefined) {
      map.set(p.destStopId, [p]);
    } else {
      arr.push(p);
    }
  }
  const stops = Array.from(map.keys());
  if (parcels.every((p) => p.stopLabel === undefined)) stops.sort();
  return stops.map((stopId) => {
    const items = map.get(stopId) ?? [];
    const weightKg = items.reduce((n, p) => n + (p.weightKg ?? 0), 0);
    const scannedCount = items.filter((p) => p.scanned).length;
    return { stopId, items, weightKg, scannedCount };
  });
}

function formatWeightKg(weightKg: number, displayLocale: string): string {
  return formatMobileV2Number(weightKg, displayLocale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

function parcelLine(
  p: MobileV2LoaderManifestParcel,
  displayLocale: string,
  strings: FieldOpsStrings,
  unit: string,
): string {
  if (p.sku !== undefined && p.size !== undefined && p.weightKg !== null) {
    return formatFieldOpsTemplate(
      strings.loaderManifestScreen.parcelMeta,
      { sku: p.sku, size: p.size, weight: formatMobileV2Number(p.weightKg, displayLocale), unit },
      displayLocale,
    );
  }
  const state = p.scanned
    ? strings.manifestDetailScreen.statusNotes.scanned
    : p.missing === true
      ? strings.manifestDetailScreen.statusNotes.missing
      : strings.loaderManifestScreen.notLoaded;
  return p.weightKg === null
    ? state
    : formatFieldOpsTemplate(
        strings.lookupScreen.metaPair,
        { primary: state, secondary: `${formatMobileV2Number(p.weightKg, displayLocale)} ${unit}` },
        displayLocale,
      );
}

type LoadFilter = "left" | "loaded" | "cold" | "missing";

const FILTERS: Readonly<Record<LoadFilter, (p: MobileV2LoaderManifestParcel) => boolean>> = {
  left: (p) => !p.scanned && p.missing !== true,
  loaded: (p) => p.scanned,
  cold: (p) => p.cold,
  missing: (p) => p.missing === true,
};

export function MobileV2LoaderManifestScreen(
  props: MobileV2LoaderManifestScreenProps,
): React.ReactElement {
  const { theme, parcels } = props;
  const { locale, strings, num, fill, pair } = useHkLocale(props.locale);
  const copy = strings.loaderManifestScreen;
  const unit = strings.routeStopDetail.kg;
  const [filter, setFilter] = React.useState<LoadFilter>("left");
  const [opened, setOpened] = React.useState<ReadonlyArray<string>>([]);
  const groups = React.useMemo(() => groupByDest(parcels), [parcels]);
  const count = (key: LoadFilter): number => parcels.filter(FILTERS[key]).length;
  const left = count("left");
  const pill = (key: LoadFilter, label: string) => ({
    key,
    label: fill(label, { count: num(count(key)) }),
    active: filter === key,
    onPress: () => setFilter(key),
  });
  const isFolded = (g: ManifestGroup): boolean =>
    filter === "left" && g.scannedCount === g.items.length && !opened.includes(g.stopId);
  // Stops still being loaded come first.
  const shown = groups
    .map((g) => ({ g, items: filter === "left" ? g.items : g.items.filter(FILTERS[filter]) }))
    .filter(({ items }) => items.length > 0)
    .sort((a, b) => filter === "left" ? Number(isFolded(a.g)) - Number(isFolded(b.g)) : 0);

  if (parcels.length === 0) {
    return (
      <HkScreen theme={theme} locale={props.locale} style={props.style}>
        <HkEmpty theme={theme} icon="package" title={copy.emptyManifest} />
      </HkScreen>
    );
  }
  return (
    <HkScreen
      theme={theme}
      locale={props.locale}
      style={props.style}
      footer={props.onScanNext === undefined || left === 0 ? undefined : (
        <FxButton theme={theme} variant="primary" full size="lg" icon="scan" onPress={props.onScanNext}>
          {fill(selectFieldOpsPluralForm(strings.pickupDetail, "continueScanning", locale, left), { n: num(left) })}
        </FxButton>
      )}
    >
      <HkPills
        theme={theme}
        items={[
          pill("left", copy.pendingChip),
          pill("loaded", copy.scannedChip),
          ...(count("cold") > 0 ? [pill("cold", copy.coldChainChip)] : []),
          ...(count("missing") > 0 ? [pill("missing", copy.missingChip)] : []),
        ]}
      />
      {shown.length === 0 ? <HkEmpty theme={theme} icon="package" title={copy.emptyFilter} /> : null}
      {shown.map(({ g, items }) => {
        const stop = g.items[0]?.stopLabel ?? g.stopId;
        const done = g.scannedCount === g.items.length;
        const progress = (
          <FxChip theme={theme} tone={done ? "success" : "neutral"} dense mono dir="ltr">
            {`${num(g.scannedCount)}/${num(g.items.length)}`}
          </FxChip>
        );
        if (isFolded(g)) {
          return (
            <HkList key={g.stopId} theme={theme}>
              <HkRow
                theme={theme}
                lead={<HkTile theme={theme} icon="check" tone="success" />}
                title={stop}
                sub={strings.manifestDetailScreen.complete}
                right={progress}
                onPress={() => setOpened([...opened, g.stopId])}
                accessibilityLabel={fill(copy.openStopA11y, { stop })}
              />
            </HkList>
          );
        }
        return (
          <React.Fragment key={g.stopId}>
            <HkLabel theme={theme} right={progress}>
              {g.weightKg > 0
                ? pair(stop, `${formatWeightKg(g.weightKg, locale)} ${unit}`)
                : stop}
            </HkLabel>
            <HkList theme={theme}>
              {items.map((p) => (
                <HkRow
                  key={p.id}
                  theme={theme}
                  lead={(
                    <HkTile
                      theme={theme}
                      icon={p.scanned ? "check" : p.missing === true ? "alert" : "package"}
                      tone={p.scanned ? "success" : p.missing === true ? "danger" : "neutral"}
                    />
                  )}
                  title={p.code ?? p.id}
                  code
                  sub={parcelLine(p, locale, strings, unit)}
                  badge={p.cold ? <FxChip theme={theme} tone="info" dense>{copy.coldChip}</FxChip> : undefined}
                  right={props.onToggleMissing === undefined || p.scanned ? undefined : (
                        <FxButton
                          theme={theme}
                          variant="soft"
                          disabled={props.isMarking}
                          onPress={() => props.onToggleMissing?.(p)}
                          accessibilityLabel={fill(
                            p.missing === true ? copy.undoMissingA11y : strings.manifestDetailScreen.markMissingA11y,
                            { parcelId: p.code ?? p.id },
                          )}
                        >
                          {p.missing === true ? strings.loaderScan.undo : strings.receiveSheet.missingLabel}
                        </FxButton>
                  )}
                />
              ))}
            </HkList>
          </React.Fragment>
        );
      })}
    </HkScreen>
  );
}
