# Copilot Instructions

Follow `AGENTS.md` in the repository root for every user-facing UI, CLI, documentation, and E2E verification task. All rules, framing questions, the Taste & Friction Elimination Ladder, and the three gates (`Obvious`, `Polished`, `Live-Verified`) live there—do not maintain a separate copy here.

Skills in `skills/`:
- `hipster` — core UX/DX craft rules, persona toggle (`samuel` / `samantha`), and level selection (`lite`, `full`, `paranoid`, `off`).
- `hipster-ux` — UI hierarchy, 5 interaction states (`empty`, `loading`, `partial`, `populated`, `error`), inline expansion drawers, and WCAG `a11y` audit.
- `hipster-dx` — 1-command CLI ergonomics, zero-config defaults, actionable human error copy, and README/docs parity.
- `hipster-verify` — live-glass E2E verification (`new vm.Script()` inline script compilation, DOM render checks, and live CLI execution proof).
- `hipster-gain` — local UX/DX telemetry report (friction removed, design invariants, live-glass proofs, and `PreToolUse` broken-script blocks).
