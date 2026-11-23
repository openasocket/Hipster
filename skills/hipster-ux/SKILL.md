---
name: hipster-ux
description: >
  Audit or craft website and application UI/UX: 5-second visual hierarchy,
  invariant HID/UX psychology, flexible reference-driven art direction (zero
  preset themes), user taste memory with anti-rut rotation, AI-slop elimination,
  all 5 interaction states, inline expansion drawers, and WCAG contrast/keyboard
  accessibility (a11y). Use for /hipster-ux, "ux review", "design this site",
  "a11y audit", "remove AI slop", "fix the layout", or "check UI states".
argument-hint: "[--ci]"
---

# Hipster UX (`Slick Sammy` — Branch 1: HID Hierarchy, Flexible Art Direction, Anti-Slop, 5 States & A11y)

Audit or craft any website, landing page, application screen, HTML template, dashboard, or component against the `Obvious` and `Polished` gates in `skills/hipster/SKILL.md`. **HID & UX sciences are invariant; visual art direction is flexible, domain-grounded, and original.**

## Steps

1. **Scope, Taste Profile & Peer Invariants.**
   - Inspect the target view, HTML generator, CSS tokens, or component tree.
   - Read `.hipster.json` (`designInvariants`, `activeFlow`), the user's local taste profile (`~/.config/hipster/taste-profile.json` via `/hipster taste` for learned stylistic inclinations, hard avoids, references, and `recentDirections`), `.rainmaker.json` (`activeOutcome`, `cutline`), and `.propellerhead.json` (`invariants`) when present.
2. **Surface Mode & 5-Second Visual Hierarchy (`Obvious`).**
   - Identify the surface mode and tailor hierarchy accordingly:
     - **Website / Brand / Editorial:** Above-the-fold value proposition and single primary CTA are unmistakable within `< 5s` without scrolling, promo clutter, or splash-loader delays; narrative sections vary rhythm and prove claims concretely.
     - **Application / Tool / Dashboard:** Primary metric/task state, active filter/workspace selection, and comparative baseline are legible within `< 5s` with `font-variant-numeric: tabular-nums` and crisp density.
     - **Hybrid:** Balance editorial clarity on entry with zero-friction transition into high-signal workspaces.
   - Apply **Gestalt grouping & Miller's/Hick's Laws**: chunk navigation/controls into `4–7` scannable items, isolate one primary CTA per focal region, group by proximity and whitespace over border clutter, and keep body prose measure at `45–75ch`.
3. **Flexible Art Direction, Reference Synthesis & Anti-Rut Protocol (No Preset Themes).**
   - **Never Use Canned Preset Themes:** Do not impose fixed house palettes. When a project has an established brand system, honor its semantic tokens (`--bg-surface`, `--text-primary`, `--accent-primary`, `--border-subtle`). When greenfield or redesigning, build a fresh, perceptually balanced semantic token system (e.g., OKLCH or calibrated contrast ramps) supporting adaptive light/dark polarity (`prefers-color-scheme`) or intentional domain polarity—never dark-only by reflex, and always holding WCAG AA (or AAA in `paranoid`).
   - **References Without Thundering Herd:** Draw inspiration from authentic domain references (editorial print, Swiss grids, industrial hardware, architecture, photography, brand typography lineages) rather than cloning whatever viral landing page or hero gimmick is saturating galleries this week. Extract at most 1–2 structural principles from any reference and reinterpret them originally for the subject.
   - **4-Anchor Art Direction Brief (Before Writing CSS on Greenfield / Redesigns):**
     1. *Domain Motif & Polarity:* Ground material feel and color polarity in the product's actual world.
     2. *Intentional Typography Pairing:* Pair a purposeful display/heading typeface with a high-legibility body face (and tabular mono for metrics/code) at a clear scale ratio—never reflexively default to unstyled `Inter` unless Swiss neutrality is a deliberate choice; keep decorative display faces off dense UI controls.
     3. *Compositional Rhythm:* Alternate section geometry and visual density (editorial split, asymmetric feature band, full-bleed media, structured proof) instead of stacking identical boilerplate card rows.
     4. *HID-Gated Motion & Tactile Craft:* Use GPU-composited micro-interactions (`transform`/`opacity`) and spatial continuity (`<= 400ms` tactile feedback) for delight—never forced splash/counter preloaders, scroll-hijacking, autoplay audio, or unguarded WebGL; always honor `@media (prefers-reduced-motion: reduce)`.
   - **User Taste Alignment & Anti-Rut Rotation:** Align proposed directions with the user's saved inclinations and hard avoids in `~/.config/hipster/taste-profile.json`, **but never repeat the same recipe into a rut**. When exploring greenfield or redesign options, offer **2–3 distinct directions**: aligned option(s) plus at least **1 fresh stretch direction** that rotates motif, layout cadence, and typography away from `recentDirections`. After the user picks a direction or expresses a preference, persist it via `/hipster taste like|avoid|record`.
4. **Anti-"AI Slop" Quiet & Distill Pass.**
   - Ruthlessly strip generic AI-generated clichés before sign-off:
     - Boilerplate dark-zinc (`#09090b`) + neon purple/cyan/emerald glow hero + centered sparkle pill badge (`✨ Introducing...`) + 3 identical icon/bento cards.
     - Vague filler copy (*"Elevate your workflow"*, *"Unleash the power of AI"*, *"Next-generation platform"*, `Lorem ipsum`), fake testimonials/metrics, or broken placeholder images.
     - Unmotivated glassmorphism, floating blurred blobs, decorative emoji bullet lists, and ornamental chrome competing with the primary user action.
5. **Complete All 5 Interaction States & Doherty Feedback (`Polished`).**
   - **Empty:** Shows why it is empty and the exact 1-step action to populate it—never a blank container or `NaN`/`undefined`.
   - **Loading:** Preserves layout stability (zero jarring CLS/layout shifts) and acknowledges actions within `<= 400ms` (Doherty Threshold).
   - **Partial:** Degrades gracefully when optional fields, media assets, or peer stores are absent.
   - **Populated / Max Scale:** Handles long strings, large counts, dense tables, and narrow viewports without horizontal overflow or broken wrapping.
   - **Error:** Prevents invalid submits upfront where possible, and explains failures (including form, fetch, and media errors on websites) in plain human language with 1-step recovery.
6. **Zero Dead-End Truncations, HID Motor Ergonomics & Accessibility (`a11y`).**
   - Every table cell, prompt summary, path, or log line that slices text (`slice()`, `text-overflow: ellipsis`) must provide a hover tooltip preview and/or 1-click inline drawer expansion (`▸`/`▾`).
   - Pair icon-only controls with visible labels, `aria-label`, or tooltips (Jakob's Law & recognition over recall), and honor `Escape`/undo with focus restoration on overlays.
   - Apply **Fitts's Law**: enforce `>= 44×44px` hit targets with spacing between adjacent controls, respect mobile `safe-area-inset-*`, and physically separate destructive actions.
   - Verify semantic landmarks (`<header>`, `<main>`, `<nav>`, single clear `<h1>`), labeled form inputs, keyboard navigation (`Tab`, `Enter`, `Space`, `Escape`), visible `:focus-visible` rings, `prefers-reduced-motion`, and WCAG AA/AAA contrast ratios.
7. **Variant Search.** When a truncation blind spot, AI-slop pattern, missing state, or `a11y` defect is found, search sibling pages, views, and template generators for the same pattern and list all variants.

## Output

Start with:
- `Surface reviewed:` target website pages, app screens, components, or template generators (plus surface mode: `website | app | hybrid`).
- `5-second takeaway:` what a cold user sees first and whether the primary value/action is obvious.
- `Art direction & anti-slop:` motif, typography pairing, polarity, reference synthesis (thundering-herd check), taste-profile alignment/anti-rut status, and AI slop removed.
- `States covered:` status of `empty`, `loading`, `partial`, `populated`, and `error`.

Group findings into **Must fix** (broken state, unreadable contrast, keyboard trap, broken image/placeholder slop, dead-end truncation hiding critical data), **Should fix** (generic AI-slop clichés, inconsistent semantic tokens, missing focus ring, jargon copy), and **Nice to have** (micro-interaction or spacing polish).

End with:
- `User flow verified:`
- `Friction removed:`
- `Glass/CLI proof:`

## Gate mode (`--ci`)

When invoked with `--ci`, print the report above followed by a final JSON line: `{"verdict":"pass|fail","mustFix":N}`, with `pass` only when `mustFix` is `0`.
