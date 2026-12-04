# Installing Hipster (Slick Sammy)

## Prerequisites

- **Node.js `>= 18`** (zero external npm runtime dependencies).

## One-Command Install

```bash
node scripts/install-all.js
```

Preview detected harnesses and environment capabilities without writing files:

```bash
node scripts/install-all.js --dry-run
```

## CLI Flags (`scripts/install-all.js`)

| Flag | Purpose |
|---|---|
| `--dry-run` | Preview harness sync, tooling policy, and Crew registration without writing files |
| `--harness <id[,id...]>` | Target only specific harness ID(s); repeatable and comma-separated (alias: `--harnesses`) |
| `--antigravity-mode=<skills\|agents>` | Select Antigravity `1x` skills mode (default) or `4x` custom-agents mode |
| `--antigravity-skills` | Alias for `--antigravity-mode=skills` |
| `--antigravity-agents` | Alias for `--antigravity-mode=agents` |
| `--sloptimize` / `--sloptimize=<auto\|enabled\|disabled>` | Enable or configure SlopTimize (`st`) command prefixing (default: `auto`) |
| `--no-sloptimize` | Disable SlopTimize (`st`) command prefixing |
| `--graph-nav` / `--graph-nav=<auto\|enabled\|disabled>` | Enable or configure RustyGraphify graph navigation (default: `auto`) |
| `--no-graph-nav` | Disable RustyGraphify graph navigation |
| `--install-browser` | Provision headless Chrome via `@puppeteer/browsers` when Chrome/Chromium is missing |
| `--pull` / `--no-pull` | `--no-pull` is the default (skips `git pull`); `--pull` opts in to `safeAutoPull` (`git pull --ff-only origin main --tags` only when on a clean `main` branch with an `origin` remote, failing closed otherwise) |
| `--json` | Emit a machine-readable JSON sync report |
| `-h`, `--help` | Show CLI usage and exit |

## Skill Scoping

`scripts/install-all.js` bundles skills inside each harness's plugin directory (`skills/`), and Cursor (`scripts/cursor-sync.js`) additionally mirrors skills, agents, and rules into `~/.cursor/skills/`, `~/.cursor/agents/`, and `~/.cursor/rules/`.

## Supported Harnesses & Crew Registry

| Harness / Target | ID | Synced Location / Mechanism |
|---|---|---|
| Claude Code | `claude` | `$CLAUDE_CONFIG_DIR` (or `~/.claude/plugins/`), `settings.json`, `installed_plugins.json`, `.mcp.json` |
| OpenAI Codex | `codex` | `$CODEX_HOME` (or `~/.codex/plugins/cache/hipster/hipster/<version>`), `config.toml` |
| GitHub Copilot CLI | `copilot` | `copilot plugin marketplace add openasocket/Hipster` & `copilot plugin install hipster@hipster` |
| Grok CLI | `grok` | `~/.grok/installed-plugins/`, `registry.json`, `config.toml` |
| Antigravity CLI | `antigravity` | `~/.gemini/config/plugins/hipster`, `~/.gemini/GEMINI.md`, `~/.gemini/config/mcp_config.json` |
| Gemini CLI | `gemini` | `~/.gemini/extensions/hipster`, `~/.gemini/settings.json` |
| Pi / Oh My Pi | `pi` | `pi install` (`pi-extension/index.js` via `~/.pi/agent/extensions`) |
| OpenCode / Kilo | `opencode` | `~/.config/opencode/plugins/hipster.mjs` |
| Cursor | `cursor` | `$CURSOR_CONFIG_DIR` (or `~/.cursor/`): `plugins/hipster`, `skills/`, `agents/`, `rules/`, `hooks.json` |
| Crew Registry | — | `$CREW_CONFIG_DIR/registry/personas/hipster.json` and `$CREW_CONFIG_DIR/registry/presence.jsonl` |

> Note: `$CREW_CONFIG_DIR/registry/personas/hipster.json` strips `installerTargets` on write so strict JSON deserializers (`#[serde(deny_unknown_fields)]`) accept the drop-in descriptor.
