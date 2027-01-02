# ScreenSquire

<img src="widget/mark.svg" alt="ScreenSquire" width="160">

An AI agent that lives in your app while you build it. Send it a screenshot, a region or a short clip from a button on the page, say what should change, and it edits your project with the app's state in hand.

It has two parts:

- **Hub**: a small Node server that runs in your project and starts the agent there.
- **Chat box**: a script in your web page, or a floating window next to a game, desktop app or emulator.

## How it works

1. **Start your app** as usual, with ScreenSquire added. A button floats over the page.
2. **Open the chat** with that button or Alt+Shift+K.
3. **Show what you mean.** **Screen** takes a screenshot, **Region** a part of it, **Pick** an element of the page, **Clip** a short recording. **Mic** dictates text, once you have set up a [speech server](#voice-dictation).
4. **Say what should change** and press Enter. The agent gets your message with the attachments and [the app's state](#what-is-sent), and edits your project. When it asks for approval, you allow or reject it in the chat.
5. **Check the result.** In a git project, a card lists the changed files, where you can [review, edit or revert them](#reviewing-editing-and-reverting-changes).

## Requirements

- Node 22 or later.
- A coding agent on your computer, signed in, such as Claude Code. See [Choosing the agent](#choosing-the-agent). ScreenSquire has no account or API key of its own: it uses your agent's.
- For Claude Code and Codex, the first chat downloads a small adapter with `npx`, so it needs network access.

## Quick start

| Your project | Set up with |
|---|---|
| Vite | [the plugin](#vite-apps) |
| Next.js 15 or 16 | [the proxy or the plugin](#nextjs-15-and-16) |
| Any other web app | [the proxy](#other-web-apps) |
| Game, desktop app or emulator | [the floating window](#games-desktop-apps-and-emulators) |

The examples use pnpm. With npm, use `npm install -D screensquire` to install and `npx` in place of `pnpm exec`.

## Vite apps

```sh
pnpm add -D screensquire
```

```js
import screensquire from 'screensquire/vite';
export default { plugins: [react(), screensquire()] };
```

A button now floats over your app while the dev server runs. Click it or press Alt+Shift+K to open the chat, and drag it to any edge of the window. Production builds are untouched, and your app code does not change.

### Shared projects

Everyone who works on the project gets the button, connected to their own agent and account. To let each developer choose, use:

```js
screensquire({ optIn: true })
```

It then stays off until someone adds `SCREENSQUIRE=1` to their own `.env.local`, which should not be committed. `SCREENSQUIRE=0` turns it off in any project.

## Other web apps

Install it the same way, start your dev server as usual, and put the ScreenSquire proxy in front of it:

```sh
pnpm exec screensquire proxy 3000   # or a URL, such as http://localhost:3000/admin
```

Open the address it prints, `http://127.0.0.1:4747`, instead of your dev server's. Your app needs no change. This works with any dev server: Next.js, Webpack, Turbopack, Remix, Angular, Rails, Django, Flask, Phoenix, Go or plain HTML.

- The button is added to HTML pages as they pass through. Streamed pages still stream, and hot reload and other WebSockets go through.
- A `Content-Security-Policy` is loosened just enough for the widget, on proxied pages only.
- Your dev server sees requests as if they came to it directly, so CSRF checks, redirects and cookies keep working. `__Host-`, `__Secure-` and `SameSite=None` cookies keep `Secure`, which works on loopback HTTP in Chromium and Firefox but not in Safari.
- The MCP endpoint is `http://127.0.0.1:4747/__screensquire/mcp`.
- Only servers on this computer can be targets, unless you pass `--allow-remote-target`. For an HTTPS server with its own certificate, set `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`; certificates are always checked.
- For a Next.js app with its own `distDir`, add `--next-dist-dir <dir>`, so that errors are traced to your source files.

Give it the command of your dev server after `--`, and it starts that too, and stops it again when you stop the proxy:

```sh
pnpm exec screensquire proxy 3000 -- npm run dev
```

You see the server's output as usual, and its errors also appear in the chat, see [Errors of your server](#errors-of-your-server).

Without the proxy, run `pnpm exec screensquire` and add this to the development page only:

```html
<script type="module" src="http://127.0.0.1:4747/widget.js"></script>
```

## Next.js (15 and 16)

There are two ways. Both work with the App Router and the Pages Router, and with Turbopack and Webpack.

**The proxy**, with no change to your code. Recommended if your app has a strict Content-Security-Policy:

```sh
npx screensquire proxy http://localhost:3000
```

**The plugin**, which starts together with `next dev`. Wrap your config:

```js
// next.config.mjs
import { withScreenSquire } from 'screensquire/next';
export default withScreenSquire({ /* your Next.js config */ });
```

and add the component in one place, `app/layout.tsx`, `pages/_document.tsx` or `pages/_app.tsx`:

```tsx
import { ScreenSquire } from 'screensquire/next/script';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head><ScreenSquire /></head>
      <body>{children}</body>
    </html>
  );
}
```

`next build` and `next start` get your config unchanged, and the component renders nothing there. `withScreenSquire(config, options)` takes the options of the Vite plugin, including `optIn`, as well as `port` and `host`. If the default port 4747 is taken, another one is used, so several apps can run at once. A port you set yourself is never replaced: ScreenSquire then stays off and says so.

### Strict CSP with `<ScreenSquire />`

`<ScreenSquire nonce={nonce} />` covers **only** the `<script>` tag itself, because the widget loads from another origin, `http://127.0.0.1:<port>`. In development, and only there, your policy also has to allow:

| Directive | Add |
|---|---|
| `script-src` (or `script-src-elem`) | `http://127.0.0.1:<port>`, or `'nonce-...'` with `'strict-dynamic'` |
| `style-src` (or `style-src-elem`) | `'unsafe-inline'`, with no nonce or hash in that directive |
| `connect-src` | `http://127.0.0.1:<port> ws://127.0.0.1:<port>` |
| `img-src` | `http://127.0.0.1:<port> data: blob:` |

The proxy does all of this for you.

## Games, desktop apps and emulators

1. Install it and run `pnpm exec screensquire` in the project and open `http://127.0.0.1:4747/` in Chrome.
2. Press the float button to keep the chat above other windows.
3. Press **Screen** and choose the window to share. Later captures reuse that choice.

Bind `pnpm exec screensquire shot` and `pnpm exec screensquire clip`, run from the project folder, to keyboard shortcuts to capture without leaving the game. They find the running ScreenSquire of the project in the current folder, or in `--cwd <dir>`, also one started by Vite, Next.js or the proxy. `--url <url>` names one directly.

A screenshot of another program carries no app state by itself. Any language can push it over HTTP:

```sh
TOKEN=$(pnpm exec screensquire token)
# Latest state, attached to every later capture
curl http://127.0.0.1:4747/api/state -H "Authorization: Bearer $TOKEN" -d '{"app":"my-game","state":{"level":3,"hp":40}}'
# The app's own screenshot plus state; appears in the chat ready to send
curl http://127.0.0.1:4747/api/capture -H "Authorization: Bearer $TOKEN" -d '{"app":"my-game","image":"data:image/png;base64,...","state":{}}'
```

## What is sent

| | Web page | Shared window |
|---|---|---|
| Image, or up to 8 frames from a clip or recorded flow | yes | yes |
| URL, viewport, browser, focused element | yes | |
| Elements shown, with selectors, component names, React or Vue props and source locations | yes | |
| Console, network requests, recent clicks | yes | |
| localStorage and sessionStorage | yes | |
| App state | if registered | if pushed |
| Voice dictation | audio to configured STT server; transcript + nearby composer text + last 2 turns to active agent when cleanup is on | same |

Click an attachment to see its exact data before sending. The message holds a summary; the full data is saved in `.screensquire/captures/`, where the agent can read it. That folder ignores itself in git.

Register app state from a web app, for example a store:

```js
if (import.meta.env.DEV) (window.__SCREENSQUIRE_STATE__ ??= {}).cart = () => useCart.getState();
```

## Picking an element

Press **Pick** (or Alt+Shift+E), point at something on the page and click it. The app does not notice the click. Press **Enter** or **Add** and ScreenSquire attaches a tight screenshot of that element with its selector, component names, React or Vue props, main attributes, styles and the place in your source code it comes from.

To pick more, keep clicking before you confirm: each element gets a numbered pin and an attachment of its own, up to the 10 a message can hold. The box beside a pin takes an optional note, such as "too much padding", which the agent gets with that element. Click a pin or its element again to change the note or remove it.

- The mouse wheel scrolls the page, or the pane under the pointer, so the elements can be far apart. Those out of view are scrolled to for their screenshot, and the page is put back afterwards.
- If an element cannot be captured, for example because it has left the page, its note is put in the message box.
- **↑** goes to the parent and **↓** back to the child, also in and out of open shadow roots. **Enter** pins the highlighted element if there is no pin yet, and otherwise confirms. **Shift+Enter** pins it and goes on picking, **Backspace** removes the last pin.
- In a note, **Enter** saves it and confirms, **Shift+Enter** saves it and goes on, and **Esc** drops the change. Otherwise **Esc** cancels.
- Elements with `pointer-events: none` are skipped, so what lies under them is highlighted instead. Closed shadow roots cannot be entered.
- The picker cannot reach above an open native modal `<dialog>`: close it first, or use **Region**.
- It works in the page only, not in the floating window or the chat for games and desktop apps.

If your preferences already use Alt+Shift+E for something else, the picker's shortcut starts out off.

### Trying out styles

Press **Style** beside a pin to change the look of that element and see it at once: spacing, size, colors, text, borders and flex layout. In a field with a number, **↑** and **↓** change it by one step, and with **Shift** by ten. **Reset** takes back one property or all of them, and **Esc** closes the panel and keeps the changes until you add or cancel.

- **Nothing is written to your code.** The changes are only a preview in this page, and they go when you add or cancel the pick. The agent gets the exact list, such as `padding: 8px -> 12px`, with the place in your source code, and makes the edit when you send your message.
- The attachment gets two pictures: the original, taken before your first change, and the preview. Click the attachment to see both with the list, or to remove the preview image. **Compare** later shows the original next to what the agent made.
- Such an element is always drawn from the page, even while you share your screen, so that the pictures can be compared.
- To annotate or redact the original, remove the preview image first. The list of style changes is still sent, and a redaction does not change it.
- If the app has an `!important` rule that wins over your change, the panel says so.

### Pausing animations

Press **Pause** in the picker's bar, or **P**, to stop the CSS animations, transitions and Web Animations of the page, so that you can point at something that moves. They go on when you press it again or when the pick ends; what the app had paused itself stays paused. Movement by JavaScript timers, `<canvas>`, video and GIFs is not stopped.

### Source locations

The label at the highlighted element shows a short form of its source file. Once attached, the hub finds the exact path in the project, such as `src/components/PayButton.tsx:48:9`. Click the attachment to see it and to copy it; the agent gets it with your message.

| Framework | Gives |
|---|---|
| React 18, Svelte 4 and 5, Astro | file, line and column |
| React 19 | file, line and column, by the source maps of Vite or `.map` files in the project |
| Next.js 15 and 16 with Turbopack, or any `/_next/static/` file with its `.map` on disk | file, line and column |
| Next.js 15 and 16 with Webpack in development | file |
| Vue 3 | file |

- Next.js: Webpack's development builds only tell the line of the generated code, so it is left out. The same goes for a module that Turbopack has just hot-reloaded, until you reload the page.
- These locations only exist in development builds. For React 19 the label shows no line, because the browser only knows that of the transformed code.
- When the original line cannot be established, only the file is given, never a line that could be wrong.
- Astro's dev toolbar removes the source attributes from the page. ScreenSquire keeps a copy as they are removed. This is tested with a page that does the same, not with Astro itself.
- Source maps are read from Vite's memory and from the project folder. Nothing is downloaded, and files outside the project are not used.

## Resizing and docking the chat

Drag the panel's inner edges or corner to resize it. The edges also take the keyboard: focus one and press the arrow keys, with Shift for larger steps. Double-click a handle, or press Home on an edge, to go back to the default size.

The dock button in the header puts the panel along the left or right edge of the window at full height, and back. **Settings → Appearance** has the same choice, with the current size and **Reset size**. A docked panel lies over the page and does not change its layout. It keeps its own width. Size and position are saved with your other preferences. In a window up to 480px wide the size is fixed.

## Runtime error triage

When the app logs an error with `console.error`, throws, fails to load a file or gets a failed request, a badge on the ScreenSquire button shows how many different problems there are. The chat lists them above the message box: repeats are counted together, and **Details** has the stack trace or response, with recognized secrets removed.

Stack traces in **Details** are translated to your source files by Vite's source maps or `.map` files in the project, with the `file:line` the error came from above them, ready to copy. **Show raw** brings back the browser's own trace. The agent gets the translated location and frames too. After a hot update, errors from before it still point to the lines of that time.

**Attach & fix** adds a screenshot, the app's state and up to 10 of the problems to your message, and writes a short request if the message box is empty. **Fix** does the same for one problem. Nothing is sent until you press Send; the problems you sent then leave the list. A dismissed problem comes back if it happens again.

Warnings, cancelled requests and ScreenSquire's own requests are not listed. To hide the badge and the list, turn off **Settings → Appearance → Show runtime error badge**. Errors are then still part of the data sent with a capture.

Some APIs report an error in a response with status 200. ScreenSquire finds these in JSON responses of up to 200 KB: GraphQL `errors`, JSON-RPC errors, and bodies such as `{"success": false, "error": "…"}`. They are listed like failed requests, with the name of the GraphQL operation or JSON-RPC method if there is one. The app's own reading of the response is not affected. For failed requests the agent also gets the shape of a JSON body you sent, such as `{"email":"<string:17>"}`, but not its values.

### Errors of your server

When a request fails with a 500, the page only knows that it failed. ScreenSquire can also show the error in the server that caused it, with its stack trace and `file:line`, as one problem together with the request, such as `POST /api/users → 500`. With several failed requests at the same moment it cannot be sure which one belongs to it; the request is then marked **possible**, and all of them stay in the list.

There are two ways to get these errors:

- **Start your dev server through the proxy**: `screensquire proxy 3000 -- npm run dev`. Errors are read from what the server prints to stderr. Stack traces of Node, Next.js, Python and Go are recognized.
- **Send them yourself**, from any server or logger, to the hub:

  ```sh
  # Under Vite and the proxy the address is <your app>/__screensquire/api/log
  curl http://127.0.0.1:4747/api/log -H "Authorization: Bearer $(pnpm exec screensquire token)" \
    -d '{"message":"Error: no such user","stack":"Error: no such user\n    at find (/app/src/users.js:12:9)","method":"POST","url":"/api/users","status":500}'
  ```

  A `message` or a `stack` is needed, the rest is optional: `level` is `error` or `warn`, and `method`, `url` and `status` name the request.

Recognized secrets are removed before anything is stored, including the values of variables such as `API_KEY` in the dev server's environment. The hub keeps the last 50 errors, in memory only.

## Accessibility and layout audit

Some problems neither throw an error nor catch the eye. Press the **Audit** button in the header of the chat (or Alt+Shift+A) and ScreenSquire checks the page for ten of them, outlines what it finds, and lists it with the `file:line` it comes from:

- text with too little contrast, and text that is cut off
- buttons, links, form fields and images without a name
- click handlers on elements that the keyboard cannot reach, or that have no role
- duplicate ids and skipped heading levels
- a page that scrolls sideways, and small targets too close to each other

**Show** scrolls to an element. **Attach & fix** adds a screenshot and up to 20 of the groups to your message, and writes a short request if the message box is empty. Nothing is sent until you press Send. The audit only reads the page, and closing it puts back what **Show** has scrolled.

It reports only what it can prove, such as the contrast of text on a plain color. Text over an image or a gradient is counted as *not determined*. **No issues found does not mean that the page is accessible**: automated checks find only part of all problems.

To be told after each turn whether the agent has added or fixed any of these, turn on **Settings → Appearance → Check accessibility and layout after each turn**. The card with the changed files then says, for example, *2 new accessibility or layout issues · 1 fixed*. It says nothing if the two states cannot be compared, for example because you went to another page or resized the window.

## Instant replay

Something just went wrong and you were not recording? Press **Replay** (or Alt+Shift+Y). ScreenSquire always remembers your last actions, requests and errors in the page's memory, and now attaches them as one timeline, together with a screenshot of the page as it is at that moment. It is not a video.

The bar above the message box shows what the timeline holds:

- **15s**, **60s** and **3m** choose how far back it goes, without taking the screenshot again. If hardly anything happened in the last minute, the last 5 minutes are used at first.
- **Fix issue** writes a request to find and fix the cause.
- **Write regression test** writes a request for a test that repeats your steps, in the test framework your project already has. If you have set up [checks](#running-the-projects-own-checks), you can run them on the card with the changes.

Both only fill in the message box, below anything you have written yourself. Nothing is sent until you press Send.

For each action the timeline has what a test needs to find the element, such as its test id, role, label and selector, and its place in your source code if known. What you type is never recorded, only which field you changed. A timeline holds up to 60 events and starts again when the page reloads. Replay is not available in the chat for games and desktop apps.

A redaction on the screenshot also cleans the timeline. If the image cannot be matched to the page, the whole timeline is left out until you undo the redaction.

### Recording a flow

For a longer multi-step bug you want to walk through from start to finish, press **Flow** (or Alt+Shift+F). The chat closes out of the way and a small pill tracks the recording.

- ScreenSquire automatically captures keyframes at start, on user actions, on new runtime or API errors, and at stop, plus any **Mark** frames you click along the way. Up to 8 keyframes are kept (prioritizing start, stop, manual marks, and errors), and recordings stop automatically after 3 minutes.
- Typed values in text inputs, textareas and `contenteditable` fields are masked in keyframe screenshots so secrets never appear in the images, and typed values are never recorded in the timeline.
- Click the attached flow chip to inspect or remove individual keyframes. In the bar above the message box, use **Fix issue**, **Write regression test**, or — when `replay_flow` is enabled in MCP settings — **Reproduce via MCP** so the agent can replay the steps against the live page.

## Drawing on a screenshot

Press the pencil on an attachment, or in its preview, to draw on it. **Undo** (Ctrl/Cmd+Z) removes the last mark, and **Clear** followed by **Done** brings back the exact original. The agent is told that the marks are yours and not part of the app. Clips cannot be drawn on.

| Tool | Key | Does |
|---|---|---|
| Box, Arrow, Pen | B, A, P | draw in one of three colors |
| Callout | N | puts a numbered pin where you click, with an optional label. Click a pin to change its label. The agent gets the labels as text too, so you can write "make 2 look like 1". |
| Redact | M | hides a rectangle, see below |

### Hiding sensitive data

**Redact** covers part of the picture before it is sent:

- **Solid**, the default, overwrites the pixels. Use it for secrets.
- **Blur** averages the pixels in large blocks. It only softens what is there, so it is not for secrets.

A redaction also cleans the data sent with the picture. The texts, props and attributes of the elements it covers are replaced by `[redacted]`, and so is the same text in the page title, address, console, requests, attached problems and other elements. The labels of your last actions, the app state and the browser's storage are left out altogether. In an image that cannot be matched to the page, such as a pasted one, the texts of all elements go, along with the title and your last actions.

Only what matches word for word is found. Data can also appear in another form in the address, console or requests, such as an ID, so check the attachment's preview, which shows everything that is sent.

**Compare** and **Recapture** never attach a new picture of something you redacted by themselves. They open it here with the redactions in their old places, because what they hid can have moved. Adjust them and press **Done**.

## Follow-ups while the agent works

You can keep writing, capturing and picking during a turn. **Send** then becomes **Queue follow-up**, with **Stop** next to it. Up to 5 messages wait above the message box, where you can edit or remove them, and go to the agent one by one, about a second after the turn before.

The queue pauses when you press **Stop**, when a turn fails or ends early, and during a git action. **Resume** continues with all of them, **Send now** sends only that one, and **Clear** drops them. The agent is told when an attachment is from before the last turn ended. Waiting messages are not saved to disk: they are gone when the hub stops.

With the chat closed, the ScreenSquire button tells you what goes on:

- **Approval needed**: the full request appears beside the button. A short command on one line can be allowed right there. For anything longer you can only reject it there, or open the chat to read and allow it.
- **The turn has ended**: whether it is done, was stopped or has failed, and how many files changed. **Compare** shows an element or region you had attached before and after the edit.

Both also work when the page reloads in the meantime.

## Choosing the agent

`screensquire.config.json` in the project (`screensquire init` writes one). The Vite plugin takes the same options.

```json
{
  "agent": "claude",
  "model": "sonnet",
  "mode": "default",
  "agents": { "mine": { "label": "My agent", "command": "my-agent", "args": ["acp"] } }
}
```

You can also switch agent, model and permission mode in the chat box. The agent menu lists only harnesses installed on this machine (checking `claude` / `codex` for wrapper commands, or the optional `detect` field on custom agents). When `agent` is omitted from `screensquire.config.json`, ScreenSquire automatically selects the first installed harness. Agents are reached through the [Agent Client Protocol](https://agentclientprotocol.com), so any agent that speaks it can be added.

| Name | Needs | Checked |
|---|---|---|
| `claude` | Claude Code, signed in | yes |
| `antigravity` | `agy`, signed in | yes |
| `codex` | Codex, signed in | no |
| `opencode` | `opencode` on PATH | no |

## Shortcuts, sending and theme

| Default | Does |
|---|---|
| Alt+Shift+S | Screenshot |
| Alt+Shift+R | Region screenshot |
| Alt+Shift+E | Pick an element of the page |
| Alt+Shift+C | Start or stop a clip |
| Alt+Shift+F | Start or stop flow recording |
| Alt+Shift+Y | Attach an instant replay |
| Alt+Shift+A | Audit accessibility and layout |
| Alt+Shift+D | Start or stop voice dictation |
| Alt+Shift+K | Open or close the chat |
| Enter / Shift+Enter | Send, or queue during a turn / new line |

All of them can be changed under **Settings** in the chat box, along with a light, dark or system theme. They are saved in `~/.config/screensquire/preferences.json` and apply to every project.

These shortcuts work while the page or the chat window has focus. For a game or another app, bind the commands above in your desktop's settings instead.

## Voice dictation

Click **Mic** (or press `Alt+Shift+D`) to record audio and insert text at the cursor in the message box. Nothing is sent automatically.

- **First-run setup**: No speech server URL is set by default. Clicking **Mic** without a configured server opens a setup sheet (before requesting microphone permission) where you can enter any OpenAI-compatible `/audio/transcriptions` server URL, model (default `whisper-large-v3`), optional API key, and language. Hover or click the `?` icons next to **Speech server URL** and **API key** in the setup sheet for quick setup tips.
- **Test connection**: Checks the URL, model and API key in the setup sheet before you save, by asking the server for its model list (`GET <url>/models`). Servers without that list, such as `whisper-server`, are reported as reached but not fully checked. Redirects are not followed, and a saved or managed key is only sent to the server it belongs to.
- **Per-user storage**: Browser-entered dictation settings are saved in `~/.config/screensquire/dictation.json` (mode `0600`), with API keys scoped per server origin and never returned to the browser.
- **Config & environment**: You can also configure `dictation` in `screensquire.config.json` or via environment variables (`SCREENSQUIRE_STT_URL`, `SCREENSQUIRE_STT_API_KEY`, `SCREENSQUIRE_STT_MODEL`, `SCREENSQUIRE_STT_LANGUAGE`, `SCREENSQUIRE_STT_CLEANUP`, `SCREENSQUIRE_STT_VOCABULARY`, `SCREENSQUIRE_STT_TIMEOUT_MS`). Vite apps also read `SCREENSQUIRE_STT_*` from `.env.local`.
- **Transcript cleanup**: When enabled (`cleanup: true`), ScreenSquire runs a short-lived, read-only, tool-less pass through the active agent to clean up punctuation, filler words, and technical identifiers using the surrounding composer text. Choose a dedicated fast/light **Cleanup model** per agent under **Settings → Dictation**, or turn cleanup off (`cleanup: false`). If cleanup fails or is skipped via **Use raw text**, the raw Whisper transcript is inserted.

### Local dictation setup (free & private)

ScreenSquire works with any local speech-to-text server that exposes an OpenAI-compatible `POST /v1/audio/transcriptions` endpoint. No API key is needed for local servers.

#### Option 1: Speaches (`faster-whisper` via Docker)

```sh
# CPU:
docker run --rm -d -p 8000:8000 --name speaches \
  -v hf-hub-cache:/home/ubuntu/.cache/huggingface/hub \
  ghcr.io/speaches-ai/speaches:latest-cpu

# Or NVIDIA GPU:
docker run --rm -d -p 8000:8000 --name speaches --gpus=all \
  -v hf-hub-cache:/home/ubuntu/.cache/huggingface/hub \
  ghcr.io/speaches-ai/speaches:latest-cuda
```

Then in the **Speech server setup** sheet (or `.env.local`):
- **Speech server URL**: `http://127.0.0.1:8000/v1`
- **STT model**: `Systran/faster-whisper-small` (fast on CPU) or `Systran/faster-whisper-large-v3` (downloads automatically on first use)
- **API key**: leave blank

#### Option 2: `whisper.cpp` (`whisper-server`)

Build `whisper-server` from [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (with `ffmpeg` installed so `--convert` can decode browser WebM/MP4 audio):

```sh
whisper-server \
  --model models/ggml-large-v3-turbo.bin \
  --host 127.0.0.1 \
  --port 8000 \
  --inference-path "/v1/audio/transcriptions" \
  --convert
```

Then set **Speech server URL** to `http://127.0.0.1:8000/v1` and leave **API key** blank.

#### Hosted providers (optional)

- **OpenAI**: URL `https://api.openai.com/v1`, model `whisper-1` or `gpt-4o-mini-transcribe`, with your OpenAI API key in the setup sheet or `SCREENSQUIRE_STT_API_KEY` in `.env.local`.
- **Groq**: URL `https://api.groq.com/openai/v1`, model `whisper-large-v3` or `whisper-large-v3-turbo`, with your Groq API key.

## Chat history

The side panel button at the left of the header lists this project's earlier chats, and the box grows sideways to make room. Where there is no room for that, the list covers the chat instead. Search looks through titles and messages. Pick a chat to go on with it; the agent remembers it if it can resume sessions, and the chat says so if not.

Chats are saved on your computer, in `.screensquire/chats/` in the project, which git ignores (including bounded diff hunks for changed files, excluding files that look like secrets). A deleted chat can be restored with **Undo** while the list is open. Its captures are kept until the hub stops, when Undo is no longer possible, and are then removed from `.screensquire/captures/`. If the hub did not stop normally, the next one that starts removes them. Chats saved by versions before captures were tracked do not list theirs, so those captures follow the normal limits below.

### Capture storage

Screenshots, clips and their data are kept within limits, set in `screensquire.config.json` or the plugin options:

```json
{
  "captures": { "maxCount": 200, "maxBytes": 262144000, "maxAgeDays": 14 }
}
```

These are the defaults; `0` disables a limit. The oldest captures go first, and those that no chat refers to go before the others. Captures of a chat that is open or working, of a deleted chat that can still be restored, and those less than 5 minutes old are never removed by the limits, so storage can be over a limit for a while. Limits are checked a minute after the hub starts, a minute after a message with captures, and every hour.

If several hubs run on the same project, one cannot see which chats are open in another, so it can remove captures older than 5 minutes from a chat that is open there when a limit is exceeded.

## Live MCP server

ScreenSquire includes a built-in, zero-dependency **Model Context Protocol (MCP)** server so both in-chat ACP agents and external clients (Claude Code, Antigravity, Cursor, Codex, etc.) can inspect and optionally interact with your running, authenticated browser tab without launching a separate headless browser.

### Tools and access modes

Configure access in **Settings → MCP server**:

- **Off**: exposes zero tools (`tools/list` is empty; `tools/call` returns an error without reaching the page).
- **Read-only** *(default)*: enables the 7 tools that change nothing in your page — `get_page_context`, `get_runtime_problems`, `inspect_element`, `query_elements`, `capture_screenshot`, `audit_page`, and `report_problem` (see [Reporting a problem](#reporting-a-problem)).
- **Full**: adds the 4 interactive tools — `interact_element`, `navigate_page`, `scroll_page`, and `replay_flow`.
- **Custom**: choose any subset of the 11 tools individually.

Your setting is stored in `~/.config/screensquire/mcp.json` (mode `0600`) independently of `preferences.json`. A missing file defaults to **Read-only** (`autoAttach: true`); a damaged or unreadable file fails closed to **Off**. Resetting general preferences never loosens MCP access.

### Project restrictions (restrict-only)

Projects can cap MCP access in `screensquire.config.json` or the Vite plugin's `mcp` option:

```json
{
  "mcp": {
    "mode": "read-only",
    "autoAttach": false,
    "tools": { "capture_screenshot": false }
  }
}
```

Project and plugin config can **only restrict** (intersect with) each developer's own setting — never raise access above what the developer chose.

### Built-in auto-attach and external clients

- **Auto-attach**: When enabled, ScreenSquire automatically attaches its live MCP server under the distinct name `screensquire-live` to new ACP chat sessions (using Streamable HTTP when the agent advertises `mcpCapabilities.http`, or the local `screensquire mcp` stdio bridge otherwise). Restrictions take effect immediately; newly enabled tools appear in new chat sessions.
- **Panel-closed presence**: While MCP is enabled, open app tabs keep a lightweight presence connection to the hub so external MCP clients can reach the live page even when the chat panel is closed (without spawning an agent process).
- **Stdio setup (recommended, zero secrets in config)**: Open **Settings → MCP server → Setup…** to copy the `.mcp.json` snippet or Claude Code CLI command:
  ```sh
  claude mcp add screensquire -- npx -y screensquire mcp --url http://127.0.0.1:4747/mcp
  ```
  `screensquire mcp` reads `~/.config/screensquire/token` locally and only connects to loopback URLs unless `--allow-remote` is passed. Without `--url` it finds the running ScreenSquire of the project folder it is started in by itself, whether that belongs to Vite, Next.js, the proxy or `screensquire`, and finds it again after a restart on another port. The hubs of a project are listed in `.screensquire/hub.json`. That file is only a hint: a hub must prove that it has your token before the token is sent to it.
- **Streamable HTTP**: Clients that speak MCP Streamable HTTP directly can POST to `http://127.0.0.1:4747/mcp` (or `http://<vite-origin>/__screensquire/mcp` under Vite) with `Authorization: Bearer $(pnpm exec screensquire token)`.
- **Self-signed HTTPS dev servers**: Certificate verification is never disabled. Set `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` in your environment before starting ScreenSquire and your MCP client/agent (covering both external clients and auto-attach).

### MCP security boundaries

- No arbitrary JavaScript evaluation (`eval`) exists — only the 11 allowlisted tools.
- `interact_element` blocks `[data-screensquire]` UI, redacts password/secret fields, refuses ambiguous selectors unless `selectorSteps` is provided, and refuses cross-origin, non-`http(s)`, `target="_blank"`, and ScreenSquire internal (`/__screensquire/`) links/forms.
- `navigate_page` is strictly same-origin `http(s)` outside ScreenSquire internal routes; `back` and `forward` are gated by the browser Navigation API (`canGoBack`/`canGoForward`).
- `replay_flow` runs a bounded sequence of UI steps and same-origin navigations across page reloads, enforces the `interact_element`/`navigate_page` policy and guards on every step, scrubs supplied input values from errors and correlated paths, and masks typed text in its optional final screenshot.
- `report_problem` only prepares text. ScreenSquire holds no GitHub credential and submits nothing; an agent can only submit with GitHub access you have given it yourself. Its review page opens only in a browser on this computer.
- All outputs are redacted in the page and path-sanitized (keys and values) by the hub before returning to the client.

## Diagnostics

**Settings → Diagnostics** shows how much space captures take, which agents are installed, and the ScreenSquire and Node versions. **Prune now** applies the capture limits at once, with the same protections.

The same summary, with git, dictation and chat counts, is available over HTTP. It holds no keys or tokens:

```sh
curl http://127.0.0.1:4747/api/health -H "Authorization: Bearer $(pnpm exec screensquire token)"
```

## Reporting a problem

Is something wrong with ScreenSquire itself? Reports go to its [GitHub issues](https://github.com/granthulme/screensquire/issues).

- **Yourself:** **Settings → Diagnostics → Report a problem** opens a new issue on GitHub. Only the versions of ScreenSquire, Node and your browser are filled in.
- **Through your agent:** ask it, for example *"Report this to ScreenSquire"*. Its `report_problem` tool prepares the issue, and the agent submits it with the GitHub access it already has, such as `gh` or a GitHub MCP server. An agent that notices a problem by itself is told to show you the text and ask first. Without GitHub access it gives you a link to a page on your computer, where you read the report and continue to GitHub.

**Issues are public** and appear under your GitHub account. ScreenSquire takes out the secrets, paths and web addresses it recognizes, but it cannot recognize everything, such as the name of a client in a sentence. It adds no screenshots, logs or project data, and sends nothing itself.

To switch the tool off, untick **Prepare a problem report** in **Settings → MCP server**.

## Reviewing, editing and reverting changes

In a git project, each turn that edits files adds a collapsible changes card to the chat. Expand a file to inspect its diff, or click **Edit** on a hunk to tweak small UTF-8 text changes straight to disk (with live HMR and a coalesced note to the agent on the next prompt).

Click **Revert** on a file or **Revert all** on the card to restore files to their state before that turn without disturbing your git staging area. Revert applies to git projects only: gitignored files and submodules are excluded, revert is disabled when turns from two chats overlap or (for **Revert all**) when a turn exceeds the file-list cap, and revert is refused if a file changed after that turn, switched between file and directory, or if git has garbage-collected the snapshot.

### Checking the result in the running app

The changes card of a turn you just sent also watches the page and says what the edit did to it:

- **Runtime health.** The card reports runtime errors and failed requests that are new since you sent the message, and keeps updating until your next message. Problems that already existed are only mentioned if they still occur. A problem you attached to the message is flagged if it occurs again after the edit. **Attach errors** adds these problems and a screenshot to the composer; nothing is sent by itself.
- **Compare.** If the message included a picked element, a page region, a screenshot or attached errors, **Compare** captures the same target again and shows Before and After, side by side or with a slider at one common scale. **Attach after** adds the new capture to the composer. The five most recent cards with a capture keep their Before image.
- **Recapture.** Attaches a fresh capture of the same element, region or screen, without picking it again. It finds an element that hot reloading has replaced, follows scrolled panes, and puts the scroll position back afterwards.

All of this survives a reload of the page: the result, **Compare** and **Recapture** are saved with the chat, and the newest card goes on watching. A result that no longer fits, for example because you edited a file since, is marked as outdated. If the capture has been removed by the storage limits, there is nothing left to compare with.

### Running the project's own checks

Name the commands that check your project in `screensquire.config.json` or the plugin options, and the changes card gets **Run checks**:

```json
{
  "checks": {
    "types": { "command": "pnpm", "args": ["exec", "tsc", "--noEmit"], "label": "Types", "auto": true },
    "tests": { "command": "pnpm", "args": ["test"], "timeoutMs": 120000 }
  }
}
```

They run one after another in the project folder. Each shows whether it passed, and the output of one that failed. **Attach failures** adds that output to your message.

| Option | |
|---|---|
| `command`, `args` | the program and its arguments. No shell is involved, except on Windows |
| `label` | the name on the card, by default the name of the check |
| `timeoutMs` | from 1000 to 600000, by default 60000 |
| `auto` | `true` runs it after each turn that changed files, once no follow-up is waiting |
| `env` | extra environment variables |

A new message or a git action cancels checks that still run. The page can only start checks by name; it never sees or changes the commands. Recognized secrets are removed from the output.

## Branches and commits

In a git project, a row under the header shows the branch being edited. Pick another to switch, or choose **New branch…**. Git refuses a switch that would overwrite uncommitted changes; otherwise they come along. A branch that is open in another worktree cannot be picked: start ScreenSquire in that folder.

**Commit** works in any git repository. It lists the changed files and commits the ticked ones. Leave the message empty and the chosen agent writes it from the diff; the commit then goes ahead without showing it first. Files that look like secrets start unticked.

- **With a remote**, wherever it is hosted, the commit is also pushed to the branch of the same name. Untick **Push to …** to only commit. Earlier commits that are not on the remote yet are mentioned, and go along with the next push. When nothing else has changed, the button becomes **Push**.
- **Without a remote**, commits stay local.

Pushing uses your own git sign-in. After a push to GitHub, GitLab, Bitbucket, Codeberg or Azure DevOps, the chat links to the commit. Other servers get no link, because the address of a commit differs between them.

## Security

The agent can edit files and run commands, so whoever can use the chat box can too.

- Whatever you attach goes to the agent you chose, and so to its model provider. Do not capture data you may not share with them.
- The hub listens on 127.0.0.1 and refuses unknown hosts and origins.
- Pages on this computer connect by themselves. Through a tunnel or on a phone, the chat box asks for the token from `pnpm exec screensquire token`. Add the public hostname to `allowedHosts` first.
- Password, token and key fields are removed before data leaves the page. This matches names and common formats, so it can miss some. Images are sent as they are, unless you hide parts of them with [**Redact**](#hiding-sensitive-data).
- Page content is marked as data, not instructions, but a hostile page could still try to steer the agent. Prefer a permission mode that asks.
- Avoid committing `dictation.apiKey` in `screensquire.config.json`; use the in-widget setup sheet (`~/.config/screensquire/dictation.json`, mode `0600`, scoped per server origin) or `SCREENSQUIRE_STT_API_KEY` in `.env.local`. `SCREENSQUIRE_STT_API_KEY` is stripped from spawned agent processes and never sent to the browser.

## Limits

- Phones and declined sharing: the page is redrawn instead of captured, so WebGL, video and cross-origin frames may be blank.
- The floating window needs Chrome or Edge on a computer.
- There is no native Android, iOS, Unity or Godot chat box yet. Use an emulator or mirrored screen with the floating window, or push captures over HTTP.

## Development

The button's picture is `widget/mark.svg` (a 256×256 vector SQ emblem for the 56×56 floating button).

`pnpm test` runs the unit and hub tests and needs no browser.

The browser tests drive the widget in Chromium:

```sh
pnpm exec playwright install chromium   # once
pnpm test:e2e
```

They include real Next.js 15 and 16 apps, in `test/e2e/fixtures/`, and need `ps` and `ss` (Linux) to count hubs. They fail if Chromium is missing. Set `SCREENSQUIRE_E2E_SKIP=1` to skip them.
