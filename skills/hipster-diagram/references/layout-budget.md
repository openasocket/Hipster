# Complexity Budgets & Calibrated Text-Fit Widths

## 1. Per-Type Complexity Ceilings (Design Targets)

The per-type rows below are design targets; `hooks/diagram.js` enforces a global automated ceiling of `<= 9` nodes and `<= 12` connectors (emitting a `complexity-budget` warning when exceeded unless `data-budget-override` is set).

| Diagram Type | Max Nodes | Max Edges | Structural Ceiling | Split Strategy When Exceeded |
|---|---:|---:|---|---|
| `architecture` | 9 | 12 | 4 zones, 1–2 focal nodes | Collapse sub-services into bounded modules; link detail view |
| `architecture-delta` | 9 | 12 | Baseline + accented changes | Group unchanged subsystems into one stable zone |
| `data-flow` | 9 | 12 | Explicit queue/buffer caps | Split by ingestion vs. serving stage |
| `sequence` | 6 | 14 | 6 lifelines, 14 messages | Extract sub-protocols into a dedicated sequence |
| `state` | 8 | 14 | 8 states, explicit guards | Nest compound sub-states into a child state diagram |
| `er-schema` | 6 | 8 | 8 columns shown/table, 8 FKs | Show primary + FK columns only; split by domain context |
| `swimlane` | 9 | 12 | 4 lanes | Merge minor handoffs or split lifecycle phases |
| `service-blueprint` | 9 | 12 | 5 stages + line of visibility | Separate onboarding from exception handling |
| `layers` | 9 | 12 | 6 horizontal strata, 4 blocks/row | Collapse utility tiers into one platform band |
| `timeline` | 7 | 12 | 7 milestones, 3 tracks | Group routine ticks into quarterly/phase bands |

Set `data-budget-override="1"` on `<html>` or `<svg>` only when a dense reference diagram is intentionally approved past 9 nodes / 12 edges.

## 2. Calibrated Character-Width Budgets

Never eyeball box widths—size node boxes and `<tspan>` line wraps using the deterministic advances enforced by `hooks/diagram.js`:

- **Proportional sans (`node-name`, titles):** `0.60em` per character (`fontSize * 0.60 * chars`)
- **Monospace (`sublabel`, ports, IDs, code):** `0.62em` per character (`fontSize * 0.62 * chars`)
- **CJK / wide / fullwidth glyphs:** `1.00em` per character
- **Minimum horizontal box padding:** Keep an authoring target of at least `16px` (`8px` left + `8px` right) beyond the longest line inside any box (`hooks/diagram.js` raises `text-box-overflow` when estimated text exceeds enclosing box bounds by `> 0.3em`).
