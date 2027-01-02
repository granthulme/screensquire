# Implementation notes

## Capture lifecycle and diagnostics

Decisions made where `docs/plans/capture_lifecycle_diagnostics_plan.md` was ambiguous or silent.

### Capture storage

- **Any path check failure other than "not found" counts as `unsafe_path`.** For example, a `.screensquire` folder that may not be entered. The plan only defines symlinks and non-directories; nothing is removed either way.
- **Deletion records are written to a temporary file and renamed into place**, so another hub never reads half a record and a symlink in its place is not followed.
- **A rewritten record keeps its original owner.** After a failed removal, claiming it for the current hub would mark it as restorable and stop the retry.
- **`force: true` also cancels the scheduled prune**, because the manual one replaces it. The debounce is in the scheduling, so there was nothing else to bypass.
- **Captures that failed to be removed as orphans are not tried again under the limits in the same run.** They still count towards the totals.
- **An unreadable chats folder stops the prune** (reported by **Prune now**). Otherwise captures in use would look unreferenced.
- **The prune after a message is scheduled in the hub's `prompt` handler**, so `Chat` needs no link to the hub.
- `captures.js` also exports `pruneResult` (the standard result shape) and `exceedsLimits`, shared by the hub and `pruneCaptures`.

### Connection test

- **Status colors overlap in the plan.** A failed test is always an error (`--bad`), even if the key was withheld. A successful test with a withheld key is neutral (`--dim`), as in the plan's verification section, even if the model was found.
- Local problems in the form, such as an invalid URL, use the same status line.

### Settings

- **Diagnostics is the last section**, after the shortcuts and their reset button.
- If Settings was opened without a connection, diagnostics are requested again when the chat reconnects.
- **Test connection** and **Prune now** get the keyboard focus back after being disabled, unless it moved elsewhere.

### Verification

- `pnpm test` passes (84 tests).
- **Not done:** the manual check of the widget in a browser (both themes), and the try-out in a real Vite project. Running a browser needed approval that was not available. No test runs `widget/widget.js`; the theme test only reads its colors.
- The speech server used in `test/dictation.test.js` now drops idle connections when it closes. They held up the suite for several seconds.

### Found, not changed

- If the hub closes after a message is accepted but before the agent has it, `Chat.prompt()` can still start a new agent after the close (from reading the code). This was so before these changes. It is the likely cause of one test run that hung; the new tests now wait until the agent has the message.

### Rollout

- Nothing was committed, pushed or opened as a pull request. The plan lists those under rollout.

## Element picker and annotation

Decisions made while implementing `docs/plans/element_picker_annotation_plan.md`, where the plan was silent or ambiguous.

### Picker

- **Selectors across shadow roots** are joined with ` > ` like any other step, e.g. `#card > button`. They read well but cannot be passed to `querySelector`. An id or test id inside a shadow root ends the search in that tree only, and the five-step limit counts per tree, so the host is always included.
- **Keys released after a pick.** All key listeners go when the picker ends, as the plan says. The `keyup` of the Enter or Esc that ended it can therefore still reach capture listeners of the app.
- **Ctrl and Meta combinations** are checked before the picker's own keys, so Ctrl+Enter does not pick.
- **A click with nothing highlighted** (empty page) is ignored and picking goes on.
- **`context.region`** is the exact, unrounded crop rectangle. `pickedElement.box` is rounded.
- **Errors** are shown in the chat box like every other capture error, so they are not visible while the chat is closed.
- **Vue traversal** also follows `suspense.activeBranch` and the nodes between a fragment's children, so fewer fields are missed by the secret check.

### Annotation

- **The canvas keeps the image's own resolution** and is only scaled by CSS, so a resize never redraws at another scale. Small images are enlarged to fit, without a limit.
- **Undo does not bring back cleared marks.** Cancel does.
- **Tab stays inside the editor's toolbar**, which the plan asked for only in the picker.
- **One mark** gives "this mark is not part of the app"; the plan only spelled out the plural. Freehand lines are called "freehand strokes".

### Widget

- **The composer toolbar was tightened** (smaller icons and gaps, wrapping on narrow screens). With a fifth button it no longer fitted the 390px panel and pushed Send out of view.
- **`inOverlay()`** is the one place that sets `modalActive`, for the picker, the annotation editor and region selection.

### Tests

- The end-to-end suite also covers the modal dialog message and the toolbar width.
- `/dom.js`, `/picker.js` and `/annotate.js` are tested on a standalone hub, and in the end-to-end suite under `/__screensquire`.

## Resizable and dockable panel

Decisions made while implementing `docs/plans/resizable_dockable_panel_plan.md`, where the plan was silent, ambiguous or inconsistent.

### Layout

- **The 70% height cap is computed as `vh * 7 / 10`.** The plan's `Math.floor(vh * 0.7)` gives 489 for a 700px window because of floating point, while its test plan expects 490.
- **`clampInt` lives in `prefs.js`** and is exported, because both `cleanPrefs()` and `layout.js` need it.
- **A panel mode must be a string.** `Object.hasOwn` alone would accept `['dock-left']`.
- **Arrow keys with Ctrl, Alt or Meta are ignored** on the handles, as on the floating button, so browser shortcuts keep working.
- **A second pointer is ignored** while a handle is held.
- **The edge highlight stops before the rounded corners.** The corner handle has none of its own; during any drag both edges are highlighted.

### Widget

- **`applyPrefs()` syncs the layout after redrawing Settings**, so the size shown there stays that of the drag when preferences arrive from another tab.
- **`updateDockBtn()` also decides whether the button is hidden**, so entering and leaving the floating window only has to call it.

### Verification

- `pnpm test` passes (96 tests) and `pnpm test:e2e` passes (16 tests).
- **Not done:** the manual look at both themes in a desktop browser, including the new icons and the handle highlights. The script for it needed approval that was not available.
- **Not tested:** entering and leaving the floating window (Document Picture-in-Picture). The plan has no test for it.

### Found, not changed

- **A late answer from the hub can briefly bring back an older value.** The hub sends every saved preference back to its sender. If two saves follow each other faster than that round trip, the first answer undoes the second until the second one arrives. All preferences work this way; the plan only protects a drag or key press that is still going on. With quick separate key presses on a handle over a slow connection, a step can flicker or be lost.
- **A classic scrollbar that appears without a window resize** is only taken into account at the next layout update. It matters for a docked panel in a window up to 480px wide.

## Runtime error triage

Decisions made while implementing `docs/plans/proactive_error_triage_plan.md`, where the plan was silent, ambiguous or inconsistent.

### Redaction

- **At most 64 backslashes are read before a key's quote.** The plan's `\\*` takes quadratic time on a long run of backslashes, while the plan asks for linear time.
- **A value that already is `[redacted]` is left alone**, so redacting twice changes nothing. Otherwise it would be taken for a container.

### Problem feed

- **Network summaries are cut to 160 characters** like all others. The plan gives both that limit and an uncut text.
- **The `loadend` listener on an `XMLHttpRequest` runs once.** The old one stayed on the object, so a reused request would have reported its problems several times.

### List

- **The strip shrinks when the panel is low** (`flex: 0 1 auto` with a minimum height, instead of the plan's `flex: none`). In a 360px high panel the open list pushed Send 69px out of view.
- **The badge and the list count different problems**, not occurrences. Occurrences are shown per row.
- **Dismiss all is an icon button**, so the bar fits the narrowest panel.
- **When rows change order, the focused row stays in place** and the others move around it, because a moved node loses the focus.
- **Details are hidden when they only repeat the summary.**
- **`plural()` in `widget.js` is now a function declaration**, because the button's label needs it while the module is still loading.

### Tests

- An extra end-to-end test covers focus, scroll position and open details during an error loop.

### Verification

- `pnpm test` passes (117 tests) and `pnpm test:e2e` passes (22 tests).
- The badge and the list, collapsed and open, were captured in headless Chromium in the dark theme (floating) and the light theme (docked, and floating at the smallest size).
- **Not tested:** Firefox and Safari. Their stack format is only covered by unit tests with sample stacks.

### Found, not changed

- **A secret can be missed in escaped JSON when the secret value before it ends in a backslash.** Example: `{\"password\":\"abc\\\\\",\"token\":\"sec9\"}` keeps `sec9`. The plan says an escaped string ends at a quote with exactly as many backslashes as its opening quote; here the closing quote has more, so the scan runs on into the next key. Ending it when `slashes % (2 * (esc.length + 1)) === esc.length` should cover this case and the plan's own examples. Not applied, because the plan states the rule explicitly.
- **A multi-line error message is repeated at the top of its details** in Chromium: `errorText()`, taken literally from the plan, looks for the whole message in the first line of the stack.
- **A screenshot drawn from the page can have a black thumbnail** when the page's body has a background color but is shorter than the window. From reading `frameFromPage()`, which only fills in white when the body has no color; that part was not changed.

## Post-edit visual verification

Decisions made while implementing `docs/plans/post_edit_visual_verification_plan.md`, where the plan was silent, ambiguous or incomplete.

### Capture

- **`widget/capture.js` was changed, although the plan does not list it.** The page renderer drew every scrolled pane from its top, so the plan's captures inside `overflow: auto` panes could not work without screen sharing. `restoreScrollPosition` of `modern-screenshot` is now on, for every capture drawn from the page. The library then also shifts the body by the window's scroll, which is undone. It stays off in quirks mode, where the shift would land on the body's children.

### Finding and scrolling

- **Selectors use `localName`**, not the lower-cased tag name, because names such as `linearGradient` only match as written.
- **`scrollableAncestors()` includes the element it starts from.** The middle of a region can hit the pane itself. `scrollByOffset()` skips the element, as scrolling its content does not move it.

### Card and Compare

- **While the page is checked, the status has no icon**; the plan names one only for the result.
- **Stopping a watch also shows problems still waiting in the 100 ms throttle**, not only for a card that was settling. Otherwise the last ones before the next message would be missing.
- **Compare keeps the Before image it started with**, even if newer cards take its place meanwhile.
- **The slider's frame is `content-box`**, so its border does not cut 2px off the pictures.
- `shootElement()` and Recapture share `elementDraft()`; the three card actions share `runCardAction()`.

### Tests

- The new end-to-end tests run four at a time, each with its own git project and hub.
- **`test:e2e:widget` and `test:e2e:verify`** run the two halves of the suite, for running them side by side. `test:e2e` still runs everything.

### Verification

- `pnpm test` passes (132 tests) and `pnpm test:e2e` passes (29 tests).
- The bar and Compare in both modes were looked at in headless Chromium screenshots: dark theme floating, light theme docked.
- **Not tested:** capturing through real screen sharing, the floating window (Document Picture-in-Picture), Firefox and Safari.

### Found, not changed

- **Containers with `overflow: hidden` are not put back.** `scrollIntoView()` can scroll them, for example in a carousel, but the plan only tracks `auto`, `scroll` and `overlay`.
- **Panes around slotted content are not tracked.** The plan walks up by `parentElement`, which skips a scrolling container inside the shadow root that holds the slot.

## Source resolution

Decisions made while implementing `docs/plans/source_resolution_plan.md`, where the plan was silent, ambiguous or incomplete.

### Not verified from step 0 of the plan

- **Svelte 4 and Astro 5 were not run.** Installing them in a scratch folder, and reading their source online, needed permissions this session did not have. The Svelte 4 test uses the shape written in the plan (`loc.char`, no `parent`, lines from 0), not one recorded from the compiler. The Astro test removes the attributes itself; when the real toolbar does so was not checked.
- The checks on Node's `SourceMap` and the Svelte 5 compiler are permanent tests in `test/sourcemap.test.js`. Those on Vite 8 and React 19 are covered by `test/e2e/vite-source.e2e.test.js`. Vite 5 and 6 are only covered by mock module graphs.

### Resolver

- **Libraries in Vite's cache folder are not project code**, also when `cacheDir` is outside `node_modules`. The plan only skips `node_modules`, so with the cache folder its own test prescribes, React's runtime was taken for the source of every element. The widget goes by `/deps/x.js?v=`, the hub by Vite's `cacheDir`.
- **An `http(s)` or `/@fs/` location without `rawUrl` is treated as if it had it.** Otherwise a page could pass off a transformed line as an original one.
- **A lone home folder in a path becomes `~`.** Its last part, which the plan would keep, is the user name.
- **A stack line over 1000 characters is not read**, rather than cut, because the cut could shorten its line number.
- **`async` and `new` are dropped from mapped frames**, as the plan's format has only the function name.
- **Text with spaces only counts as a location if it starts like a path or URL.** A sentence such as `at least 3 items in /home/x/a.js:3` stays part of the message, whose paths are cleaned.
- **A map without any mappings counts as no map**, so the comparison with the file on disk still applies.

### Widget

- `formatSourceLocation()` lives in `widget/stack.js`, because the widget needs it too; `src/sourcemap.js` exports it as planned.
- `copyControl()` in `widget/dom.js` holds the Copy button and its message, shared by the preview and the details.
- **Failed requests and resources are not resolved in Details**, like on the hub, so both show the same.
- `resolveSourceViaHub()` gives the answer or `null`, instead of `{ ok, data }`.

### Tests

- **The tests of retrying and of error loops run in Chromium** (`widget.e2e.test.js`), not in `sourcemap.test.js`, because they need a page.
- **The Vite server starts with the first test that needs it.** In a `before()` it also started when `test:e2e:verify` leaves out all tests of the file, and was then never stopped.

### Verification

- `pnpm test` passes (162 tests), and so do both halves of the browser suite, `test:e2e:widget` (31) and `test:e2e:verify`.
- The badge, the preview and the details were captured in headless Chromium in both themes at 320px and 1000px, and one theme of each was looked at per width. On a narrow panel a long path is cut before its line number; the details and preview have it in full in the tooltip and through **Copy**.
- **Not tested:** Firefox and Safari. Their stack format is covered by sample lines.

## Dev proxy and Next.js

Decisions made while implementing `docs/plans/dev_proxy_nextjs_plan.md`, where the plan was silent or ambiguous, or where real Next.js behaved differently.

### Different from the plan, because real Next.js needed it

- **The address of a hub on a replacement port is also written to `.screensquire/next-hub.json`.** Next 15 starts its server process with a copy of the environment made before the config was loaded, so `SCREENSQUIRE_NEXT_HUB_URL` never arrives there, and with port 4747 taken it started a second hub. The file is only a hint: the hub there must pass the same HMAC check. It is not removed, because an old one fails that check.
- **`transpilePackages` gets `screensquire` in development.** The Pages Router loads packages from `node_modules` as they are, so `NEXT_PUBLIC_SCREENSQUIRE_URL` was not filled in and `<ScreenSquire />` rendered nothing. This only showed with the packed tarball, not with the workspace link.
- **A module replaced by a Turbopack hot update gives the file only.** Its frames end in `?id=<module>` and count lines from the start of the module, not of the chunk, so the chunk's map could give a wrong line. After a reload the line is back.
- **`localhost` as a target always means both 127.0.0.1 and ::1.** `autoSelectFamily` can only try the addresses the system returns, and many systems return just 127.0.0.1.

### Proxy

- **Connections to the dev server are not reused** (`agent: false`), so none can turn out to be closed already.
- **`Transfer-Encoding: chunked` is set again on a request that came in chunked.** The plan strips it, but then Node sends the body of a `DELETE` without any framing.
- **`Expect` is removed** as well, because Node has already answered it.
- **A request line that is not a path** (`http://other/`, `//`) gets a 400.
- **Host and policy values are taken from the parsed `Host`**, not the raw header, so nothing else in it can end up in the policy.
- **Text in `<script>`, `<style>`, `<title>` and `<textarea>` is skipped** when looking for `<head>`.
- **Upgrades under `/__screensquire/` other than `/ws`** get a 404 and are not forwarded.
- **The 502 page does not reload itself.**
- **`Content-Security-Policy-Report-Only` is left alone**, so the browser may still report the widget there.

### Next.js wrapper and source maps

- **A changed `port` or `host` option closes the old hub first**, so that one process never has two.
- **The repeated `sourceRoot` check only applies to sectioned maps.** For flat maps it would break sources such as `../src/App.tsx` under the root `..`.
- **Webpack frames never look for a map of the source file**, so a stray `.map` beside it cannot add a line.
- `hostname` and `isLoopback` are now exported by `src/hub.js`, for the proxy.
- `--host` works for `start` too, since both commands load the config the same way.

### Tests

- **The two fixtures run side by side**, each with its own tests in order. The plan asks for serial runs per fixture.
- **`next16/proxy.ts` does nothing.** Turbopack also looks for a `proxy` file in the parent folders of the app and took this repository's `src/proxy.js` for the app's middleware. Installed packages are not affected.
- **`next16/next.config.mjs` turns off `agentRules` and `experimental.agentUpgrade`**, or `next dev` writes an `AGENTS.md` into the fixture.
- **Both `_document` and `_app` have `<ScreenSquire />`** in the fixtures, which also tests the guard against duplicates.
- **`pnpm install` lists `next` under the root's dependencies in the lockfile** (`autoInstallPeers`) and makes `bin/cli.js` executable. `dependencies` in `package.json` is unchanged.

### Verification

- `pnpm test` passes (222 tests), `pnpm run test:types` passes, and so does `pnpm test:e2e` (63 tests), with Next.js 15.5.31 and 16.5.3.
- The spike of step 0 was done with `next build` and the default `next dev` of both versions before the implementation. The other bundler and `next start` were first run by the end-to-end suite, because running a script for it needed approval that was not available.
- **Not tested:** Firefox and Safari, macOS and Windows, and a real HTTPS tunnel. The tunnel is simulated with its headers.

### Found, not changed

- **`screensquire shot`, `clip` and `mcp` do not know the proxy.** They call `http://127.0.0.1:<port>/api/trigger` and `/mcp`, but the proxy has its hub under `/__screensquire`. With the proxy on that port, the request goes on to the dev server, with the pairing token in its `Authorization` header. For `mcp`, pass `--url http://127.0.0.1:4747/__screensquire/mcp`; `shot` and `clip` have no such option.

## Commit and push with any git provider

Decisions made while implementing `docs/plans/provider_agnostic_git_plan.md`, where the plan was silent or ambiguous.

### Remotes and errors

- **A URL with a backslash is refused before it is parsed.** The plan checks the parsed path, but `new URL()` has turned the backslash into a slash by then, so `https://github.com\@evil.com/…` would have read as github.com.
- **All paths are replaced in one pass**, longest first, so a label that was just inserted is never searched again.
- **A path known under two labels keeps the first**, in the order remote, project, home. With the remote `.`, the project folder is therefore shown as `<remote>`.
- **An empty user name in a remote (`https://@host`) is skipped.** Replacing it literally, as the plan says, would have changed every `@` in the message.
- **The whole commit phase is cleaned**, including errors from writing the message with the agent.

### Tests

- **The fake ssh ignores the host and path.** Its variant `simple` does not allow a port, so remotes such as `ssh://git@altssh.gitlab.com:443/…` are only covered by the parser's tests.
- `gitHubFor()` in `test/hub.test.js` is reused, with a bare repository added, for the commit tests of the hub.

### Verification

- `pnpm test` passes (240 tests), `pnpm run test:types` passes, and so do both halves of the browser suite, `test:e2e:widget` (58) and `test:e2e:verify` (12).
- One earlier run of the full `pnpm test:e2e` had a timeout in the Next.js 16 webpack test ("App boom" was not reported). It passed in the next run, without changes to the code it tests. The cause was not looked into.
- **Not tested:** a push to a real hosted provider, Windows and macOS, and the look of the new sheet in both themes.

### Rollout

- Nothing was committed. The countersign audit (stage 3), which sends the changes to a second AI provider, was not started and is left to the owner.

## UX workflow upgrades

Decisions made while implementing `docs/plans/ux_workflow_upgrades_plan.md`, where the plan was silent or ambiguous.

The work is on the existing branch `feat/ux-workflow-upgrades`. The plan's branch name was only an example, and `main` does not have the features this builds on.

### Picking several elements

- **An element hidden by the pane around it counts as off-screen**, even if its place is inside the window. The plan's test only looks at the window, so such a pin would have shown whatever covers it.
- **The note is above or below the element**, next to its pin, not on top of it.
- **A held Enter is ignored** once the pin is there. Otherwise pressing it a little too long would pin and confirm at once.
- **Shift+Enter outside a note** pins without opening one, so the keyboard can go on.
- **An open note stays open when its element is scrolled out of view**, so nothing typed is lost.
- **Enter on a focused button presses that button**, also on **Remove** in the note.
- **An attachment that no longer fits counts as not captured.** Others can arrive while picking. The note is kept like that of any lost pin, and the chat opens to show it if it was closed.
- **For a single lost element the message gives the reason** ("no longer on the page"), as before. The count is only used for several.

### Callouts and redaction

- **The label of a focused element is searched for redacted texts too** when the element itself is not covered. The plan does not list `focused` among the fields to search, which would have left a repeated name in it.
- **The address of a `navigate` action is treated like `url`.** It has no selector or label, which is what the plan's rule for actions is about.
- **A space in a redacted text also matches `%20` and `+`**, so a name with a space is found in addresses. Other encodings are not looked for; the README tells the user to check the preview.
- **`props` and `attributes` that are covered become the string `[redacted]`**, as the plan says, and so are no longer objects.
- **The chat for games and desktop apps counts as unmatched**, even when a browser tab is shared, because it knows nothing of that page.
- **A label too long for the image is cut off in the picture.** The agent gets the whole label as text.
- **On a touch screen, placing a callout does not open the keyboard**, like the picker's notes.
- **The hit area of a callout is at least 12 display pixels**, because on a large capture the pin itself can be smaller than that.
- **With ten attachments already there**, a redacted capture is refused before the review, so that no work on it is lost.
- **Done with every redaction removed attaches the plain picture.** The user has seen it and confirmed.

### Follow-up queue

- **A queued message with line breaks is edited in a text area**, where Enter adds a line and **Save** saves. The plan's `<input>` would have dropped the line breaks.
- **If a message starts while it is being edited**, the page says that it was sent before the edit was saved.
- **Only follow-ups sent over an older connection are compared with the chat after joining again.** One sent over the present connection gets an answer of its own.
- **Deleting the chat in the page puts unconfirmed follow-ups back in the message box**, but not those already in the queue.
- **A message that goes back to the front of the queue loses its target for Compare**, because the page has used that when the message started. The message and its attachments are complete.
- **A queue without a pause reason still shows Resume and Clear** in the second between two turns, as the plan says. **Stop** is hidden then, because no turn is running.

### Closed panel

- **Hide applies to that one approval.** The ring stays, and opening the chat brings the popover back the next time it is closed.
- **Any kind of line break counts as a long request**, also the Unicode ones, and once a request counts as long it stays that way when the window grows.
- **An option that is not a `reject_*` one is treated like an `allow_*` one**, so an unknown kind is withheld or delayed as well.
- **There is no message for a turn that left nothing in the chat.**
- **After a reload there is no Compare**, because the picture from before lives in the page's memory only.

### Verification

- `pnpm test` passes (259 tests), `pnpm run test:types` passes, and so does `pnpm test:e2e` (82 tests).
- The strip and the approval popover were looked at in screenshots, at 390×740 in both themes.
- **Not done:** the manual smoke test in a real Vite app and through `screensquire proxy`, and the Gemini audit. The plan asks for both before merging, and they are left to the owner.
- **Not tested:** Firefox and Safari, real touch screens, and real input methods for Japanese, Chinese or Korean.

## Instant replay and API errors

Decisions made while implementing `docs/plans/instant_replay_api_errors_plan.md`, where the plan was silent or ambiguous.

### Timeline

- **The 5-minute window is only used if it finds more** than the chosen one. Otherwise an empty timeline would claim to cover 5 minutes.
- **`failedRequests` includes API errors**, and uncaught exceptions and rejections count as console errors. All counts are those of the events kept, not of those cut off.
- **A server error the hub does not know stays as the page sent it**, and its stack is not resolved.
- **The attachment is called "Replay 60s"**, after its window.

### Locators

- **Only `text`, `email`, `tel` and `url` inputs get the implicit role `textbox`.** Password, search, number and other inputs get none; `inputType` tells them apart.
- **`selectorSteps` are left out if the secret redaction would change them**, because a changed selector finds nothing.

### Redaction and prompt

- **`replay` is listed in `redaction.omitted` only if there was one.**
- **In the prompt a role equal to the tag is left out**, and the selector stands in for an element without name, test id or field name.
- **When a replay is attached, its own prompt section replaces those of console, requests and actions**, which would repeat it. The context file still has them all.

### Widget

- **The composer toolbar was tightened again** for the sixth button: smaller text, icons and gaps. The buttons have a fixed height of 28px, so that they line up with **Send**.
- **The shortcut for Replay is hidden in the settings of the chat for games and desktop apps**, where it does nothing.

### Tests

- **`detectJsonApiError`, request shapes and the grouping of API errors are tested in `test/api-errors.test.js`**, the timeline and its prompts in `test/flow.test.js`. `test/triage.test.js` was not changed, although the plan lists it.
- **`get_page_context` is tested in `test/e2e/mcp.e2e.test.js`**, not in `test/mcp.test.js`, because it needs a whole page.

### Verification

- `pnpm test` passes (358 tests), `pnpm run test:types` passes, and so do both halves of the browser suite, `test:e2e:widget` and `test:e2e:verify`. Together they are all of `test:e2e`.
- Before the changes, one run of `pnpm test:e2e` had the timeout in the Next.js 16 webpack test that is described above ("App boom" was not reported). It did not come back in the later runs. The cause was not looked into.
- The replay bar and the toolbar were looked at in screenshots, at 390×760 in both themes.
- **Not tested:** Firefox and Safari, a real app with a GraphQL or JSON-RPC server, and a real agent writing a regression test from a replay.

### Found, not changed

- **`briefLabel()` in `widget/mcp.js` still reads `innerText`.** The live MCP tools can therefore return text typed into a `contenteditable` editor. Replay and captures no longer do.

### Rollout

- Nothing was committed. The plan's three commits are left to the owner.

## Live style editor and animation pause

Decisions made while implementing `docs/plans/live_style_editor_animation_pause_plan.md`, where the plan was silent or ambiguous.

### Picker

- **Pause is the last button in the bar**, after Cancel. Tab still goes from Add to Cancel, and the focus order is the visual order.
- **The note has a third row** for **Style** and **Remove**.
- **In windows up to 640px wide the bar's text has a row of its own and the panel sits at the bottom**, at most half the window high. In its place from the plan it covered Add and Cancel on a phone.
- **Turning the wheel over the panel's header can scroll the page**, and so can a panel with nothing to scroll. The plan has no `preventDefault` there.

### Style editor

- **All groups of properties are open at first.**
- **Emptying a field, or entering the original value, resets that property.**
- **A bare number such as `8` is invalid when typed.** The arrow keys keep or add the unit. Named colors are not accepted, and neither are line breaks and control characters.
- **A list also offers the element's own value** if it is not one of the usual ones.
- **While the original is captured the focus waits on the Close button** and then goes back.
- **The original values of an element are kept for the whole pick**, also if its pin is removed and set again.
- **Transitions are suppressed in the document and the shadow roots concerned only**, not in others.
- **A scroll position that a capture of the original has moved is put back** where it was.

### Messages

- **`sanitizeStyleEdits` drops an entry whose old value is not text.**
- **If a styled element cannot be captured, its style changes go in the message box** next to its note.
- **A pick without style changes does no extra work** when it is confirmed.

### Verification

- `pnpm test` passes (398 tests), `pnpm run test:types` passes, and so do `test:e2e:widget` (98 tests) and `test:e2e:verify` (45 tests, 13 of them new).
- **The Next.js 16 webpack test is unreliable, also without these changes.** It timed out ("App boom" was not reported) in 3 of 5 runs of `test:e2e:widget`, with and without other suites next to it; everything else passed in all of them. `eefb3ba`, run in a worktree of its own at the same time as the last of these, failed in the same way while this version passed. The cause was not found.
- Before the changes, one run of `pnpm test` had 1 failure of 384, whose name was not recorded. It did not come back.
- The bar, the note and the panel were looked at in screenshots, at 390×740 in both themes.
- **Not tested:** Firefox and Safari, real touch screens, and a real agent turning the changes into code.

### Rollout

- Nothing was committed. The plan's three commits are left to the owner.

## Accessibility and layout audit

Decisions made while implementing `docs/plans/source_mapped_a11y_layout_audit_plan.md`, where the plan was silent or ambiguous.

### Engine

- **`describeFindings` is asynchronous** and works in the same time slices as the audit, as describing thousands of findings at once would block the page. Only the first 100 groups get instances and component names.
- **More cases of contrast are not determined than the plan lists**: `mask-image`, all positioned or grid children that overlap the text, positioned elements one level further down, and text that sticks out of the ancestor whose color would be behind it.
- **The text color is `-webkit-text-fill-color`**, which wins over `color` where a page sets it.
- **Visually hidden also means** moved far off the page, or a `text-indent` that does so.
- **A control with a custom element in it that has no open shadow root is not reported**, as its name may be in there.
- **A click handler that only calls `stopPropagation()`, or that is the empty function React adds for Safari, is no handler.**
- **Page overflow without an element that causes it** counts as not determined.
- **`els` holds up to 50 elements of a group**, not only the 5 described, so that all of them can be outlined and shown.

### Widget

- **The overlay leaves the page usable.** Keys go to the page while the focus is there, except for `Esc` and `Tab`.
- **Show centers the element beside the list** and moves only panes that the user could scroll too, so nothing in an `overflow: hidden` box is displaced.
- **At most 20 groups can be ticked**; the other boxes are disabled until one is free. The list shows at most 100 groups.
- **Of several alike findings, the last ones in the document are attached as the new ones** after a turn. Which of them is really new cannot be told.
- **Switching the setting off takes effect with the next message.**

### Verification

- `pnpm test` passes (417 tests), `pnpm run test:types` passes, and so do all E2E files (157 tests, 19 of them new), run side by side.
- Grouping is tested in the browser and not in the unit tests, as it needs real elements.
- On a page of about 6000 elements the browser reported no long task (50 ms or more) during the audit.
- The overlay and the header were looked at in screenshots, at 1000x700 in both themes and at 390x780 in the light one.
- **Not tested:** Firefox and Safari, screen readers, real touch screens, `audit_page` with a real agent, and Vue click handlers in a real Vue app.

### Rollout

- Nothing was committed or published. Users on the default Read-only mode get `audit_page` with the update; Custom lists do not.

## Reporting a problem

Plan: `docs/plans/report_a_problem_plan.md`.

- **An agent submits the issue itself, with its own GitHub access.** That it asks the user first when it found the problem by itself is an instruction, which ScreenSquire cannot enforce.
- **Any invisible character between two ASCII characters is removed**, not only those the plan lists, as it could split a secret. Emoji keep theirs.
- **The project's folder is also recognized percent-encoded and with forward slashes on Windows.** The name of a folder *above* the project can still appear, and so can names in ordinary sentences.
- **An agent's report names the operating system of the hub, not the browser**, which the hub does not know.
- **Not tested:** the real form on GitHub, a real agent submitting a report, Windows paths, Firefox and Safari.
