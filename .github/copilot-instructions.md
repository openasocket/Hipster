# Copilot Instructions

Follow `AGENTS.md` in the repository root for every user-facing UI, website, app, executive presentation (`PPTX`), Word/PDF deliverable (`DOCX`/`PDF`), CLI, documentation, and E2E verification task—including turning raw AI/corporate slop decks into boardroom-ready visual masterpieces. All rules, Grounded Candor, framing questions, the Taste & Friction Elimination Ladder, and the three gates (`Obvious`, `Polished`, `Live-Verified`) live there—do not maintain a separate copy here.

For git commits and releases, enforce the `Git Commits & Releases` rules in `AGENTS.md`: every commit MUST have a clear subject, a concise bulleted body (changes + verification), and a single-line `Crew: Hipster` trailer (or FlashMob `plan.gitTrailer`, skipped only on `CREW_GIT_TRAILERS=0` or `"gitTrailers": false`); every tag / GitHub Release MUST use explicit written Markdown `--notes`/`--notes-file` (`## What's Changed`, highlights, commits, verification, `**Full Changelog**`), never bare `--generate-notes`.

Skills in `skills/`:
- `hipster` — core UX/DX & slop-deck-to-masterpiece craft rules (`PPTX`/`DOCX`/`PDF`/web/CLI), persona toggle (`samuel` / `samantha`), brand/taste/memory commands, and level selection (`lite`, `full`, `paranoid`, `off`).
- `hipster-ux` — UI hierarchy, **Slop Deck → Visual Masterpiece (`PPTX`/`DOCX`/`PDF`)** & Corporate Brand Kits (`strict`/`flexible`/`off`), 5 interaction states (`empty`, `loading`, `partial`, `populated`, `error`), inline expansion drawers, and WCAG `a11y` audit.
- `hipster-dx` — 1-command CLI ergonomics, zero-config defaults, actionable human error copy, and README/docs parity.
- `hipster-diagram` — editorial standalone HTML+SVG diagrams with 5-layer paint order, calibrated text-fit width budgets, deterministic SVG geometry verification (`--verify-diagram`), and Mermaid/Draw.io/Excalidraw/PlantUML import (`--import-diagram`).
- `hipster-verify` — live-glass & deliverable E2E verification (`PPTX`/`DOCX`/`PDF` brand/overflow/anti-slop audits via `--verify-brand`, `new vm.Script()` inline script compilation, Headless Chrome desktop/mobile DOM checks, and live CLI execution proof).
- `hipster-memory` — unified `$CREW_CONFIG_DIR` 3-Tier Memory inspector (`inspect`, `pin`, `edit`, `forget`, `reset`) with Compartment Wall & Anti-Memory-Poisoning audits.
- `hipster-gain` — local UX/DX, active Brand Kit, Taste Profile & live-glass telemetry report (friction removed, design invariants, live-glass proofs, and `PreToolUse` catches).
