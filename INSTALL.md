# Installing Hipster (Slick Sammy)

## Prerequisites

- **Node.js `>= 18`** (zero external npm runtime dependencies).

## One-Command Install

```bash
node scripts/install-all.js
# aliases: npm run sync | npm run install:all | hipster-sync
```

`scripts/install-all.js` copies files via [`lib/fs-safe.js`](lib/fs-safe.js) with fail-closed symlink checks (it never creates symlinks).

Preview detected harnesses and environment capabilities without writing files:

```bash
node scripts/install-all.js --dry-run
```

## CLI Flags (`scripts/install-all.js`)

| Flag | Purpose |
|---|---|
| `--dry-run` | Preview harness sync, tooling policy, and Crew registration without writing files |
| `--harness <id[,id...]>` | Target only specific harness ID(s); repeatable and comma-separated (alias: `--harnesses`) |
| `--antigravity-mode=<skills\|agents>` | Select Antigravity `1x` skills mode (default) or `4x` custom-agents mode (requires `=`; space-separated `--antigravity-mode skills` fails closed) |
| `--antigravity-skills` | Alias for `--antigravity-mode=skills` |
| `--antigravity-agents` | Alias for `--antigravity-mode=agents` |
| `--sloptimize` / `--sloptimize=<auto\|enabled\|disabled>` | Enable or configure SlopTimize (`st`) command prefixing (default: `auto`) |
| `--no-sloptimize` | Disable SlopTimize (`st`) command prefixing |
| `--graph-nav` / `--graph-nav=<auto\|enabled\|disabled>` | Enable or configure CrewGraph (`crew-graph`) graph navigation (default: `auto`) |
| `--no-graph-nav` | Disable CrewGraph (`crew-graph`) graph navigation |
| `--install-browser` | Provision headless Chrome via `@puppeteer/browsers` when Chrome/Chromium is missing |
| `--pull` / `--no-pull` | `--no-pull` is the default (skips `git pull`); `--pull` opts in to `safeAutoPull` (`git pull --ff-only origin main --tags` only when on a clean `main` branch with an `origin` remote, failing closed otherwise) |
| `--json` | Emit a machine-readable JSON sync report |
| `-h`, `--help` | Show CLI usage and exit |

## Skill Scoping

`scripts/install-all.js` bundles skills inside each harness's plugin directory (`skills/`), and Cursor (`scripts/cursor-sync.js`) additionally mirrors skills, agents, and rules into `~/.cursor/skills/`, `~/.cursor/agents/`, and `~/.cursor/rules/`.

## Supported Harnesses & Crew Registry

| Harness / Target | ID | Synced Location / Mechanism |
|---|---|---|
| Claude Code | `claude` | `$CLAUDE_CONFIG_DIR` (default `~/.claude`): `plugins/marketplaces/hipster`, `plugins/cache/hipster/hipster/<version>`, `plugins/known_marketplaces.json`, `plugins/installed_plugins.json`, `settings.json` (bundles `.mcp.json` inside plugin dir) |
| OpenAI Codex | `codex` | `$CODEX_HOME` (default `~/.codex`): `plugins/cache/hipster/hipster/<version>`, `config.toml` (`[mcp_servers.chrome-devtools]` with keychain flags, `[marketplaces.hipster]`, `[plugins."hipster@hipster"]`, plus `scripts/codex-config.js` legacy `features.multi_agent` migration) |
| GitHub Copilot CLI | `copilot` | Detected only when `copilot` binary is on `PATH`; runs `copilot plugin marketplace add openasocket/Hipster` and `copilot plugin update hipster@hipster` (falling back to `install`). (`COPILOT_HOME` is read at runtime by `hooks/ensemble.js` for peer discovery, not by the installer.) |
| Grok CLI | `grok` | `~/.grok/installed-plugins/`, `registry.json`, `config.toml` |
| Antigravity CLI | `antigravity` | `~/.gemini/config/plugins/hipster`, `~/.gemini/GEMINI.md` (fenced `1x` rule in default `skills` mode; `agents/` moved to `agents.disabled/` and `"agents"` stripped from installed manifests; reversible via `--antigravity-mode=agents` or `CREW_ANTIGRAVITY_MODE=agents`), `~/.gemini/config/mcp_config.json` |
| Gemini CLI | `gemini` | `~/.gemini/extensions/hipster`, `~/.gemini/settings.json` |
| Pi / Oh My Pi | `pi` | Detects `pi`/`omp` binary (or `~/.pi/agent/extensions` dir) and runs `pi install <repo-root>` / `omp install <repo-root>` when binary is present |
| OpenCode / Kilo | `opencode` | Copies `.opencode/plugins/hipster.mjs` to `~/.config/opencode/plugins/hipster.mjs` and upgrades existing `chrome-devtools` args in `~/.config/opencode/opencode.json` |
| Cursor | `cursor` | `$CURSOR_CONFIG_DIR` (default `~/.cursor`): `plugins/hipster`, `skills/`, `agents/`, `rules/`, `hooks.json` (merged idempotently via `scripts/cursor-sync.js`) |
| Crew Registry | — | `$CREW_CONFIG_DIR/registry/personas/hipster.json` and `$CREW_CONFIG_DIR/registry/presence.jsonl` |

> Note: `$CREW_CONFIG_DIR/registry/personas/hipster.json` strips `installerTargets` and `tooling` on write so strict JSON deserializers (`#[serde(deny_unknown_fields)]` on Rust `PersonaDescriptor`) accept the drop-in descriptor cleanly, while repo-level Crew discovery reads [`crew-persona.json`](crew-persona.json)'s `"tooling"` block (`engine`, `toolInstaller`, `datasets`, `foundryBuiltins`) directly. Post-sync provisioning also writes `$XDG_CONFIG_HOME/hipster/config.json` (default `~/.config/hipster/config.json`) and `$XDG_CONFIG_HOME/hipster/environment.json`.

## Optional Local Verification Toolchain (`scripts/install-tools.js`)

Hipster NEVER auto-installs system binaries from hooks or `engine/`. Use the opt-in cross-platform installer (`macOS` / `Linux` / `Windows`) to inspect or provision local verification tools:

```bash
node scripts/install-tools.js --check                                              # alias: npm run tools:check
node scripts/install-tools.js --dry-run --category graph,browser-a11y,visual-svg,cli-proof,docs-visual
node scripts/install-tools.js --category graph,browser-a11y,visual-svg,cli-proof,docs-visual
```

- **Flags:** `--check` / `--list`, `--dry-run`, `--category <graph|browser-a11y|visual-svg|cli-proof|docs-visual|all>`, `--tools <id[,id...]>`, `--platform <darwin|linux|win32>`, `--arch <arm64|x64>`, `--from-source`, `--no-sudo`, `--fail-fast`, `--json`.
- **Supported tools (10):** `crew-graph` (`graph`, SHA-256 verified release from `https://github.com/openasocket/crew-graph` with Cargo fallback; defers to `crew-flashmob` when `$CREW_CONFIG_DIR/graph-owner.json` sets `owner: "crew-flashmob"`), `playwright`, `axe-core`, `lighthouse` (`browser-a11y`), `svgo`, `odiff` (`visual-svg`), `vhs`, `asciinema` (`cli-proof`), `poppler` (`pdftoppm`), `libreoffice` (`soffice`) (`docs-visual`).
- **Security invariants:** executes structured package-manager argument arrays with `shell: false`, strips loader/injection env vars (`NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_*`, `BASH_ENV`, etc.), and contains zero `curl | sh` or `wget | sh` remote installers.

## On-Demand Verification Engines, Datasets, Figma Connector & `crew-persona.json` `tooling`

Every `engine/*.js` CLI stays off the standby prompt path and emits bounded `--json` output (`<= 8192` UTF-8 bytes by default):

| Component | Purpose |
|---|---|
| [`engine/live-glass.js`](engine/live-glass.js) | Matrix live-glass Playwright/CDP runner (`5` states × `desktop`/`mobile` × `light`/`dark`), enforcing `CREW_PORT_BASE` isolation, `--use-mock-keychain`, and `--password-store=basic` |
| [`engine/slop-density-audit.js`](engine/slop-density-audit.js) | Deterministic AI-slop, visual-density (Hick's/Miller's law), and truncation escape-hatch gate (`--html <file> --json`) |
| [`engine/doc-visual-audit.js`](engine/doc-visual-audit.js) | Rendered `.pptx`/`.potx`/`.docx`/`.dotx`/`.pdf` audit via isolated `soffice` + `pdftoppm` (`> 98.5%` near-blank & `<= 4px` edge-clipping gates, graceful `--no-render` fallback) |
| [`engine/datasets.js`](engine/datasets.js) | Offline `wcag-apca-aria` dataset query CLI (`--query`, `--collection`, `--enclave`); reads synced `$CREW_CONFIG_DIR/datasets/wcag-apca-aria/` (populated via `crew datasets sync --dataset wcag-apca-aria`) with zero-network builtin fallback |
| [`engine/contrast-svg-cli.js`](engine/contrast-svg-cli.js) | WCAG 2.2 + APCA W3 `Lc` evaluator (via Crew Foundry `apca_wcag_contrast` + pure-JS fallback), strict SVG XML/XSS/XXE linter + opt-in `svgo`, and `vhs`/`asciinema`/`spawnSync` CLI proof recorder |
| [`engine/figma-parity.js`](engine/figma-parity.js) & [`mcp/figma-readonly.template.json`](mcp/figma-readonly.template.json) | Zero-secret read-only Figma MCP connector template (`${FIGMA_ACCESS_TOKEN}`, allowlisted `get_file`/`get_file_nodes`/`get_styles`/`get_variables`, `enclaveAllowed: false`, `<= 16384`B untrusted payload fence) and CSS/Brand Kit token parity diff |
| [`crew-persona.json`](crew-persona.json) `"tooling"` | Declares repo-relative Crew auto-discovery metadata: `engine` (`engine/live-glass.js`), `toolInstaller` (`scripts/install-tools.js`), `datasets` (`["wcag-apca-aria"]`), and `foundryBuiltins` (`["apca_wcag_contrast"]`) |

## Environment Variables

| Variable | Purpose |
|---|---|
| `CLAUDE_CONFIG_DIR` | Override Claude Code config root (default `~/.claude`) |
| `CODEX_HOME` | Override OpenAI Codex config root (default `~/.codex`) |
| `CURSOR_CONFIG_DIR` | Override Cursor config root (default `~/.cursor`) |
| `CREW_CONFIG_DIR` | Override shared Crew Universe registry, memory, datasets, and session-state root |
| `CREW_ANTIGRAVITY_MODE` | Override Antigravity install mode (`skills` default `1x`, or `agents` `4x`) |
| `CREW_SLOPTIMIZE_MODE` | Override SlopTimize (`st`) tooling mode (`auto` \| `enabled` \| `disabled`) |
| `CREW_GRAPH_NAVIGATION_MODE` | Override CrewGraph (`crew-graph`) graph-navigation mode (`auto` \| `enabled` \| `disabled`) |
| `CREW_ENCLAVE` | Set to `1` to enforce offline/enclave mode (blocks external `crew` tool invocations and `enclaveAllowed: false` MCP templates such as Figma) |
| `FIGMA_ACCESS_TOKEN` | Personal access token read via environment substitution (`${FIGMA_ACCESS_TOKEN}`) for [`mcp/figma-readonly.template.json`](mcp/figma-readonly.template.json) (never committed to git) |
| `ST_DISABLED` | Set to `1` to opt out of SlopTimize (`st`) command prefixing |
| `XDG_CONFIG_HOME` | Override base directory for `hipster/config.json`, `environment.json`, `brands/`, and `taste-profile.json` (default `~/.config`) |
