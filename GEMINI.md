# ScreenSquire — Project Guide for Gemini

ScreenSquire is an in-app AI coding assistant that lets a developer capture screenshots, regions, clips, and live DOM/React/Vue/console/network state from a running app and send them to a local ACP-compatible coding agent.

## Architecture Overview

Zero-build pure ESM (`"type": "module"`), targeting **Node >= 22** with minimal dependencies (`ws`, `modern-screenshot`, optional peers `vite`, `next` and `react`).

```
bin/cli.js          CLI entrypoint (`start`, `proxy <target> [-- <cmd>]`, `init`, `shot`, `clip`, `token`, `mcp`; `--next-dist-dir` for `start` and `proxy`)
src/
  hub.js            Hub coordinator: shared state, host/origin/token guards, chat lifecycle, teardown order (`createHub`, `startHub`). The `hub-*.js` parts get what they need as arguments and never import `hub.js` or each other
  hub-storage.js    Deleted-chat lease records, capture pruning, diagnostics (`createHubStorage`)
  hub-mcp.js        MCP policy watcher, live-page routing and call budgets, ACP auto-attach, self-test (`createHubMcp`)
  hub-http.js       Static widget assets (`WIDGET_FILES`), companion page, REST, `/mcp` and `/prefs` (`createHubHttp`)
  hub-ws.js         WebSocket handshake and dispatch, git turn lock, file edits, branch and commit actions (`createHubWs`, `publicRepo`)
  mcp.js            Zero-dependency MCP JSON-RPC 2.0 Streamable HTTP protocol engine, validation, enrichment & 64 KB serialization
  mcp-stdio.js      Concurrent stdio-to-Streamable-HTTP bridge (`screensquire mcp`) with loopback guard and TLS error classification
  report.js         Reports an agent prepares with `report_problem`: cleaning, drafts in memory, the local review page (`createReportStore`)
  registry.js       Finding the running hubs of a project: `.screensquire/hub.json` with lock, HMAC check (`registerHub`, `verifyHub`, `discoverHubs`)
  checks.js         Runs the project's configured checks after a turn, one at a time, with timeout and cancel (`createCheckRunner`)
  server-logs.js    Errors of the app's server from stderr or `POST /api/log`, matched with failed requests (`createServerLogStore`, `splitErrors`)
  log-redact.js     Secret redaction for program output (`redactLogText`, `collectEnvSecretValues`, `stripAnsi`)
  process-group.js  Signals for a child process and all it has started (`signalGroup`, `groupGone`)
  vite.js           Vite dev-only plugin (mounts hub at `/__screensquire`, injects widget)
  vite.d.ts         Type declarations for `screensquire/vite`
  proxy.js          Dev proxy for any dev server: hub at `/__screensquire`, byte-preserving streaming HTML injection, CSP relaxation, header rewriting, upgrade tunnels, the dev server as a child process (`startDevProxy`)
  next.js           Next.js 15/16 config wrapper, dev only (`withScreenSquire`, `closeNextHub`): one hub for all processes of `next dev`
  next.d.ts         Type declarations for `screensquire/next`
  next-script.js    `<ScreenSquire />` for server and client bundles; no Node imports, literal `process.env.*` expressions
  next-script.d.ts  Type declarations for `screensquire/next/script`
  chat.js           Conversation state, ACP session lifecycle, per-turn git snapshots/diffs, follow-up queue (`enqueue`, `drainQueue`, `MAX_QUEUE`)
  acp.js            Minimal ACP v1 JSON-RPC client over stdio (`AcpAgent`, `askOnce`)
  agents.js         Built-in ACP harness registry + PATH/executable detection (`getInstalledAgents`)
  config.js         Config loading (`screensquire.config.json`), user prefs & dictation config merging
  dictation.js      OpenAI-compatible `/audio/transcriptions` client + contained headless ACP cleanup
  captures.js       Data-URL parsing, `.screensquire/captures/` persistence, listing, measurement & symlink-safe pruning (limits + deleted-chat orphan cleanup)
  git.js            Remote parsing, git error sanitization, branch switching, commit/push, git-tree turn snapshots, inline edits, safe revert
  history.js        `.screensquire/chats/` listing and search with mtime caching
  prompt.js         Prompt assembly with randomized data tags (`<app-data-*>`) against prompt injection
  sourcemap.js      Resolves element sources and stack traces to project files through Vite's module graph (with HMR history), local `.map` files and Next.js's build folder (`createSourceResolver`)
widget/
  widget.js         Loader: starts recording, then loads `app.js`, at most once per page and never in a frame of a proxied page (`data-proxy`)
  app.js            Shadow DOM shell: theme CSS, state, connection and `receive(m)`, chat rendering, composer, follow-up strip, history, shortcuts. Builds the five parts below in a fixed order; none of them calls what it is given while being built, and none imports `app.js`
  fab.js            Floating button: placement, dragging, attention state, approval and completion popovers (`createFabController`)
  git-ui.js         Change cards, inline hunk editor, revert, branch bar, New Branch and Commit sheets (`createGitUi`)
  settings.js       Settings sheet, MCP setup and self-test sheet, help tips (`createSettingsUi`, `createHelpTips`)
  dictation.js      Speech server setup, microphone menu, recording, transcription and text insertion (`createDictationUi`)
  captures-ui.js    Screen, region, element, clip, explicit flow, paste and instant replay captures, MCP/user capture slots, checking a turn's result (`createCapturesUi`)
  capture.js        Screen sharing (`getDisplayMedia`), DOM fallback (`modern-screenshot`, with clone-only `maskTyped`), region crop, clip recording
  context.js        Console/network/action recorders (`onAction`) + live redacted problem feed (`onProblem`, `getProblems`, `latestProblemId`) + API errors in 2xx JSON responses (`detectJsonApiError`) + safe action locators + `getReplaySnapshot` + React/Vue fiber inspection + state collection (`includeProps`)
  flow.js           Instant replay and explicit flow recording, pure: timelines from recorded buffers, keyframe pruning, window reslicing, summary and composer prompts (`buildReplayTimeline`, `buildRecordedFlow`, `pruneKeyframes`, `resliceReplayContext`, `buildRegressionTestPrompt`, `buildMcpReplayPrompt`)
  triage.js         Runtime problem grouping (`problemSignature`, `createProblemStore`), FAB error badge + diagnostics strip with "Attach & fix" (`createTriage`)
  audit.js          Accessibility and layout audit: ten rules in time slices, accessible names, contrast, groups, fingerprints for before/after a turn (`runAudit`, `describeFindings`, `toAuditContext`, `diffFingerprints`). The rule table is in `prefs.js`, as the hub needs it too
  audit-ui.js       The audit overlay: outlines, list with sources, Show, Attach & fix (`createAuditUi`)
  layout.js         Floating/docked panel layout, resize handles and size limits (`attachPanelLayout`, `effectiveDimensions`)
  verify.js         Post-edit verification on `changes` cards: runtime health status, finding the target again, scroll tracking, Before/After Compare (`createVerifyStore`, `createVerifyBar`, `openCompare`)
  diff.js           Unified diff hunk parser + safe hunk splicing (`parseHunks`, `extractHunkForEdit`, `applyHunkEdit`)
  stack.js          Pure stack trace parser for Chromium, Firefox, Safari and Python, and text and path normalizing for grouping, shared with the hub (`parseStackLine`, `parseStackFrames`, `normalizeText`, `normalizedPathname`)
  mcp.js            Browser-side live-page MCP tool executor (10 read/interactive tools including `audit_page` and `replay_flow`; the 11th, `report_problem`, is answered by the hub and never reaches the page; same-origin + hub-base guards, open shadow DOM walker)
  picker.js         Element picker: numbered pins with notes, one or many per pick, wheel scrolling through its shield, Pause and Style (`pickElement`, `deepElementAt`, `isOnScreen`)
  style-editor.js   Live style preview: property list and validation, deltas, `sanitizeStyleEdits` (shared with the hub), override stylesheets, animation pause, the panel (`createStyleOverrides`, `createAnimationPauser`, `createStyleEditorPanel`)
  prefs.js          Shared preferences & MCP policy schema (`resolveEffectiveMcp`), theme list, shortcut combo parsing/formatting
  annotate.js       Annotation editor: box, arrow, pen, numbered callouts, Solid/Blur redaction (`annotateImage`, `applyRedactionsToImage`)
  report.js         The GitHub issue about ScreenSquire itself: text, shortening and prefilled address, pure, shared with the hub (`buildIssue`, `describeBrowser`)
  redact.js         Secret redaction, bounded serialization (`toPlain`, `redactText`) and cleaning the context of redacted captures (`scrubRedactedContext`, `buildRedactedContext`)
  mark.svg          256×256 vector SQ emblem for the floating button
test/
  *.test.js         `node:test` suites covering agents, dictation, diff, git, hub, and theme contrast
  fake-agent.js     Mock ACP stdio agent used across hub/git/dictation tests
```

## Key Invariants & Guardrails

- **Static widget assets**: Every browser module/image served by the hub must be explicitly listed in `WIDGET_FILES` in `src/hub-http.js` and included via `"files"` in `package.json` (`bin`, `src`, `widget`).
- **Shadow DOM & XSS safety**: `widget/app.js` (loaded by `widget/widget.js`) mounts inside an open Shadow DOM (`[data-screensquire]`). It and its UI modules build all DOM nodes via `h(...)` using `textContent` — never `innerHTML` with untrusted/agent text.
- **Theme & Accessibility**: `test/theme.test.js` enforces **WCAG AA (>= 4.5:1)** contrast across `--bg`, `--soft`, and `--deep` for both dark and light themes, and forbids legacy amber/charcoal/hardcoded diff hex colors. Always use CSS custom properties (`var(--bg)`, `var(--text)`, `var(--dim)`, `var(--line)`, `var(--soft)`, `var(--deep)`, `var(--act)`, `var(--link)`, etc.).
- **Security boundaries**:
  - Hub binds to `127.0.0.1` and validates `Host` and `Origin` against loopback + `allowedHosts`.
  - Non-local/proxied clients must pair with the token from `~/.config/screensquire/token`.
  - Secrets are redacted in `widget/redact.js`, secret-like files (`LIKELY_SECRET` in `src/git.js`) are unticked on commit and blocked from inline diff/edit.
  - Redacted captures: `baseImage`, `baseThumb` and `baseContext` stay on the draft and are never sent; the context is always scrubbed again from `baseContext`; `pickPrimaryTarget` keeps only the redacted image; the hub adds no `pushedState`; and Compare/Recapture attach a new capture only after the user has confirmed the mapped redactions in the editor. **Solid** is the default style on every open. Never call **Blur** safe for secrets.
  - Dictation API keys live in `~/.config/screensquire/dictation.json` (mode `0600`), scoped per server origin, never sent to the browser (`publicDictation` only exposes `hasKey`), and `SCREENSQUIRE_STT_API_KEY` is stripped from spawned ACP agents in `src/acp.js`.
  - Dictation cleanup runs `askOnce` inside an empty temp directory with `onTool: 'abort'` and validates output against prompt-injection/answering heuristics in `src/dictation.js`.
  - Source resolution (`src/sourcemap.js`) never uses the network: remote `sourceMappingURL`s are ignored, and `http(s)` frames only count from the page's origin or Vite's own. Every path must be inside `cwd` after `realpathSync`, and secret files are refused by both the requested and the real path.
  - `source`, `mappedDetail` and `mappedText` in a capture are written by the hub only. Whatever the page sent under those names is stripped first (`stripEnrichedSources`), so no home folder ends up in them.
  - The same goes for `actions`, `replay.timeline`, and `flow.timeline`, also for `correlated`. Of a replay or flow only the last 15 actions with a source and the last 8 stacks are resolved.
  - Typed values are never recorded: labels and locators skip form fields, editors and ARIA text fields (`safeVisibleText`), explicit flow keyframes and `replay_flow` final screenshots mask typed fields in DOM clones (`maskTyped: true`) with `includeProps: false` on flow captures, and a request preview has the shape of a body only (`toShapePreview`), on failed requests only.
  - Responses with a 2xx status are read from a clone, only if they are JSON, for at most 200 KB and 2 s. The first `done()` of a request sets its time; a later one only adds what the body revealed.
  - `replayRaw` and `replayWindowMs` stay on the draft and are never sent. Another window is always built from `replayRaw` and `baseContext`, with the redactions applied again.
  - A line number is only reported if a source map, framework metadata or an identical file on disk proves it; otherwise only the file is.
  - Live-Page MCP (`src/mcp.js`, `src/mcp-stdio.js`, `widget/mcp.js`): user policy lives in `~/.config/screensquire/mcp.json` (mode `0600`, failing closed to `Off` if damaged, immune to `preferences.json` resets); project/plugin `mcp` options can only restrict (intersect) user access. `POST <base>/mcp` requires `allowed(req)` + timing-safe Bearer token; `screensquire mcp` restricts `--url` to loopback by default and strips `SCREENSQUIRE_TOKEN`/`SCREENSQUIRE_TOKEN_FILE` from spawned ACP agents; presence-only sockets stay isolated from chat broadcasts and spawn zero agents; `interact_element` blocks `[data-screensquire]`, password values, and cross-origin/`target="_blank"`/`/__screensquire/` links/forms; `navigate_page` is strictly same-origin `http(s)` outside hub routes with Navigation API `canGoBack`/`canGoForward` gating; `replay_flow` checks `interact_element`/`navigate_page` policy on every step, scrubs supplied values from errors and correlated paths, and uses `_maskTyped: true` for its optional final screenshot; all MCP responses sanitize keys and values via `sanitizeText` and drop `selectorSteps` rather than emitting corrupted selectors.
  - Dev proxy (`src/proxy.js`): targets are loopback only unless `allowRemoteTarget`; `Host` (and `Origin` on upgrades) is checked before anything is forwarded, against DNS rebinding; `x-screensquire-proxy` and a check of its own port stop loops; TLS certificates are always verified; a refused upgrade closes the connection.
  - The proxy shows the dev server one identity: `Host`, `Origin` and `Referer` are rewritten together, and `X-Forwarded-Host`, `X-Forwarded-Proto` and `Forwarded` are removed. Redirects become relative, with `/.` before a path that starts with `//`, so they cannot leave the origin.
  - HTML is only changed in top-level documents, never in frames, fetches or fragments. A policy that already allows `'self'` never gets a nonce, which would switch off its `'unsafe-inline'`.
  - `GET <base>/api/identify` proves with an HMAC over nonce and project fingerprint that a hub has the user's token and serves that project. `src/next.js` uses it to probe a taken port and never sends the Bearer token there.
  - `withScreenSquire` acts in `phase-development-server` only. `SCREENSQUIRE_NEXT_HUB_URL` counts only with a matching `SCREENSQUIRE_NEXT_HUB_PROJECT` and a loopback URL. Both, and `NEXT_PUBLIC_SCREENSQUIRE_URL`, are removed from the environment of agents in `src/acp.js`.
  - Files in Next.js's `distDir` are read for their source maps only and never reported as source files. `turbopack:///[project]/` is also looked up from the folders above `cwd`, but only files inside `cwd` count.
  - Hub discovery (`src/registry.js`): `.screensquire/hub.json` is an untrusted hint. Only loopback URLs count, and the Bearer token is sent to a hub only after `verifyHub`. `screensquire mcp` checks this before every message, and repeats a request only if it certainly never arrived.
  - Checks (`src/checks.js`): the page names check ids only and never sees `command`, `args` or `env` (`publicChecks`). `NESTED_VARS` and `SECRET_VARS` are stripped. No check may still run when a turn's snapshot is taken or a git action starts.
  - Program output (`src/log-redact.js`) is redacted on whole lines and **before** it is cut, then goes through `sanitizeText`.
  - Server errors (`src/server-logs.js`): `trustLocalLines` is only for text the hub has read itself. A `server` problem from the page is replaced by the hub's own record, found by `(hubInstanceId, serverId)`, or else treated as any browser text. `serverError` goes to joined chats only (`broadcastChat`).
  - `screensquire proxy -- <cmd>`: the child leads its own process group. Signal handlers are installed before it starts, and closing the proxy ends the whole group.
- **Live styles** (`widget/style-editor.js`): a preview never writes to `el.style`, to the app's own stylesheets or to source files. It is a stylesheet of its own per document or open shadow root, matched by `data-ss-se`. The original picture and the old values are taken with **all** overrides suspended, once per element, and only one such capture runs at a time. Every way out of a pick (add, cancel, failure, `pagehide`) must remove the sheets and attributes and resume only the animations the pauser has stopped itself.
- **Style changes in a message**: `pickedElement.styleEdits` comes from the page, so `src/prompt.js` passes it through `sanitizeStyleEdits` and puts it inside the data tags. The user has typed the values, so a redaction does not scrub them. A target with `pageOnly` is always captured from the page, never from a shared screen, also by Compare and Recapture.
- **Audit** (`widget/audit.js`): it only reads the page, and prefers no finding to a wrong one; what cannot be proven goes into `undetermined`. `message`, `title` and prompts are fixed wording with numbers, never text of the page. Live elements leave only through `toAuditContext`. All work is done in generators that yield, so no task gets long, and a cancelled audit has no findings. `auditFindings[].source` is written by the hub only, and its instances are scrubbed by a redaction like other elements (`box: null` counts as covered).
- **Audit after a turn** (`widget/captures-ui.js`): the baseline must be older than the edit, so it is cancelled when the card arrives. `sessionStorage` holds hashes and numbers only. An incomparable pair (route, width, color scheme, limited scan) shows nothing.
- **Reports about ScreenSquire** (`src/report.js`, `widget/report.js`): ScreenSquire never submits one and holds no GitHub credential. The agent submits with its own access, and only when the user has asked or agreed; the fixed wording of the tool says so and holds no text of the report. Text is cleaned before it is cut, and *What happened* is cut last. `/report/<id>` is handled before the CORS headers and only for `isDirectLocal` requests without an `Origin`. Settings fills in versions only.
- **Kept verification** (`item.verify` in `src/chat.js`): at most 16 KB per card, never `baseImage`. `verifyUpdate` counts only for the newest card and with its `watchToken`. `healthStale` and `checksStale` are cleared separately, each by its own new result.
- **Follow-up queue** (`src/chat.js`): the hub owns it, in memory only. At the end of a turn the order is `save()`, pause decision, `queue` broadcast, `status` broadcast, because the page decides on `status` whether the next message is about to start. It goes on by itself only after `end_turn` and while `canDrain()` (hub open, no git action). A new message never lifts the pause of an idle chat. A message that did not reach the transcript goes back to the front. The page keeps a copy (`pendingEnqueues`) until the hub has confirmed the id.
- **Closed panel**: the approval popover (`widget/fab.js`) never takes the focus, offers **Allow** only for one short line that is fully visible, and ignores clicks on it for 350 ms. A tab with the panel closed joins its chat (which starts an agent) only if `needsChat()` (`widget/app.js`).
- **Git safety**: Turn snapshots, diffs, and reverts use temporary `GIT_INDEX_FILE` indexes so the user's real git staging area is never disturbed.
- **Any git remote**: `parseRemote` (`src/git.js`) recognizes providers by exact host, never by substring; other hosts are `generic`, and local paths give `null`. All of them can be pushed to. `commitWebUrl` is only used after a push that succeeded, and gives no link for unknown hosts.
- **Git errors and paths**: `publicRepo` (`src/hub-ws.js`) drops `root` before the repository is sent to the page. Git errors reach the page only through `sanitizeGitError` / `publicGitError`, which work on the uncut output (`error.rawMessage`). They remove URL userinfo before cutting, token-like HTTP(S) credentials of the configured remotes, and the paths and `file://` URLs of the project, worktree, local remotes and home folder, at safe boundaries only. The context for this is read after an error, so successful actions start no extra git processes.

## Commands

- Run all tests: `pnpm test` (`node --test test/*.test.js`)
- Run a single test file: `node --test test/dictation.test.js`
- Start standalone hub: `pnpm start` (`node bin/cli.js`)

## Conventions

- Keep dependencies minimal; prefer Node 22 built-ins (`node:test`, `node:assert/strict`, `node:util` `parseArgs`/`parseEnv`, native `fetch`/`FormData`).
- When adding user-facing UI in `widget/app.js` or its UI modules (`widget/fab.js`, `widget/git-ui.js`, `widget/settings.js`, `widget/dictation.js`, `widget/captures-ui.js`; not in the loader `widget/widget.js`), verify both dark and light themes and keyboard/focus accessibility.
- Run `pnpm test` after any change and keep all suites green.
