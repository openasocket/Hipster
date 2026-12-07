// Hipster (Slick Sammy — Samuel / Samantha) native plugin for OpenCode & Kilo Code.
// Mounts the five Hipster skills, wires chrome-devtools-mcp when npx is available,
// and injects the active ruleset, .hipster.json design invariants, live-glass tooling summary,
// and 5-Character Crew context into system context.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginDir = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { defaultLevel, defaultPersona, normalizeLevel, rules } = require('../../hooks/lib.js');
const { handleSubcommand, parseCommand } = require('../../hooks/prompt.js');
const { readProjectConfig, formatProjectContext, detectGlassTooling } = require('../../hooks/glass.js');

let sessionLevel = defaultLevel();

const CHROME_DEVTOOLS_KEYCHAIN_ARGS = [
  '--chrome-arg=--use-mock-keychain',
  '--chrome-arg=--password-store=basic',
];

function ensureChromeDevtoolsCommandArgs(command) {
  if (!Array.isArray(command)) return command;
  if (!command.some((a) => /chrome-devtools-mcp(?:@[^\s]+)?$/i.test(String(a)))) return command;
  const next = [...command];
  if (!next.some((a) => /^--(?:chrome-arg|chromeArg)=--use-mock-keychain$/i.test(String(a)))) {
    next.push('--chrome-arg=--use-mock-keychain');
  }
  if (!next.some((a) => /^--(?:chrome-arg|chromeArg)=--password-store=basic$/i.test(String(a)))) {
    next.push('--chrome-arg=--password-store=basic');
  }
  return next;
}

function assembleContextPayload(workspaceRoot = process.cwd()) {
  if (!sessionLevel || sessionLevel === 'off') return '';
  const cfg = readProjectConfig(workspaceRoot);
  const persona = (cfg && cfg.persona) || defaultPersona();
  const blocks = [rules(sessionLevel, persona)];
  try {
    const ctxBlock = formatProjectContext(workspaceRoot);
    if (ctxBlock) blocks.push(ctxBlock);
  } catch {}
  return blocks.join('\n\n');
}

function loadBundledSkills() {
  const rootSkillsDir = path.resolve(pluginDir, '../../skills');
  try {
    return fs
      .readdirSync(rootSkillsDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory())
      .map((ent) => {
        const skillPath = path.join(rootSkillsDir, ent.name, 'SKILL.md');
        const raw = fs.readFileSync(skillPath, 'utf8');
        return {
          id: ent.name,
          name: ent.name,
          description: `Hipster skill (${ent.name})`,
          path: skillPath,
          content: raw.replace(/^---[\s\S]{0,16384}?---\s*/, '').trim(),
        };
      });
  } catch {
    return [];
  }
}

export default {
  id: 'hipster',

  async setup(hostCtx) {
    const skills = loadBundledSkills();
    if (hostCtx?.skill?.transform) {
      await hostCtx.skill.transform((registry) => {
        for (const s of skills) registry.add(s);
      });
    }
    if (hostCtx?.command?.transform) {
      await hostCtx.command.transform((registry) => {
        registry.add({
          name: 'hipster',
          description: 'Manage Hipster level, persona (samuel|samantha), live-glass verification, and git sharing',
          execute: async ({ prompt }) => {
            const parsed = parseCommand(`/hipster ${(prompt && prompt.text) || ''}`);
            if (typeof parsed === 'string' && normalizeLevel(parsed)) sessionLevel = normalizeLevel(parsed);
            else if (parsed === 'on') sessionLevel = sessionLevel === 'off' ? 'full' : sessionLevel;
            else if (parsed && typeof parsed === 'object') await handleSubcommand(parsed, process.cwd());
          },
        });
      });
    }
    const appendSystemContext = (evt) => {
      const payload = assembleContextPayload(process.cwd());
      if (payload && Array.isArray(evt?.system)) {
        evt.system.push({ type: 'text', text: payload });
      }
    };
    if (hostCtx?.session?.hook) {
      await hostCtx.session.hook('context', appendSystemContext);
      await hostCtx.session.hook('compaction', appendSystemContext);
    }
  },

  async server() {
    return {
      config: async (cfg) => {
        cfg.skills = cfg.skills || {};
        cfg.skills.paths = cfg.skills.paths || [];
        const rootSkillsDir = path.resolve(pluginDir, '../../skills');
        if (!cfg.skills.paths.includes(rootSkillsDir)) cfg.skills.paths.push(rootSkillsDir);

        const tooling = detectGlassTooling();
        if (cfg.mcp && cfg.mcp['chrome-devtools'] && Array.isArray(cfg.mcp['chrome-devtools'].command)) {
          cfg.mcp['chrome-devtools'].command = ensureChromeDevtoolsCommandArgs(cfg.mcp['chrome-devtools'].command);
        } else if (tooling.browser && tooling.browser.chromeDevtoolsMcp) {
          cfg.mcp = cfg.mcp || {};
          if (!cfg.mcp['chrome-devtools']) {
            cfg.mcp['chrome-devtools'] = {
              type: 'local',
              command: ['npx', '-y', 'chrome-devtools-mcp@latest', ...CHROME_DEVTOOLS_KEYCHAIN_ARGS],
              enabled: true,
            };
          }
        }
      },
      'experimental.chat.system.transform': async (_req, res) => {
        const payload = assembleContextPayload(process.cwd());
        if (!payload) return;
        if (res.system.length > 0) res.system[res.system.length - 1] += '\n\n' + payload;
        else res.system.push(payload);
      },
    };
  },
};
