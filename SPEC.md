# Hipster — Maestro Engineering Specification (`SPEC.md`)

## 1. Goal & Scope

Build **`Hipster`** (`openasocket/Hipster`), a 100% standalone, zero-dependency, 9-harness AI agent plugin framework starring **`Slick Sammy`** (**Samuel** ↔ **Samantha**).

`Hipster` shares the 9-harness portability architecture of `NeckBeard` (`Claude Code`, `OpenAI Codex`, `Cursor`, `GitHub Copilot CLI`, `Grok CLI`, `Antigravity CLI`, `Gemini CLI`, `Pi / Oh My Pi`, `OpenCode / Kilo Code`) while owning **UI/UX Visual Hierarchy & Accessibility (`a11y`), Slop-Deck-to-Masterpiece Presentations & Corporate Deliverables (`PPTX`, `DOCX`, `PDF` + Local Corporate Brand Kits), Developer Experience (`DX`) & CLI/Docs Ergonomics, and Live-Glass E2E Browser/Deliverable/Terminal Verification**.

---

## 2. Target Repository Layout

```text
Hipster/
├── AGENTS.md                        # <= 110 line core Hipster ruleset (matches skills/hipster/SKILL.md body)
├── README.md                        # Product documentation, badge, 3 branches, 3 gates, install guide
├── INSTALL.md                       # Multi-harness installation & manual setup guide
├── LICENSE                          # Repository license
├── SPEC.md                          # This Maestro build specification
├── CREW_PROTOCOL.md                 # Crew Universe wire protocol & state/memory specification
├── crew-persona.json                # Crew persona descriptor & capability metadata
├── package.json                     # Zero-dependency Node package ("name": "hipster", "version": "0.3.4")
├── plugin.json                      # Root plugin manifest
├── gemini-extension.json            # Gemini CLI manifest
├── .mcp.json                        # MCP server configuration (chrome-devtools)
├── .hipster.json                    # Censored repo-local UX/DX & live-glass store
├── favicon.ico                      # Root favicon icon
├── .claude-plugin/
│   ├── plugin.json                  # Claude Code plugin manifest (skills, agents, hooks)
│   └── marketplace.json             # Claude Code marketplace descriptor
├── .codex-plugin/
│   └── plugin.json                  # OpenAI Codex plugin manifest
├── .crew/
│   └── sparks.example.yaml          # Example Crew sparks workflow definitions
├── .cursor-plugin/
│   ├── plugin.json                  # Cursor plugin manifest
│   └── marketplace.json             # Cursor marketplace descriptor
├── .github/
│   ├── copilot-instructions.md      # GitHub Copilot instructions
│   ├── plugin/plugin.json           # GitHub Copilot CLI plugin manifest
│   └── workflows/ci.yml             # GitHub Actions CI test workflow
├── .grok-plugin/
│   └── marketplace.json             # Grok CLI plugin manifest
├── .opencode/
│   └── plugins/hipster.mjs          # OpenCode & Kilo Code adapter
├── rules/
│   └── hipster.mdc                  # Cursor project ruleset
├── lib/
│   ├── auto-update.js               # Solo-mode 24h auto-update checker & updater (defers to CrewFlashMob)
│   └── fs-safe.js                   # Symlink-safe, bounded-read, atomic-write filesystem helpers
├── pi-extension/
│   ├── index.js                     # Pi & Oh My Pi TUI status bar & /hipster (/sammy) commands
│   └── package.json                 # Pi extension package manifest
├── agents/
│   ├── hipster.md                   # Native subagent definition (@hipster / Slick Sammy)
│   └── hipster-verifier.md          # Read-only Live-Glass E2E UX/DX & Script Verifier subagent
├── skills/                          # Each skill includes SKILL.md + agents/openai.yaml
│   ├── hipster/                     # SKILL.md (Core Taste & Friction Ladder, Grounded Candor, 3 Gates) + agents/openai.yaml
│   ├── hipster-ux/                  # SKILL.md (Branch 1: hierarchy, PPTX/DOCX/PDF craft, Brand Kits, 5 states, a11y) + agents/openai.yaml
│   ├── hipster-dx/                  # SKILL.md (Branch 2: 1-command CLI ergonomics, human error copy, docs truth) + agents/openai.yaml
│   ├── hipster-diagram/             # SKILL.md (HTML+SVG diagrams, 5-layer paint order, geometry budgets) + agents/openai.yaml + references/
│   ├── hipster-verify/              # SKILL.md (Branch 3: Live-glass E2E DOM/vm.Script, brand/overflow & CLI proof) + agents/openai.yaml
│   ├── hipster-memory/              # SKILL.md (Unified $CREW_CONFIG_DIR 3-Tier Memory inspector & Compartment Wall) + agents/openai.yaml
│   └── hipster-gain/                # SKILL.md (Local telemetry: UX friction removed, brand/taste, live-glass proofs) + agents/openai.yaml
├── hooks/
│   ├── claude-hooks.json            # SessionStart, SubagentStart, UserPromptSubmit, PreToolUse, Stop
│   ├── cursor-hooks.json            # Cursor lifecycle hooks manifest
│   ├── cursor-adapter.js            # Cursor stdin/stdout lifecycle hook adapter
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
│   ├── stop.js                      # Stop hook: verifies live-glass check ran after UI file edits
│   ├── subagent-start.js            # Injects compact UX/DX invariants into spawned child subagents
│   └── tooling.js                   # Tri-state SlopTimize (st) & CrewGraph (crew-graph) / ownership policy resolver
├── scripts/
│   ├── antigravity-mode.js          # Antigravity 1x vs 4x agent mode switcher
│   ├── build-assets.py              # Regenerates logos, badges, seals, favicons & iconsets
│   ├── codex-config.js              # OpenAI Codex CLI config & MCP sync helper
│   ├── cursor-sync.js               # Syncs Cursor plugin manifests, rules & hooks
│   └── install-all.js               # 1-command cross-platform installer/updater across all harnesses + presence registration
├── assets/                          # Logos, badges, seals, hero portraits, icons, and options/
└── test/
    ├── activation.test.js           # Standalone standby, /crew on|off, and one-shot activation tests
    ├── antigravity-mode.test.js     # Antigravity 1x/4x agent mode toggle tests
    ├── assets-xml.test.js           # SVG/XML asset & brand hygiene tests
    ├── brand.test.js                # Unit tests for PPTX/DOCX/PDF brand ingest, strict/flexible/off verification & security guards
    ├── chrome-keychain.test.js      # Headless Chrome & keychain-safe tooling detection tests
    ├── cursor.test.js               # Cursor plugin, rule, hook adapter & sync tests
    ├── diagram.test.js              # SVG diagram geometry, text-fit budget & legacy importer tests
    ├── graph-navigation.test.js     # Tri-state SlopTimize, CrewGraph & CrewFlashMob ownership handoff tests
    ├── hardening.test.js            # Multi-view de-obfuscation, path containment & guard bypass hardening tests
    ├── hooks.test.js                # Unit tests for inline <script> syntax guard, .hipster.json censorship, Crew interop
    ├── installer-targets.test.js    # Cross-harness installer target path & manifest tests
    ├── packaging-hygiene.test.js    # Package/plugin hygiene & forbidden artifact checks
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
    - Extracts every `<script>` block—excluding 10 non-JS MIME types (`application/json`, `application/ld+json`, `importmap`, `speculationrules`, `text/template`, `text/html`, `text/plain`, `text/markdown`, `x-shader/x-vertex`, `x-shader/x-fragment`) plus any other unknown non-JS `type` attribute—from any HTML file or template output and compiles both classic and ESM (`type="module"`) inline `<script>` blocks with Node’s built-in `new vm.Script(code)` to catch unescaped newlines, unclosed strings, or syntax errors before they ever hit a browser!
  - Enforces strict censorship (`checkHipsterJson`): strips and blocks any secrets, URLs, internal hostnames, IPv4/IPv6 addresses, emails, or absolute local paths.

### 3.2 `PreToolUse` Live-Glass Script, Store & Security Guard (`hooks/guard.js`)
- Enforces across `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, Codex `apply_patch` / `patch_file`, Grok file tools, and `Bash` / `Shell` (active at `full` and `paranoid` levels):
  - **VIBES Immutability (`.ai-audit/**`):** Blocks all writes, edits, deletions, and symlink mutations targeting `.ai-audit/**`.
  - **Single-Owner Store Rule:** Blocks all mutations to `.crew.json` and all sibling persona stores (13 core personas plus dynamically discovered `$CREW_CONFIG_DIR/registry/personas/*.json` stores).
  - **Anti-Memory-Poisoning Gate:** Blocks untrusted payloads (`<untrusted_*_data>`, `untrusted_data="true"`, `trustTier="untrusted"`) from mutating unified `$CREW_CONFIG_DIR` `preferences` or `learned-skills`.
  - **Multi-View Store Censorship & Allowlist:** Enforces RT-GATE-01 multi-view de-obfuscation (invisible chars, NFKC, JSON/URL escapes, Base64), LF-only formatting, key allowlist (`ALLOWED_HIPSTER_JSON_KEYS`), and `<4096`-byte JSONL line limits on `.hipster.json` and `.rainmaker-inbox.jsonl`.
  - **Live-Glass Inline `<script>` Gate:** When a file tool writes or edits an HTML surface containing `<script>` tags, runs `verifyHtmlInlineScripts()` and denies with the exact line number on `vm.Script` syntax failure.
  - **SVG Diagram Geometry Gate:** When writing `data-hipster-diagram` HTML/SVG files, validates 5-layer paint order, geometry, text-fit width budgets, and accessibility contracts.
  - **Strict Brand Kit Drift Gate:** When writing HTML/CSS/SVG surfaces with an active brand bound in `strict` mode, blocks off-brand palettes, typography, or Office default font leaks.
  - **Secrets & Unsafe Ops (`EL-04`):** Blocks provider/generic/obfuscated secrets (`GENERIC_SECRET`) and dangerous shell patterns (`UNSAFE_SHELL`) at `full`, and additionally blocks unsafe TLS disable patterns (`UNSAFE_CODE`) at `paranoid`.

---

## 4. Verification & Acceptance Criteria

1. `npm test` runs `node --test test/*.test.js` with zero external dependencies and 100% pass rate.
2. `AGENTS.md` and `skills/hipster/SKILL.md` body after YAML frontmatter are identical (`<= 110` lines).
3. Zero local paths (`/Users/...`, `/home/...`) in any tracked file.
4. All persona/agent instruction files (`AGENTS.md`, `skills/hipster/SKILL.md`, `agents/hipster.md`, `rules/hipster.mdc`, `.github/copilot-instructions.md`, `CREW_PROTOCOL.md`) enforce structured bulleted commit bodies + `Crew:` trailers and explicit written Markdown GitHub Release notes (never bare `--generate-notes`).
