---
name: hipster-gain
description: "Show local Hipster UX/DX scoreboard: active persona, brand kit, taste anti-rut status, friction removed, live proofs, and guard stats."
argument-hint: "[project-dir]"
disable-model-invocation: true
---

# Hipster Gain (`Slick Sammy` — Local UX/DX, Brand Kit, Taste Profile & Live-Glass Telemetry)

Show the project's local UX/DX craft, active corporate brand binding, user taste memory (anti-rut status), and live-glass verification scoreboard. One-shot report; edits no project source files.

## Data Sources (100% Local)

1. **Project UX/DX & Live-Glass Store (`.hipster.json` or `~/.config/hipster/projects/`):** Read active persona (`samuel` / `samantha`), sharing mode (`shared: true` in Git vs. `shared: false` local), active `brand` slug & `brandMode` (`strict` | `flexible` | `off`), `activeFlow`, `glassStatus`, `designInvariants`, `frictionRemoved`, and `liveProofs`.
2. **Local Corporate Brand Kit (`~/.config/hipster/brands/<slug>.json`):** Read extracted brand palette, typography, local logo/template inventory, and adherence mode (`node hooks/brand.js --list` or `/hipster brand`).
3. **User Stylistic Taste Profile (`~/.config/hipster/taste-profile.json`):** Read cross-project stylistic inclinations, hard avoids, structural references, recent shipped directions, and anti-rut rotation status (`node hooks/glass.js --taste`).
4. **Local Guard Telemetry (`$HIPSTER_STATE_DIR/guard-stats.json`, default `<tmpdir>/hipster-<uid>/guard-stats.json`):** Read `PreToolUse` guard blocks across sessions and projects covering all recorded guard kinds (`broken-inline-script`, `diagram-geometry`, `brand-drift`, `vibes-tamper`, `single-owner`, `memory-poisoning`, `config-censor`, `unsafe-op`, `secret` in `hooks/guard.js`); `node hooks/glass.js --gain` prints the total guard block count (`guard.total`).
5. **Crew Universe Peer Stores (13 core personas + registered peers in `$CREW_CONFIG_DIR/registry/personas/*.json`, plus `.rainmaker-inbox.jsonl`):** Read active Crew alignment and pending UX/DX proposals in `.rainmaker-inbox.jsonl`.

## Execution

Run `node hooks/glass.js --gain` from the repository root to print the live UX/DX scoreboard, active brand kit, user taste profile summary, and inline `<script>` verification status across tracked HTML files.

Present the summary clearly with:
- **Persona & Sharing Mode** (`Slick Sammy — Samuel / Samantha`, `.hipster.json` shared vs. local)
- **Active Brand Kit & Mode** (`brand` slug + `strict | flexible | off`, or unbound)
- **Active Flow & Glass Status** (`activeFlow`, `glassStatus`)
- **Design Invariants & Friction Removed** (counts and top items from `.hipster.json`)
- **User Taste Profile & Anti-Rut Status** (inclinations, avoids, recent directions, and whether motif/polarity rotation is recommended)
- **Live-Glass Proofs & `PreToolUse` Catches** (`liveProofs` passed, broken inline `<script>` / `brand-drift` / censorship blocks)
- **Crew Universe Alignment** (13 core personas + registered peers in `$CREW_CONFIG_DIR/registry/personas/*.json`, active `RainMaker` outcome/cutline, and peer status)
