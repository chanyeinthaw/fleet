---
name: from-prototype
description: Inspect any browser-accessible prototype or live page like Figma MCP (`outline`, `node`, `tokens`, `find`, `motion`, and cropped node screenshots) and implement or adjust an application screen to match it, including dialogs, menus, tooltips, feedback, animations, transitions, text layout, and keyboard behavior.
metadata:
  harness: [pi, codex, claude, devin]
---

# From prototype

Treat a rendered web page, whether a prototype or a live app, like a Figma file. Pull structured design specs per node: page outline, pruned markup with computed styles, CSS tokens, matched state rules, and cropped node visuals. Use that evidence to discover states, implement or adjust the screen, and verify parity without relying on noisy full-page pixel diffs.

## Discover the screen

Match the prototype and development page by route, role, locale, theme, viewport, and data state. Resolve differences in fixtures before treating them as UI bugs.

Use `scripts/inspect.mjs` (headless Playwright + CDP `DOM`/`CSS`/`Animation`) as the primary way to inspect prototypes, Storybook stories, and live pages. Rendered extraction gives a concise, Figma-like spec (resolved layout, typography, tokens, state rules, transitions, animations, keyframes, and screenshots) in one call instead of digging through raw prototype stylesheets. When prototype source is local, consult it selectively for exact copy/i18n keys and conditional or action logic that a single rendered state does not show.

Explore the prototype before editing: inspect the initial screen, then trigger controls, hover/focus states, selections, dialogs, sheets, menus, tooltips, toasts and Undo, validation, loading, empty results, and recovery controls. Navigation to another screen ends the scope; record its destination. Replacing a prototype dialog with navigation is a mismatch.

Keep a compact inventory in working context with each trigger, resulting state, return path, and verification status. Do not create a report file.

## Extract design context

Resolve scripts relative to this skill's directory (`<skill-dir>/scripts/`).

### Primary — `scripts/inspect.mjs` (fast, parallel-safe)

`inspect.mjs` launches an isolated headless Chromium context with CDP `DOM`/`CSS`/`Animation` sessions, waits for `document.fonts.ready`, runs any `--step` interactions while recording runtime transitions and animations, and returns concise `outline`/`node`/`find`/`tokens`/`motion` specs plus PNGs in one call (~1.5–2.5s):

```bash
# 1. Page outline + viewport screenshot (analogous to Figma get_metadata)
node "<skill-dir>/scripts/inspect.mjs" "<url>" \
  --viewport 1440x1000 --outline --screenshot /tmp/proto-home.png

# 2. Deep design specs for multiple sections + 8px padded crops in one call
node "<skill-dir>/scripts/inspect.mjs" "<url>" \
  --viewport 1440x1000 --outline --outline-root main --max-depth 8 \
  --node header --node ".home-rail" \
  --crop "header=/tmp/header.png" --crop ".home-rail=/tmp/rail.png"

# 3. Trigger an overlay or interactive state and extract it in one call
node "<skill-dir>/scripts/inspect.mjs" "<url>" \
  --viewport 1440x1000 \
  --step "click:button:has-text('Filter')" --step "wait:200" \
  --node "[role=dialog]" --crop "[role=dialog]=/tmp/dialog.png"

# 4. Reuse auth & locale cleanly across parallel workers
node "<skill-dir>/scripts/inspect.mjs" "<login-url>" \
  --step "fill:[name=email]=user@example.test" \
  --step "fill:[name=password]=secret" \
  --step "click:button[type=submit]" --step "waitfor:main" \
  --save-storage-state /tmp/auth-role.json

node "<skill-dir>/scripts/inspect.mjs" "<protected-url>" \
  --storage-state /tmp/auth-role.json --cookie "NEXT_LOCALE=ja" \
  --viewport 1440x1000 --node main --screenshot /tmp/live.png
```

Key options (`--help` for all):
- `--outline`, `--outline-root <id|sel>`, `--max-depth <n>`, `--max-nodes <n>`, `--find <query>`, `--tokens`
- `--node <sel>` (repeatable; `--no-states`, `--no-tokens` to trim when only geometry/tree is needed)
- `--motion` (dumps full motion inventory: runtime transitions/animations captured via CDP during load and `--step`, declared `transition`/`animation`/`animation-timeline` rules on visible elements, `@keyframes` definitions, and `prefers-reduced-motion` rules; runtime transitions/animations triggered during `--step` are also printed automatically whenever any fire)
- `--text <sel>` (repeatable; dumps rendered line counts and exact per-line wrapped text via `Range.getClientRects()`, overflow flags, and wrap/break/line-clamp CSS for text nodes in the subtree; loaded `document.fonts` families/weights and any `console.error`/`pageerror`/HTTP `>=400` responses are printed automatically)
- `--audit` (deterministic visual-defect check: horizontal page overflow, occluded click targets via `elementFromPoint`, sibling overlaps, unintended clipped text, broken/distorted images, and double/missing/clipped focus rings)
- `--step <action>` (repeatable, runs before extraction): `click:<sel>`, `hover:<sel>`, `focus:<sel>`, `focus-visible:<sel>` (triggers keyboard `:focus-visible` outlines on buttons/links), `fill:<sel>=<val>`, `press:<key>`, `wait:<ms>`, `waitfor:<sel>`, `eval:<js>`
- `--tab-order <n>` (runs after screenshots/crops; presses `Tab` up to `n` times and prints focus sequence, `:focus-visible`, and ring presence)
- `--screenshot <path>` (`--full-page` optional) and `--crop <sel=path>` (repeatable, 8 CSS px padding by default, auto-scrolls below-the-fold targets into view; inspect viewport PNGs with `read` first and crop only when small details like icons, focus rings, clipping, or line breaks need a closer look)
- `--color-scheme <light|dark>`, `--reduced-motion`, `--cookie <name=value>`, `--storage-state <path>`, `--save-storage-state <path>`, `--json`

Note: `nX` node IDs from `--outline` are scoped to a single `inspect.mjs` run; pass standard CSS selectors (not `nX` IDs from an earlier call, and not Playwright-only pseudo-selectors like `:has-text()`) to `--node`, `--text`, and `--crop`. Playwright selectors like `button:has-text('...')` are supported in `--step`.

### Non-vision mode (text-only models)

When running on a model without image input (e.g. GLM-5.3), skip reading PNGs and use `inspect.mjs` with `--outline`, `--node`, `--motion`, `--text`, `--audit`, and `--tab-order` on both prototype and development pages:
- Compare exact rects, padding/gaps, typography, colors, borders, shadows, transitions/animations/keyframes, state rules, loaded `[fonts]`, and per-line wrapped text arrays in `--text`.
- Use `--audit` (including after `--step "focus-visible:..."` on key inputs/buttons) to catch horizontal overflow, sibling overlaps, occluded controls, unintended text clipping, broken media, and double or clipped focus rings.
- Optionally save `--screenshot /tmp/...` as handoff artifacts for a vision-capable primary/reviewer, and note that visual-only checks (icon shape fidelity, gradients/illustrations, aesthetic balance) were left for visual review rather than claiming screenshot inspection.

What `--node` returns:
- `meta`: `id`, `tag`, `role`, `rect` (`{ x, y, w, h }` in CSS px), `nodeCount`, `truncated` (drill into child IDs if truncated).
- `tree`: pruned markup with exact rects, non-default computed styles (including `transition`, `animation`, `animation-timeline`, `animation-range`, non-center `origin`, and `will-change`), inline `<svg>` specs, `::before`/`::after`, and `::placeholder`.
- `tokens`: referenced CSS custom properties (`--*`, including easing/duration vars) resolved via CDP matched rules, plus deduplicated colors, typography, radii, and shadows.
- `keyframes`: `@keyframes` definitions referenced by animations in the subtree (via CDP `cssKeyframesRules`, including cross-origin stylesheets).
- `states`: CDP-matched `:hover`, `:focus-visible`, `:active` (probed via `CSS.forcePseudoState`), and active `:focus`, `:disabled`, `:checked`, `[aria-*]`, `[data-state*]` author rules.

### Fallback — T3 Browser (`preview_*`)

Use T3 Browser (`preview_status`, `preview_open`, `preview_resize`, `preview_evaluate`, `preview_snapshot`) when the user asks to watch in the preview panel, take over a manual login/2FA, or inspect an already-open tab. Batch DOM/style checks into one `preview_evaluate` expression per state. Use `scripts/crop-node.sh` only when cropping a `preview_snapshot` PNG.

## Compare and implement

Compare prototype and development specs for the initial screen and each discovered state. Compare structure, controls, geometry, typography, colors, borders, shadows, motion, and behavior using computed styles and screenshots together.

### Interactive states and overlays

Open JS-controlled UI before measuring it. With `inspect.mjs`, pass `--step` actions and target the opened overlay directly (or run `--outline`/`--find` after the step) to locate dialogs, menus, tooltips, and toasts, including portals outside the original subtree.

Activate hover, keyboard focus, selection, or open states before reading their computed styles. Wait for entry transitions before measuring geometry, capture transient feedback while visible, and wait for exit removal before checking returned focus. For focused fields, inspect both the input and wrapper, and check a screenshot or crop for overlapping outlines, borders, or rings.

### Motion, transitions, and animations

Match transitions and animations alongside static layout:
- **Transitions & micro-interactions:** Compare `transition` properties, durations, delays, and easing tokens (e.g. `--ease`, `--ease-in`) on buttons, links, switches, cards, and inputs, plus the target `:hover`/`:active`/`:focus-visible` state rules from `--node`.
- **Entry, exit, and scroll-driven animations:** Trigger open, switch, toast, and close flows with `--step` so CDP `Animation.animationStarted` captures runtime animations even when they finish or unmount before extraction. Compare `@keyframes` stops, duration, fill mode, and any `animation-timeline` / `animation-range` scroll-driven rules.
- **Reduced motion & infinite loops:** Check `--motion` (and `--motion --reduced-motion` when motion is nontrivial) so `prefers-reduced-motion: reduce` disables or shortens motion consistently. Items tagged `[GPU-loop]` (`infinite`) indicate continuous animations; confirm they are intentional and avoid copying GPU-heavy continuous shimmer/pulse/blur loops unasked.

### Text layout

Compare text layout with identical copy, viewport, and browser zoom after `document.fonts.ready`. Computed `font-family` lists requested fonts, so confirm font loading or fallback when line breaks differ.

Compare available content width, padding, gaps, flex shrinking, and grid tracks alongside font family, size, weight, line-height, and letter-spacing. Inspect `white-space`, `word-break`, `overflow-wrap`, `line-break`, `hyphens`, `text-wrap`, `text-overflow`, overflow, and line-clamp rules. If `node()` omits a property, read it directly with `getComputedStyle()` via `--step "eval:..."` (or `preview_evaluate`); omission does not establish equality.

Check line breaks, line count, wrapping, truncation, and overflow across headings, labels, buttons, cards, and overlays. Include long titles, mixed scripts, numbers, and narrow widths within scope. Fix loaded fonts and available text width before adjusting break rules. Preserve intentional truncation and forced breaks from the prototype; do not add `<br>` tags or change copy just to match one screenshot. Recheck affected text at narrower widths so a desktop fix does not introduce clipping or unwanted breaks.

Inspect screenshots (and crops when needed) for actual break positions, line count, ellipsis, clipped glyphs, and overflow. Use `Range.getClientRects()` on text nodes when line geometry needs measurement (inline markup can produce several fragments on one line). Compare `scrollWidth`/`clientWidth` and `scrollHeight`/`clientHeight` for overflow evidence, then confirm the visible result. Matching computed styles alone does not prove matching text layout.

### Codebase integration and fixture safety

Reuse repository tokens, components, and state-management patterns. Check Storybook or the project's component catalog before building new UI, and update stories when changing components. Keep simple field and presentation state local. Preserve real action contracts and permissions while matching the prototype interaction.

Exercise mutations only on authorized development fixtures and restore changed values. Do not submit irreversible actions or trigger external delivery solely to obtain a visual state. Mark those states unverified when no permitted way to inspect them exists.

## Verify the flow

Match verification depth to change risk:

- **New or changed interactive controls and overlays:** Repeat the affected interactions on the development page (or Storybook story). Check mouse and keyboard behavior: visible Tab order, arrow-key selection and commit, close buttons, Escape, backdrop dismissal, and focus return after closing or Undo. Restore the starting state between unrelated flows.
- **Static layout, copy, token, or spacing parity edits:** Verify with one `inspect.mjs` pass (`--node` + `--screenshot`, desktop and narrow when layout changed). Do not re-extract unchanged states or run the full keyboard matrix for non-interactive edits.

When multiple workers run in parallel, prefer `inspect.mjs` (isolated contexts + per-role `--storage-state` files) or Storybook stories so workers never contend over one shared T3 Browser session.

Run appropriate existing checks. Passing typecheck or matching only the initial screenshot does not establish screen parity.

Before finishing, account for every inventoried state as verified, fixed and rechecked, or unverified with a concrete reason. Report the tested role and viewport, remaining differences, and whether the running development service reflects the changes. Close any T3 Browser tabs opened for the task unless asked to keep them.
