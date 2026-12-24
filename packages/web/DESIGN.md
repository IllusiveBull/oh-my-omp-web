# Design System — `packages/web`

This document defines the visual tokens, shape grammar, typography, color rules, and interaction conventions for `packages/web`. All app-specific tokens live in [`src/styles/theme.css`](./src/styles/theme.css) layered on top of `@oh-my-pi/collab-web/src/styles/tokens.css`.

---

## 1. Theming & Color System

### OKLCH + `light-dark()`

- All palette tokens are defined in **OKLCH** and switch automatically across **System**, **Light**, and **Dark** modes using CSS `light-dark(lightValue, darkValue)`.
- `theme-toggle.tsx` sets `data-theme="light" | "dark"` on `<html>` (or removes `data-theme` for `system`) and syncs `<meta name="theme-color">` to the active `--panel` hex color (`#f0f2f5` light / `#0d1014` dark). Both `index.html` and `login.html` declare media-scoped `<meta name="theme-color">` tags for initial paint.

### Surface & Text Hierarchy (`theme.css`)

| Role | Token | Purpose |
| --- | --- | --- |
| Canvas | `--bg` | App background |
| Chrome | `--panel` | Sidebar, header, composer, dock panels |
| Elevated | `--bg-raised` | Buttons, cards, raised controls |
| Recessed | `--bg-inset` | Code blocks, terminal background, inset wells |
| Overlay | `--bg-overlay` | Popovers, menus, dialogs |
| Glass | `--glass` | Translucent floating bars |
| States | `--hover`, `--selected` | Row hover and active selection |
| Text | `--fg`, `--fg-muted`, `--fg-faint`, `--fg-inverse` | Primary, secondary, and faint text (all >= 4.5:1 WCAG AA on `--bg`, `--panel`, and `--selected`) |

### Accents & Semantic Status

- **Brand accents:** `--accent-a`, `--accent-b`, `--accent`, `--accent-fg`, `--accent-muted`, `--accent-gradient`.
- **Semantic hues:** `--ok` (green), `--live` (alias of `--ok`), `--warn` (amber), `--err` (red).
- **Merged and closed pull requests:** `--merged` and `--closed`, GitHub's own purple and red, used as they are (not mixed with `--fg`).
- **Text-safe semantic tokens:** `--ok-text`, `--warn-text`, `--err-text` (mixed in `oklab` with `--fg` for >= 4.5:1 contrast). Always use `--*-text` for small text, labels, and danger button foregrounds rather than raw `--ok` / `--warn` / `--err`.

### Strict Color & Shadow Rules

1. **Always mix in `oklch` (or `oklab`):** Every `color-mix()` call in `packages/web/src/styles/` must use `in oklch` (or `in oklab`). Never use `color-mix(in srgb, ...)`.
2. **No raw `rgb()` shadows or hardcoded backdrops:**
   - Card elevation: `var(--shadow-card)`
   - Floating pills/thumbs (e.g., `.transcript-jump`, `.transcript-earlier`, `.switch-thumb`): `var(--shadow-float)`
   - Modals, drawers, and popovers: `var(--shadow-overlay)`
   - Scrims and modal backdrops: `var(--backdrop)`

### Terminal & `omp` Theme Integration

- **ANSI palette (`src/styles/terminal.css`):** `--term-ansi-0` through `--term-ansi-15` use `light-dark(lightHex, darkHex)` on `:root`.
- **Session palette (`src/styles/app.css`):** `.session` maps all 22 `--omp-*` variables from `--omp-light-*` / `--omp-dark-*` (with token fallbacks) using `light-dark(...)`. Do not duplicate `[data-theme="light"]` and `@media (prefers-color-scheme: light)` blocks.

---

## 2. Shape Grammar (`src/styles/ui.css`)

One rule governs border radii across the entire app:

| Element Category | Radius | Examples |
| --- | --- | --- |
| Pressable controls | `999px` (pill) / `50%` (circle) | `.btn`, `.chip`, single-line inputs, `.switch`, `.icon-btn`, `.transcript-earlier` |
| Inline marks & code | `--radius-xs` (`4px`), `--radius-sm` (`8px`) | Badges, inline code, thumbnails |
| List & menu rows | `--radius` (`12px`) | Session rows, menu options, form rows |
| Surfaces & containers | `--radius-lg` (`22px`), `--radius-xl` (`24px`) | Popovers, cards, dialogs, sheets |

---

## 3. Typography Scale (`src/styles/theme.css`)

Every `font-size` in app-owned CSS must use one of the six scale tokens:

- `--fs-xs`: `11px` (micro badges, timestamps)
- `--fs-sm`: `12px` (secondary metadata, `--small` buttons, status chips)
- `--fs-md`: `13px` (default buttons, dense lists, code)
- `--fs-base`: `14px` (transcript prose, body copy)
- `--fs-lg`: `16px` (section titles, touch inputs — prevents iOS Safari auto-zoom)
- `--fs-xl`: `18px` (page/dialog headings)

---

## 4. Shared Controls & Overlay / Focus Conventions

- **Buttons (`.btn`):** Secondary raised hairline by default (`min-height: 32px`, `16px` Lucide icon). Combine with at most one variant: `--primary`, `--ghost`, or `--danger`, plus optional `--small` (`28px`, `14px` icon) and `--on`.
- **Icon buttons (`.icon-btn`):** `28px` circle (`16px` icon, `14px` in `--small`). Always use the `IconButton` wrapper so every icon-only control has an accessible `aria-label` and `title`.
- **Dropdowns:** Use `Select` (`src/components/ui/select.tsx`), never a native `<select>`, and never wrap it in a `<label>`.
- **Errors:** Report a failed action with `toasts.error` (`src/lib/toasts.ts`). Inside a menu or dialog, or beside a button that resolves it (Retry, Open Accounts), use an inline `.form-error`; on the page itself it needs a dismiss button.
- **Focus visibility:** Never use `outline: none` without a `forced-colors`-safe fallback (`outline: 2px solid transparent` + `:focus-visible` ring).
- **Modals, Drawers & Popovers:**
  - Set `role="dialog"` and `aria-modal="true"` on modal dialogs.
  - Trap `Tab` / `Shift+Tab` focus inside open modals, move focus in on open, and restore focus to the trigger element on close (`Escape` or backdrop click).
  - Use `var(--backdrop)` for scrims and `var(--shadow-overlay)` for elevated surfaces.

---

## 5. Responsive & Mobile PWA Conventions

- **Breakpoints & containers:** Mobile layout activates at `@media (max-width: 720px)`. Dock panels adapt via `@container dock (max-width: 720px)`.
- **VisualViewport & safe areas:** Position fixed overlays and bottom bars using `--vv-top`, `--vv-bottom`, `--vv-height` (from `src/lib/visual-viewport.ts`) and `env(safe-area-inset-*)`.
- **Touch targets:** Interactive controls must meet WCAG 2.5.8 (`>= 24×24px` minimum; `>= 36–40px` on coarse/touch viewports).
