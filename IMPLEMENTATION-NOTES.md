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
