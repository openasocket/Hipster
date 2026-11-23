---
name: hipster-gain
description: >
  Local UX/DX & live-glass telemetry report for Hipster (Slick Sammy): active
  persona, design invariants, friction items removed, live-glass E2E proofs,
  PreToolUse broken-script & censorship guard blocks, and .ai-audit/ VIBES
  metrics. Use for /hipster-gain, "hipster stats", or "what has sammy verified".
---

# Hipster Gain (`Slick Sammy` — Local UX/DX & Live-Glass Telemetry)

Show the project's local UX/DX craft and live-glass verification scoreboard. One-shot report; edits no project source files.

## Data Sources (100% Local)

1. **Project UX/DX & Live-Glass Store (`.hipster.json` or `~/.config/hipster/projects/`):** Read active persona (`samuel` / `samantha`), sharing mode (`shared: true` in Git vs. `shared: false` local), `activeFlow`, `glassStatus`, `designInvariants`, `frictionRemoved`, and `liveProofs`.
2. **Local Guard Telemetry (`guard-stats.json`):** Read `PreToolUse` guard blocks across sessions and projects (broken inline `<script>` syntax catches, `.hipster.json` censorship blocks, secret blocks, and `.ai-audit/` VIBES tamper blocks).
3. **5-Character Crew Peer Stores (`.rainmaker.json`, `.propellerhead.json`, `.neckbeard.json`, `.edgelord.json`, `.rainmaker-inbox.jsonl`):** Read active Crew alignment and pending UX/DX proposals in `.rainmaker-inbox.jsonl`.

## Execution

Run `node hooks/glass.js --gain` from the repository root to print the live UX/DX scoreboard and inline `<script>` verification status across tracked HTML files.

Present the summary clearly with:
- **Persona & Sharing Mode** (`Slick Sammy — Samuel / Samantha`, `.hipster.json` shared vs. local)
- **Active Flow & Glass Status** (`activeFlow`, `glassStatus`)
- **Design Invariants & Friction Removed** (counts and top items from `.hipster.json`)
- **Live-Glass Proofs & `PreToolUse` Catches** (`liveProofs` passed, broken inline `<script>` writes blocked, censorship/secret blocks)
- **5-Character Crew Alignment** (active `RainMaker` outcome/cutline and peer status)
