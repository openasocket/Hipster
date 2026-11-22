# Hipster — Maestro Engineering Specification (`SPEC.md`)

## 1. Goal & Scope

Build **`Hipster`** (`openasocket/Hipster`), a 100% standalone, zero-dependency, 8-harness AI agent plugin framework starring **`Slick Sammy`** (**Samuel** $\leftrightarrow$ **Samantha**).

`Hipster` shares the 8-harness portability architecture of `NeckBeard` (`Claude Code`, `OpenAI Codex`, `GitHub Copilot CLI`, `Grok CLI`, `Antigravity CLI`, `Gemini CLI`, `Pi / Oh My Pi`, `OpenCode / Kilo Code`) while owning **UI/UX Visual Hierarchy & Accessibility (`a11y`), Developer Experience (`DX`) & CLI/Docs Ergonomics, and Live-Glass E2E Browser/Terminal Verification**.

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
│   ├── hipster/SKILL.md             # Core Taste & Friction Ladder & 3 Gates (Obvious, Polished, Live-Verified)
│   ├── hipster-ux/SKILL.md          # Branch 1: Visual hierarchy, 5 UI states, interactive drawers, WCAG a11y
│   ├── hipster-dx/SKILL.md          # Branch 2: 1-command CLI ergonomics, human error copy, README/docs truth
│   ├── hipster-verify/SKILL.md      # Branch 3: Live-glass E2E DOM/vm.Script compilation & CLI execution proof
│   └── hipster-gain/SKILL.md        # Local telemetry: UX friction removed, live-glass proofs, broken scripts caught
├── hooks/
│   ├── claude-hooks.json            # SessionStart, SubagentStart, UserPromptSubmit, PreToolUse
│   ├── lib.js                       # Level, persona (samuel|samantha), rules loader, telemetry helpers
│   ├── glass.js                     # .hipster.json reader/writer, inline HTML <script> vm.Script verifier, censorship
│   ├── guard.js                     # PreToolUse guard: blocks uncompilable inline <script> in HTML writes & uncensored .hipster.json
│   ├── prompt.js                    # UserPromptSubmit: /hipster, /sammy, verify, persona, share, crew
│   ├── session-start.js             # Injects Hipster rules + .hipster.json design invariants + Crew peer summary
│   └── subagent-start.js            # Injects compact UX/DX invariants into spawned child subagents
├── scripts/
│   └── install-all.js               # 1-command cross-platform installer/updater across all 8 agent harnesses
└── test/
    ├── hooks.test.js                # Unit tests for inline <script> syntax guard, .hipster.json censorship, Crew interop
    └── portable.test.js             # Parity tests for manifests, AGENTS.md === skills/hipster/SKILL.md, forbidden terms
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
