# ScreenSquire — Project Guide for Gemini

ScreenSquire is an in-app AI coding assistant that lets a developer capture screenshots, regions, clips, and live DOM/React/Vue/console/network state from a running app and send them to a local ACP-compatible coding agent.

## Architecture Overview

Zero-build pure ESM (`"type": "module"`), targeting **Node >= 22** with minimal dependencies (`ws`, `modern-screenshot`, optional peer `vite`).

```
bin/cli.js          CLI entrypoint (`start`, `init`, `shot`, `clip`, `token`)
src/
  hub.js            HTTP + WebSocket server, static widget asset serving, REST & WS API
  vite.js           Vite dev-only plugin (mounts hub at `/__screensquire`, injects widget)
  vite.d.ts         Type declarations for `screensquire/vite`
  chat.js           Conversation state, ACP session lifecycle, per-turn git snapshots/diffs
  acp.js            Minimal ACP v1 JSON-RPC client over stdio (`AcpAgent`, `askOnce`)
  agents.js         Built-in ACP harness registry + PATH/executable detection (`getInstalledAgents`)
  config.js         Config loading (`screensquire.config.json`), user prefs & dictation config merging
  dictation.js      OpenAI-compatible `/audio/transcriptions` client + contained headless ACP cleanup
  captures.js       Data-URL parsing, `.screensquire/captures/` persistence, listing, measurement & symlink-safe pruning (limits + deleted-chat orphan cleanup)
  git.js            Branch switching, commit/push, git-tree turn snapshots, inline edits, safe revert
  history.js        `.screensquire/chats/` listing and search with mtime caching
  prompt.js         Prompt assembly with randomized data tags (`<app-data-*>`) against prompt injection
  sourcemap.js      Resolves element sources and stack traces to project files through Vite's module graph (with HMR history) and local `.map` files (`createSourceResolver`)
widget/
  widget.js         Shadow DOM UI (FAB, chat panel, history, diff/hunk editor, git sheets, settings, dictation)
  capture.js        Screen sharing (`getDisplayMedia`), DOM fallback (`modern-screenshot`), region crop, clip recording
  context.js        Console/network/action recorders + live redacted problem feed (`onProblem`, `getProblems`, `latestProblemId`) + React/Vue fiber inspection + state collection
  triage.js         Runtime problem grouping (`problemSignature`, `createProblemStore`), FAB error badge + diagnostics strip with "Attach & fix" (`createTriage`)
  layout.js         Floating/docked panel layout, resize handles and size limits (`attachPanelLayout`, `effectiveDimensions`)
  verify.js         Post-edit verification on `changes` cards: runtime health status, finding the target again, scroll tracking, Before/After Compare (`createVerifyStore`, `createVerifyBar`, `openCompare`)
  diff.js           Unified diff hunk parser + safe hunk splicing (`parseHunks`, `extractHunkForEdit`, `applyHunkEdit`)
  stack.js          Pure stack trace parser for Chromium, Firefox and Safari, shared with `src/sourcemap.js` (`parseStackLine`, `parseStackFrames`)
  prefs.js          Shared preferences schema, theme list, shortcut combo parsing/formatting
  redact.js         Secret redaction and bounded serialization (`toPlain`, `redactText`)
  mark.jpeg         256×256 circular-cropped button artwork
  mark.svg          Legacy placeholder SVG
test/
  *.test.js         `node:test` suites covering agents, dictation, diff, git, hub, and theme contrast
  fake-agent.js     Mock ACP stdio agent used across hub/git/dictation tests
```

## Key Invariants & Guardrails

- **Static widget assets**: Every browser module/image served by the hub must be explicitly listed in `FILES` in `src/hub.js` and included via `"files"` in `package.json` (`bin`, `src`, `widget`).
- **Shadow DOM & XSS safety**: `widget/widget.js` mounts inside an open Shadow DOM (`[data-screensquire]`) and builds all DOM nodes via `h(...)` using `textContent` — never `innerHTML` with untrusted/agent text.
- **Theme & Accessibility**: `test/theme.test.js` enforces **WCAG AA (>= 4.5:1)** contrast across `--bg`, `--soft`, and `--deep` for both dark and light themes, and forbids legacy amber/charcoal/hardcoded diff hex colors. Always use CSS custom properties (`var(--bg)`, `var(--text)`, `var(--dim)`, `var(--line)`, `var(--soft)`, `var(--deep)`, `var(--act)`, `var(--link)`, etc.).
- **Security boundaries**:
  - Hub binds to `127.0.0.1` and validates `Host` and `Origin` against loopback + `allowedHosts`.
  - Non-local/proxied clients must pair with the token from `~/.config/screensquire/token`.
  - Secrets are redacted in `widget/redact.js`, secret-like files (`LIKELY_SECRET` in `src/git.js`) are unticked on commit and blocked from inline diff/edit.
  - Dictation API keys live in `~/.config/screensquire/dictation.json` (mode `0600`), scoped per server origin, never sent to the browser (`publicDictation` only exposes `hasKey`), and `SCREENSQUIRE_STT_API_KEY` is stripped from spawned ACP agents in `src/acp.js`.
  - Dictation cleanup runs `askOnce` inside an empty temp directory with `onTool: 'abort'` and validates output against prompt-injection/answering heuristics in `src/dictation.js`.
  - Source resolution (`src/sourcemap.js`) never uses the network: remote `sourceMappingURL`s are ignored, and `http(s)` frames only count from the page's origin or Vite's own. Every path must be inside `cwd` after `realpathSync`, and secret files are refused by both the requested and the real path.
  - `source`, `mappedDetail` and `mappedText` in a capture are written by the hub only. Whatever the page sent under those names is stripped first (`stripEnrichedSources`), so no home folder ends up in them.
  - A line number is only reported if a source map, framework metadata or an identical file on disk proves it; otherwise only the file is.
- **Git safety**: Turn snapshots, diffs, and reverts use temporary `GIT_INDEX_FILE` indexes so the user's real git staging area is never disturbed.

## Commands

- Run all tests: `pnpm test` (`node --test test/*.test.js`)
- Run a single test file: `node --test test/dictation.test.js`
- Start standalone hub: `pnpm start` (`node bin/cli.js`)

## Conventions

- Keep dependencies minimal; prefer Node 22 built-ins (`node:test`, `node:assert/strict`, `node:util` `parseArgs`/`parseEnv`, native `fetch`/`FormData`).
- When adding user-facing UI in `widget/widget.js`, verify both dark and light themes and keyboard/focus accessibility.
- Run `pnpm test` after any change and keep all suites green.
