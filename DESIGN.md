# Design contract

## 1. Scope and status

This file is the look-and-feel contract. Sections 1–8 describe the shipped implementation, section 9 governs UI changes, and section 10 records known gaps. Use the cited implementation to resolve discrepancies about current behavior.

| Surface | Shipped entry points |
| --- | --- |
| Console V2 | The single operator console. Its router maps supported legacy locations to V2 modules. The root script `dev:console:v2` selects it. `apps/console-v2/src/App.tsx`, `apps/console-v2/src/lib/legacy-routes.ts`, `package.json` |
| Next.js console and portal | Both remain runnable. The Next.js console retires once Console V2 covers its core jobs on DEV. `dev:console` and `dev:console:legacy` select the Next.js console. Console and portal both use `createRootLayout` and the same shared UI package. The console requires authentication by default and the portal layout uses optional authentication. `package.json`, `apps/console/app/layout.tsx`, `apps/portal/app/layout.tsx`, `apps/shared/app-layout.tsx`, [#404](https://github.com/MasarX/masarx-platform/issues/404), [#1692](https://github.com/MasarX/masarx-platform/issues/1692) |
| Landing and public tracking | Standalone HTML, CSS and JavaScript. Both pages use Landing components and token overrides today. [#1692](https://github.com/MasarX/masarx-platform/issues/1692) tracks the remaining visual differences from Console V2. `docs/marketing/landing-v2/index.html`, `docs/marketing/landing-v2/track.html`, `docs/marketing/landing-v2/app.css`, `docs/marketing/landing-v2/app.js` |

FieldOps theme files define light and dark semantic colors, radii and platform font stacks, with a system-mode resolver. The V2 theme files define light, dark and high-visibility (`hivis`, the default) palettes, typography, spacing, radii, dimensions and shadows. `apps/fieldops/src/mobile-theme.ts`, `apps/fieldops/src/mobile-theme-stylesheet.ts`, `apps/fieldops/src/mobile-v2-themes.ts`

## 2. Tokens

### Next.js console, portal and shared UI

Both `globals.css` files import the shared stylesheet, which imports the `--ui-*` tokens from `packages/ui/src/tokens.css`. The Console V2 label designer imports that token file directly and declares no copy. Inside Console V2 its `ui-accent`, `ui-accent-soft`, `ui-accent-hover` and `ui-accent-ink` utilities resolve to Console V2's `--accent`, `--accent-soft`, `--accent-ink` and `--ink-inv`, mapped in `apps/console-v2/tailwind.config.cjs`. Both Tailwind configs extend the shared preset, which maps the core `ui-*` RGB channels to alpha-aware utilities. `apps/console/app/globals.css`, `apps/portal/app/globals.css`, `apps/console/tailwind.config.js`, `apps/portal/tailwind.config.js`, `packages/ui/tailwind-preset.js`, `apps/console-v2/src/styles/label-designer-shared.css`, `apps/console-v2/tailwind.config.cjs`

| `--ui-*` suffixes, in order | Light RGB channels | Dark RGB channels | Source |
| --- | --- | --- | --- |
| `paper`, `surface`, `highlight` | `250 251 254`, `255 255 255`, `238 241 250` | `11 17 33`, `17 24 42`, `30 41 66` | `packages/ui/src/tokens.css` |
| `ink`, `muted`, `border` | `15 23 42`, `71 85 105`, `226 232 240` | `241 245 249`, `148 163 184`, `45 55 80` | `packages/ui/src/tokens.css` |
| `accent`, `accent-hover`, `accent-ink`, `accent-soft` | `79 70 229`, `67 56 202`, `255 255 255`, `224 231 255` | `129 140 248`, `165 180 252`, `11 17 33`, `30 27 75` | `packages/ui/src/tokens.css` |
| `success`, `warning`, `danger`, `danger-ink`, `info` | `2 121 73`, `151 92 1`, `200 38 39`, `255 255 255`, `28 100 213` | `54 158 107`, `221 139 76`, `241 88 86`, `11 17 33`, `96 165 250` | `packages/ui/src/tokens.css` |
| `shadow-rgb`, `shadow-pinned` opacity, `glow-accent` opacity | `15 23 42`, `0.12`, `0.18` | `0 0 0`, `0.35`, `0.25` | `packages/ui/src/tokens.css` |
| `--table-*` overlays | `row-separator` uses border at 15%, `header-bg` highlight at 40%, `hover-bg` ink at 3%, `selected-bg` accent at 5% | 20%, 50%, 4%, 8% respectively | `packages/ui/src/styles.css` |

| `--tag-*` color | Light background / text | Dark background / text | Source |
| --- | --- | --- | --- |
| `gray`, `brown`, `orange` | `#f1f1ef / #6d6c69`, `#f4eeee / #8b624c`, `#fbecdd / #a55604` | `#373737 / #b0afac`, `#3e2f2a / #c49a82`, `#46300e / #e8944a` | `packages/ui/src/styles.css` |
| `yellow`, `green`, `blue` | `#fbf3db / #946400`, `#e6f5e4 / #397857`, `#e1eefa / #3f68b4` | `#3d3415 / #ddb561`, `#1e3a28 / #6db48a`, `#1d2d44 / #7da3e0` | `packages/ui/src/styles.css` |
| `purple`, `pink`, `red` | `#eee5f8 / #80559f`, `#f9e4ee / #af3c7b`, `#fce4e4 / #b1443d` | `#302440 / #b28fd0`, `#3e1e30 / #d97aad`, `#3e1e1e / #df8079` | `packages/ui/src/styles.css` |

| Token area | Shipped values | Source |
| --- | --- | --- |
| Typography | Inter for UI and display, Noto Sans Arabic as fallback, IBM Plex Mono for mono. Inter and Noto load weights 400/500/600/700 and Plex Mono loads 400/500. Shared fonts add no root class. The preset inherits the Tailwind type scale, including `xs/sm/base/lg/xl/2xl/3xl` at 0.75/0.875/1/1.125/1.25/1.5/1.875rem. Shared components use only this scale, with `text-xs` as the smallest size, including the page eyebrow. | `package.json`, `packages/ui/src/styles.css`, `packages/ui/tailwind-preset.js`, `apps/console/app/layout.tsx`, `apps/portal/app/layout.tsx`, `apps/shared/fonts.ts`, `packages/ui/src/page-header.tsx` |
| Spacing, radius and breakpoints | The preset inherits Tailwind defaults. The panel section uses `p-5` (1.25rem) and `rounded-xl` (0.75rem). Shared fields use `px-3 py-2.5` (0.75/0.625rem) and `rounded-lg` (0.5rem). Screen minima `sm/md/lg/xl/2xl` are 640/768/1024/1280/1536px. The shell uses `lg` and the split layout uses `md`. | `package.json`, `packages/ui/tailwind-preset.js`, `packages/ui/src/section.tsx`, `packages/ui/src/form-classes.ts`, `packages/ui/src/app-shell.tsx`, `packages/ui/src/resource-page-split-layout.tsx` |
| Shadow | `shadow-soft` uses `0 1px 2px` plus `0 10px 24px -20px` at 0.06/0.14 opacity in light, and `0 1px 2px` plus `0 14px 36px -26px` at 0.38/0.48 in dark, with the theme's shadow RGB. | `packages/ui/src/tokens.css`, `packages/ui/tailwind-preset.js` |
| Motion | Table fast/normal transitions are 100/200ms. Preset durations are 220ms fade-in, 240ms fade-up and slide-up, 200ms slide-down, scale-in and slide-in-right, 150ms slide-out-right, 1.5s pulse-dot and 2s shimmer. | `packages/ui/src/styles.css`, `packages/ui/tailwind-preset.js` |
| Stacking | Modal and drawer overlays use z-index 80 and their content 90. The toast viewport and focused skip link use 50. | `packages/ui/src/modal.tsx`, `packages/ui/src/drawer.tsx`, `packages/ui/src/toast.tsx`, `packages/ui/src/app-shell.tsx` |

### Console V2

`tokens.css` is the source for the V2 palette. The CSS entry imports it before the base, shell and component styles. The root and V2 Tailwind configs also reference the shared preset. `apps/console-v2/src/styles/index.css`, `apps/console-v2/src/styles/tokens.css`, `tailwind.config.js`, `apps/console-v2/tailwind.config.cjs`

| Token suffixes or names, in order | Light OKLCH channels | Dark OKLCH channels | Source |
| --- | --- | --- | --- |
| `paper`, `paper-2`, `paper-3`, `paper-raise` | `0.992 0.003 80`, `0.978 0.004 80`, `0.962 0.005 80`, `1 0 0` | `0.16 0.008 250`, `0.13 0.008 250`, `0.11 0.008 250`, `0.19 0.009 250` | `apps/console-v2/src/styles/tokens.css` |
| `ink`, `ink-2`, `ink-3`, `ink-inv` | `0.20 0.012 250`, `0.38 0.012 250`, `0.46 0.012 250`, `0.99 0 0` | `0.92 0.005 250`, `0.74 0.008 250`, `0.60 0.008 250`, `0.10 0.008 250` | `apps/console-v2/src/styles/tokens.css` |
| `line`, `line-2`, `line-strong` | `0.91 0.005 80`, `0.86 0.006 80`, `0.78 0.008 80` | `0.26 0.010 250`, `0.32 0.010 250`, `0.42 0.012 250` | `apps/console-v2/src/styles/tokens.css` |
| `accent`, `accent-soft`, `accent-ink` | `0.45 0.13 158`, `0.94 0.05 158`, `0.32 0.10 158` | `0.68 0.13 158`, `0.28 0.06 158`, `0.85 0.12 158` | `apps/console-v2/src/styles/tokens.css` |
| `warn`, `warn-soft`, `warn-ink` | `0.68 0.14 60`, `0.96 0.05 80`, `0.40 0.12 60` | `0.78 0.14 70`, `0.30 0.08 70`, `0.88 0.12 70` | `apps/console-v2/src/styles/tokens.css` |
| `danger`, `danger-soft`, `danger-ink` | `0.58 0.18 28`, `0.96 0.04 28`, `0.42 0.16 28` | `0.70 0.16 28`, `0.30 0.10 28`, `0.85 0.14 28` | `apps/console-v2/src/styles/tokens.css` |
| `info`, `info-soft`, `info-ink` | `0.55 0.13 245`, `0.96 0.03 245`, `0.38 0.12 245` | `0.70 0.12 245`, `0.28 0.06 245`, `0.85 0.10 245` | `apps/console-v2/src/styles/tokens.css` |
| `chrome`, `chrome-ink`, `chrome-ink-soft`, `chrome-line` | `0.18 0.012 250`, `0.92 0.005 250`, `0.72 0.012 250`, `0.28 0.012 250` | `0.10 0.008 250`, `0.92 0.005 250`, `0.70 0.012 250`, `0.20 0.010 250` | `apps/console-v2/src/styles/tokens.css` |
| `cmd-bg`, `cmd-kbd`, `rail-bg`, `rail-ink` | `0.24 0.012 250`, `0.30 0.012 250`, `0.97 0.005 80`, `0.42 0.012 250` | `0.16 0.010 250`, `0.22 0.010 250`, `0.13 0.008 250`, `0.74 0.008 250` | `apps/console-v2/src/styles/tokens.css` |

`--good`, `--good-soft` and `--good-ink` alias their `accent` counterparts in both themes. `apps/console-v2/src/styles/tokens.css`

| Token area | Shipped values | Source |
| --- | --- | --- |
| Typography | Geist for `--font-ui` and `--font-display` with IBM Plex Sans Arabic and system fallbacks, Geist Mono for `--font-mono`. `--text-2xs/xs/sm/base/md/lg/xl/2xl/3xl` are 11/12/13/14/15/18/24/30/38px. The HTML requests Geist 400–800, Geist Mono 400–600 and Plex Arabic 400–700 at 100 increments. | `apps/console-v2/src/styles/tokens.css`, `apps/console-v2/index.html` |
| Spacing and density | `--s-1/2/3/4/5/6/8/10/12` are 4/8/12/16/20/24/32/40/48px. Row and cell vertical/horizontal padding are 4/8px compact, 6/10px comfortable and 9/12px cozy. | `apps/console-v2/src/styles/tokens.css` |
| Radius and shell | `--r-1/2/3/4/pill` are 3/4/6/8/999px. `--topbar-h` 44px, `--sidenav-w` 240px, `--sidenav-w-collapsed` 56px, `--sidenav-w-rail` 52px, `--evidence-h` 28px and `--notifs-w` 360px. | `apps/console-v2/src/styles/tokens.css` |
| Shadow and focus | `--shadow-soft` uses `0 1px 2px` and `0 4px 12px` at 0.06/0.04 opacity in light, 0.5/0.4 in dark. `--shadow-pop` uses `0 8px 24px` and `0 1px 4px` at 0.16/0.08 in light, 0.6/0.4 in dark. Both use `oklch(0.20 0.012 250)` in light and black in dark. `--focus-ring` layers 2px of paper and 4px of accent. | `apps/console-v2/src/styles/tokens.css` |
| Motion and stacking | Fast/base/drawer are 100/160/220ms with `cubic-bezier(0.2, 0.8, 0.2, 1)`. Rail/top bar/drawer/modal/palette/toast are 30/40/60/70/80/90. The notifications panel, navigation flyout and skip link use local z-index values 50, 100 and 1000. | `apps/console-v2/src/styles/tokens.css`, `apps/console-v2/src/styles/shell.css`, `apps/console-v2/src/styles/base.css` |
| Breakpoints | Page headers reflow at max-width 720px. Module rules also use max-width 980px and 1100px. Split-table pages change at max-height 700px, and modules include a max-height 760px rule. | `apps/console-v2/src/styles/components.css`, `apps/console-v2/src/styles/modules.css` |

### Console V2 to shared token mapping

Console V2's tokens define the reference look. The shared UI, Landing and public tracking tokens converge to them. Each difference in the table is a known gap tracked in [#1692](https://github.com/MasarX/masarx-platform/issues/1692). The label designer currently uses the shared `--ui-*` tokens. A change to either side updates this table. Values use each file's own notation: OKLCH channels for Console V2 and RGB channels for the shared tokens. `apps/console-v2/src/styles/tokens.css`, `packages/ui/src/tokens.css` ([#162](https://github.com/MasarX/masarx-platform/issues/162))

| Console V2 token | Shared counterpart | Console V2 light / dark (OKLCH) | Shared light / dark (RGB) |
| --- | --- | --- | --- |
| `--paper` | `--ui-paper` | `0.992 0.003 80` / `0.16 0.008 250` | `250 251 254` / `11 17 33` |
| `--paper-raise` | `--ui-surface` | `1 0 0` / `0.19 0.009 250` | `255 255 255` / `17 24 42` |
| `--ink` | `--ui-ink` | `0.20 0.012 250` / `0.92 0.005 250` | `15 23 42` / `241 245 249` |
| `--ink-2` | `--ui-muted` | `0.38 0.012 250` / `0.74 0.008 250` | `71 85 105` / `148 163 184` |
| `--line` | `--ui-border` | `0.91 0.005 80` / `0.26 0.010 250` | `226 232 240` / `45 55 80` |
| `--accent-soft` | `--ui-accent-soft` | `0.94 0.05 158` / `0.28 0.06 158` | `224 231 255` / `30 27 75` |
| `--warn` | `--ui-warning` | `0.68 0.14 60` / `0.78 0.14 70` | `151 92 1` / `221 139 76` |
| `--danger` | `--ui-danger` | `0.58 0.18 28` / `0.70 0.16 28` | `200 38 39` / `241 88 86` |
| `--info` | `--ui-info` | `0.55 0.13 245` / `0.70 0.12 245` | `28 100 213` / `96 165 250` |

- Fonts: Console V2 uses Geist, IBM Plex Sans Arabic and Geist Mono; shared UI uses Inter, Noto Sans Arabic and IBM Plex Mono. `packages/ui/src/styles.css`
- Radii: Console V2 `--r-1/2/3/4` are 3/4/6/8px; shared UI has no radius variables and uses Tailwind defaults.
- Type scale: Console V2 `--text-*` runs 11–38px; shared UI has no type-scale variables and uses the Tailwind scale.
- Motion: Console V2 `--dur-fast/base/drawer` are 100/160/220ms; shared UI has no motion variables and uses the durations in its stylesheet and preset. `packages/ui/tailwind-preset.js`

### Landing and public tracking

The landing build prepends the shared `--ui-*` declarations from `packages/ui/src/tokens.css` to `app.css`. `--bg` aliases `paper`, `--text` aliases `ink`, `--brand` aliases the light `accent`, and light `--surface-strong` aliases `surface`, all with unchanged values. The other values below differ from the shared tokens and form the one landing override at the top of `app.css`: `--muted`, dark `--surface-strong` and `--brand`, `--accent`, `--accent-2`, the translucent `--surface`, the 12/16/20/28px radii and the system font stacks. `scripts/frontend/build-landing.js`, `scripts/frontend/landing-shared-tokens.js`, `docs/marketing/landing-v2/app.css`

| Token area | Shipped values | Source |
| --- | --- | --- |
| Brand | `--brand` `#4F46E5`, `--accent` `#818CF8`, `--accent-2` `#10B981` and `--btn-primary-text` `#ffffff` under `data-variant="ai"` in both themes. | `docs/marketing/landing-v2/app.css`, `docs/marketing/landing-v2/index.html`, `docs/marketing/landing-v2/track.html` |
| Background and surfaces | `--bg` `#FAFBFE` / `#0B1121`, `--surface` `rgba(255, 255, 255, 0.92)` / `rgba(15, 23, 42, 0.80)`, `--surface-strong` `#ffffff` / `#111827` in light / dark order. | `docs/marketing/landing-v2/app.css` |
| Text, grid and border | `--text` `#0F172A` / `#F1F5F9` and `--muted` `#546275` / `rgba(241, 245, 249, 0.65)`. Brand-colored text and icons use `--brand-text`, which is `--brand` in light and `--accent` in dark. For `rgba(79, 70, 229, alpha)`, light/dark alpha is 0.10/0.18 for `--border`, 0.03/0.06 for `--tint-1`, 0.06/0.10 for `--tint-2`, 0.06/0.10 for `--grid-a` and 0.03/0.05 for `--grid-b`. `--grid-opacity` is 0.10/0.30. | `docs/marketing/landing-v2/app.css` |
| Status and scrim | `--success` `#047857`, `--warning` `#B45309`, `--danger` `#B91C1C` and `--scrim` `#080E1C` in both themes. Tracking map status, the map pin and map overlays use these landing tokens. Request banners keep their theme-specific shared status tokens. Tracking colors also use landing brand, surface, text and border tokens. | `docs/marketing/landing-v2/app.css`, `tests/unit/landing-tracking-tokens.test.js` |
| Hero wash | `--wash-1/2/3` mix brand, accent and accent-2 with transparent at 14/8/6% in light and 18/12/8% in dark. | `docs/marketing/landing-v2/app.css` |
| Typography | System-first sans stacks, with Noto Sans Arabic, IBM Plex Sans Arabic and Tajawal in the Arabic fallback list, and a system monospace stack. Selector-level sizes include 14px navigation/buttons, 16px card titles, 17px section leads, `clamp(26px, 2.5vw, 36px)` section headings and `clamp(40px, 4vw, 68px)` hero headings. | `docs/marketing/landing-v2/app.css` |
| Spacing and radius | `--gutter` `clamp(18px, 3vw, 28px)`, `--scroll-offset` 92px, `--safe-left/right` from safe-area insets with 0px fallbacks. Section padding is `clamp(72px, 8vw, 140px)` vertically. `--radius-sm/md/lg/xl/pill` are 12/16/20/28/999px. | `docs/marketing/landing-v2/app.css` |
| Shadow | `--shadow-sm` layers `0 1px 3px` and `0 8px 24px`, with black at 0.04/0.06 light and 0.20/0.30 dark. `--shadow-md` layers `0 2px 4px` and `0 12px 40px`, with black at 0.04/0.08 light and 0.20/0.35 dark. | `docs/marketing/landing-v2/app.css` |
| Motion and stacking | `--dur-fast`, `--dur` and `--dur-slow` are 130/220/420ms with `cubic-bezier(0.2, 0.8, 0.2, 1)`. Floating CTA/mobile menu/header/map overlay/skip link use z-index 40/49/50/80/999. Map confirmation and expansion controls use 1200 within the map UI. | `docs/marketing/landing-v2/app.css` |
| Breakpoints | Marketing uses max-width 768px and 560px. Public tracking adds max-width 1100px and 720px. | `docs/marketing/landing-v2/app.css` |

## 3. Theming

| Surface | Choice, persistence and application |
| --- | --- |
| Next.js console and portal | `ThemeToggle` offers system, light and dark. System is the default and listens for OS changes. Explicit overrides are stored in `localStorage["masarx-ui-theme"]` (`THEME_STORAGE_KEY`) and system mode clears that key. The provider sets root `data-theme` and `color-scheme`. `packages/ui/src/theme-toggle.tsx`, `packages/ui/src/theme.tsx` |
| Console V2 | Uses the shared theme provider, so theme choice, storage and system-mode behavior match the Next.js row. The top-bar theme button cycles system, light and dark. A theme saved under the old `console-v2.theme` key moves to the shared key on first load. Density stays a Console V2 setting: HTML starts comfortable, `console-v2.density` stores it, root `data-density` applies it and the top bar cycles compact, comfortable and cozy. `apps/console-v2/index.html`, `apps/console-v2/src/lib/theme.tsx`, `apps/console-v2/src/shell/Topbar.tsx` |
| Landing and public tracking | Follows the shared contract in the Next.js row: `localStorage["masarx-ui-theme"]` holds `light` or `dark` for an explicit choice, and no stored value means system mode, which follows live OS changes. Startup order is a valid `?theme=` override, the shared key, a choice saved under the old `masarx_theme` key (moved to the shared key once), then the OS. An untouched visit stores nothing. HTML `data-theme="light"` only covers the paint before the script runs. The toggle flips light and dark and stores the choice. It is a plain action button without `aria-pressed`: its text and its `aria-label` (`theme_dark_aria` / `theme_light_aria`) name the theme a click switches to. Motion follows the same pattern: `localStorage["masarx-motion"]` holds `on` or `off` for an explicit choice from the header Pause motion / Play motion control or a valid `?motion=`, and no stored value follows the OS reduced-motion setting live, then motion on. The old `masarx_motion` value is dropped unread because older builds stored every resolved state there. The HTML ships no `data-motion`, so nothing moves before the script resolves it. A separate reduced-motion CSS override also applies. `docs/marketing/landing-v2/app.js`, `docs/marketing/landing-v2/index.html`, `docs/marketing/landing-v2/track.html`, `docs/marketing/landing-v2/app.css` |

## 4. Layout

| Surface | Shell, page structure and responsive behavior |
| --- | --- |
| Next.js console and portal | Shared full-height shell, capability-aware sections and a toolbar with breadcrumbs and the user menu; page content follows the toolbar. The user menu is a drawer from the inline end that holds the access details, scope controls and sign-out, like the Console V2 user menu. The default contained shell is 1200px, configurable, with a full-width option. `PageContainer` defaults to full width and can opt into the shell cap. At `lg`, the desktop sidebar is collapsible and uses `w-72` when open; the page toolbar holds the one Collapse and Full width pair, and the page scroll area runs to the window's bottom edge. Smaller widths use a navigation drawer. Signed out, the shell is a minimal frame: brand, theme selector and the page, with no navigation, search, context strip or layout controls. Resource split layouts switch from stacked to side-by-side at `md`. `apps/shared/app-layout.tsx`, `packages/config/src/ui-defaults.ts`, `packages/ui/src/app-shell.tsx`, `packages/ui/src/navigation-next.tsx`, `packages/ui/src/page-container.tsx`, `packages/ui/src/resource-page-split-layout.tsx` |
| Console V2 | Viewport grid without a shared page max width. Top bar holds navigation context, search and preferences. The side navigation uses a 52px rail and a 240px pinned mode. Main scrolls internally and the status bar spans the bottom. The notifications panel can reserve a 360px gutter. Pages use a title/actions header and may use split-table scrolling. Below the 720px header breakpoint the title, pills and actions take full rows. At 720px and below the shell is one column: a top bar navigation control opens the side navigation as an inline-start overlay drawer, which starts closed and closes on navigation without changing the saved desktop pin, and the notifications gutter is dropped. `apps/console-v2/src/shell/AppShell.tsx`, `apps/console-v2/src/shell/Sidenav.tsx`, `apps/console-v2/src/shell/Topbar.tsx`, `apps/console-v2/src/styles/tokens.css`, `apps/console-v2/src/styles/shell.css`, `apps/console-v2/src/styles/components.css` |
| Landing and public tracking | Sticky header, centered sections and footer. `.container` is the smaller of `clamp(960px, 92vw, 1440px)` and viewport width minus two gutters. Header navigation collapses and primary grids stack at 768px. At 560px the header hides the primary CTA. Tracking stacks its main columns at 1100px and reduces card grids to one column at 720px. `docs/marketing/landing-v2/index.html`, `docs/marketing/landing-v2/track.html`, `docs/marketing/landing-v2/app.css` |

### FieldOps V2 cash handover

The COD ledger totals stops by currency. A handover records one of the route's COD currencies. For a route without COD, the signer uses the configured default currency. The latest-handoff card uses the saved currency. Records created by the previous signer display in SAR. Keep each amount and its currency together in right-to-left layouts. The ledger handover and End of Route reconciliation display saved times in the signed-in organization’s time zone and counts in the app language.

### FieldOps V2 navigation

Tasks (`mobile-tasks`) is the only post-sign-in default home. The navigation drawer's Home section offers drivers Today (`mobile-today`) with the calendar icon. The role-aware bottom bar selects up to five items from the resolved navigation. See [the navigation pack](supabase/migrations/202605101800_mobile_v2_navigation_pack_v1.sql) and [the shell navigation helpers](apps/fieldops/src/mobile-v2-shell-helpers.ts).

## 5. Components

The Next.js apps use repository-owned Tailwind components with Radix primitives for dialogs, drawers, dropdowns, tabs, tooltips and toasts. Console V2 uses its own CSS and components, with Radix Dialog for its overlays and cmdk for its palette. Landing uses native HTML controls and local styles. `packages/ui/package.json`, `packages/ui/src/index.ts`, `packages/ui/src/client.ts`, `apps/console-v2/src/components/Drawer.tsx`, `apps/console-v2/src/components/Modal.tsx`, `apps/console-v2/src/components/Palette.tsx`, `docs/marketing/landing-v2/index.html`

| Surface | Shared components and options |
| --- | --- |
| Next.js console and portal | `AppShell`, `NavigationNext`, `ContextStrip`, `PageContainer`, `PageHeader` and `Section` build pages. `Section` is panel/plain and can collapse. `Button` is solid/ghost/soft with sm/md/lg and disabled/loading states. `Badge` is neutral/accent/success/warning/danger/info with sm/md/lg and optional dot/icon. `packages/ui/src/index.ts`, `packages/ui/src/section.tsx`, `packages/ui/src/button.tsx`, `packages/ui/src/badge.tsx` |
| Next.js console and portal | `FormField`, `Input`, `Select`, `Textarea`, `Checkbox`, `RadioGroup`, `Switch`, `Combobox` and date/time pickers cover forms. Inputs and selects expose invalid and disabled states. `ResourceTable` and `ResourceDetail` cover records. `Modal`, `Drawer`, `ConfirmDialog`, `Tabs`, `Dropdown`, `Tooltip`, `CommandPalette` and `ToastHost` cover interaction and feedback. Drawers accept left/right/start/end. Toast tones are neutral/success/error/warning/info. `packages/ui/src/index.ts`, `packages/ui/src/client.ts`, `packages/ui/src/input.tsx`, `packages/ui/src/select.tsx`, `packages/ui/src/drawer.tsx`, `packages/ui/src/use-toast.tsx` |
| Console V2 | `PageHeader`, `KPICard`, `DataTable` and `RelatedRail` compose workbenches. `Button` supports primary/ghost/danger, sm/md and capability-disabled states. `Chip` supports good/warn/danger/info/neutral/ink and xs/sm. The Dispatch stop table shows the recipient's delivery option as an xs `Chip` (warn for branch pickup, info for safe place), with an "other" instruction in `<bdi>`. `Drawer` exposes sm/md/lg/xl and optional expansion, with base width 480px, lg 720px, xl 960px and a 92vw cap before expansion. `Modal`, `Palette`, `StateView`, `Spinner` and `Toast` cover overlays and feedback. Toast tones are good/warn/danger/info. `apps/console-v2/src/components`, `apps/console-v2/src/styles/components.css` |
| Console V2 live refresh | Live pages (Dispatch, Shipments, Tracking map) put `LiveChip` first in the header pills with syncing/live/reconnecting/offline/polling states, using `.dot--pulse` for live and `.dot--hollow` for reconnecting. When `ui_presentation_policy.live_refresh` is missing or invalid, it shows a danger-tone not-configured state that names that key and offers Refresh, with no reconnect, polling or paused banner. Its label is the page's only connection live region, and the Statusbar repeats it as an `aria-hidden` segment. `StaleBanner` (`.stale-banner`, `--danger` offline) and `StaleLabel` (`.stale-label`) mark stale data and are not live regions. `NewRowsStrip` (`.new-rows`) holds new rows behind Show and keeps on-screen order, and `.is-updated` flashes rows changed in place. `Button` `pausedReasonId` pauses a write while offline, and pauses sign-in's Sign in and Send email link while the email (or, for Sign in, the password) is empty: it stays focusable with `aria-disabled` and points `aria-describedby` at the visible `.write-off` reason, which names what to do. `ConflictToast` (`.toast--conflict`, `role="alert"`) shows inside the open edit form through `ConflictSlot` and offers Review change and Keep editing. `apps/console-v2/src/components`, `apps/console-v2/src/components/LiveStatus.tsx`, `apps/console-v2/src/lib/live-connection.ts`, `apps/console-v2/src/modules/auth/LoginModule.tsx`, `apps/console-v2/src/styles/components.css` |
| Landing and public tracking | Primary/ghost buttons, badges, cards, disclosure panels, form controls and inline status messages use local classes. Tracking adds step, request banner and map-dialog components, a timeline drawn on the inline-start edge, and a live delivery card with a read-only area overlay (a dashed `.track-courier-area` cell, never a point) and a dashed notice box for states without a map. Proof of delivery uses a two-column `.pod-grid` of `.pod-thumb` buttons around a 4:3 `.pod-tile` (photo on `--tint-1`, signature on `--surface-strong`, one column gap step down at 720px), and a viewer dialog that reuses the map-dialog overlay. The delivery-options card is one `.choices` radiogroup of `.choice` tiles (styled native radios); a tile shows a 3px focus outline when its radio has keyboard focus (`--brand` in light, `--accent` in dark), safe place nests a `.choices.nested` place group, the branch detail block builds on `.track-definition`, and every group drops to one column at 720px. `docs/marketing/landing-v2/index.html`, `docs/marketing/landing-v2/track.html`, `docs/marketing/landing-v2/app.css` |

## 6. States

| Surface | Shipped states |
| --- | --- |
| FieldOps V2 | Delivery stops and pickups use the shared scan policy feedback beside the parcel scan controls. It offers Retry and announces progress and failures through the common status component. [Scan policy feedback](apps/fieldops/src/mobile-v2-scan-policy-feedback.tsx) |
| Next.js console and portal | Root loading renders a localized heading and `LoadingState` with page/section skeleton variants. `EmptyState` has page/inline/card variants and accepts an action. Root not-found includes a home action. Route errors render `ErrorState` with reset, and the global fallback supplies its own shell. Missing configuration renders `MissingEnvNotice` with required/optional guidance and an error label. `AuthGate` handles sign-in and access errors. `apps/shared/app-fallbacks.tsx`, `apps/shared/app-error.tsx`, `apps/shared/missing-env.tsx`, `apps/shared/app-layout.tsx`, `packages/ui/src/loading-state.tsx`, `packages/ui/src/empty-state.tsx`, `packages/ui/src/auth-gate.tsx` |
| Console V2 | `StateView` supports loading/empty/error/denied with optional action or capability lock. The router shows retry on error, redirects recognized legacy routes via a loading view, and otherwise shows not-found with a dashboard action. Auth and metadata have loading, error and permission-denied guard views. Shipment history and the label composer show localized loading and alert states while their code loads, and retry within the current view if loading fails. The outer render boundary has its own alert and retry. Missing backend configuration yields a null client. Seed behavior is gated by seed mode, and live sign-in requires a configured client. `apps/console-v2/src/components/StateView.tsx`, `apps/console-v2/src/components/DeferredView.tsx`, `apps/console-v2/src/components/ErrorBoundary.tsx`, `apps/console-v2/src/App.tsx`, `apps/console-v2/src/shell/AppGuard.tsx`, `apps/console-v2/src/lib/supabase.ts`, `apps/console-v2/src/lib/seed-loader.ts`, `apps/console-v2/src/lib/auth.ts` |
| Landing and public tracking | Forms disable submit while requests run and update localized inline status. A form whose own endpoint is unset shows its localized unavailable message as soon as it appears and disables its controls. Tracking keeps this message after a header reset. Driver status lookup keeps it after signup, with token confirmation in the separate note. The shared contact and tenant signup form stays usable while either endpoint is set. Tracking has an empty timeline fallback and renders unavailable request controls conditionally. The live delivery card shows loading, live, too far, paused, hidden, error (keeps the promised window, offers retry) and expired (verify again); only its connection status is a `role="status"` region and its notices are not live regions. The proof of delivery card shows loading (two skeleton tiles), ready, file error (a missing tile per failed file and a reload button), window ended and verify again (notice box), partial delivery (box count and a note) and unavailable (one plain line, no card); its dialog traps focus, closes on Escape and returns focus to the tile. The delivery-options card has loading, ready, no pickup branches and changes closed states; a missing safe-place consent is reported on submit in `.form-status` with `role="alert"`, and the checkbox gets `aria-invalid` and `aria-describedby`. Runtime-dependent links can be hidden when unset. `docs/marketing/landing-v2/app.js`, `docs/marketing/landing-v2/index.html`, `docs/marketing/landing-v2/track.html` |

## 7. Language and direction

| Surface | Locale, RTL and formatting |
| --- | --- |
| Next.js console and portal | Merge shared and app EN/AR catalogs. The locale comes from app configuration, defaulting to English. The primary language subtag selects messages with English fallback and determines RTL against the configured list, which defaults to `ar`. The server sets root `lang` and `dir`, and the missing-configuration and global-error documents derive `dir` from the same locale and RTL list. The shared shell and sections use inline utilities such as `border-e` and `border-s`. Shared resource formatting uses `Intl` with configured locale and an optional per-format timezone. `apps/shared/app-layout.tsx`, `apps/shared/i18n/direction.ts`, `apps/shared/missing-env.tsx`, `apps/shared/app-error.tsx`, `apps/shared/i18n/load-messages.ts`, `apps/console/i18n/index.ts`, `apps/portal/i18n/index.ts`, `packages/config/src/ui-defaults.ts`, `packages/ui/src/app-shell.tsx`, `packages/ui/src/section.tsx`, `packages/ui/src/resource-utils.ts` |
| Console V2 | EN/AR catalogs, English default, browser toggle and `console-v2.locale` in local storage. Sets root `lang` and `dir` and falls back from active catalog to English, supplied text or key. Router and auth guard fallbacks read the `route` and `guard` catalog sections. Stylesheet edges use logical inline-start/end properties. The few that stay physical, such as `translate(-50%)` centering, the right-side notifications panel and workflow-canvas coordinates, each carry a `/* physical: <why> */` comment. `rtl.css` prioritizes IBM Plex Sans Arabic, reverses the drawer slide and stepper arrow, and isolates IDs, numeric spans and timestamps in LTR runs. `Intl` helpers use the browser's preferred regional variant of the active language, else the bare `en` or `ar` tag, for dates, numbers and currency. Date/time uses the active tenant's `tenant_default_timezone` once identity has loaded (`TenantTimeZoneSync`), else `DISPLAY_TIME_ZONE`, the user's own time zone. Both are decided in `i18n.tsx`, and an invalid zone name falls back to the user's zone. Currency without a supplied code is formatted as a number. `apps/console-v2/src/lib/i18n.tsx`, `apps/console-v2/src/lib/seed-raw/i18n/en.js`, `apps/console-v2/src/lib/seed-raw/i18n/ar.js`, `apps/console-v2/src/shell/AppGuard.tsx`, `apps/console-v2/src/shell/RouteError.tsx`, `apps/console-v2/src/styles/rtl.css`, `apps/console-v2/src/styles/components.css`, `apps/console-v2/src/styles/shell.css` |
| Landing and public tracking | EN/AR content uses a localized path and language toggle. The language toggle is a plain action button without `aria-pressed`, named by `lang_toggle_aria` for the language a click switches to. `setLang` updates root `lang`/`dir` and writes `masarx_lang`. CSS uses inline properties for containers, controls and the tracking timeline and flips the hero wash under RTL. The Arabic stack is selected by `html[lang="ar"]`. Tracking renders dates/windows with `Intl.DateTimeFormat` using the document language. `docs/marketing/landing-v2/content.js`, `docs/marketing/landing-v2/app.js`, `docs/marketing/landing-v2/app.css` |

## 8. Accessibility

| Area | Shipped behavior |
| --- | --- |
| Focus and landmarks | Shared UI controls use one keyboard focus ring, `focusRingClasses`: full-opacity accent with a 2px paper offset, at least 3:1 on paper and surface in both themes (`tests/unit/shared-focus-ring.test.ts`). The base input, select and textarea rule in `packages/ui/src/styles.css` and the combobox's `focus-within` ring repeat it as literals for Tailwind. `tests/unit/shared-focus-ring-usage.test.ts` rejects a focus ring in shared UI or the web apps that uses another colour or an opacity suffix, or falls below 3:1. The shared shell provides a skip link. V2 uses `:focus-visible` with `--focus-ring` and one translated skip link to main, rendered by the shell; `index.html` has none. Landing has a skip link and visible button/map focus outlines. Its skip link and other in-page links move keyboard focus to their target, so the next Tab continues there (`tests/landing-e2e/landing-in-page-link-focus.spec.ts`). `packages/ui/src/button.tsx`, `packages/ui/src/form-classes.ts`, `packages/ui/src/app-shell.tsx`, `apps/console-v2/src/styles/base.css`, `apps/console-v2/src/shell/AppShell.tsx`, `docs/marketing/landing-v2/index.html`, `docs/marketing/landing-v2/app.css` |
| Labels and announcements | Shared fields wire invalid/error descriptions and the combobox exposes expanded and active-option state. Shared loading and empty views use polite status. V2 labels table selection/actions, announces toasts, and announces `StateView` loading through polite status and errors through an alert. Landing uses labels, navigation `aria-expanded` and polite form status. `packages/ui/src/input.tsx`, `packages/ui/src/combobox.tsx`, `packages/ui/src/loading-state.tsx`, `packages/ui/src/empty-state.tsx`, `apps/console-v2/src/components/DataTable.tsx`, `apps/console-v2/src/components/Toast.tsx`, `apps/console-v2/src/components/StateView.tsx`, `docs/marketing/landing-v2/index.html`, `docs/marketing/landing-v2/app.js` |
| Form validation | Shared `Form` sets `noValidate`, so the field's translated message and `aria-invalid` replace the browser's bubble, and `useZodForm` checks a field when it is left, then on every change. A disabled shared Sign in points `aria-describedby` at a visible line naming the field it waits for. V2 sign-in also sets `noValidate` and marks an invalid email when the field is left, with a described-by `role="alert"` message. Both sign-in forms show catalog copy chosen by the auth error's code, never the server's text: check your email and password only for wrong credentials, wait and try again for a rate limit, a could-not-reach-the-server message for a network failure, and a general failure otherwise (`packages/ui/src/auth-errors.ts`). `packages/ui/src/form.tsx`, `packages/ui/src/auth-sign-in.tsx`, `packages/ui/src/auth-errors.ts`, `apps/console-v2/src/modules/auth/LoginModule.tsx` |
| Keyboard | Radix-backed dialogs/drawers provide keyboard dismissal and focus management. Shared shortcuts ignore editable targets and IME composition. V2 uses keyboard navigation in the command palette. Landing's expanded tracking map handles Escape, sets initial focus and restores focus on close. A tracking stage change that hides the focused control moves focus to the new stage's `tabindex="-1"` heading. `packages/ui/src/modal.tsx`, `packages/ui/src/drawer.tsx`, `packages/ui/src/hooks/use-keyboard-shortcuts.ts`, `apps/console-v2/src/components/Palette.tsx`, `docs/marketing/landing-v2/app.js` |
| Target size | V2 compact icon buttons (table row actions, table group menu, dashboard widget edit actions) are 24 by 24 CSS px, the WCAG 2.2 AA 2.5.8 minimum. `apps/console-v2/tests/a11y/target-size.a11y.spec.ts` measures the rendered row and widget actions. The shared radio is a 20 px circle that takes a 44 by 44 CSS px target from its wrapping label (`min-h-[44px]`), like the 44 px shared checkbox and switch. `packages/ui/src/form-classes.ts`, `packages/ui/src/auth-sign-in.tsx` |
| Contrast | Shared controls pair semantic foreground and surface tokens. `tests/unit/design-token-contrast.test.js` reads the shared UI, Console V2 and landing token files and requires 4.5:1 for each text pair and 3:1 for focus rings in both themes, including status badges on their 12% tint, the `--tag-*` pairs and the label designer's Console V2 accent pairs on the shared surfaces. The shared radio is drawn, not native: a `ui-muted` ring and a `ui-accent` dot, each at least 3:1 on paper and surface in both themes (`tests/ui/auth-sign-in-validation.test.tsx`). Under forced colors (Windows High Contrast) it returns to the native control so the system draws its checked state, and the switch thumb keeps a system-colour outline so its position shows the state. `tests/ui/shared-ui-semantic-token-classes.test.tsx` rejects raw Tailwind palette classes and arbitrary pixel text sizes in shared UI outside its listed exceptions (dialog scrims and the printed label and signature paper), and checks the workflow disabled-step badge pair in both themes. `tests/ui/label-designer-layer-row-contrast.test.tsx` checks the label designer's selected layer row pair, and `tests/ui/workflow-canvas-theme-tokens.test.ts` requires the workflow canvas React Flow overrides to take every colour from `--ui-*` tokens, with edges and control icons at 3:1. `packages/ui/src/tokens.css`, `packages/ui/src/styles.css`, `apps/console-v2/src/styles/tokens.css`, `docs/marketing/landing-v2/app.css` |
| Reduced motion | Shared overlays use `motion-safe` and shared shimmer stops under reduced motion. V2 reduces animation and transition duration to 0.001ms and disables smooth scrolling under reduced motion. Landing sets `data-motion="off"` under reduced motion unless the visitor chose motion on, stops every infinite animation when off, and offers a pause and resume control (WCAG 2.2.2); its OS media query also stops CSS animation. The FieldOps V2 bottom sheet reads the OS setting live through `useReducedMotion` and, when it is on, opens and closes at once with no slide. `packages/ui/src/modal.tsx`, `packages/ui/src/drawer.tsx`, `packages/ui/src/styles.css`, `apps/console-v2/src/styles/tokens.css`, `docs/marketing/landing-v2/app.css`, `apps/fieldops/src/mobile-reduced-motion.ts` |
| Lint | The root uses Next.js core-web-vitals and TypeScript presets. V2 has a separate TypeScript and React hooks config. FieldOps TSX has warning-level rules for hex colors outside theme files, off-scale spacing literals and raw typography literals. The i18n literal guard fails a unit test on English JSX text, user-facing props, toasts and error setters in Console V2, shared UI, FieldOps and the Next.js apps beyond its baseline, which stores one `<path> <count>` row per source file in the mirrored source directory as `literal-<source filename>.txt`. The count may only fall. Delete the allowance file when the source reaches zero findings. Use `node scripts/tooling/i18n-literal-guard.js --report <path prefix>` to list findings. Mark a deliberate literal, such as a brand name, with `i18n-literal-ok` on its line. `eslint.config.mjs`, `apps/console-v2/eslint.config.js`, `config/tooling/eslint.fieldops.js`, `scripts/tooling/i18n-literal-guard.js`, `scripts/tooling/i18n-literal-baseline/`, `tests/unit/i18n-literal-guard.test.js` |

## 9. Rules

### Tokens and components

- Use Console V2 reference tokens or shared tokens mapped to them for new and changed web UI. Do not add token values specific to one web app. Use shared components and keep equivalent controls, states and interactions consistent across console, portal and landing as described in [section 2](#2-tokens)
- Keep hard-coded design colors, sizes and fonts in the surface's token files. Reference tokens or existing scale utilities from component code. Use the FieldOps token lint rules as precedent. `config/tooling/eslint.fieldops.js`
- Document every new token or shared component in `DESIGN.md` in the same PR.

### New screens

- Build a mockup from the real app components before implementing a new screen.
- The Design lead approves the mockup. No other review or owner sign-off is needed.

### Screen coverage

- Use translation catalogs for user-facing text.
- Cover English and Arabic, including RTL mirroring and isolation of mixed-direction values.
- Cover light and dark themes, and desktop and phone widths.
- Cover loading, empty, error and permission-denied states, with text and a recovery action where one is available.

### Numerals, dates and direction

- Digits follow each product's `Intl` locale, as [section 7](#7-language-and-direction) describes. Console V2 uses the user's preferred regional variant of the UI language through `resolveIntlLocale`, else the bare language. Public tracking and landing use the document language `ar`.
- Use a 12-hour clock and the Gregorian calendar. Format time ranges with `Intl.DateTimeFormat#formatRange`.
- Format every date, time and number with the app's i18n formatter. Never use `toLocale*([])` or the browser default.
- Keep identifiers in Latin characters.
- In RTL, mirror forward and back arrows and chevrons in the shared icon component, never in callers. Never mirror vertical or non-directional icons. FieldOps V2 lists them in `MOBILE_V2_ICON_MIRRORS_RTL` in `apps/fieldops/src/mobile-v2-icon-specs.ts`.
- Never track Arabic text: Arabic letters join, and letter spacing pulls them apart. FieldOps renders text through the `Text` that `createFieldOpsText` in `apps/fieldops/src/mobile-v2-text.tsx` builds from each file's own React Native `Text`; it sets zero letter spacing on any run that contains Arabic letters. Landing and public tracking reset letter spacing on every `:lang(ar)` element with one rule in `docs/marketing/landing-v2/app.css`. Latin text and digits keep their tracking.
- In RTL text, wrap every Latin, masked or mixed-direction value, such as IDs, masked names, times and amounts, in a plain `<bdi>`. Never force `direction: ltr`.

### Accessibility

- Meet WCAG 2.2 AA.
- Keep keyboard focus visible and provide a skip link to main content.
- Give custom radios, checkboxes and choice tiles a visible focus outline, on the label or the tile, with at least 3:1 contrast against its background.
- Label fields and icon-only controls, associate errors with fields, and announce asynchronous status through an appropriate live region.
- Announce each state change through exactly one `role="status"` or `role="alert"` region, so it is never announced twice.
- Pair semantic foreground and background tokens and use text for status alongside visual cues.
- Honor reduced motion and keep status and completion understandable with motion disabled.
- Support keyboard interaction, Escape dismissal, focus containment and focus restoration in modal overlays.
- **Best practice where coverage is incomplete.** Verify WCAG 2.2 AA contrast in both themes, including 4.5:1 for normal text, 3:1 for large text and 3:1 for essential component boundaries and states where the criteria apply.
- **Best practice where coverage is incomplete.** Keep focused controls visible, preserve a logical tab order, and verify 24 by 24 CSS pixel pointer targets or an applicable WCAG 2.2 AA exception.

### Speed

- Write a definition of usable for each screen that names what must be visible and interactive and what may still show “updating.”
- Measure time to usable in the browser on production-class hardware, and agree a tolerance for each number.
- Time user journeys and compare each result with the previous measurement under the same conditions.
- This table is the one source of the budgets. The named specs read the targets and tolerance from their rows and fail when p75 exceeds a target plus tolerance. The Console V2 and Portal build jobs print a result for each route. A [docs test](tests/unit/design-speed-table.test.js) fails on a TBD or unparseable row.

| Screen | Visible and interactive at usable | May still show “updating” | Target time to usable | Agreed tolerance | Timed journey and previous result |
| --- | --- | --- | --- | --- | --- |
| Landing `/` | Hero heading, primary navigation, language and theme toggles, and the hero calls to action | Nothing; the page is static | LCP ≤ 2.5 s, INP ≤ 200 ms at p75 | +10% | `landing-speed-p75` in Landing E2E: 5 cold loads at 1440 wide, motion off, then Tab and a heading click. Previous result: the last CI run's evidence JSON. |
| Public tracking `/track/` | Page heading, the tracking reference field and the Continue button | The lookup result, which loads only after a request | LCP ≤ 2.5 s, INP ≤ 200 ms at p75 | +10% | `landing-speed-p75` in Landing E2E: 5 cold loads at 1440 wide, motion off, then Tab and a heading click. Previous result: the last CI run's evidence JSON. |
| Console V2 Dashboard `/` | Top bar, navigation and the widget grid frames | Widget figures until their reads return | LCP ≤ 2.5 s, INP ≤ 200 ms at p75 | +10% | `console-v2-speed-p75` in the Console build job. Five cold production loads, then Tab and a heading click. The previous result is in the last CI run log. |
| Console V2 Shipments `/operate/shipments` | Top bar, filters and the table header | Table rows until the list read returns | LCP ≤ 2.5 s, INP ≤ 200 ms at p75 | +10% | `console-v2-speed-p75` in the Console build job. Five cold production loads, then Tab and a heading click. The previous result is in the last CI run log. |
| Console V2 Dispatch `/operate/dispatch` | Top bar and the route board columns | Stop cards until the dispatch read returns | LCP ≤ 2.5 s, INP ≤ 200 ms at p75 | +10% | `console-v2-speed-p75` in the Console build job. Five cold production loads, then Tab and a heading click. The previous result is in the last CI run log. |
| Console V2 Exceptions `/operate/exceptions` | Top bar, filters and the queue header | Queue rows until the exceptions read returns | LCP ≤ 2.5 s, INP ≤ 200 ms at p75 | +10% | `console-v2-speed-p75` in the Console build job. Five cold production loads, then Tab and a heading click. The previous result is in the last CI run log. |
| Console V2 Pickups `/operate/pickups` | Top bar, filters and the table header | Table rows until the pickups read returns | LCP ≤ 2.5 s, INP ≤ 200 ms at p75 | +10% | `console-v2-speed-p75` in the Console build job. Five cold production loads, then Tab and a heading click. The previous result is in the last CI run log. |
| Console V2 Tracking map `/operate/tracking-map` | Top bar, the map frame and the shipment list | Map tiles and positions until they load | LCP ≤ 2.5 s, INP ≤ 200 ms at p75 | +10% | `console-v2-speed-p75` in the Console build job. Five cold production loads, then Tab and a heading click. The previous result is in the last CI run log. |
| Console V2 COD `/finance/cod` | Top bar, summary frames and the table header | Amounts and rows until the COD reads return | LCP ≤ 2.5 s, INP ≤ 200 ms at p75 | +10% | `console-v2-speed-p75` in the Console build job. Five cold production loads, then Tab and a heading click. The previous result is in the last CI run log. |
| Portal tracking `/tracking` | Page heading and the shipment search field | Results until the search read returns | LCP ≤ 2.5 s, INP ≤ 200 ms at p75 | +10% | `portal-speed-p75` in the Portal build job. Five cold production loads, then Tab and a heading click. The previous result is in the last CI run log. |

### Where UI is verified

- Verify UI changes in CI or from preview artifacts, never by local runs or renders. This covers tests, lint, type checks, builds, screenshots, accessibility scans, speed measurements and sweep captures.
- Once a UI change reaches DEV, check it there through the [signed-in DEV sweep](DELIVERY.md#signed-in-dev-sweep) before calling it done. A CI pass with a failing DEV check is a Bug in the test.
- When a check named in this file has no CI job yet, add the job to the workflow in the PR that relies on it.
- The [full CI suite](DELIVERY.md#checks) runs signed-in Next.js Console and Portal specs from `tests/e2e`.
- These checks named in this file have no CI job yet:
  - The application ESLint configs in section 8 (Lint). [#431](https://github.com/MasarX/masarx-platform/issues/431)
  - Accessibility of Console, Console V2 and portal screens: rendered contrast, tab order and 24 by 24 pixel targets. Landing E2E covers only landing and public tracking. [#301](https://github.com/MasarX/masarx-platform/issues/301), [#270](https://github.com/MasarX/masarx-platform/issues/270)
  - Daily signed-in captures, coverage of other screens, and captures against a preview using the synthetic sweep accounts. [#432](https://github.com/MasarX/masarx-platform/issues/432)
  - CI comparison of visual baselines. [#683](https://github.com/MasarX/masarx-platform/issues/683)

### Review and sweeps

- Have the Design lead run one daily sweep across roles, viewports, themes and states.
- File each finding as an issue and revert a change that breaks a critical user journey.
- Delegate the hands-on checks to a worker that reads the CI and preview artifacts and returns only the findings.
- In the [full CI suite](DELIVERY.md#checks), the UI job captures one shipments view each for Console, Console V2 and Portal from a runner-local synthetic fixture based on the [sweep roles](config/dev/sweep-roles.json). Each view shows loading, empty, error and permission-denied states in English and Arabic, light and dark, at desktop and phone widths. The `signed-in-previews` artifact is kept for one day.
- The same UI job captures the signed-in journeys in the `console-journeys` artifact. The Portal sender shipment list contributes a masked screenshot for each populated and empty state at desktop and phone widths in light and dark. See [the delivery checks](DELIVERY.md#checks).
- For a failed marker check, look for `SWEEP-FAIL` in the UI job log and read the `SWEEP-ERROR` lines beneath it for the Playwright assertion and any reported match count, timeout or browser error.
- Sweep signed-in screens on dev only with the [synthetic sweep accounts](DELIVERY.md#signed-in-dev-sweep) and keep credentials out of logs, captures and issues.
- For design changes, follow the [critical-change review rule](AGENTS.md#critical-changes-the-only-changes-that-get-a-review).

### Changing this file

- Change every look-and-feel rule through a PR to `DESIGN.md` and use Git history as the change log.

## 10. Known gaps

2. Whether the landing follows a live OS theme change during a visit is not yet checked. `docs/marketing/landing-v2/app.js` [#162](https://github.com/MasarX/masarx-platform/issues/162)
7. Shared reduced-motion handling is selective. The table shimmer, motion-safe overlays and the shared button's loading spinner respect it, while the print progress widget's spinner uses an unconditional spin utility. `packages/ui/src/styles.css`, `packages/ui/src/modal.tsx`, `packages/ui/src/button.tsx`, `packages/ui/src/print-progress-widget.tsx`. See also `docs/product/ux/i18n-rtl-a11y-requirements.md`.
8. Console V2 disabled buttons use `var(--muted)`, which Console V2 never defines, so they keep the normal text colour instead of `--ink-3`. `apps/console-v2/src/styles/components.css`. [#508](https://github.com/MasarX/masarx-platform/issues/508)
9. Portal, Landing, public tracking and the Next.js console still differ from the Console V2 look. [#1692](https://github.com/MasarX/masarx-platform/issues/1692)

See also `docs/product/ux/console-portal-ia-ux-spec.md`, `docs/product/ux/console-portal-page-matrix.md` and `docs/frontend/ARCHITECTURE.md`.
