---
name: hipster-diagram
description: >
  Design and verify editorial-grade standalone HTML+SVG diagrams with strict
  5-layer paint order, calibrated text-fit width budgets, deterministic SVG
  geometry checks (label-mask overlap, border-riding connectors, port clearance,
  viewBox containment), complexity ceilings, active Brand Kit/Taste token
  binding, and lossless Mermaid/Draw.io/Excalidraw/PlantUML import. Use for
  /hipster-diagram, /hipster diagram, architecture diagrams, sequence diagrams,
  data-flow diagrams, state machines, ER schemas, swimlanes, or redrawing
  Mermaid/draw.io diagrams.
argument-hint: "[type|verify <file>|import <file>|types] [prompt]"
disable-model-invocation: true
---

# Hipster Diagram (`Slick Sammy` — Editorial SVG & HTML Diagrams)

Create self-contained HTML+SVG diagrams (`data-hipster-diagram="1"`) that read in `< 5s`, bind to the workspace's active Brand Kit or User Taste tokens, obey strict geometric hygiene, and pass deterministic SVG verification before shipping.

## Steps

1. **Deletion & Table Check (`Obvious`).**
   - Before drawing, ask: *Would a 3-column table, bullet list, or single sentence explain this faster?* If yes, don't draw.
   - Target `4/10` visual density: merge nodes that always travel together, omit lines implied by spatial grouping, and split anything exceeding `<= 9` nodes or `<= 12` connectors into an **overview + detail** pair.
2. **Token Precedence (Zero Preset Themes).**
   - Check `.hipster.json` and active Brand Kit (`~/.config/hipster/brands/<slug>.json`) and Taste Profile (`~/.config/hipster/taste-profile.json`):
     - `strict` Brand Kit: use exact brand palette + typography.
     - `flexible` Brand Kit: anchor primary palette/type, allow calibrated neutral tints.
     - Unbound (`off`): synthesize fresh domain-grounded semantic tokens (`--bg-canvas`, `--bg-surface`, `--ink-primary`, `--ink-muted`, `--rule`, `--accent`) aligned with user taste and rotated away from `recentDirections` (Anti-Rut).
   - **Accent restraint:** Use the accent color on **at most 1–2 focal nodes** per diagram—using it everywhere erases hierarchy. Use `1px` hairline borders, `rx <= 10`, and **zero drop shadows**.
3. **Select Semantic Pattern → Visual Type (or Import Legacy Source).**
   - Load `references/types-catalog.md` and `references/layout-budget.md` only when choosing or sizing the diagram.
   - When redrawing existing Mermaid, `.drawio`, `.excalidraw`, or `.puml` input, run `node hooks/glass.js --import-diagram <file>` (or `/hipster-diagram import <file>`) first so no nodes, edges, or zones are lost.
4. **Emit Self-Contained HTML+SVG (`data-hipster-diagram="1"`).**
   - Load `references/primitives.md` for the exact 5-layer paint stack (`background → zones → arrows → arrow-label masks → nodes`), opaque node/label masks, `6–10px` arrow-label gap, `>= 8px` port corner clearance, `>= 12px` shared-edge port spacing, calibrated `0.60em`/`0.62em`/`1.0em` text-fit budgets, bottom horizontal legend strip, and accessible `<svg role="img" viewBox="...">` with `<title>` + `<desc>`.
   - Keep zero remote `<script>`/`<img>`/CSS `@import` dependencies; honor `@media (prefers-reduced-motion: reduce)`.
5. **Mandatory Deterministic Verification (`Live-Verified`).**
   - Run `node hooks/glass.js --verify-diagram <file>` (and `--verify-dom` when browser preview is requested).
   - Fix any `label-mask-clipped`, `connector-border-ride`, `port-corner-crowding`, `port-spacing-collision`, `text-box-overflow`, `viewbox-overflow`, `missing-svg-title`, or brand-drift errors, then paste the verbatim command, exit code, and output.
