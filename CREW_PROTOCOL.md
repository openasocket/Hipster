# The Crew Universe Architecture, Message Protocol & Memory Model

This document defines the inter-agent protocol, single-owner state storage, shared intake queue, message wire envelopes, and cross-session memory/learning architecture for the **Crew Universe**—13 core personas (5 founding core build personas listed below plus 8 additional core personas: `HeadHoncho`, `InfraSmith`, `StoryTeller`, `CloutChaser`, `UserChamp`, `RedLine`, `MeasureUp`, and `DealMaker`) alongside dynamic drop-in discovery via `$CREW_CONFIG_DIR/registry/personas/*.json`:

1. 🎯 **`RainMaker`** — **Value Val** (*Value-Based Valentino ↔ Value-Based Valentina*) — Product Management, Market Analysis, Scope Cutline & Value Gatekeeper
2. 🧢 **`PropellerHead`** — **Decomp Danny** (*Decomp Danny / Daniel ↔ Decomp Dani / Daniella*) — Forward Systems/Feature Decomposition, Pre-Mortems & Reverse IR / Post-Mortem Forensics
3. 🧔 **`NeckBeard`** — **Ashy Larry** (*Ashy Larry / Lawrence ↔ Ashy Lari / Lauren*) — Principal Systems, Security & Scale Engineer (`Safe · Fast@Load · Done`)
4. 🎨 **`Hipster`** — **Slick Sammy** (*Slick Sammy: Samuel ↔ Samantha*) — Human Experience (UX/DX), Design Taste, Visual Polish & Live-Glass E2E Verifier
5. 🧨 **`EdgeLord`** — **Ruckus Ronnie** (*Ruckus Ron / Ronald ↔ Ruckus Ronica / Veronica*) — Adversarial Red-Team, Hostile Fuzzing, Concurrency Chaos & Boundary-Escape Breaker

---

## 1. Design Principles: Loose Coupling, Single-Owner State & PM Gatekeeping

- **Independent Installation:** Each Crew project is a standalone 9-harness plugin repository (`Claude Code`, `OpenAI Codex`, `Cursor`, `GitHub Copilot CLI`, `Grok CLI`, `Antigravity CLI`, `Gemini CLI`, `Pi / Oh My Pi`, `OpenCode / Kilo Code`). Any single plugin works on its own with zero errors if peer plugins are not installed.
- **Standalone Standby Default & Elected-Leader Lazy Hydration:** Personas start in **Standalone Standby Default** (emitting 0 bytes on `SessionStart` and ordinary prompts until `/crew on`, `/hipster on`, one-shot `/<persona> <prompt>`, or explicit env opt-in such as `CREW_ENABLED=1` / `CREW_ACTIVE_PERSONA` / `CREW_SOLO_PERSONA`). When 2 or more Crew plugins are active, only the elected Ensemble Leader emits the compact roster + `Crew Peers [active]` summary while non-leader peers emit 0 bytes on `SessionStart` and hydrate lazily on `UserPromptSubmit` when relevant (unless `CREW_EAGER_LOAD=1`).
- **Single-Owner State Rule (Zero Write Races):**
  - Each character is the **sole writer** to its own repo-local JSON store (all 13 core persona stores—such as `.rainmaker.json`, `.propellerhead.json`, `.neckbeard.json`, `.hipster.json`, `.edgelord.json`, etc.—plus any dynamic `$CREW_CONFIG_DIR/registry/personas/*.json` `storeFile`), while `.crew.json` is strictly read-only to individual personas.
  - When running in parallel (e.g., **Claude Agent Teams** with peer instances and child subagents across worktrees), no two characters ever mutate the same JSON file or sibling persona stores.
- **Shared Lock-Free PM Intake Queue (`.rainmaker-inbox.jsonl`):**
  - Any character or child subagent can **append** newly discovered findings, sibling bug variants, UX friction, or red-team exploits to `.rainmaker-inbox.jsonl`.
  - **Only `RainMaker` (Value Val)** drains, triages, prioritizes, or rejects items from `.rainmaker-inbox.jsonl` into `.rainmaker.json`.
- **Universal Censorship Guard (`PreToolUse`):**
  - Every Crew JSON store and `.rainmaker-inbox.jsonl` is strictly censored against secrets, URLs (`http://`, `https://`), internal hostnames, IPv4/IPv6 addresses, emails, and absolute local filesystem paths (`/Users/...`, `/home/...`, `C:\...`).

---

## 2. Repo-Local State, Memory & Learning Stores (Schemas)

Each character maintains **three tiers of operational & unified memory**:
1. **Repo-Local Operational State & Learned Invariants (`.<project>.json`)** — Committed to Git by default (`shared: true`; `/<project> share off` moves it to `~/.config/<project>/projects/<repo>-<hash>.json`).
2. **Cryptographic Turn & Incident Provenance (`.ai-audit/` VIBES Protocol)** — Shared content-addressed audit trail (`manifest.json` EVOLVE decisions, `annotations.jsonl` PRISM risk scores, `incidents/<ID>/incident.json` TRACE forensics).
3. **Unified `$CREW_CONFIG_DIR` 3-Tier Memory (`$CREW_CONFIG_DIR/memory/...` & Enclaves)** — Cross-workspace longitudinal learning stored under `$CREW_CONFIG_DIR/memory/agents/<persona>/` (`preferences.jsonl`, `insights.jsonl`, `learned-skills/<slug>.md`, `dead-ends.jsonl`), Tier-2 team memory (`$CREW_CONFIG_DIR/memory/teams/<team-slug>/`), and Tier-3 `grpo-signals.jsonl` (or enclave-isolated `$CREW_CONFIG_DIR/enclaves/<enclaveId>/memory/agents/<persona>/`, `team-memory/`, and `grpo-signals.jsonl`), governed by the Hard Compliance Compartment Wall (zero cross-enclave bleed) and Anti-Memory-Poisoning Write Authority (blocking untrusted payloads from mutating `preferences` or `learned-skills`).

### 2.1 `.rainmaker.json` (Sole Owner: `RainMaker` / Value Val)
```json
{
  "shared": true,
  "persona": "valentino",
  "northStar": "1-command multi-harness engineering & security governance with measurable token ROI",
  "activeOutcome": "Ship 2-realm security vs architecture topology switcher with click-to-expand guidance",
  "targetSegment": "Principal engineers, security leads, and AI-native dev teams",
  "cutline": [
    "No cloud SaaS login or external telemetry upload",
    "No custom PDF report builder before v0.4"
  ],
  "budgetCapUsd": 25.0,
  "approvedBacklog": [
    {
      "id": "VAL-01",
      "title": "Add architecture data-flow quantification to .neckbeard.json",
      "userImpact": 9,
      "urgency": 8,
      "ePatchHours": 0.5,
      "valueScore": 144.0,
      "assignedTo": ["propellerhead", "neckbeard", "hipster", "edgelord"],
      "acceptanceProof": "Unit tests + live dashboard.html vm.Script verification",
      "status": "delivered"
    }
  ],
  "valueLearnings": [
    "Cutting external charting libraries kept dashboard.html 100% offline and zero-dependency"
  ]
}
```

### 2.2 `.rainmaker-inbox.jsonl` (Append: Any Crew Agent/Subagent · Drain/Gatekeep: `RainMaker` Only)
Each line is an atomic JSON object appended by `PropellerHead`, `NeckBeard`, `Hipster`, or `EdgeLord`:
```json
{"id":"nb-m3k9a1","timestampIso":"2026-11-22T22:50:00Z","from":"neckbeard","persona":"Ashy Larry","kind":"audit-finding","boundary":"hooks/band-import.js->proc","ePatch":"15m (12 LOC)","summary":"Enforce argument array in background watcher spawn","status":"pending"}
{"id":"ph-a8f2c0","timestampIso":"2026-11-22T22:51:00Z","from":"propellerhead","persona":"Decomp Danny","kind":"variant-cluster","boundary":"hooks/band/dashboard.ts->serde","ePatch":"10m (6 LOC)","summary":"2 sibling template-literal newline escape variants found across dashboard generators","status":"pending"}
{"id":"hp-u4d1e9","timestampIso":"2026-11-22T22:52:00Z","from":"hipster","persona":"Slick Sammy","kind":"ux-friction","boundary":"hooks/band-import.js->cli-in","ePatch":"20m (18 LOC)","summary":"Session Forensics table truncates prompts without hover/click drawer","status":"approved"}
{"id":"el-r9x7b2","timestampIso":"2026-11-22T22:53:00Z","from":"edgelord","persona":"Ruckus Ron","kind":"redteam-breach","boundary":"hooks/surface.js->fs","ePatch":"10m (4 LOC)","summary":"sanitizeArchitecture allowed self-loop flow hooks->hooks and .env module prefix","status":"resolved"}
```

### 2.3 `.propellerhead.json` (Sole Owner: `PropellerHead` / Decomp Danny & Dani)
Stores **both** Forward Decomposition DAGs (`activeSlices`) and Reverse IR / Post-Mortem causal chains & permanent learned invariants (`invariants`, `causalChains`, `premortems`):
```json
{
  "shared": true,
  "persona": "danny",
  "activeInvariant": "Template literals emitting inline <script> blocks must double-escape newlines (\\\\n) and pass vm.Script compilation",
  "activeSlice": "VAL-01: surface.js buildArchitectureMap -> band-import.js workspaces-meta -> test/hooks.test.js",
  "dagSlices": [
    {
      "sliceId": "SLICE-1",
      "parentTaskId": "VAL-01",
      "owner": "neckbeard",
      "module": "hooks",
      "files": ["hooks/surface.js"],
      "dependsOn": [],
      "contract": "Export buildArchitectureMap(root) and sanitizeArchitecture(raw)"
    },
    {
      "sliceId": "SLICE-2",
      "parentTaskId": "VAL-01",
      "owner": "neckbeard",
      "module": "hooks/band",
      "files": ["hooks/band-import.js", "hooks/band/dashboard.ts"],
      "dependsOn": ["SLICE-1"],
      "contract": "Persist ws.architecture in workspaces-meta.json and render inter-module flows"
    }
  ],
  "premortems": [
    {
      "id": "PRE-01",
      "boundary": "hooks/surface.js->fs",
      "hazard": "MAP_BUDGET truncation slicing off Arch Map line when Trust Map is long",
      "mitigation": "Raise MAP_BUDGET to 1200 chars and assert Arch Map presence in unit test"
    }
  ],
  "causalChains": [
    {
      "id": "IR-01",
      "symptom": "dashboard.html rendered blank metrics in browser",
      "trigger": "Added multi-line hover title tooltip to Session Forensics rows",
      "rootMechanism": "Single-escaped \\n inside JS template literal emitted raw newline inside single-quoted JS string in <script>",
      "symptomTrapRejected": "Do not wrap render() in try/catch to hide syntax errors",
      "variantsFound": ["hooks/band-import.js", "hooks/band/dashboard.ts"],
      "invariantId": "INV-01"
    }
  ],
  "invariants": [
    {
      "id": "INV-01",
      "module": "hooks/band",
      "rule": "Every generated dashboard HTML <script> block must compile cleanly via new vm.Script()",
      "testFile": "test/hooks.test.js"
    }
  ]
}
```

### 2.4 `.neckbeard.json` (Sole Owner: `NeckBeard` / Ashy Larry & Lari)
Stores `load`, `boundaryLoad`, `boundaries` (`external` & `internal`), and `architecture` (`fileCount`, `moduleCount`, `bridgeCount`, `flowCount`, `modules`, `flows`).

### 2.5 `.hipster.json` (Sole Owner: `Hipster` / Slick Sammy)
Stores UX/DX taste invariants, 5-second comprehension flows, accessibility/contrast gates, and live-glass E2E verification proofs:
```json
{
  "shared": true,
  "persona": "samuel",
  "activeFlow": "Session Forensics row hover preview + 1-click inline prompt drawer + 2-realm topology pills",
  "glassStatus": "verified-live-dom",
  "brand": "acme-studio",
  "brandMode": "strict",
  "designInvariants": [
    "Every KPI card benchmarks the selected workspace against All Workspaces",
    "Every truncated table cell expands inline on click with ▸/▾ affordance",
    "Zero configuration flags required on first install (node scripts/install-all.js)"
  ],
  "frictionRemoved": [
    "Removed confusing 'Target load: unset' from Velocity KPI card in favor of Agent Hours vs Wall-Clock Hours"
  ],
  "liveProofs": [
    {
      "flow": "dashboard.html inline script compilation & 4562-session payload render",
      "surface": "browser-dom + vm.Script",
      "status": "passed",
      "exitCode": 0
    }
  ]
}
```

### 2.6 `.edgelord.json` (Sole Owner: `EdgeLord` / Ruckus Ron & Ronica)
Stores red-team attack vectors fired, hostile payloads, concurrency stress tests, and surviving breaches vs. verified blocks:
```json
{
  "shared": true,
  "persona": "ron",
  "vectorsFired": 18,
  "openBreaches": 0,
  "blockedByShield": 18,
  "campaigns": [
    {
      "id": "RT-01",
      "targetBoundary": "hooks/surface.js->fs",
      "vector": "Inject .env:gateway(1f,0b) and self-loop hooks->hooks into sanitizeArchitecture",
      "outcome": "blocked",
      "reproducer": "node --test test/hooks.test.js"
    },
    {
      "id": "RT-02",
      "targetBoundary": "hooks/guard.js->fs",
      "vector": "Attempt path-traversal sed -i against .ai-audit/iocs.d/../manifest.json",
      "outcome": "blocked",
      "reproducer": "node --test test/hooks.test.js"
    }
  ]
}
```

---

## 3. Inter-Agent Wire Message Format (Claude Agent Teams, Swarms & Subagents)

When the 5 characters communicate via **Claude Agent Teams** (`SendMessage` / shared message board), **Antigravity/Codex subagents** (`invoke_subagent` / `send_message`), or **Maestro playbooks**, every message uses a deterministic **Header Tag** + **Body** + **Character Mandatory Footer** so peer agents can parse handoffs with zero ambiguity:

### 3.1 `RainMaker` (Value Val) → Crew Assignment Envelope
```text
[RAINMAKER-TASK id=VAL-01 priority=P0 budget=$2.00 assign=propellerhead,neckbeard,hipster,edgelord]
Outcome: Quantify module architecture and inter-module data flows in .neckbeard.json and dashboard.html.
Cutline (Do NOT Build): Do not add external AST parser dependencies or network calls; use zero-dep regex over tracked files.
Acceptance Proof: Unit test in test/hooks.test.js + regenerated dashboard.html passing vm.Script check.

Value targeted: Instant module topology & data-flow visibility at SessionStart and in the Command Center.
Scope cut: External AST dependencies, third-party graph libraries.
Acceptance proof: npm test 21/21 passing + VALID_JS_OK on dashboard.html.
```

### 3.2 `PropellerHead` (Decomp Danny/Dani) → Forward Decomp / Reverse IR Envelope
```text
[PROPELLERHEAD-SPEC id=VAL-01 mode=forward|ir slices=2 invariant=INV-01]
Slice 1 (hooks/surface.js): Add ALLOWED_ARCH_ROLES, buildArchitectureMap, sanitizeArchitecture, and Arch Map context line.
Slice 2 (hooks/band-import.js, hooks/band/dashboard.ts): Persist ws.architecture in workspaces-meta.json and display flows.
Pre-Mortem Hazard: MAP_BUDGET=680 will truncate the new Arch Map line; raise MAP_BUDGET to 1200.

Causal chain / DAG: SLICE-1 (surface.js) -> SLICE-2 (band-import.js & dashboard.ts) -> SLICE-3 (test/hooks.test.js).
Symptom traps rejected: Do not compute flows only in browser JS; persist sanitized flows in .neckbeard.json so SessionStart sees them too.
Invariant required: sanitizeArchitecture must reject .env paths, unknown roles, and self-loop flows (mod->mod).
```

### 3.3 `NeckBeard` (Ashy Larry/Lari) → Implementation / 3-Gate Review Envelope
```text
[NECKBEARD-DONE id=VAL-01 files=hooks/surface.js,hooks/band-import.js,hooks/band/dashboard.ts,test/hooks.test.js hostile_test=test/hooks.test.js drift=0]
Implemented buildArchitectureMap and sanitizeArchitecture using existing listFiles and readHead helpers; added hostile-input test for .env and self-loop flows.

Load assumed: 5,000 local sessions across 60 workspaces, p95 hook latency < 50ms.
Not checked: Python/Go relative package import resolution.
Risk to decide: None.
```

### 3.4 `Hipster` (Slick Sammy) → UX/DX & Live-Glass Verification Envelope
Prefer running `hipster-verifier` on a different model family than the UI builder when `>= 2` families are configured, bind live UI/CDP checks to the worktree's `CREW_PORT_BASE` (never fixed `:3000`/`:1420`), attach pasted verbatim command output + exit code, and cap UX review↔fix loops at max 3 rounds (`INV-LLM-07`) before escalating one `[CREW-PUSHBACK]` card:

````text
[HIPSTER-VERIFIED id=VAL-01 surface=dashboard.html+cli port=CREW_PORT_BASE round=1/3 verifier_family=cross-family status=PASS]
Verified 2-realm topology switcher pills display live file counts, inter-module flow summary renders cleanly in #topo-summary, and inline script compiles with zero syntax errors.

User flow verified: 1-click toggle between 🛡️ Security Trust Boundaries and 🏗️ System Architecture & Flow + row click drawer.
Friction removed: Surfaced directed inter-module flows directly in the topology subtitle without extra clicks.
Glass/CLI proof:
- Command: `node hooks/glass.js --verify dashboard.html`
- Port binding: `CREW_PORT_BASE=15020`
- Exit code: `0`
- Verbatim output:
```text
{"valid":true,"filesChecked":1,"scriptsChecked":1,"errors":[]}
```
````

### 3.5 `EdgeLord` (Ruckus Ron/Ronica) → Adversarial Red-Team & Chaos Envelope
```text
[EDGELORD-REPORT id=VAL-01 vectors=4 breaches=0 status=BULLETPROOF]
Fired hostile module names (.env:gateway(1f,0b)), invalid role enums (bad:unknownrole(1f,0b)), self-loop flows (hooks->hooks), and raw newlines in tooltip strings against surface.js and dashboard.ts. All 4 vectors blocked or sanitized.

Vectors fired: 4 (.env module injection, invalid role enum, self-loop flow, unescaped script newline).
Breaches / survivors: 0 surviving breaches (all caught by sanitizeArchitecture and vm.Script gate).
Reproducer command: node --test test/hooks.test.js
```

---

## 4. Git Commits, Crew Trailers & GitHub Releases

Every Crew persona/agent governing commits or releases MUST enforce all three rules:

1. **Mandatory `Crew:` Git Commit Trailer:** Every git commit made by a Crew persona/agent MUST end with one single-line `Crew:` trailer (`Crew: Hipster <https://thecrewis.here/hipster>`, `Crew: <Persona> (<short-skill>) <https://thecrewis.here/<persona>>`, or `plan.gitTrailer` during a FlashMob run; strip repeated persona prefixes on skill names and combine multiple personas on one line linking `https://thecrewis.here`). Skip ONLY if explicitly opted out via `CREW_GIT_TRAILERS=0` or `"gitTrailers": false` in `.crew.json` / `$CREW_CONFIG_DIR/registry.json`.
2. **Structured Commit Notes:** Every git commit MUST include a clear subject line plus a concise bulleted body describing what changed and how it was verified, followed by the `Crew:` trailer (never bare 1-line commits without context).
3. **Explicit Written GitHub Release Notes:** Every tag / GitHub Release MUST include explicit written Markdown release notes (`gh release create vX.Y.Z --title "vX.Y.Z" --notes "..."` or `--notes-file`) covering `## What's Changed`, highlights, commits included, verification results, and a `**Full Changelog**` compare link. NEVER rely on bare `gh release create --generate-notes` alone (GitHub omits direct-to-main commits and produces empty 1-line changelog links).
