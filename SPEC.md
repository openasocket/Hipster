# Hipster — Maestro Engineering Specification (`SPEC.md`)

## 1. Goal & Scope

Build **`Hipster`** (`openasocket/Hipster`), a 100% standalone, zero-dependency, 8-harness AI agent plugin framework starring **`Slick Sammy`** (**Samuel** $\leftrightarrow$ **Samantha**).

`Hipster` shares the 8-harness portability architecture of `NeckBeard` (`Claude Code`, `OpenAI Codex`, `GitHub Copilot CLI`, `Grok CLI`, `Antigravity CLI`, `Gemini CLI`, `Pi / Oh My Pi`, `OpenCode / Kilo Code`) while owning **UI/UX Visual Hierarchy & Accessibility (`a11y`), Slop-Deck-to-Masterpiece Presentations & Corporate Deliverables (`PPTX`, `DOCX`, `PDF` + Local Corporate Brand Kits), Developer Experience (`DX`) & CLI/Docs Ergonomics, and Live-Glass E2E Browser/Deliverable/Terminal Verification**.

---

## 2. Target Repository Layout

```text
Hipster/
├── AGENTS.md                        # <= 110 line core Hipster ruleset (matches skills/hipster/SKILL.md body)
├── README.md                        # Product documentation, badge, 3 branches, 3 gates, install guide
├── SPEC.md                          # This Maestro build specification
├── CREW_PROTOCOL.md                 # 5-Character Crew wire protocol & state/memory specification
├── package.json                     # Zero-dependency Node package ("name": "hipster", "version": "0.1.0")
├── plugin.json                      # Root plugin manifest
├── gemini-extension.json            # Gemini CLI manifest
├── .claude-plugin/
│   ├── plugin.json                  # Claude Code plugin manifest (skills, agents, hooks)
│   └── marketplace.json             # Claude Code marketplace descriptor
├── .codex-plugin/
│   └── plugin.json                  # OpenAI Codex plugin manifest
├── .github/
│   ├── copilot-instructions.md      # GitHub Copilot instructions
│   └── plugin/plugin.json           # GitHub Copilot CLI plugin manifest
├── .grok-plugin/
│   └── marketplace.json             # Grok CLI plugin manifest
├── .opencode/
│   └── plugins/hipster.mjs          # OpenCode & Kilo Code adapter
├── pi-extension/
│   └── index.js                     # Pi & Oh My Pi TUI status bar & /hipster (/sammy) commands
├── agents/
│   ├── hipster.md                   # Native subagent definition (@hipster / Slick Sammy)
│   └── hipster-verifier.md          # Read-only Live-Glass E2E UX/DX & Script Verifier subagent
├── skills/
│   ├── plugin.json
│   ├── hipster/SKILL.md             # Core Taste & Friction Ladder, Grounded Candor & 3 Gates (Obvious, Polished, Live-Verified)
│   ├── hipster-ux/SKILL.md          # Branch 1: Visual hierarchy, slop-deck-to-masterpiece PPTX/DOCX/PDF craft, Brand Kits, 5 states, a11y
│   ├── hipster-dx/SKILL.md          # Branch 2: 1-command CLI ergonomics, human error copy, README/docs truth
│   ├── hipster-diagram/SKILL.md     # Editorial HTML+SVG diagrams, 5-layer paint order, geometry/text-fit budgets & legacy import
│   ├── hipster-verify/SKILL.md      # Branch 3: Live-glass E2E DOM/vm.Script compilation, PPTX/DOCX/PDF brand/overflow & CLI proof
│   ├── hipster-memory/SKILL.md      # Unified $CREW_CONFIG_DIR 3-Tier Memory inspector & Compartment Wall audit
│   └── hipster-gain/SKILL.md        # Local telemetry: UX friction removed, brand/taste status, live-glass proofs, broken scripts caught
├── hooks/
│   ├── claude-hooks.json            # SessionStart, SubagentStart, UserPromptSubmit, PreToolUse
│   ├── activation.js                # Standalone standby default, one-shot /hipster <prompt> & /crew on|off coordinator
│   ├── ensemble.js                  # Dynamic §4.5 self-describing persona discovery & lazy ensemble loader
│   ├── brand.js                     # Local Corporate Brand Kit ingestor & PPTX/DOCX/PDF/HTML/CSS/SVG deterministic verifier
│   ├── diagram.js                   # Zero-dep SVG geometry/text-fit verifier (--verify-diagram) & legacy importer (--import-diagram)
│   ├── lib.js                       # Level, persona (samuel|samantha), rules loader, censorship & telemetry helpers
│   ├── memory.js                    # Unified $CREW_CONFIG_DIR 3-Tier Memory store, Compartment Wall & GRPO signals
│   ├── glass.js                     # .hipster.json reader/writer, inline HTML <script> vm.Script verifier, Headless Chrome CDP
│   ├── guard.js                     # PreToolUse guard: blocks uncompilable inline <script>, strict brand drift & uncensored stores
│   ├── prompt.js                    # UserPromptSubmit: /hipster, /sammy, brand, taste, verify, memory, persona, share, crew
│   ├── session-start.js             # Injects Hipster rules + .hipster.json design invariants + Crew peer summary
│   └── subagent-start.js            # Injects compact UX/DX invariants into spawned child subagents
├── scripts/
│   └── install-all.js               # 1-command cross-platform installer/updater across all harnesses + presence registration
└── test/
    ├── brand.test.js                # Unit tests for PPTX/DOCX/PDF brand ingest, strict/flexible/off verification & security guards
    ├── hooks.test.js                # Unit tests for inline <script> syntax guard, .hipster.json censorship, Crew interop
    ├── portable.test.js             # Parity tests for manifests, AGENTS.md === skills/hipster/SKILL.md, forbidden terms
    └── registry-memory.test.js      # §4.3 3-Tier Memory, §4.5 dynamic registry anti-hijack & solo token budget tests
```

---

## 3. Core Functional Requirements for Maestro Implementation

### 3.1 Single-Owner UX/DX & Live-Glass Store (`.hipster.json`)
- **`hooks/glass.js`:**
  - Manages `.hipster.json` (shared in Git by default; `/hipster share off` moves it to `~/.config/hipster/projects/<repo>-<hash>.json`).
  - Supports `"persona": "samuel" | "samantha"` (toggled via `/hipster persona samuel|samantha` or `/sammy persona samantha`).
  - Implements **`verifyHtmlInlineScripts(htmlContent)`**:
    - Extracts every `<script>` block (excluding `<script type="application/json">`) from any HTML file or template output and compiles it with Node’s built-in `new vm.Script(code)` to catch unescaped newlines, unclosed strings, or syntax errors before they ever hit a browser!
  - Enforces strict censorship (`checkHipsterJson`): strips and blocks any secrets, URLs, internal hostnames, IPv4/IPv6 addresses, emails, or absolute local paths.

### 3.2 `PreToolUse` Live-Glass Script & Censorship Guard (`hooks/guard.js`)
- Blocks hardcoded secrets and uncensored writes to `.hipster.json`.
- When `Write` targets an `.html` file containing inline `<script>` tags, automatically runs `verifyHtmlInlineScripts(content)` and denies the write with the exact line number if the inline JavaScript fails `vm.Script` syntax compilation!

---

## 4. Verification & Acceptance Criteria

1. `npm test` runs `node --test test/*.test.js` with zero external dependencies and 100% pass rate.
2. `AGENTS.md` and `skills/hipster/SKILL.md` body after YAML frontmatter are identical (`<= 110` lines).
3. Zero local paths (`/Users/...`, `/home/...`) in any tracked file.
