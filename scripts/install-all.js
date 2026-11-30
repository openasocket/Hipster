#!/usr/bin/env node
'use strict';

const { migrateCodexConfig } = require('./codex-config');
// Cross-platform (Windows, macOS, Linux) auto-discovery installer, harness updater,
// and Live-Glass Validation Toolchain provisioner for Hipster (Slick Sammy).
//
// 1. Syncs Hipster skills, subagents, hooks, and .mcp.json across all 8 compatible AI coding
//    agent harnesses (Claude Code, OpenAI Codex, GitHub Copilot CLI, Grok CLI, Antigravity CLI,
//    Gemini CLI, Pi / Oh My Pi, OpenCode / Kilo Code).
// 2. Discovers and provisions the user's Browser, Mobile, and Desktop live-glass validation
//    tooling (Headless Chrome/Chromium CDP, chrome-devtools-mcp across MCP-capable harnesses,
//    iOS Simulator xcrun simctl, Android adb, Electron loopback CDP, and native OS accessibility),
//    saving the capability manifest to ~/.config/hipster/environment.json.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { syncCursorHarness, mergeCursorHooksJson } = require('./cursor-sync');
const { detectGlassTooling, writeEnvironmentManifest } = require('../hooks/glass');
const { getCrewConfigDir, validatePersonaDescriptor } = require('../hooks/ensemble');
const { atomicWriteJson } = require('../hooks/lib');
const {
  normalizeToolingMode,
  resolveInstallerToolingOptions,
  writePersistedToolingConfig,
  hipsterConfigPath,
} = require('../hooks/tooling');
const {
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
} = require('./antigravity-mode');

const ROOT = path.resolve(__dirname, '..');
const REPO_SLUG = 'openasocket/Hipster';
const REPO_URL = 'https://github.com/openasocket/Hipster';
const REPO_GIT_URL = 'https://github.com/openasocket/Hipster.git';
const MAX_PRESENCE_LINE_BYTES = 4096;

const SYNC_ITEMS = [
  'AGENTS.md',
  'README.md',
  'SPEC.md',
  'CREW_PROTOCOL.md',
  'crew-persona.json',
  'package.json',
  'plugin.json',
  'gemini-extension.json',
  '.mcp.json',
  '.crew',
  '.claude-plugin',
  '.cursor-plugin',
  'rules',
  '.codex-plugin',
  '.github',
  '.grok-plugin',
  '.opencode',
  'pi-extension',
  'agents',
  'skills',
  'hooks',
  'assets',
  'favicon.ico',
];

function readCurrentVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.2.1';
  } catch {
    return '0.2.1';
  }
}

function getHomeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

function findBinaryOnPath(binaryName, env = process.env) {
  const isWin = process.platform === 'win32';
  const home = getHomeDir(env);
  const pathSep = isWin ? ';' : ':';
  const rawDirs = (env.PATH || '').split(pathSep).filter(Boolean);
  const extraDirs = isWin
    ? [
        path.join(home, '.grok', 'bin'),
        path.join(home, 'AppData', 'Roaming', 'npm'),
        path.join(home, 'AppData', 'Local', 'Programs'),
      ]
    : [
        path.join(home, '.grok', 'bin'),
        path.join(home, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
      ];
  const searchDirs = [...new Set([...rawDirs, ...extraDirs])];
  const exts = isWin
    ? (env.PATHEXT ? env.PATHEXT.split(';').filter(Boolean) : ['.exe', '.cmd', '.bat', '.ps1'])
    : [''];

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binaryName}${ext}` : binaryName);
      try {
        const st = fs.statSync(candidate);
        if (st.isFile()) return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function runCliSafe(binPath, args, env = process.env, timeoutMs = 25000) {
  if (!binPath || !Array.isArray(args)) return { ok: false, status: -1, stdout: '', stderr: 'invalid command' };
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath);
  const res = spawnSync(binPath, args, {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: isWinCmd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: res.status === 0,
    status: res.status ?? -1,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
  };
}

function copyTreeFiltered(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const item of SYNC_ITEMS) {
    const srcPath = path.join(srcDir, item);
    if (!fs.existsSync(srcPath)) continue;
    const destPath = path.join(destDir, item);
    fs.cpSync(srcPath, destPath, { recursive: true, force: true });
  }
}

function getLatestCommitSha() {
  const gitBin = findBinaryOnPath('git');
  if (!gitBin) return '';
  const res = runCliSafe(gitBin, ['rev-parse', 'HEAD'], process.env, 5000);
  return res.ok ? res.stdout.slice(0, 40) : '';
}

function ensureJsonMcpServer(jsonFilePath, serverName, serverSpec) {
  let data = {};
  try {
    if (fs.existsSync(jsonFilePath)) {
      const raw = fs.readFileSync(jsonFilePath, 'utf8').trim();
      if (raw) data = JSON.parse(raw);
    }
  } catch {
    data = {};
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
  data.mcpServers = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {};
  if (!data.mcpServers[serverName]) {
    data.mcpServers[serverName] = serverSpec;
    fs.mkdirSync(path.dirname(jsonFilePath), { recursive: true });
    fs.writeFileSync(jsonFilePath, JSON.stringify(data, null, 2) + '\n');
    return true;
  }
  return false;
}

function mergeGrokEnabledPluginsToml(tomlContent, pluginId) {
  const text = String(tomlContent || '');
  if (!/^\[plugins\]\s*$/m.test(text)) {
    return text.trimEnd() + `\n\n[plugins]\nenabled = ["${pluginId}"]\n`;
  }

  const lines = text.split('\n');
  const collected = new Set();
  const isOrphanArrayLine = (trimmed) =>
    /^["'][^"']+["'],?$/.test(trimmed) || trimmed === ']';

  // First pass: collect plugin IDs from any single-line, multi-line, or orphaned enabled = [...] lines inside [plugins]
  let scanInPlugins = false;
  let inEnabledArray = false;
  let sawEnabledInPlugins = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inEnabledArray && /^\[.+\]$/.test(trimmed)) {
      scanInPlugins = trimmed === '[plugins]';
      sawEnabledInPlugins = false;
      continue;
    }
    if (scanInPlugins && !inEnabledArray && /^enabled\s*=\s*\[/.test(trimmed)) {
      inEnabledArray = true;
      sawEnabledInPlugins = true;
    }
    if (inEnabledArray || (scanInPlugins && sawEnabledInPlugins && isOrphanArrayLine(trimmed))) {
      const matches = trimmed.match(/"([^"]+)"|'([^']+)'/g) || [];
      for (const m of matches) {
        const clean = m.slice(1, -1).trim();
        if (clean && /^[a-z0-9-]+$/.test(clean)) collected.add(clean);
      }
      if (inEnabledArray && trimmed.includes(']')) {
        inEnabledArray = false;
      }
    }
  }
  collected.add(pluginId);
  const formattedArray = `enabled = [${[...collected].map((p) => `"${p}"`).join(', ')}]`;

  // Second pass: collapse all enabled = [...] blocks (and any orphaned array lines) inside [plugins] into a single normalized line
  const out = [];
  let inPlugins = false;
  let skippingEnabled = false;
  let sawEnabledOut = false;
  let insertedEnabledLine = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (skippingEnabled) {
      if (trimmed.includes(']')) {
        skippingEnabled = false;
      }
      continue;
    }
    if (/^\[.+\]$/.test(trimmed)) {
      if (inPlugins && !insertedEnabledLine) {
        out.push(formattedArray);
        insertedEnabledLine = true;
      }
      inPlugins = trimmed === '[plugins]';
      sawEnabledOut = false;
      out.push(line);
      continue;
    }
    if (inPlugins && /^enabled\s*=\s*\[/.test(trimmed)) {
      sawEnabledOut = true;
      if (!insertedEnabledLine) {
        out.push(formattedArray);
        insertedEnabledLine = true;
      }
      if (!trimmed.includes(']')) {
        skippingEnabled = true;
      }
      continue;
    }
    if (inPlugins && sawEnabledOut && isOrphanArrayLine(trimmed)) {
      continue;
    }
    out.push(line);
  }
  if (inPlugins && !insertedEnabledLine) {
    out.push(formattedArray);
  }
  return out.join('\n');
}

function syncClaudeCode(binPath, home, version, commitSha, opts) {
  const claudeRoot = opts.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const pluginsRoot = path.join(claudeRoot, 'plugins');
  const hasDir = fs.existsSync(claudeRoot);
  if (!binPath && !hasDir) return { harness: 'Claude Code', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { harness: 'Claude Code', detected: true, binary: binPath || claudeRoot, action: `would update to v${version} + wire .mcp.json (chrome-devtools)` };
  }

  const actions = [];
  if (binPath) {
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
    runCliSafe(binPath, ['plugin', 'marketplace', 'update', 'hipster'], opts.env);
    const up = runCliSafe(binPath, ['plugin', 'update', 'hipster@hipster'], opts.env);
    if (!up.ok) {
      runCliSafe(binPath, ['plugin', 'install', 'hipster@hipster'], opts.env);
    }
    actions.push('CLI updated');
  }

  if (fs.existsSync(pluginsRoot)) {
    const nowIso = new Date().toISOString();
    const mpDir = path.join(pluginsRoot, 'marketplaces', 'hipster');
    copyTreeFiltered(ROOT, mpDir);

    const cacheParent = path.join(pluginsRoot, 'cache', 'hipster', 'hipster');
    const targetCacheDir = path.join(cacheParent, version);
    copyTreeFiltered(ROOT, targetCacheDir);
    if (fs.existsSync(cacheParent)) {
      for (const sub of fs.readdirSync(cacheParent)) {
        const subPath = path.join(cacheParent, sub);
        if (sub !== version && fs.statSync(subPath).isDirectory()) {
          copyTreeFiltered(ROOT, subPath);
        }
      }
    }

    const knownMpFile = path.join(pluginsRoot, 'known_marketplaces.json');
    try {
      const known = fs.existsSync(knownMpFile) ? JSON.parse(fs.readFileSync(knownMpFile, 'utf8')) : {};
      known.hipster = {
        source: { source: 'github', repo: REPO_SLUG },
        installLocation: mpDir,
        lastUpdated: nowIso,
      };
      fs.writeFileSync(knownMpFile, JSON.stringify(known, null, 2) + '\n', 'utf8');
    } catch {}

    const installedFile = path.join(pluginsRoot, 'installed_plugins.json');
    if (fs.existsSync(installedFile)) {
      try {
        const data = JSON.parse(fs.readFileSync(installedFile, 'utf8'));
        data.plugins = data.plugins || {};
        const prevEntry = Array.isArray(data.plugins['hipster@hipster']) && data.plugins['hipster@hipster'][0];
        data.plugins['hipster@hipster'] = [
          {
            scope: (prevEntry && prevEntry.scope) || 'user',
            installPath: targetCacheDir,
            version,
            installedAt: (prevEntry && prevEntry.installedAt) || nowIso,
            lastUpdated: nowIso,
            ...(commitSha ? { gitCommitSha: commitSha } : {}),
          },
        ];
        fs.writeFileSync(installedFile, JSON.stringify(data, null, 2) + '\n');
      } catch {}
    }

    const settingsFile = path.join(claudeRoot, 'settings.json');
    if (fs.existsSync(settingsFile)) {
      try {
        const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        s.enabledPlugins = s.enabledPlugins || {};
        s.enabledPlugins['hipster@hipster'] = true;
        s.extraKnownMarketplaces = s.extraKnownMarketplaces || {};
        s.extraKnownMarketplaces.hipster = {
          source: { source: 'github', repo: REPO_SLUG },
        };
        fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2) + '\n');
      } catch {}
    }
    actions.push(`cache + .mcp.json synced -> v${version}`);
  }

  return { harness: 'Claude Code', detected: true, binary: binPath || claudeRoot, action: actions.join(' · ') };
}

function syncCodex(binPath, home, version, opts) {
  migrateCodexConfig({ home, env: opts.env, binary: binPath, dryRun: opts.dryRun });
  const codexRoot = opts.env.CODEX_HOME || path.join(home, '.codex');
  const hasDir = fs.existsSync(codexRoot);
  if (!binPath && !hasDir) return { harness: 'OpenAI Codex', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { harness: 'OpenAI Codex', detected: true, binary: binPath || codexRoot, action: `would update to v${version} + wire chrome-devtools MCP` };
  }

  const actions = [];
  if (binPath) {
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
    runCliSafe(binPath, ['plugin', 'add', 'hipster@hipster'], opts.env);
  }

  const cacheParent = path.join(codexRoot, 'plugins', 'cache', 'hipster', 'hipster');
  if (fs.existsSync(codexRoot)) {
    const targetCacheDir = path.join(cacheParent, version);
    copyTreeFiltered(ROOT, targetCacheDir);
    if (fs.existsSync(cacheParent)) {
      for (const sub of fs.readdirSync(cacheParent)) {
        const subPath = path.join(cacheParent, sub);
        if (sub !== version && fs.statSync(subPath).isDirectory()) {
          copyTreeFiltered(ROOT, subPath);
        }
      }
    }
    actions.push(`cache synced -> v${version}`);

    const configToml = path.join(codexRoot, 'config.toml');
    if (fs.existsSync(configToml)) {
      try {
        let toml = fs.readFileSync(configToml, 'utf8');
        let changed = false;
        if (opts.hasNpx && !toml.includes('[mcp_servers.chrome-devtools]')) {
          toml = toml.trimEnd() + '\n\n[mcp_servers.chrome-devtools]\ncommand = "npx"\nargs = ["-y", "chrome-devtools-mcp@latest"]\n';
          actions.push('wired chrome-devtools MCP');
          changed = true;
        }
        if (!toml.includes('[marketplaces.hipster]')) {
          toml = toml.trimEnd() + `\n\n[marketplaces.hipster]\nsource_type = "git"\nsource = "${REPO_GIT_URL}"\n`;
          changed = true;
        }
        if (!toml.includes('[plugins."hipster@hipster"]')) {
          toml = toml.trimEnd() + '\n\n[plugins."hipster@hipster"]\nenabled = true\n';
          changed = true;
        } else if (/(\[plugins\."hipster@hipster"\]\s*\n\s*enabled\s*=\s*)false/i.test(toml)) {
          toml = toml.replace(/(\[plugins\."hipster@hipster"\]\s*\n\s*enabled\s*=\s*)false/gi, '$1true');
          changed = true;
        }
        if (changed) {
          fs.writeFileSync(configToml, toml.trimEnd() + '\n', 'utf8');
          actions.push('registered in config.toml');
        }
      } catch {}
    }
  }

  return { harness: 'OpenAI Codex', detected: true, binary: binPath || codexRoot, action: actions.join(' · ') || `updated to v${version}` };
}

function syncGrok(binPath, home, version, commitSha, opts) {
  const grokRoot = path.join(home, '.grok');
  const hasDir = fs.existsSync(grokRoot);
  if (!binPath && !hasDir) return { harness: 'Grok CLI', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { harness: 'Grok CLI', detected: true, binary: binPath || grokRoot, action: `would update to v${version} + Headless CDP glass.js` };
  }

  const actions = [];
  if (binPath) {
    runCliSafe(binPath, ['plugin', 'install', REPO_SLUG, '--trust'], opts.env);
  }

  const nowIso = new Date().toISOString();
  const installedDir = path.join(grokRoot, 'installed-plugins');
  if (fs.existsSync(installedDir)) {
    const entries = fs.readdirSync(installedDir).filter((e) => e.startsWith('hipster'));
    const targetFolder = entries[0] || 'hipster-local';
    const targetPath = path.join(installedDir, targetFolder);
    copyTreeFiltered(ROOT, targetPath);

    const regFile = path.join(installedDir, 'registry.json');
    try {
      const reg = fs.existsSync(regFile) ? JSON.parse(fs.readFileSync(regFile, 'utf8')) : { version: 1, repos: {} };
      reg.repos = reg.repos || {};
      const existing = reg.repos[targetFolder];
      reg.repos[targetFolder] = {
        kind: {
          type: 'Git',
          url: REPO_URL,
          commit: commitSha || (existing && existing.kind && existing.kind.commit) || 'HEAD',
        },
        installed_at: (existing && existing.installed_at) || nowIso,
        updated_at: nowIso,
        path: targetPath,
        plugins: { hipster: {} },
      };
      fs.writeFileSync(regFile, JSON.stringify(reg, null, 2) + '\n', 'utf8');
    } catch {}
    actions.push(`synced ${targetFolder} -> v${version}`);
  }

  const cfgFile = path.join(grokRoot, 'config.toml');
  if (fs.existsSync(cfgFile)) {
    try {
      const raw = fs.readFileSync(cfgFile, 'utf8');
      const normalized = mergeGrokEnabledPluginsToml(raw, 'hipster');
      if (normalized !== raw) {
        fs.writeFileSync(cfgFile, normalized, 'utf8');
        actions.push('merged into config.toml');
      }
    } catch {}
  }

  return { harness: 'Grok CLI', detected: true, binary: binPath || grokRoot, action: actions.join(' · ') || `updated to v${version}` };
}

function assertNoAntigravitySymlink(targetPath, label) {
  try {
    if (fs.lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`Refused symlink ${label}: ${targetPath}`);
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

function syncAntigravity(binPath, home, version, opts) {
  const agyPluginsRoot = path.join(home, '.gemini', 'config', 'plugins');
  const agyPluginDir = path.join(agyPluginsRoot, 'hipster');
  const hasDir = fs.existsSync(agyPluginsRoot);
  const antigravityMode = resolveAntigravityMode({ antigravityMode: opts && opts.antigravityMode }, opts && opts.env);
  if (!binPath && !hasDir) return { harness: 'Antigravity CLI', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return {
      harness: 'Antigravity CLI',
      detected: true,
      binary: binPath || agyPluginDir,
      action: `would update to v${version} (mode=${antigravityMode}) + verify chrome-devtools-plugin`,
    };
  }

  const actions = [];
  if (binPath) {
    runCliSafe(binPath, ['plugin', 'install', REPO_URL], opts.env);
  }
  assertNoAntigravitySymlink(agyPluginDir, 'pluginDir');
  assertNoAntigravitySymlink(path.join(agyPluginDir, 'agents'), 'agents');
  assertNoAntigravitySymlink(path.join(agyPluginDir, 'agents.disabled'), 'agents.disabled');

  let pluginSynced = false;
  if (hasDir || fs.existsSync(agyPluginDir)) {
    copyTreeFiltered(ROOT, agyPluginDir);
    actions.push(`synced ~/.gemini/config/plugins/hipster -> v${version}`);
    pluginSynced = true;
  }
  if (pluginSynced || fs.existsSync(agyPluginDir)) {
    const modeRes = applyAntigravityPluginMode(agyPluginDir, antigravityMode);
    const ruleRes = syncAntigravityGlobalRule(home, antigravityMode);
    actions.push(`mode=${antigravityMode}`);
    if (modeRes.changed) {
      actions.push(antigravityMode === 'skills' ? 'agents -> agents.disabled' : 'agents.disabled -> agents');
    }
    if (ruleRes.changed) {
      actions.push(antigravityMode === 'skills' ? 'updated GEMINI.md 1x rule' : 'removed GEMINI.md 1x rule');
    }
  }
  if (opts.hasNpx && fs.existsSync(path.join(home, '.gemini', 'config'))) {
    const mcpCfgPath = path.join(home, '.gemini', 'config', 'mcp_config.json');
    if (ensureJsonMcpServer(mcpCfgPath, 'chrome-devtools', { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] })) {
      actions.push('registered chrome-devtools in mcp_config.json');
    }
  }
  return { harness: 'Antigravity CLI', detected: true, binary: binPath || agyPluginDir, action: actions.join(' · ') };
}

function syncGeminiCli(binPath, home, version, opts) {
  const geminiExtRoot = path.join(home, '.gemini', 'extensions');
  const hasDir = fs.existsSync(geminiExtRoot);
  if (!binPath && !hasDir) return { harness: 'Gemini CLI', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { harness: 'Gemini CLI', detected: true, binary: binPath || geminiExtRoot, action: `would update to v${version} + wire chrome-devtools MCP` };
  }

  const actions = [];
  const extDir = path.join(geminiExtRoot, 'hipster');
  if (fs.existsSync(path.join(home, '.gemini'))) {
    copyTreeFiltered(ROOT, extDir);
    actions.push(`synced ~/.gemini/extensions/hipster -> v${version}`);
    if (opts.hasNpx) {
      const settingsPath = path.join(home, '.gemini', 'settings.json');
      if (ensureJsonMcpServer(settingsPath, 'chrome-devtools', { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] })) {
        actions.push('registered chrome-devtools in settings.json');
      }
    }
  }
  return { harness: 'Gemini CLI', detected: true, binary: binPath || extDir, action: actions.join(' · ') };
}

function syncCopilotCli(binPath, version, opts) {
  if (!binPath) return { harness: 'GitHub Copilot CLI', detected: false, action: 'skipped (not installed)' };
  if (opts.dryRun) {
    return { harness: 'GitHub Copilot CLI', detected: true, binary: binPath, action: `would update to v${version}` };
  }
  runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
  const up = runCliSafe(binPath, ['plugin', 'update', 'hipster@hipster'], opts.env);
  if (!up.ok) runCliSafe(binPath, ['plugin', 'install', 'hipster@hipster'], opts.env);
  return { harness: 'GitHub Copilot CLI', detected: true, binary: binPath, action: `CLI updated -> v${version}` };
}

function syncPiAndOpenCode(bins, home, version, opts) {
  const results = [];
  const piBin = bins.pi || bins.omp;
  const piDir = path.join(home, '.pi', 'agent', 'extensions');
  if (piBin || fs.existsSync(piDir)) {
    if (opts.dryRun) {
      results.push({ harness: 'Pi / Oh My Pi', detected: true, binary: piBin || piDir, action: `would sync pi-extension -> v${version}` });
    } else {
      if (piBin) runCliSafe(piBin, ['install', ROOT], opts.env);
      results.push({ harness: 'Pi / Oh My Pi', detected: true, binary: piBin || piDir, action: `synced pi-extension -> v${version}` });
    }
  } else {
    results.push({ harness: 'Pi / Oh My Pi', detected: false, action: 'skipped (not installed)' });
  }

  const ocBin = bins.opencode || bins.kilo;
  const ocDir = path.join(home, '.config', 'opencode', 'plugins');
  if (ocBin || fs.existsSync(path.join(home, '.config', 'opencode'))) {
    if (opts.dryRun) {
      results.push({ harness: 'OpenCode / Kilo', detected: true, binary: ocBin || ocDir, action: `would sync hipster.mjs -> v${version}` });
    } else {
      fs.mkdirSync(ocDir, { recursive: true });
      fs.copyFileSync(path.join(ROOT, '.opencode', 'plugins', 'hipster.mjs'), path.join(ocDir, 'hipster.mjs'));
      results.push({ harness: 'OpenCode / Kilo', detected: true, binary: ocBin || ocDir, action: `synced hipster.mjs -> v${version}` });
    }
  } else {
    results.push({ harness: 'OpenCode / Kilo', detected: false, action: 'skipped (not installed)' });
  }

  return results;
}

function parseCliArgs(argv = []) {
  const opts = {
    dryRun: false,
    installBrowser: false,
    json: false,
    help: false,
    sloptimizeMode: undefined,
    graphNavigationMode: undefined,
    antigravityMode: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--install-browser') opts.installBrowser = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--no-pull') continue;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--sloptimize') opts.sloptimizeMode = 'enabled';
    else if (arg === '--no-sloptimize') opts.sloptimizeMode = 'disabled';
    else if (arg.startsWith('--sloptimize=')) {
      const val = arg.slice('--sloptimize='.length);
      if (!val.trim()) {
        throw new Error('Invalid --sloptimize: expected auto, enabled, or disabled');
      }
      opts.sloptimizeMode = normalizeToolingMode(val, '--sloptimize');
    } else if (arg === '--graph-nav') opts.graphNavigationMode = 'enabled';
    else if (arg === '--no-graph-nav') opts.graphNavigationMode = 'disabled';
    else if (arg.startsWith('--graph-nav=')) {
      const val = arg.slice('--graph-nav='.length);
      if (!val.trim()) {
        throw new Error('Invalid --graph-nav: expected auto, enabled, or disabled');
      }
      opts.graphNavigationMode = normalizeToolingMode(val, '--graph-nav');
    } else if (arg === '--antigravity-skills') {
      opts.antigravityMode = 'skills';
    } else if (arg === '--antigravity-agents') {
      opts.antigravityMode = 'agents';
    } else if (arg === '--antigravity-mode') {
      throw new Error('Invalid --antigravity-mode: expected skills or agents');
    } else if (arg.startsWith('--antigravity-mode=')) {
      const val = arg.slice('--antigravity-mode='.length);
      opts.antigravityMode = normalizeAntigravityMode(val, '--antigravity-mode', { requireValue: true });
    } else {
      throw new Error(`Unknown option: ${String(arg).slice(0, 80)}`);
    }
  }

  return opts;
}

function formatUsage() {
  return [
    'Usage: node scripts/install-all.js [options]',
    '',
    'Options:',
    '  --dry-run                              Preview harness sync and tooling policy without writing files',
    '  --install-browser                      Attempt headless Chrome provisioning when missing',
    '  --json                                 Emit machine-readable JSON report',
    '  --sloptimize[=auto|enabled|disabled]   Configure SlopTimize (st) token-savings mode (default: auto)',
    '  --no-sloptimize                        Disable SlopTimize (st) token-savings prefixing',
    '  --graph-nav[=auto|enabled|disabled]    Configure RustyGraphify graph-navigation mode (default: auto)',
    '  --no-graph-nav                         Disable RustyGraphify graph navigation',
    '  --antigravity-mode=<skills|agents>     Configure Antigravity 1x skills vs 4x custom-agents mode (default: skills)',
    '  --antigravity-skills                   Use Antigravity 1x skills mode (alias for --antigravity-mode=skills)',
    '  --antigravity-agents                   Use Antigravity 4x custom-agents mode (alias for --antigravity-mode=agents)',
    '  -h, --help                             Show this help message',
  ].join('\n');
}

function provisionEnvironmentTooling(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const installBrowser = Boolean(options.installBrowser);
  const npxBin = findBinaryOnPath('npx', env);
  const toolingIntegration = resolveInstallerToolingOptions({
    env,
    sloptimizeMode: options.sloptimizeMode,
    graphNavigationMode: options.graphNavigationMode,
  });

  let tooling = detectGlassTooling(env);

  // If no Chromium browser was found and the user requested --install-browser (or npx is available during non-dry-run),
  // attempt to install a portable Chromium browser or pre-warm chrome-devtools-mcp.
  const provisioningNotes = [];
  if (!tooling.browser.headlessCdp && installBrowser && !dryRun && npxBin) {
    const res = runCliSafe(npxBin, ['-y', '@puppeteer/browsers', 'install', 'chrome@stable'], env, 120000);
    if (res.ok) {
      provisioningNotes.push('Installed Chrome via @puppeteer/browsers');
      tooling = detectGlassTooling(env);
    }
  }

  if (!dryRun) {
    writePersistedToolingConfig(toolingIntegration, env);
    writeEnvironmentManifest(env, { toolingIntegration });
  }

  const capabilities = [
    {
      surface: 'Browser · Inline <script> Gate',
      detected: true,
      detail: 'Node built-in vm.Script compiler (active in PreToolUse guard & /hipster verify)',
    },
    {
      surface: 'Browser · Headless Chrome CDP',
      detected: tooling.browser.headlessCdp,
      detail: tooling.browser.headlessCdp
        ? `${tooling.browser.chromeBinary} (--headless=new live DOM & console.error verifier ready)`
        : 'not found (install Google Chrome/Chromium or run: node scripts/install-all.js --install-browser)',
    },
    {
      surface: 'Browser · Chrome DevTools MCP',
      detected: tooling.browser.chromeDevtoolsMcp,
      detail: tooling.browser.chromeDevtoolsMcp
        ? 'chrome-devtools-mcp wired via .mcp.json & harness configs'
        : 'npx not found on PATH (install Node.js/npm to enable chrome-devtools-mcp)',
    },
    {
      surface: 'Mobile  · Responsive & Touch CDP',
      detected: tooling.mobile.mobileWebCdp,
      detail: tooling.mobile.mobileWebCdp
        ? `Ready (${tooling.mobile.viewports.join(', ')})`
        : 'requires Chrome/Chromium binary',
    },
    {
      surface: 'Mobile  · Native iOS / Android',
      detected: Boolean(tooling.mobile.iosSimctl || tooling.mobile.androidAdb),
      detail: [
        tooling.mobile.iosSimctl ? 'iOS Simulator (xcrun simctl ready)' : (process.platform === 'darwin' ? 'iOS simctl not detected (install Xcode)' : null),
        tooling.mobile.androidAdb ? 'Android (adb ready)' : 'Android adb not on PATH (optional)',
      ].filter(Boolean).join(' · '),
    },
    {
      surface: 'Desktop · Electron & Native OS',
      detected: Boolean(tooling.desktop.electronCdp),
      detail: [
        'Loopback Electron/CEF CDP (127.0.0.1:<port>/json/list)',
        tooling.desktop.macosAccessibility ? 'macOS System Events AX + screencapture' : null,
        tooling.desktop.linuxX11 ? 'Linux X11 (xdotool)' : null,
        tooling.desktop.windowsUia ? 'Windows UIAutomation' : null,
      ].filter(Boolean).join(' · '),
    },
  ];

  return {
    tooling,
    capabilities,
    provisioningNotes,
    toolingIntegration,
    configPath: hipsterConfigPath(env),
  };
}

function readAndValidatePersonaManifest(rootDir = ROOT) {
  const manifestPath = path.join(rootDir, 'crew-persona.json');
  const rawText = fs.readFileSync(manifestPath, 'utf8');
  const parsed = JSON.parse(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('crew-persona.json must be a JSON object');
  }
  if (parsed.schemaVersion !== 1) {
    throw new Error(`crew-persona.json schemaVersion must be 1, got ${JSON.stringify(parsed.schemaVersion)}`);
  }
  const checked = validatePersonaDescriptor(parsed, { rawText, fileName: `${parsed.id}.json` });
  if (!checked.valid) {
    throw new Error(`Invalid crew-persona.json: ${checked.reason}`);
  }
  if (!Array.isArray(parsed.skills) || parsed.skills.length === 0) {
    throw new Error('crew-persona.json must declare a non-empty skills array');
  }
  if (typeof parsed.memoryNamespace !== 'string' || !parsed.memoryNamespace.trim()) {
    throw new Error('crew-persona.json must declare memoryNamespace');
  }
  if (typeof parsed.installerScript !== 'string' || !parsed.installerScript.trim()) {
    throw new Error('crew-persona.json must declare installerScript');
  }
  return parsed;
}

function registerPersonaPresence(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const rootDir = options.rootDir || ROOT;
  const manifest = readAndValidatePersonaManifest(rootDir);

  const crewDir = getCrewConfigDir(env);
  const registryDir = path.join(crewDir, 'registry');
  const personasDir = path.join(registryDir, 'personas');
  const descriptorPath = path.join(personasDir, `${manifest.id}.json`);
  const presencePath = path.join(registryDir, 'presence.jsonl');

  if (dryRun) {
    return {
      dryRun: true,
      registered: false,
      id: manifest.id,
      handle: manifest.handle,
      version: manifest.version,
      pipelinePriority: manifest.pipelinePriority,
      storeFile: manifest.storeFile,
      crewConfigDir: crewDir,
      descriptorPath,
      presencePath,
      action: `would register ${manifest.id} -> ${descriptorPath} (+ presence.jsonl)`,
    };
  }

  // Atomic drop-in write of ONLY this persona's descriptor (tmp + rename)
  atomicWriteJson(descriptorPath, manifest, 0o600);

  const presenceEvent = {
    tsIso: new Date().toISOString(),
    event: 'installed',
    id: manifest.id,
    handle: manifest.handle,
    version: manifest.version,
    pipelinePriority: manifest.pipelinePriority,
    storeFile: manifest.storeFile,
  };
  const line = JSON.stringify(presenceEvent).replace(/[\r\n]+/g, ' ');
  if (Buffer.byteLength(line + '\n', 'utf8') >= MAX_PRESENCE_LINE_BYTES) {
    throw new Error(`presence.jsonl event exceeds ${MAX_PRESENCE_LINE_BYTES} bytes`);
  }
  fs.mkdirSync(registryDir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(presencePath, line + '\n', { encoding: 'utf8', mode: 0o600 });

  return {
    dryRun: false,
    registered: true,
    id: manifest.id,
    handle: manifest.handle,
    version: manifest.version,
    pipelinePriority: manifest.pipelinePriority,
    storeFile: manifest.storeFile,
    crewConfigDir: crewDir,
    descriptorPath,
    presencePath,
    event: presenceEvent,
    action: `registered ${manifest.id} -> ${descriptorPath}`,
  };
}

function syncAllHarnesses(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const installBrowser = Boolean(options.installBrowser);
  const antigravityMode = resolveAntigravityMode(options, env);
  const home = getHomeDir(env);
  const version = readCurrentVersion();
  const commitSha = getLatestCommitSha();

  const bins = {
    claude: findBinaryOnPath('claude', env),
    codex: findBinaryOnPath('codex', env),
    copilot: findBinaryOnPath('copilot', env),
    grok: findBinaryOnPath('grok', env),
    agy: findBinaryOnPath('agy', env),
    gemini: findBinaryOnPath('gemini', env),
    pi: findBinaryOnPath('pi', env),
    omp: findBinaryOnPath('omp', env),
    opencode: findBinaryOnPath('opencode', env),
    kilo: findBinaryOnPath('kilo', env),
    npx: findBinaryOnPath('npx', env),
  };

  const opts = { env, dryRun, hasNpx: Boolean(bins.npx), antigravityMode };
  const results = [
    syncClaudeCode(bins.claude, home, version, commitSha, opts),
    syncCodex(bins.codex, home, version, opts),
    syncGrok(bins.grok, home, version, commitSha, opts),
    syncAntigravity(bins.agy, home, version, opts),
    syncGeminiCli(bins.gemini, home, version, opts),
    syncCopilotCli(bins.copilot, version, opts),
    ...syncPiAndOpenCode(bins, home, version, opts),
    syncCursorHarness({ rootDir: ROOT, pluginId: 'hipster', version, env, home, dryRun, syncItems: SYNC_ITEMS }),
  ];

  const envProvision = provisionEnvironmentTooling({
    env,
    dryRun,
    installBrowser,
    sloptimizeMode: options.sloptimizeMode,
    graphNavigationMode: options.graphNavigationMode,
  });
  const registry = registerPersonaPresence({ env, dryRun });

  return {
    version,
    platform: `${process.platform} (${os.arch()})`,
    dryRun,
    antigravityMode,
    results,
    registry,
    tooling: envProvision.tooling,
    toolingIntegration: envProvision.toolingIntegration,
    capabilities: envProvision.capabilities,
  };
}

function formatSyncReport(report) {
  const lines = [
    `Hipster (Slick Sammy) Multi-Harness Installer & Updater (v${report.version} · ${report.platform}${report.dryRun ? ' · DRY RUN' : ''})`,
    '─'.repeat(86),
  ];
  for (const r of report.results) {
    const icon = r.detected ? '✓' : '○';
    const name = r.harness.padEnd(20, ' ');
    lines.push(`  ${icon} ${name} : ${r.action}`);
  }
  lines.push('─'.repeat(86));
  const updatedCount = report.results.filter((r) => r.detected).length;
  lines.push(`  Harnesses updated : ${updatedCount} / ${report.results.length} compatible agent harnesses detected`);
  if (report.registry) {
    const regIcon = report.registry.registered ? '✓' : '○';
    lines.push(`  ${regIcon} Crew Presence     : ${report.registry.action}`);
  }
  if (report.toolingIntegration) {
    const t = report.toolingIntegration;
    lines.push(`  ✓ Tooling Policy    : sloptimize=${t.sloptimize} · graph-nav=${t.graphNavigation}${report.dryRun ? ' (dry-run)' : ''}`);
  }
  if (report.antigravityMode) {
    const modeLabel = report.antigravityMode === 'skills' ? 'skills (1x)' : 'agents (4x)';
    lines.push(`  ✓ Antigravity Mode  : ${modeLabel}${report.dryRun ? ' (dry-run)' : ''}`);
  }

  if (Array.isArray(report.capabilities) && report.capabilities.length > 0) {
    lines.push('');
    lines.push('Live-Glass Validation Toolchain (Browser · Mobile · Desktop)');
    lines.push('─'.repeat(86));
    for (const cap of report.capabilities) {
      const icon = cap.detected ? '✓' : '○';
      const label = cap.surface.padEnd(32, ' ');
      lines.push(`  ${icon} ${label} : ${cap.detail}`);
    }
    lines.push('─'.repeat(86));
  }
  return lines.join('\n');
}

if (require.main === module) {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err && err.message ? err.message : String(err)}\n\n${formatUsage()}\n`);
    process.exit(1);
  }
  if (opts.help) {
    process.stdout.write(formatUsage() + '\n');
    process.exit(0);
  }

  const report = syncAllHarnesses({
    dryRun: opts.dryRun,
    installBrowser: opts.installBrowser,
    sloptimizeMode: opts.sloptimizeMode,
    graphNavigationMode: opts.graphNavigationMode,
    antigravityMode: opts.antigravityMode,
  });
  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(formatSyncReport(report) + '\n');
  }
}

module.exports = {
  syncCursorHarness,
  mergeCursorHooksJson,
  findBinaryOnPath,
  mergeGrokEnabledPluginsToml,
  readAndValidatePersonaManifest,
  registerPersonaPresence,
  provisionEnvironmentTooling,
  syncAllHarnesses,
  formatSyncReport,
  parseCliArgs,
  formatUsage,
  normalizeToolingMode,
  resolveInstallerToolingOptions,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
};
