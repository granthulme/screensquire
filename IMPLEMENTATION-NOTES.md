# Implementation notes

Decisions made while implementing `docs/plans/element_picker_annotation_plan.md`, where the plan was silent or ambiguous.

## Picker

- **Selectors across shadow roots** are joined with ` > ` like any other step, e.g. `#card > button`. They read well but cannot be passed to `querySelector`. An id or test id inside a shadow root ends the search in that tree only, and the five-step limit counts per tree, so the host is always included.
- **Keys released after a pick.** All key listeners go when the picker ends, as the plan says. The `keyup` of the Enter or Esc that ended it can therefore still reach capture listeners of the app.
- **Ctrl and Meta combinations** are checked before the picker's own keys, so Ctrl+Enter does not pick.
- **A click with nothing highlighted** (empty page) is ignored and picking goes on.
- **`context.region`** is the exact, unrounded crop rectangle. `pickedElement.box` is rounded.
- **Errors** are shown in the chat box like every other capture error, so they are not visible while the chat is closed.
- **Vue traversal** also follows `suspense.activeBranch` and the nodes between a fragment's children, so fewer fields are missed by the secret check.

## Annotation

- **The canvas keeps the image's own resolution** and is only scaled by CSS, so a resize never redraws at another scale. Small images are enlarged to fit, without a limit.
- **Undo does not bring back cleared marks.** Cancel does.
- **Tab stays inside the editor's toolbar**, which the plan asked for only in the picker.
- **One mark** gives "this mark is not part of the app"; the plan only spelled out the plural. Freehand lines are called "freehand strokes".

## Widget

- **The composer toolbar was tightened** (smaller icons and gaps, wrapping on narrow screens). With a fifth button it no longer fitted the 390px panel and pushed Send out of view.
- **`inOverlay()`** is the one place that sets `modalActive`, for the picker, the annotation editor and region selection.

## Tests

- The end-to-end suite also covers the modal dialog message and the toolbar width.
- `/dom.js`, `/picker.js` and `/annotate.js` are tested on a standalone hub, and in the end-to-end suite under `/__screensquire`.
