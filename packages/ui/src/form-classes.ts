// The one keyboard focus ring for shared buttons and form controls (#913): full-opacity accent clears 3:1 on paper and surface in both themes, and the 2px paper offset keeps it visible on accent fills.
export const focusRingClasses =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent focus-visible:ring-offset-2 focus-visible:ring-offset-ui-paper";

// The same ring drawn on a sibling of a visually hidden `peer` input (the switch track). Tailwind needs the literal class names, so this repeats focusRingClasses with the peer prefix; a unit test keeps the two equal.
export const peerFocusRingClasses =
  "peer-focus-visible:outline-none peer-focus-visible:ring-2 peer-focus-visible:ring-ui-accent peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-ui-paper";

export const formFieldClasses = `w-full min-h-[44px] rounded-lg border border-ui-border bg-ui-surface px-3 py-2.5 text-sm text-ui-ink placeholder:text-ui-muted ${focusRingClasses} aria-invalid:border-ui-danger disabled:cursor-not-allowed disabled:opacity-60`;

export const checkboxClasses = `h-11 w-11 rounded border border-ui-border text-ui-accent accent-[rgb(var(--ui-accent))] ${focusRingClasses} disabled:cursor-not-allowed disabled:opacity-60`;

// Drawn, not native (#440): the native disc fills grey in the dark scheme and reads as disabled. The muted ring clears 3:1 on paper and surface in both themes; checked shows an accent dot inside an accent ring. The wrapping label carries the 44px target (`min-h-[44px]`). Forced colors replace the drawn fills and drop the shadow, so there the native control returns and the system draws the checked state.
export const radioClasses = `h-5 w-5 shrink-0 cursor-pointer appearance-none forced-colors:appearance-auto rounded-full border-2 border-ui-muted bg-ui-surface checked:border-ui-accent checked:bg-ui-accent checked:shadow-[inset_0_0_0_3px_rgb(var(--ui-surface))] ${focusRingClasses} disabled:cursor-not-allowed disabled:opacity-60`;

export const switchTrackClasses = `inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-ui-border bg-ui-muted/30 transition-colors ${peerFocusRingClasses} peer-checked:bg-ui-accent/80 peer-disabled:cursor-not-allowed peer-disabled:opacity-60`;

// Forced colors paint the thumb in the track's colour and drop its shadow; a system-colour outline keeps it visible, so its position still shows the state.
export const switchThumbClasses =
  "pointer-events-none block h-4 w-4 translate-x-0 rounded-full bg-ui-paper shadow-sm transition-transform peer-checked:translate-x-4 forced-colors:border";
