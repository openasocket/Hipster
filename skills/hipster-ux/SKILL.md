---
name: hipster-ux
description: "Audit or craft web UI, apps, PPTX decks, and DOCX/PDF docs for 5s hierarchy, HID/WCAG a11y, brand systems, 5 states, and zero AI slop."
argument-hint: "[--ci]"
disable-model-invocation: true
---

# Hipster UX (`Slick Sammy` — Branch 1: HID Hierarchy, Brand Systems, Deck/Doc Craft, Flexible Art Direction, Anti-Slop, 5 States & A11y)

Audit or craft any website, landing page, application screen, PowerPoint deck (`.pptx`), Word document (`.docx`), PDF report, HTML template, dashboard, or component against the `Obvious` and `Polished` gates in `skills/hipster/SKILL.md`. **HID & UX sciences are invariant; corporate brand adherence is strict by default when bound (`strict` | `flexible` | `off`), and greenfield art direction is flexible, domain-grounded, and original.**

## Steps

1. **Scope, Active Brand Kit, Taste Profile & Peer Invariants.**
   - Inspect the target view, deck/document generator, CSS tokens, or component tree.
   - Read `.hipster.json` (`brand`, `brandMode`, `designInvariants`, `activeFlow`), the local brand kit (`~/.config/hipster/brands/<slug>.json` via `/hipster brand` when bound), the user's local taste profile (`~/.config/hipster/taste-profile.json` via `/hipster taste`), `.rainmaker.json` (`activeOutcome`, `cutline`), and `.propellerhead.json` (`invariants`) when present.
   - **Precedence:** When a workspace brand kit is bound:
     - `strict` (default): **Brand Kit overrides personal taste & anti-rut palette/font exploration.** Strictly use brand primary/accent/neutral hexes, brand display/body/mono typography, local logo lockups, and `.pptx`/`.docx` master templates (still rotating slide/page layouts so decks never feel repetitive).
     - `flexible`: Anchor core brand palette and display/body typography while allowing expressive layout variation, complementary neutral tints, and taste-informed stretch ideas.
     - `off`: Unbound / normal flexible art direction + user taste memory + anti-rut rotation.
2. **Surface Mode & 5-Second Visual Hierarchy (`Obvious`).**
   - Identify the surface mode and tailor hierarchy accordingly:
     - **Website / Brand / Editorial:** Above-the-fold value proposition and single primary CTA are unmistakable within `< 5s` without scrolling, promo clutter, or splash-loader delays; narrative sections vary rhythm and prove claims concretely.
     - **Application / Tool / Dashboard:** Primary metric/task state, active filter/workspace selection, and comparative baseline are legible within `< 5s` with `font-variant-numeric: tabular-nums` and crisp density.
     - **Presentation (`PPTX` — Slop Deck → Visual Masterpiece):** Take bullet-stuffed AI or corporate slop decks and rebuild them into boardroom-ready visual masterpieces that pass the **5-Second Billboard Test**—every slide uses an action-title headline stating the *conclusion* (never a vague label like `"Overview"`), isolates 1 primary takeaway, limits content to `3–5` visual chunks (`<= 65` words on-slide; move deep detail into speaker notes or a companion Word/PDF brief), keeps body `>= 14–16pt` with `>= 0.5–0.6in` margins, highlights only the focal chart series in the brand accent color, and alternates slide archetypes (**Title Hero → Executive KPI Callout → Architecture/Flow Diagram → Split Comparison → Annotated Chart → Section Divider → Action Plan**) instead of consecutive bullet slides. Inherit the local `.pptx`/`.potx` master when present in the Brand Kit and verify via `node hooks/glass.js --verify-brand <file>`.
     - **Document (`DOCX` / `PDF`):** Inherit `.docx`/`.dotx` reference styles when present, or render PDFs from brand-tokenized semantic HTML + CSS `@page` via Headless Chrome `--headless=new --use-mock-keychain --password-store=basic --print-to-pdf`. Enforce clean cover/running headers & footers, `>= 10.5–11pt` body at `45–75ch` measure, repeating table header rows, `break-inside: avoid` / `keep_together` (zero orphaned headings or split tables), and high print/projection contrast.
   - Apply **Gestalt grouping & Miller's/Hick's Laws**: chunk navigation/controls into `4–7` scannable items, isolate one primary CTA per focal region, and group by proximity and whitespace over border clutter.
3. **Flexible Art Direction, Reference Synthesis & Anti-Rut Protocol (No Preset Themes).**
   - **Never Use Canned Preset Themes:** Do not impose fixed house palettes. When a Brand Kit is active, map its exact palette/typography into semantic tokens (`--bg-surface`, `--text-primary`, `--accent-primary`, `--border-subtle` / OOXML `theme1.xml` / Word `styles.xml`). When unbound/greenfield, build a fresh, perceptually balanced semantic token system (e.g., OKLCH or calibrated contrast ramps) supporting adaptive polarity (`prefers-color-scheme`) or intentional domain polarity—always holding WCAG AA (or AAA in `paranoid`).
   - **References Without Thundering Herd:** Draw inspiration from authentic domain references (editorial print, Swiss grids, industrial hardware, architecture, photography, brand typography lineages) rather than cloning whatever viral landing page or hero gimmick is saturating galleries this week. Extract at most 1–2 structural principles and reinterpret them originally.
   - **4-Anchor Art Direction Brief (Before Styling on Greenfield / Redesigns):**
     1. *Domain Motif & Polarity:* Ground material feel and color polarity in the product's actual world.
     2. *Intentional Typography Pairing:* Pair a purposeful display/heading typeface with a high-legibility body face (and tabular mono for metrics/code) at a clear scale ratio—never reflexively default to unstyled `Inter` or Office `Calibri`/`Aptos`; keep decorative display faces off dense UI controls.
     3. *Compositional Rhythm:* Alternate section/slide geometry and visual density instead of stacking identical boilerplate card rows or bullet boxes.
     4. *HID-Gated Motion & Tactile Craft:* Use GPU-composited micro-interactions (`transform`/`opacity`, `<= 400ms` tactile feedback) for delight—never forced splash preloaders, scroll-hijacking, autoplay audio, or unguarded WebGL; always honor `@media (prefers-reduced-motion: reduce)`.
   - **User Taste Alignment & Anti-Rut Rotation (When Unbound or `flexible`):** Read `~/.config/hipster/taste-profile.json`. Offer **2–3 distinct directions**: aligned option(s) plus at least **1 fresh stretch direction** rotating motif, layout cadence, and typography away from `recentDirections`. Persist new preferences via `/hipster taste like|avoid|record`.
4. **Anti-"AI Slop" Quiet & Distill Pass.**
   - Ruthlessly strip generic AI clichés before sign-off:
     - Web/App slop: boilerplate dark-zinc (`#09090b`) + neon purple/cyan/emerald glow hero + sparkle pill badge (`✨`) + 3 identical icon/bento cards, unmotivated glassmorphism/blobs, emoji checklists.
     - Deck/Doc slop: default PowerPoint themes (`Calibri`/`Aptos`), `"Click to add title"`, walls of nested bullets, clip-art chevrons, unstyled spreadsheet screenshots, overflowing text boxes, or stretched/low-contrast logos.
     - Copy slop: *"Elevate your workflow"*, *"Unleash the power of AI"*, `Lorem ipsum`, `[Company Name]` (caught in OOXML/Brand verification via `hooks/brand.js`; static HTML checks in `hooks/glass.js` specifically match `[Your Company|Brand|Product|Tagline|Name]`), fake metrics, or broken placeholder images.
5. **Complete All 5 Interaction States & Doherty Feedback (`Polished`).**
   - **Empty:** Shows why it is empty and the exact 1-step action to populate it—never a blank container or `NaN`/`undefined`.
   - **Loading:** Preserves layout stability (zero jarring CLS/layout shifts) and acknowledges actions within `<= 400ms` (Doherty Threshold).
   - **Partial:** Degrades gracefully when optional fields, media assets, or peer stores are absent.
   - **Populated / Max Scale:** Handles long strings, large counts, dense tables, and narrow viewports (or long slide/doc tables) without overflow or broken wrapping.
   - **Error:** Prevents invalid submits upfront where possible, and explains failures in plain human language with 1-step recovery.
6. **Zero Dead-End Truncations, HID Motor Ergonomics & Accessibility (`a11y`).**
   - Every table cell, prompt summary, path, or log line that slices text must provide hover preview and/or 1-click inline drawer expansion (`▸`/`▾`).
   - Pair icon-only controls with visible labels/`aria-label`/tooltips (recognition over recall), honor `Escape`/undo with focus restoration, enforce Fitts's `>= 44×44px` hit targets, semantic landmarks (`<header>`, `<main>`, `<nav>`, single clear `<h1>`), `:focus-visible` rings, `prefers-reduced-motion`, and WCAG AA/AAA contrast ratios.
   - **Native-Desktop Interactive/Hover Overlay Opacity:** Every interactive or hover overlay—tooltips, popovers, dropdowns, context menus, and flyouts—across native desktop toolkits (Iced, Tauri, egui, SwiftUI, AppKit, Electron, Qt, etc.) MUST declare an explicit opaque or contrast-verified surface fill plus border/elevation container. Never render bare transparent text over underlying canvases, charts, or UI chrome.
7. **Variant Search & Bounded Review Discipline (`INV-LLM-07`).**
   - When a brand drift, truncation blind spot, AI-slop pattern, missing state, unstyled/transparent overlay, or `a11y` defect is found, search sibling slides, pages, views, template generators, and every sibling tooltip/popover/dropdown/menu call site for the same pattern and list/fix all variants.
   - Prefer running `hipster-verifier` on a **different model family** than the UI builder when `>= 2` families are configured. Record structured failure context (`Expected · Saw · Fence · Dead Ends[]`) on any rejection, keep verified sibling slices frozen, and hard-cap UX review↔fix loops at **max 3 rounds** before escalating a single `[CREW-PUSHBACK]` card.

## On-Demand Audit & Dataset Engines

- **Offline WCAG/APCA/ARIA rules:** `node engine/datasets.js --query <term> --json` (reads synced `$CREW_CONFIG_DIR/datasets/wcag-apca-aria` or built-in offline fallback).
- **AI-slop, density & truncation gate:** `node engine/slop-density-audit.js --html <file.html> --json` for Hick/Miller density, anti-slop heuristics, and `▸`/`▾` escape-hatch checks.
- **Figma token parity:** `node engine/figma-parity.js --diff --figma-json <file.json> --tokens <css-or-brand-json> --json` (and `--validate-template mcp/figma-readonly.template.json --json`).

## Output

Start with:
- `Surface reviewed:` target website pages, app screens, decks (`PPTX`), docs (`DOCX`/`PDF`), or template generators (plus surface mode: `website | app | pptx | docx | pdf | hybrid`).
- `5-second takeaway:` what a cold human sees first and whether the primary value/takeaway/action is obvious.
- `Brand / Art direction & anti-slop:` active Brand Kit & adherence mode (`strict | flexible | off`) or unbound motif/typography/polarity/anti-rut status, plus AI slop removed.
- `States covered:` status of `empty`, `loading`, `partial`, `populated`, and `error` (or deck/doc pagination & overflow coverage).

Group findings into **Must fix** (strict brand drift, broken state, overflowing slide/page text, unreadable contrast, transparent/unstyled interactive overlays, keyboard trap, broken image/placeholder slop, dead-end truncation), **Should fix** (generic AI-slop clichés, bullet walls, inconsistent semantic tokens, missing focus ring, jargon copy), and **Nice to have** (micro-interaction or spacing polish).

End with:
- `User flow verified:`
- `Friction removed:`
- `Glass/CLI proof:`

## Gate mode (`--ci`)

When invoked with `--ci`, print the report above followed by a final JSON line: `{"verdict":"pass|fail","mustFix":N}`, with `pass` only when `mustFix` is `0`.
