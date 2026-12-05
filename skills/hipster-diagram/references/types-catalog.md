# Diagram Type Catalog & Semantic Routing

Pick the **semantic pattern** first, then map to one primary layout grammar:

| If the system meaning is... | Choose Type | Layout Rules |
|---|---|---|
| Services, databases, gateways, trust boundaries | `architecture` | Left-to-right or top-down zones; dashed line for trust boundaries |
| What changed in a migration or RFC | `architecture-delta` | Muted baseline nodes; 1–2 accent-highlighted added/modified nodes + dashed removed outline |
| Pipelines, fan-in queues, backpressure, bottlenecks | `data-flow` | Horizontal flow; explicit queue/rate caps on connectors; highlight bottleneck node in accent |
| Time-ordered calls, OAuth/webhook handshakes, retries | `sequence` | Top lifelines, vertical dashed rails, numbered horizontal arrows, return dashes |
| Lifecycle states, locks, retry/recovery transitions | `state` | Rounded state boxes, explicit `[guard]` labels on arrows, clear initial/terminal markers |
| Tables, keys, foreign-key cardinality | `er-schema` | Header band + `PK`/`FK` mono rows (`<= 8` cols); orthogonal crow's-foot or labeled edges |
| Cross-team or cross-service responsibility handoffs | `swimlane` | Horizontal or vertical lane bands painted in Layer 2; cross-lane vertical/horizontal drops |
| User journey vs. frontstage/backstage internal ops | `service-blueprint` | Columns = stages; explicit dashed `LINE OF VISIBILITY` separating user/frontstage from backstage |
| Platform/protocol abstractions & dependencies | `layers` | Stacked horizontal bands; uniform outer width; downward-only dependency cues |
| Ordered releases, incidents, or migration phases | `timeline` | Single horizontal time axis; max 3 parallel tracks; alternating label offsets above/below |

## Legacy Import Workflow

Convert Mermaid (`.mmd`/`.mermaid`), Draw.io (`.drawio`), Excalidraw (`.excalidraw`), or PlantUML (`.puml`) cleanly without losing topology:

1. Run `node hooks/glass.js --import-diagram <source-file>` (or `/hipster-diagram import <file>`).
2. Inspect the extracted `zones`, `nodes`, `edges`, `suggestedType`, and `overBudget` report (`extractMermaid()` in `hooks/diagram.js` emits `suggestedType: "flowchart"` for Mermaid `flowchart`/`graph` inputs, which maps to `architecture` or `data-flow` in the 10-type catalog).
3. Redraw as an editorial standalone HTML+SVG diagram obeying `primitives.md`, `layout-budget.md`, and active Brand Kit / Taste tokens.
4. Verify via `node hooks/glass.js --verify-diagram <output-file>`.
