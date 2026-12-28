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
