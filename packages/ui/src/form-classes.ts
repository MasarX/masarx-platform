// The one keyboard focus ring for shared buttons and form controls (#913): full-opacity accent clears 3:1 on paper and surface in both themes, and the 2px paper offset keeps it visible on accent fills.
export const focusRingClasses =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent focus-visible:ring-offset-2 focus-visible:ring-offset-ui-paper";

// The same ring drawn on a sibling of a visually hidden `peer` input (the switch track). Tailwind needs the literal class names, so this repeats focusRingClasses with the peer prefix; a unit test keeps the two equal.
export const peerFocusRingClasses =
  "peer-focus-visible:outline-none peer-focus-visible:ring-2 peer-focus-visible:ring-ui-accent peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-ui-paper";

export const formFieldClasses = `w-full min-h-[44px] rounded-lg border border-ui-border bg-ui-surface px-3 py-2.5 text-sm text-ui-ink placeholder:text-ui-muted ${focusRingClasses} aria-invalid:border-ui-danger disabled:cursor-not-allowed disabled:opacity-60`;

export const checkboxClasses = `h-11 w-11 rounded border border-ui-border text-ui-accent accent-[rgb(var(--ui-accent))] ${focusRingClasses} disabled:cursor-not-allowed disabled:opacity-60`;

// The native input owns the 24px target. Inset the 20px circle and offset the padding
// so the label text stays put. Forced colors use the system radio instead (#440).
export const radioClasses = [
  "size-6 shrink-0 -m-0.5 p-0.5 cursor-pointer appearance-none rounded-full border-ui-muted checked:border-ui-accent",
  "before:block before:size-full before:rounded-full before:border-2 before:border-inherit before:bg-ui-surface",
  "checked:before:bg-ui-accent checked:before:shadow-[inset_0_0_0_3px_rgb(var(--ui-surface))]",
  "forced-colors:appearance-auto forced-colors:before:hidden disabled:cursor-not-allowed disabled:opacity-60",
  focusRingClasses,
].join(" ");

export const switchTrackClasses = `inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-ui-border bg-ui-muted/30 transition-colors ${peerFocusRingClasses} peer-checked:bg-ui-accent/80 peer-disabled:cursor-not-allowed peer-disabled:opacity-60`;

// Forced colors paint the thumb in the track's colour and drop its shadow; a system-colour outline keeps it visible, so its position still shows the state.
export const switchThumbClasses =
  "pointer-events-none block h-4 w-4 translate-x-0 rounded-full bg-ui-paper shadow-sm transition-transform peer-checked:translate-x-4 forced-colors:border";
