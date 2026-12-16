---
name: hipster-verify
description: "Live-glass E2E verifier for browser/mobile DOM, desktop CDP, PPTX/DOCX/PDF brand/overflow, inline vm.Script, and CLI verbatim proof."
argument-hint: "[target-file-or-url] [--dom|--mobile]"
disable-model-invocation: true
---

# Hipster Verify (`Slick Sammy` — Branch 3: Live-Glass Browser, Deck/Doc, Mobile, Desktop & Terminal Proof)

Verify that user-facing websites, HTML templates, web apps, corporate deliverables (`PPTX`, `DOCX`, `PDF`), mobile viewports, desktop surfaces, and CLI binaries actually compile, adhere to any bound local brand kit, render cleanly on the thread's isolated worktree surface, and produce verbatim command proof before any task is marked delivered.

## Worktree Isolation, Cross-Family Review & Bounded Loops (`INV-LLM-07`)

- **Worktree `CREW_PORT_BASE` Isolation (Ports, DBs & Temp):** Git worktrees isolate files, **not** network ports or databases. Whenever `CREW_PORT_BASE` is set in the environment (strictly enforced by `hooks/glass.js` as an exclusive 20-port slot `CREW_PORT_BASE..CREW_PORT_BASE+19`, failing closed on mismatch; `CREW_DB_PATH` and `CREW_TMP_DIR` are worktree convention env vars for servers/scripts and are not directly read by `hooks/glass.js`, which uses `os.tmpdir()`), every dev server, preview server, live-DOM target, and desktop CDP probe **MUST bind to and target `127.0.0.1:${CREW_PORT_BASE}` (or an explicit offset within that worktree slot)**. Never assume a fixed shared port (`:3000`, `:1420`, `:5173`, `:8080`, or `:9222`) inside a worktree—hardcoded shared ports cause verifiers to inspect or screenshot the wrong branch. `node hooks/glass.js --verify-dom` / `--verify-mobile` fails closed if a loopback URL targets a port outside the active `CREW_PORT_BASE` slot.
- **Verbatim Command Output Proof (`Pasted, Not Summarized`):** Every verification gate MUST attach the **exact command**, **numeric exit code**, and **raw verbatim stdout/stderr** captured from the isolated worktree. Prose claims like `"all checks passed"` or `"DOM rendered cleanly"` without pasted raw output earn **`0 VV`** and fail `Live-Verified`. *(Note: keep git-tracked `.hipster.json` `liveProofs` strictly censored—no URLs, IPs, or local paths—while pasting the raw verbatim output inside the `[HIPSTER-VERIFIED]` reply envelope.)*
- **Cross-Model-Family Verification:** Whenever `>= 2` model families (`Claude`, `Codex/GPT`, `Gemini`, `Grok`, or local `Qwen`/`DeepSeek`) are configured, prefer running `hipster-verifier` on a **different model family** than the UI builder so single-family blind spots (missing states, contrast drops, broken script escapes) get caught.
- **Max-3-Round Review↔Fix Cap & Frozen Sibling Slices (`INV-LLM-07` / `INV-15`):**
  - On any failed verification round, record structured failure context (`Expected · Saw · Fence · Dead Ends[]`) so the builder never repeats the same failing fix twice.
  - Keep already-verified sibling slices frozen (read-only) and re-verify only the offending slice plus its boundary gates.
  - Hard-cap UX review↔fix loops at **3 rounds max (`round=1/3`, `2/3`, `3/3`)**. If the surface still fails after Round 3, stop looping immediately and emit **one crisp `[CREW-PUSHBACK]` card** (plain-English user impact, recommended call, and override option) to escalate to the Executive / coordinator.

## Steps

1. **Inline `<script>` Compilation Gate (`vm.Script`).**
   - Run `node hooks/glass.js --verify [path]` on every generated or modified `.html` file and template generator, and capture the raw verbatim JSON output and exit code.
   - Confirm every inline `<script>` block compiles cleanly via Node's `new vm.Script()` with zero syntax errors, unescaped template-literal newlines, or unclosed quotes.
2. **Corporate Deliverable & Brand Adherence Verification (`PPTX` / `DOCX` / `PDF` / `HTML`).**
   - When a local Brand Kit is bound in `.hipster.json` (`brand` + `brandMode`: `strict` | `flexible` | `off`), run `node hooks/glass.js --verify-brand <file>` (or `/hipster brand verify <file>` / `/hipster verify <file.pptx|file.docx|file.pdf>`) and paste verbatim output + exit code.
   - Confirms deterministic zero-dependency verification:
     - **`.pptx` / `.docx` (OOXML):** Checks `<a:srgbClr>`/`<w:color>`/`<w:shd>` palette adherence, `<a:latin>`/`<w:rFonts>` brand typography (catching leaked Office defaults like `Calibri`/`Aptos`), unfilled placeholders (`"Click to add title"`, `Lorem ipsum`), slide word-count walls, and text-box bounding overflow heuristics (`<a:ext cx cy>` vs font size).
     - **`.pdf`:** `verifyPdfArtifactAgainstBrand()` (`hooks/brand.js`) checks `/BaseFont` and RGB/CMYK/hex colors against the active Brand Kit (placeholder copy & word-count/overflow checks run on `.pptx`/`.docx`/HTML/SVG; inspect rendered PDF pages visually when local rendering tools are available).
     - **`.html` / `.css` / `.svg`:** Verifies hex colors, `font-family` declarations, and placeholder slop (honoring `strict` fail-closed vs `flexible` warnings vs `off`).
3. **Browser Live-DOM Verification (`--verify-dom` / `chrome-devtools-mcp`) on Worktree `CREW_PORT_BASE`.**
   - Start any live UI server bound to `127.0.0.1:${CREW_PORT_BASE}` (using `CREW_DB_PATH` and `CREW_TMP_DIR` when present as worktree convention env vars; `hooks/glass.js` itself enforces `CREW_PORT_BASE` and uses `os.tmpdir()`). Never use hardcoded `:3000` or `:1420`.
   - Run `node hooks/glass.js --verify-dom <file.html|http://127.0.0.1:${CREW_PORT_BASE}/...>` (omitting the URL when `CREW_PORT_BASE` is set automatically targets `http://127.0.0.1:${CREW_PORT_BASE}/`) for zero-dependency Headless Chrome `--headless=new` DOM dump & uncaught JS Error trap (`SyntaxError`/`ReferenceError`/`TypeError`/`Error` on stderr) at `1440x900`.
   - **macOS Chrome Keychain Popup Prevention:** Always pass `--use-mock-keychain` and `--password-store=basic` on every headless, CLI, Playwright, Puppeteer, or Selenium Chrome launch (`--dump-dom`, `--print-to-pdf`, CDP) and `--chrome-arg=--use-mock-keychain --chrome-arg=--password-store=basic` in every `chrome-devtools-mcp` config (enforced at runtime by `hooks/guard.js`). For SSH/background/`launchd` sessions requiring the real login keychain, run `security unlock-keychain ~/Library/Keychains/login.keychain-db`; if regular macOS Chrome prompts with a broken `Chrome Safe Storage` ACL, quit Chrome (`Cmd+Q`), inspect/remove `Chrome Safe Storage` in Keychain Access (`login`), and relaunch.
   - Confirm art-agnostic structural & HID health on both websites and applications: valid `<title>` and `<h1>` hierarchy, zero empty/broken `<img>` sources, zero placeholder AI-slop text, accessible button/input labels, `<img>` `alt`, and `prefers-reduced-motion` support. Note that static UX/a11y/slop checks and local image checks (`!isUrl`) appear in `warnings[]` while exit code remains `0` with `valid: true`, so always inspect `warnings[]` explicitly.
   - When `chrome-devtools-mcp` is active in the harness, inspect interactive drawer toggles (`▸`/`▾`), adaptive light/dark polarity contrast, network waterfalls, accessibility trees (`a11y-debugging`), and Core Web Vitals (`debug-optimize-lcp`) on the worktree's `CREW_PORT_BASE` URL.
   - **Mandatory Computed WCAG 2.1 AA Contrast & Mobile/Desktop Overflow Blocker (No Visual-Only Sign-Off):** Before emitting `[APPROVED]` or `status=PASS`, NEVER rely on visual eyeballing (which misses near-threshold badge/caption contrast failures) or raw element `backgroundColor` alone when `rgba()` / translucency is present. Execute `getComputedStyle` / `node hooks/glass.js --audit-script` (via `chrome-devtools` `evaluate_script`) to:
     1. Recursively **alpha-composite** every translucent `rgba()` background over its ancestor chain (`out = fg * α + bg * (1 - α)`) and deterministically compute WCAG 2.1 AA relative luminance contrast (`>= 4.5:1` normal text, `>= 3.0:1` large text `>= 24px` or `>= 18.66px` bold and UI controls).
     2. Assert **zero unintended visible overlays/modals/drawers** on initial cold render (`[role="dialog"], dialog, [aria-modal="true"], .modal, .drawer, .overlay, .backdrop, .popover` must be hidden until explicitly opened).
     3. Verify `document.documentElement.scrollWidth <= window.innerWidth` at **both `390×844` mobile and `1440×900` desktop** viewports across every tab/view.
   - **Semantic CSS Tokenization:** Require semantic `:root { --* }` CSS custom properties on greenfield UI stylesheets instead of scattered hardcoded colors.
   - **Reference Design Fidelity:** When a target design mockup or reference screenshot is supplied with the task, inspect it directly and verify layout structure, hierarchy, and visual fidelity before sign-off.
4. **Mobile Viewport & Simulator Verification (`--verify-mobile` / `xcrun simctl` / `adb`).**
   - Run `node hooks/glass.js --verify-mobile <file.html|http://127.0.0.1:${CREW_PORT_BASE}/...>` AND resize `chrome-devtools` to iPhone 15 Pro (`390×844`) alongside `1440×900` desktop to audit HID checks: responsive `<meta name="viewport">`, unlabeled buttons/inputs, `<img>` `alt`, empty/broken images, `prefers-reduced-motion`, `>= 44×44px` tap targets, and **`document.documentElement.scrollWidth <= window.innerWidth` (plus `body.scrollWidth <= window.innerWidth`) across EVERY tab/view** (clicking through all tabs/nav views at `390×844`!).
   - For native iOS apps on macOS (`xcrun simctl`) or Android (`adb`), inspect the booted simulator/device state and capture a live frame.
5. **Desktop Application Verification (`--verify-desktop` / Loopback CDP / Native OS).**
   - For Electron or Chromium desktop apps, run `node hooks/glass.js --verify-desktop [port]` (defaulting to `CREW_PORT_BASE` when set in a worktree, else `9222`) to probe `http://127.0.0.1:<port>/json/list` on loopback without stealing window focus. Note: `--verify-desktop` exits `0` even when `reachable: false` (it exits `1` only on `portIsolated === false`), so confirm `"reachable": true` in the JSON output.
   - For native macOS apps, fall back to `osascript` (`System Events` accessibility tree) and `screencapture`.
   - **Mandatory Native-Desktop Interactive/Hover Overlay Audit:** Static unhovered GPU/window screenshots mask broken hover states (such as bare transparent tooltip text colliding with underlying charts or UI). Native-desktop verification MUST pair live screenshots with either active hover/overlay triggering (pointer hover or programmatic overlay capture) or a full source-wide Variant Search audit across every tooltip, popover, dropdown, context menu, and flyout styling site confirming explicit opaque or contrast-verified surface containers (zero transparent bare-text overlays).
6. **Cold-Start CLI Execution Proof & `.hipster.json` Sign-Off.**
   - Execute real CLI entry points (`node scripts/install-all.js --dry-run`, `npm test`, and subcommands) in the isolated worktree, verify exit code `0`, and paste verbatim stdout/stderr + exit code into `[HIPSTER-VERIFIED]`.
   - Record the sanitized proof summary in `.hipster.json` (`glassStatus`, `liveProofs`).

## On-Demand Verification Engines

- **Live-glass matrix:** `node engine/live-glass.js --html <file.html> --json` (or `--url http://127.0.0.1:${CREW_PORT_BASE}/... --json`) for 5-state × desktop/mobile × light/dark verification (`<= 8 KiB` JSON).
- **Contrast, SVG & CLI proof:** `node engine/contrast-svg-cli.js --contrast <fg> <bg> --json`, `--lint-svg <path> --json`, or `--cli-proof --cmd <bin> --args-json '[...]' --json`.
- **Rendered deck/doc gate:** `node engine/doc-visual-audit.js <file.pptx|docx|pdf> --json` for brand adherence plus rendered blank-page and margin-clipping checks.

## Mandatory Sign-Off Envelope

End every verification reply with raw verbatim proof (pasted, not summarized):

```text
[HIPSTER-VERIFIED id=<task-id> surface=<browser-dom|pptx-ooxml|docx-ooxml|pdf|mobile-cdp|desktop-cdp|vm.Script|cli> port=<CREW_PORT_BASE|n/a> round=<1-3>/3 verifier_family=<cross-family|single-family> status=<PASS|FAIL>]
<1-2 sentence summary of what was compiled, audited, rendered, and executed on the live surface>

User flow verified: <exact user journey, deliverable, or command exercised>
Friction removed: <what friction, brand drift, AI slop, or blind spot was eliminated>
Glass/CLI proof:
- Command: `<exact command executed in isolated worktree>`
- Port binding: `<CREW_PORT_BASE=<port> | static-file | cli-only>`
- Exit code: `<exact numeric exit code>`
- Verbatim output:
```text
<raw pasted stdout/stderr from the worktree — never paraphrased or summarized>
```
```

If `status=FAIL` on `round=1/3` or `2/3`, append structured failure context (`Expected · Saw · Fence · Dead Ends[]`). If `status=FAIL` persists on **`round=3/3`**, stop the review↔fix loop (`INV-LLM-07`) and escalate a single `[CREW-PUSHBACK id=PB-<NN> from=hipster severity=critical]` card.
