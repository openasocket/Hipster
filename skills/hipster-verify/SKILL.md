---
name: hipster-verify
description: >
  Live-glass E2E browser, mobile viewport/simulator, desktop CDP, inline
  <script> vm.Script compilation, and CLI execution verifier for websites,
  applications, and CLIs. Refuses mocked unit tests alone—compiles generated
  HTML scripts, renders live DOM & mobile viewports via Headless Chrome CDP or
  Chrome DevTools MCP, audits art-agnostic HID/website health (broken images,
  headings, reduced motion, placeholder AI slop), probes Electron/OS desktop
  surfaces, executes real CLI entry points, updates .hipster.json liveProofs,
  and emits [HIPSTER-VERIFIED].
argument-hint: "[target-file-or-url] [--dom|--mobile|--desktop]"
---

# Hipster Verify (`Slick Sammy` — Branch 3: Live-Glass Browser, Mobile, Desktop & Terminal Proof)

Verify that user-facing websites, HTML templates, web apps, mobile viewports, desktop surfaces, and CLI binaries actually compile, render, and run on the real surface before any task is marked delivered.

## Steps

1. **Inline `<script>` Compilation Gate (`vm.Script`).**
   - Run `node hooks/glass.js --verify [path]` on every generated or modified `.html` file and template generator.
   - Confirm every inline `<script>` block compiles cleanly via Node's `new vm.Script()` with zero syntax errors, unescaped template-literal newlines, or unclosed quotes.
2. **Browser Live-DOM Verification (`--verify-dom` / `chrome-devtools-mcp`).**
   - Run `node hooks/glass.js --verify-dom <file.html|url>` (zero-dependency Headless Chrome `--headless=new` DOM dump & uncaught `console.error` trap at `1440x900`).
   - Confirm art-agnostic structural & HID health on both websites and applications: valid `<title>` and `<h1>` hierarchy, zero empty/broken `<img>` sources, zero placeholder AI-slop text (`Lorem ipsum`, boilerplate taglines), accessible button/input labels, `<img>` `alt`, and `prefers-reduced-motion` support.
   - When `chrome-devtools-mcp` is active in the harness, inspect interactive drawer toggles (`▸`/`▾`), adaptive light/dark polarity contrast, network waterfalls, accessibility trees (`a11y-debugging`), and Core Web Vitals (`debug-optimize-lcp`).
3. **Mobile Viewport & Simulator Verification (`--verify-mobile` / `xcrun simctl` / `adb`).**
   - Run `node hooks/glass.js --verify-mobile <file.html|url>` to render at iPhone 15 Pro (`390x844 @3x` mobile user-agent) and audit HID checks: responsive `<meta name="viewport">`, unlabeled buttons/inputs, `<img>` `alt`, empty/broken images, `prefers-reduced-motion`, `>= 44×44px` tap targets, and zero horizontal overflow.
   - For native iOS apps on macOS (`xcrun simctl`) or Android (`adb`), inspect the booted simulator/device state and capture a live frame.
4. **Desktop Application Verification (`--verify-desktop` / Loopback CDP / Native OS).**
   - For Electron or Chromium desktop apps, run `node hooks/glass.js --verify-desktop [port]` to probe `http://127.0.0.1:<port>/json/list` on loopback without stealing window focus.
   - For native macOS apps, fall back to `osascript` (`System Events` accessibility tree) and `screencapture`.
5. **Cold-Start CLI Execution Proof & `.hipster.json` Sign-Off.**
   - Execute real CLI entry points (`node scripts/install-all.js --dry-run`, `npm test`, and subcommands) in a child process and verify exit code `0`.
   - Record the proof in `.hipster.json` (`glassStatus: "verified-live-dom" | "verified-live-mobile" | "verified-live-desktop" | "verified-live-cli"`, `liveProofs`).

## Mandatory Sign-Off Envelope

End every verification reply with:

```text
[HIPSTER-VERIFIED id=<task-id> surface=<browser-dom|mobile-cdp|desktop-cdp|vm.Script|cli> status=<PASS|FAIL>]
<1-2 sentence summary of what was compiled, rendered, and executed on the live surface>

User flow verified: <exact user journey or command exercised>
Friction removed: <what friction, AI slop, or blind spot was eliminated>
Glass/CLI proof: <exact vm.Script / Headless Chrome DOM / Mobile / Desktop CDP / CLI command proof>
```
