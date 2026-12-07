'use strict';
// Stop hook for Hipster (Slick Sammy — Layer 2 Activation Enforcement).
// Prevents Claude Code from silently skipping live-glass browser verification when UI/web files
// were created or modified in a multi-plugin ensemble (or full/paranoid session) with 0
// chrome-devtools / hipster-verifier / glass.js executions.
// Always exits cleanly when stop_hook_active is true, level is off/lite, or Crew's Rust
// orchestrator is driving an unrelated CREW_SOLO_PERSONA stage.

const fs = require('fs');
const { readInput, readLevel } = require('./lib');

const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
const UI_FILE_RE = /(?:^|["'\\/\s])[^\s"'`\\/]*\.(?:html?|css|scss|sass|less|jsx|tsx|vue|svelte)(?=["'\s,}]|$)/i;
const UI_JS_PATH_RE = /(?:^|["'\\/\s])(?:public|client|web|ui|frontend|components|pages|views|assets|static)\/[^\s"'`]{1,256}\.(?:js|mjs|ts)(?=["'\s,}]|$)/i;
const WRITE_TOOL_RE = /"name"\s*:\s*"(?:Write|Edit|MultiEdit|NotebookEdit|write_file|edit_file)"/i;
const HIPSTER_VERIFIED_RE = /(?:mcp__chrome-devtools__|chrome-devtools|hipster-verifier|hooks\/glass\.js|\[HIPSTER-VERIFIED\b)/i;

function readTranscriptTail(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  try {
    const st = fs.lstatSync(transcriptPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0) return '';
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(transcriptPath, flags);
    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile() || fst.size === 0) return '';
      const readSize = Math.min(fst.size, MAX_TRANSCRIPT_BYTES);
      const offset = fst.size - readSize;
      const buf = Buffer.alloc(readSize);
      let total = 0;
      while (total < readSize) {
        const n = fs.readSync(fd, buf, total, readSize - total, offset + total);
        if (n <= 0) break;
        total += n;
      }
      return buf.subarray(0, total).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function evaluateStopGate(input = {}, env = process.env) {
  const safeInput = input || {};
  const safeEnv = env || process.env;

  if (safeEnv.HIPSTER_STOP_GATE === '0') return null;
  // Never loop: once Stop hook has triggered once in a turn, allow completion cleanly.
  if (safeInput.stop_hook_active === true) return null;

  // Crew orchestrator runs solo persona stages sequentially with hard stage gates.
  const solo = String(safeEnv.CREW_SOLO_PERSONA || '').trim().toLowerCase();
  if (solo && solo !== 'hipster') return null;

  const level = readLevel(safeInput.session_id, safeEnv);
  if (level !== 'full' && level !== 'paranoid') return null;

  const transcript = typeof safeInput.transcript_text === 'string'
    ? safeInput.transcript_text
    : readTranscriptTail(safeInput.transcript_path);
  if (!transcript) return null;

  const modifiedUi = WRITE_TOOL_RE.test(transcript) && (UI_FILE_RE.test(transcript) || UI_JS_PATH_RE.test(transcript));
  if (!modifiedUi) return null;

  if (HIPSTER_VERIFIED_RE.test(transcript)) return null;

  return {
    decision: 'block',
    reason:
      'Hipster Live-Glass Gate required before finishing: UI/web files were modified with 0 live browser verification runs. ' +
      'Run live browser verification via `chrome-devtools` MCP (or delegate to `hipster-verifier` / run `node hooks/glass.js`) ' +
      'checking desktop 1440x900 + mobile 390x844 overflow (`scrollWidth <= innerWidth`) across every tab/view, ' +
      'recursive alpha-composited WCAG AA contrast (`out = fg * alpha + bg * (1 - alpha)`), and zero unintended visible modals/overlays ' +
      '(hard cap <= 3 remediation loops).',
  };
}

module.exports = {
  evaluateStopGate,
  readTranscriptTail,
};

if (require.main === module) {
  (async () => {
    const input = await readInput();
    const verdict = evaluateStopGate(input, process.env);
    if (verdict) {
      process.stdout.write(JSON.stringify(verdict));
    }
  })().finally(() => setTimeout(() => process.exit(0), 0));
}
