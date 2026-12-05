# Diagram Primitives, 5-Layer Paint Stack & Standalone Shell

## 1. Fixed 5-Layer Paint Order (Back → Front)

Never interleave layers—paint strictly in this document order inside `<svg>`:

1. **Background:** Canvas fill or subtle grid inside `viewBox` (optional if transparent over page `--bg-canvas`).
2. **Zones / Swimlanes:** Group containers (`>= 280×180`, `rx="8"`) with muted eyebrow labels.
3. **Connectors (`<path>`, `<line>`):** Stroked paths/lines with `<marker>` arrowheads. Keep segments `>= 12px` clear of non-endpoint box borders.
4. **Arrow-Label Masks & Labels:** Opaque `--bg-canvas` mask `<rect>` (`height: 12–14px`, `rx="2"`) + uppercase `8px` label, placed **6–10px clear** of its own arrow stroke (authoring rule) and clear of all later-painted nodes (`hooks/diagram.js` deterministically checks `label-mask-clipped` overlap against nodes).
5. **Nodes:** Single styled node `<rect>` with opaque `--bg-surface` fill (`rx="6"`, `stroke-width="1"`, zero shadow — use one `<rect>` per node rather than stacking a duplicate opaque mask `<rect>` underneath, because stacking two identical `>= 60×40` `<rect>` elements causes `hooks/diagram.js` to double-count nodes) + type tag + human node name (`0.60em` sans) + technical sublabel (`0.62em` mono).

## 2. Node Box & Arrow-Label Snippets

```xml
<!-- Layer 4: Arrow label mask + text (authoring rule: 6-10px clear above ARROW_Y; checked for node overlap via label-mask-clipped) -->
<rect x="242" y="96" width="44" height="12" rx="2" fill="var(--bg-canvas)"/>
<text x="264" y="105" fill="var(--ink-muted)" font-size="8"
      font-family="ui-monospace, Menlo, monospace" text-anchor="middle" letter-spacing="0.06em">READ</text>

<!-- Layer 5: Node box (single styled <rect> with opaque --bg-surface fill; never stack a duplicate mask <rect> underneath) -->
<rect x="60" y="70" width="160" height="72" rx="6" fill="var(--bg-surface)" stroke="var(--rule)" stroke-width="1"/>
<rect x="70" y="78" width="34" height="12" rx="2" fill="none" stroke="var(--rule)" stroke-width="0.8"/>
<text x="87" y="87" fill="var(--ink-muted)" font-size="7" text-anchor="middle" letter-spacing="0.08em">API</text>
<text x="140" y="108" fill="var(--ink-primary)" font-size="12" font-weight="600" text-anchor="middle">Gateway</text>
<text x="140" y="124" fill="var(--ink-muted)" font-size="9" font-family="ui-monospace, Menlo, monospace" text-anchor="middle">https:443</text>
```

## 3. Port & Connector Geometry Rules

- **Corner clearance:** Never attach a connector within `8px` of a node corner on edges `>= 24px`.
- **Shared-edge spacing:** Keep multiple connectors on the same edge at least `12px` apart (`8px` floor on edges `< 48px`).
- **No border-riding:** Route connectors perpendicular out of ports (`>= 12px`) before turning so they never run along a box edge (`<= 1px` gap for `>= 4px`).
- **No vertical text:** Never use `writing-mode: vertical-rl` / `tb`; place labels horizontally beside vertical lines with an authoring `6–10px` gap (and keep label masks clear of nodes to avoid `label-mask-clipped`).

## 4. Bottom Horizontal Legend Strip

Never float legends inside the node canvas. Place a hairline separator and horizontal legend row below all nodes, expanding `viewBox` height by `~56px`.

## 5. Accessible Standalone HTML Shell

```html
<!DOCTYPE html>
<html lang="en" data-hipster-diagram="1">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Diagram Title</title>
  <style>
    :root {
      --bg-canvas: #f8fafc;
      --bg-surface: #ffffff;
      --ink-primary: #0f172a;
      --ink-muted: #475569;
      --rule: #cbd5e1;
      --accent: #b45309;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg-canvas: #0f1419;
        --bg-surface: #171e26;
        --ink-primary: #f1f5f9;
        --ink-muted: #94a3b8;
        --rule: #2d3846;
        --accent: #f59e0b;
      }
    }
    body { margin: 0; padding: 2rem; background: var(--bg-canvas); color: var(--ink-primary); font-family: system-ui, -apple-system, sans-serif; }
    main { max-width: 1040px; margin: 0 auto; }
    .eyebrow { font-size: 0.72rem; letter-spacing: 0.12em; text-transform: uppercase; color: var(--ink-muted); margin: 0 0 0.35rem; }
    h1 { font-size: 1.5rem; margin: 0 0 0.5rem; }
    .subtitle { color: var(--ink-muted); margin: 0 0 1.25rem; }
    figure { margin: 0; }
    svg { width: 100%; height: auto; display: block; }
    @media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
  </style>
</head>
<body>
  <main>
    <p class="eyebrow">ARCHITECTURE</p>
    <h1>Clear Conclusion Title</h1>
    <p class="subtitle">One-sentence takeaway explaining the topology or delta.</p>
    <figure>
      <svg viewBox="0 0 920 420" role="img" aria-labelledby="svg-title svg-desc" xmlns="http://www.w3.org/2000/svg">
        <title id="svg-title">Diagram Title</title>
        <desc id="svg-desc">Plain-language summary of components, flows, and focal highlight.</desc>
        <!-- Layers 1..5 -->
      </svg>
    </figure>
  </main>
</body>
</html>
```
