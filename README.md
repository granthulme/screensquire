# ScreenSquire

An AI agent that lives in your app while you build it. Send it a screenshot, a region or a short clip from a button on the page, say what should change, and it edits your project with the app's state in hand.

It has two parts:

- **Hub**: a small Node server that runs in your project and starts the agent there.
- **Chat box**: a script in your web page, or a floating window next to a game, desktop app or emulator.

## Vite apps

```sh
pnpm add -D screensquire
```

```js
import screensquire from 'screensquire/vite';
export default { plugins: [react(), screensquire()] };
```

A button now floats over your app while the dev server runs. Click it or press Alt+Shift+K to open the chat, and drag it to any edge of the window. Production builds are untouched, and your app code does not change.

You need Node 22 or later and one of the agents below, signed in.

### Shared projects

Everyone who works on the project gets the button, connected to their own agent and account. To let each developer choose, use:

```js
screensquire({ optIn: true })
```

It then stays off until someone adds `SCREENSQUIRE=1` to their own `.env.local`, which should not be committed. `SCREENSQUIRE=0` turns it off in any project.

## Other web apps

Install it the same way, run `pnpm exec screensquire` in the project, and add this to the development page only:

```html
<script type="module" src="http://127.0.0.1:4747/widget.js"></script>
```

Next.js has no plugin yet.

## Games, desktop apps and emulators

1. Install it and run `pnpm exec screensquire` in the project and open `http://127.0.0.1:4747/` in Chrome.
2. Press the float button to keep the chat above other windows.
3. Press **Screen** and choose the window to share. Later captures reuse that choice.

Bind `screensquire shot` and `screensquire clip` to keyboard shortcuts to capture without leaving the game.

A screenshot of another program carries no app state by itself. Any language can push it over HTTP:

```sh
TOKEN=$(screensquire token)
# Latest state, attached to every later capture
curl http://127.0.0.1:4747/api/state -H "Authorization: Bearer $TOKEN" -d '{"app":"my-game","state":{"level":3,"hp":40}}'
# The app's own screenshot plus state; appears in the chat ready to send
curl http://127.0.0.1:4747/api/capture -H "Authorization: Bearer $TOKEN" -d '{"app":"my-game","image":"data:image/png;base64,...","state":{}}'
```

## What is sent

| | Web page | Shared window |
|---|---|---|
| Image, or up to 8 frames from a clip | yes | yes |
| URL, viewport, browser, focused element | yes | |
| Elements shown, with selectors and React or Vue component names and props | yes | |
| Console, network requests, recent clicks | yes | |
| localStorage and sessionStorage | yes | |
| App state | if registered | if pushed |

Click an attachment to see its exact data before sending. The message holds a summary; the full data is saved in `.screensquire/captures/`, where the agent can read it. That folder ignores itself in git.

Register app state from a web app, for example a store:

```js
if (import.meta.env.DEV) (window.__SCREENSQUIRE_STATE__ ??= {}).cart = () => useCart.getState();
```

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

You can also switch agent, model and permission mode in the chat box. Agents are reached through the [Agent Client Protocol](https://agentclientprotocol.com), so any agent that speaks it can be added.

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
| Alt+Shift+C | Start or stop a clip |
| Alt+Shift+K | Open or close the chat |
| Enter / Shift+Enter | Send / new line |

All of them can be changed under **Settings** in the chat box, along with a light, dark or system theme. They are saved in `~/.config/screensquire/preferences.json` and apply to every project.

These shortcuts work while the page or the chat window has focus. For a game or another app, bind the commands above in your desktop's settings instead.

## Chat history

The side panel button at the left of the header lists this project's earlier chats, and the box grows sideways to make room. In a small window the list covers the chat instead. Search looks through titles and messages. Pick a chat to go on with it; the agent remembers it if it can resume sessions, and the chat says so if not.

Chats are saved on your computer, in `.screensquire/chats/` in the project, which git ignores (including bounded diff hunks for changed files, excluding files that look like secrets). A deleted chat can be restored with **Undo** while the list is open. Its captures stay in `.screensquire/captures/`.

## Reviewing, editing and reverting changes

In a git project, each turn that edits files adds a collapsible changes card to the chat. Expand a file to inspect its diff, or click **Edit** on a hunk to tweak small UTF-8 text changes straight to disk (with live HMR and a coalesced note to the agent on the next prompt).

Click **Revert** on a file or **Revert all** on the card to restore files to their state before that turn without disturbing your git staging area. Revert applies to git projects only: gitignored files and submodules are excluded, revert is disabled when turns from two chats overlap or (for **Revert all**) when a turn exceeds the file-list cap, and revert is refused if a file changed after that turn, switched between file and directory, or if git has garbage-collected the snapshot.

## Branches and commits

In a git project, a row under the header shows the branch being edited. Pick another to switch, or choose **New branch…**. Git refuses a switch that would overwrite uncommitted changes; otherwise they come along. A branch that is open in another worktree cannot be picked: start ScreenSquire in that folder.

If the branch's remote is on GitHub, **Commit** lists the changed files, commits the ticked ones and pushes to the branch of the same name. Leave the message empty and the chosen agent writes it from the diff; the commit then goes ahead without showing it first. Files that look like secrets start unticked. Pushing uses your own git sign-in.

## Security

The agent can edit files and run commands, so whoever can use the chat box can too.

- Whatever you attach goes to the agent you chose, and so to its model provider. Do not capture data you may not share with them.
- The hub listens on 127.0.0.1 and refuses unknown hosts and origins.
- Pages on this computer connect by themselves. Through a tunnel or on a phone, the chat box asks for the token from `screensquire token`. Add the public hostname to `allowedHosts` first.
- Password, token and key fields are removed before data leaves the page. This matches names and common formats, so it can miss some. **Images are not redacted.**
- Page content is marked as data, not instructions, but a hostile page could still try to steer the agent. Prefer a permission mode that asks.

## Limits

- Phones and declined sharing: the page is redrawn instead of captured, so WebGL, video and cross-origin frames may be blank.
- The floating window needs Chrome or Edge on a computer.
- There is no native Android, iOS, Unity or Godot chat box yet. Use an emulator or mirrored screen with the floating window, or push captures over HTTP.

## Development

The button's picture is `widget/mark.svg`.

`pnpm test`
