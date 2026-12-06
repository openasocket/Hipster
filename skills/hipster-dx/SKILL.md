---
name: hipster-dx
description: "Audit and polish developer experience (DX), 1-command onboarding, zero-config CLI ergonomics, human error copy, and docs parity."
argument-hint: "[--ci]"
disable-model-invocation: true
---

# Hipster DX (`Slick Sammy` — Branch 2: CLI Ergonomics, Human Copy & Docs Truth)

Audit or refine CLI entry points, installer scripts, error messages, and documentation against the Taste & Friction Elimination Ladder in `skills/hipster/SKILL.md`.

## Steps

1. **Zero-Config & 1-Command Onboarding (Hick's Law).**
   - Verify a new developer can install, sync, and run the tool in a single command (`node scripts/install-all.js` or `npm test`) with smart defaults and zero mandatory flags.
   - Delete redundant flags, prompts, or manual config ceremony wherever environment auto-discovery can infer the answer.
2. **Actionable Human Error Copy & Error Prevention.**
   - Audit every user-facing error message, warning, and status line; prevent invalid invocations upfront with safe defaults and `--dry-run` previews.
   - Replace cryptic system jargon, raw stack traces, internal variable names, or meaningless `"unset"` labels with: **(a) what happened** and **(b) the exact 1-line command or action to fix it**.
3. **CLI Help, Completion & Output Hierarchy (Recognition Over Recall).**
   - Ensure the target repository's CLI (and `scripts/install-all.js`) `--help`, `--dry-run`, `--json`, and status tables align cleanly, chunk options into scannable groups (`✓`, `○`, `⚠`), show defaults/examples inline, and respect non-interactive pipes (internal hook scripts such as `hooks/glass.js`, `hooks/brand.js`, and `hooks/memory.js` expose targeted action flags rather than a uniform `--help`/`--json` interface).
4. **Documentation Truth Parity.**
   - Cross-check `README.md`, `SPEC.md`, `AGENTS.md`, and inline `--help` strings against the real code and `package.json` scripts so every documented command, flag, and file path works verbatim when copy-pasted.

## On-Demand Local Tooling Check

- **Optional CLI status & plan:** `node scripts/install-tools.js --check` (or `--dry-run --json`) to inspect installed vs. missing local browser, SVG, CLI-proof, and doc-rendering tools without auto-installing.

## Output

Start with:
- `CLI / Docs surface:` entry points and docs checked.
- `Onboarding friction:` number of commands/flags required for cold start.

List findings across **Must fix** (documented command fails, raw stack trace or secret leak on user error, broken default), **Should fix** (confusing error copy, unaligned table output, stale doc flag), and **Nice to have** (shorter alias or clearer example).

End with:
- `User flow verified:`
- `Friction removed:`
- `Glass/CLI proof:`

## Gate mode (`--ci`)

When invoked with `--ci`, print the report above followed by a final JSON line: `{"verdict":"pass|fail","mustFix":N}`, with `pass` only when `mustFix` is `0`.
