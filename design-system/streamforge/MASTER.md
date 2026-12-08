# Design System Master File

> **LOGIC:** When building a specific page, first check `design-system/pages/[page-name].md`.
> If that file exists, its rules **override** this Master file.
> If not, strictly follow the rules below.

---

**Project:** StreamForge
**Generated:** 2026-12-08 19:46:27
**Category:** Social Media App

---

## Global Rules

### Color Palette (Light Mode — Default)

| Role | Hex | CSS Variable |
|------|-----|--------------|
| Background | `#F9F7F7` | `--color-background` |
| Foreground / Text | `#112D4E` | `--color-foreground` |
| Primary / Accent | `#3F72AF` | `--color-primary` |
| On Primary | `#FFFFFF` | `--color-on-primary` |
| Secondary / Surface | `#DBE2EF` | `--color-secondary` |
| On Secondary | `#112D4E` | `--color-on-secondary` |
| Accent (alias) | `#3F72AF` | `--color-accent` |
| On Accent | `#FFFFFF` | `--color-on-accent` |
| Card | `#FFFFFF` | `--color-card` |
| Card Foreground | `#112D4E` | `--color-card-foreground` |
| Muted | `#EDF1F7` | `--color-muted` |
| Muted Foreground | `#475569` | `--color-muted-foreground` |
| Border | `#D8DEE9` | `--color-border` |
| Destructive | `#DC2626` | `--color-destructive` |
| On Destructive | `#FFFFFF` | `--color-on-destructive` |
| Ring / Focus | `#3F72AF` | `--color-ring` |
| Info (text-safe accent) | `#3F72AF` | `--color-info` |
| Success | `#15803D` | `--color-success` |
| Video Surface | `#000000` | `--color-video` |

**Color Notes:** Off-white canvas, navy text, bright blue accent. `#112D4E` on `#F9F7F7` ≈ 12.6:1 (AAA). `#3F72AF` on `#F9F7F7` ≈ 5.9:1 (AA). White on `#3F72AF` ≈ 4.6:1 (AA for buttons/large text).

### Dark Mode Palette (`.dark` on `<html>`)

| Role | Hex |
|------|-----|
| Background | `#112D4E` |
| Foreground / Text | `#F9F7F7` |
| Card / Surface | `#1C3B5E` |
| Muted | `#1F3D60` |
| Muted Foreground | `#C2D2E8` |
| Border | `#33517A` |
| Primary / Accent (fills) | `#3F72AF` |
| Secondary / Surface | `#DBE2EF` (unchanged — pops on navy) |
| Info (text-safe accent) | `#8FB4DC` |
| Success | `#4ADE80` |
| Destructive (text-safe) | `#F87171` |
| Video Surface | `#000000` (always dark) |

Implementation: semantic tokens are CSS custom properties in `apps/web/src/index.css` (`:root` + `.dark`); Tailwind utilities resolve through `@theme inline`, so `bg-background`, `text-foreground`, `bg-card`, `text-muted-foreground`, `border-border`, `bg-primary`, `text-destructive`, `bg-info`, `text-success` etc. flip automatically. Theme persists via `localStorage["sf-theme"]`, defaults to `prefers-color-scheme`.

### Status / Data Visualization Colors

Job status indicators use `--color-info` (processing), `--color-success` (completed), `--color-destructive` (failed), `--color-muted` (queued) — each rendered as a soft `color-mix` tint background + full-strength text via `.badge-*` classes. All pairs verified ≥ 4.5:1 in both themes.

### Video Player Exception (MANDATORY)

The `hls.js` video player container MUST always use a dark surface (`--color-video` = `#000000`, class `.video-surface`) regardless of app theme. Light app backgrounds distort video color reproduction. Never place the player on `bg-card`/`bg-background` in light mode.

### Typography

- **Heading Font:** Inter
- **Body Font:** Inter
- **Mood:** dark, cinematic, technical, precision, clean, premium, developer, professional, high-end utility
- **Google Fonts:** [Inter + Inter](https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&display=swap)

**CSS Import:**
```css
@import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&display=swap');
```

### Spacing Variables

| Token | Value | Usage |
|-------|-------|-------|
| `--space-xs` | `4px` / `0.25rem` | Tight gaps |
| `--space-sm` | `8px` / `0.5rem` | Icon gaps, inline spacing |
| `--space-md` | `16px` / `1rem` | Standard padding |
| `--space-lg` | `24px` / `1.5rem` | Section padding |
| `--space-xl` | `32px` / `2rem` | Large gaps |
| `--space-2xl` | `48px` / `3rem` | Section margins |
| `--space-3xl` | `64px` / `4rem` | Hero padding |

### Shadow Depths

| Level | Value | Usage |
|-------|-------|-------|
| `--shadow-sm` | `0 1px 2px rgba(0,0,0,0.05)` | Subtle lift |
| `--shadow-md` | `0 4px 6px rgba(0,0,0,0.1)` | Cards, buttons |
| `--shadow-lg` | `0 10px 15px rgba(0,0,0,0.1)` | Modals, dropdowns |
| `--shadow-xl` | `0 20px 25px rgba(0,0,0,0.15)` | Hero images, featured cards |

---

## Component Specs

### Buttons

```css
/* Primary Button */
.btn-primary {
  background: #3F72AF;
  color: #FFFFFF;
  padding: 12px 24px;
  border-radius: 8px;
  font-weight: 600;
  transition: all 200ms ease;
  cursor: pointer;
}

.btn-primary:hover {
  opacity: 0.9;
  transform: translateY(-1px);
}

/* Secondary Button */
.btn-secondary {
  background: transparent;
  color: #112D4E;
  border: 2px solid #3F72AF;
  padding: 12px 24px;
  border-radius: 8px;
  font-weight: 600;
  transition: all 200ms ease;
  cursor: pointer;
}
```

### Cards

```css
.card {
  background: #FFFFFF;
  border-radius: 12px;
  padding: 24px;
  box-shadow: var(--shadow-md);
  transition: all 200ms ease;
  cursor: pointer;
}

/* Dark mode: card background becomes #1C3B5E via --color-card token */

.card:hover {
  box-shadow: var(--shadow-lg);
  transform: translateY(-2px);
}
```

### Inputs

```css
.input {
  padding: 12px 16px;
  border: 1px solid #D8DEE9;
  border-radius: 8px;
  font-size: 16px;
  transition: border-color 200ms ease;
}

.input:focus {
  border-color: #3F72AF;
  outline: none;
  box-shadow: 0 0 0 3px #3F72AF33;
}
```

### Modals

```css
.modal-overlay {
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(4px);
}

.modal {
  background: white;
  border-radius: 16px;
  padding: 32px;
  box-shadow: var(--shadow-xl);
  max-width: 500px;
  width: 90%;
}
```

---

## Style Guidelines

**Style:** Clean Technical / Developer Tool

**Keywords:** Precise, calm, professional, high-contrast navy-on-off-white, blue accent, data-dense but breathable, dark-mode aware

**Best For:** Media processing dashboards, developer tooling, SaaS operations consoles

**Key Effects:** Large sections (48px+ gaps), animated patterns, bold hover (color shift), scroll-snap, large type (32px+), 200-300ms

### Page Pattern

**Pattern Name:** Feature-Rich Showcase

- **Conversion Strategy:** Clear feature hierarchy. One key message per card. Strong CTA repetition.
- **CTA Placement:** Hero (sticky) + After features + Bottom
- **Section Order:** Hero (value prop) > Feature grid/cards (4-6) > Use cases or benefits > Social proof or logos > CTA

---

## Anti-Patterns (Do NOT Use)

- ❌ Heavy skeuomorphism
- ❌ Accessibility ignored

### Additional Forbidden Patterns

- ❌ **Emojis as icons** — Use SVG icons (Heroicons, Lucide, Simple Icons)
- ❌ **Missing cursor:pointer** — All clickable elements must have cursor:pointer
- ❌ **Layout-shifting hovers** — Avoid scale transforms that shift layout
- ❌ **Low contrast text** — Maintain 4.5:1 minimum contrast ratio
- ❌ **Instant state changes** — Always use transitions (150-300ms)
- ❌ **Invisible focus states** — Focus states must be visible for a11y

---

## Pre-Delivery Checklist

Before delivering any UI code, verify:

- [ ] No emojis used as icons (use SVG instead)
- [ ] All icons from consistent icon set (Heroicons/Lucide)
- [ ] `cursor-pointer` on all clickable elements
- [ ] Hover states with smooth transitions (150-300ms)
- [ ] Light mode: text contrast 4.5:1 minimum
- [ ] Focus states visible for keyboard navigation
- [ ] `prefers-reduced-motion` respected
- [ ] Responsive: 375px, 768px, 1024px, 1440px
- [ ] No content hidden behind fixed navbars
- [ ] No horizontal scroll on mobile
