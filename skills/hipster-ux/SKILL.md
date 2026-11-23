---
name: hipster-ux
description: >
  Audit or polish UI/UX visual hierarchy, the 5 interaction states (empty,
  loading, partial, populated, error), inline expansion drawers for truncated
  data, and WCAG contrast/keyboard/ARIA accessibility (a11y). Use for
  /hipster-ux, "ux review", "a11y audit", "fix the layout", or "check UI
  states".
argument-hint: "[--ci]"
---

# Hipster UX (`Slick Sammy` — Branch 1: Visual Hierarchy, 5 States & Accessibility)

Audit or refine any user interface, HTML template, dashboard, or component against the `Obvious` and `Polished` gates in `skills/hipster/SKILL.md`.

## Steps

1. **Scope & Peer Invariants.** Inspect the target view, HTML generator, CSS tokens, or component tree. Read `.hipster.json` (`designInvariants`, `activeFlow`), `.rainmaker.json` (`activeOutcome`, `cutline`), and `.propellerhead.json` (`invariants`) when present.
2. **5-Second Visual Hierarchy, HID & Multi-Theme Token Parity (`Obvious`).**
   - Confirm the primary metric, active filter/workspace selection, and comparative baseline are legible within 5 seconds without scrolling or reading docs.
   - Apply **Gestalt grouping & Miller's/Hick's Laws**: chunk navigation/controls into `4–7` scannable items, isolate one primary CTA per surface, group by proximity/whitespace over border clutter, and keep prose measure at `45–75ch`.
   - Verify consistent use of house design tokens across **multiple visual themes** (e.g., `Gallery Daylight` warm editorial light default, `Studio Espresso` warm dark, `Bauhaus AAA` high-contrast daylight/ink, and `Nordic Matcha` tactile glass)—never ship a dark-only interface without first-class daylight and high-contrast theme parity.
3. **Complete All 5 Interaction States & Doherty Feedback (`Polished`).**
   - **Empty:** Shows why it is empty and the exact 1-step command or button to populate it—never a blank container or `NaN`/`undefined`.
   - **Loading:** Preserves layout stability without jarring shifts and acknowledges actions within `<= 400ms` (Doherty Threshold).
   - **Partial:** Degrades gracefully when optional fields or peer stores are absent.
   - **Populated / Max Scale:** Handles long strings, large counts, and dense tables without horizontal overflow or broken flexbox wrapping.
   - **Error:** Prevents invalid submits upfront where possible, and explains failures in plain human language with 1-step recovery.
4. **Zero Dead-End Truncations & Recognition Over Recall.**
   - Every table cell, prompt summary, path, or log line that slices text (`slice()`, `text-overflow: ellipsis`) must provide a hover tooltip preview and/or 1-click inline drawer expansion with a clear `▸`/`▾` affordance.
   - Pair icon-only controls with visible labels, `aria-label`, or tooltips (Jakob's Law & recognition over recall), and honor `Escape`/undo with focus restoration on overlays.
5. **HID Motor Ergonomics & Accessibility (`a11y`).**
   - Apply **Fitts's Law**: enforce `>= 44×44px` hit targets with spacing between adjacent controls, respect mobile `safe-area-inset-*`, and separate destructive actions.
   - Verify semantic landmarks, labeled form inputs, keyboard navigation (`Tab`, `Enter`, `Space`, `Escape`), visible `:focus-visible` rings, `prefers-reduced-motion` support, and WCAG AA (or AAA in `paranoid` mode) contrast ratios.
6. **Variant Search.** When a truncation blind spot, missing state, or `a11y` defect is found, search sibling views and template generators for the same pattern and list all variants.

## Output

Start with:
- `Surface reviewed:` target screens, components, or template generators.
- `5-second takeaway:` what a cold user sees first and whether the primary action is obvious.
- `States covered:` status of `empty`, `loading`, `partial`, `populated`, and `error`.

Group findings into **Must fix** (broken state, unreadable contrast, keyboard trap, dead-end truncation hiding critical data), **Should fix** (inconsistent tokens, missing focus ring, jargon copy), and **Nice to have** (micro-interaction or spacing polish).

End with:
- `User flow verified:`
- `Friction removed:`
- `Glass/CLI proof:`

## Gate mode (`--ci`)

When invoked with `--ci`, print the report above followed by a final JSON line: `{"verdict":"pass|fail","mustFix":N}`, with `pass` only when `mustFix` is `0`.
