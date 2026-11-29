# Browser UI, Pop-Over Deck & Styling Architecture

Voicebox centers the browser interface (`public/index.html`, `public/fused.js`) on a live voice stage while organizing files, conversation history, Mini-Apps, and host configuration into pop-over cards and top-bar dialogs. For component-level extraction history and CSS specificity proofs, see [`07-architecture.md`](07-architecture.md#8-subsystem-ownership--boundaries).

---

## 1. Using the Interface

### Centered Hero Microphone & Composer
- **Microphone (`#mic`)**: Click `#mic` or press `M` (configurable via `public/components/mic-hotkey-controller.mjs`) to start or stop a live voice session.
- **Barge-In**: Speak at any time while the assistant is talking to interrupt playback immediately and redirect the conversation (`tests/ldxa-barge-in-browser.test.mjs` also holds an echo until after the flush to verify the synthetic provider does not resume playback from a queued response).
- **Text Composer (`#text-form`)**: Type commands or questions directly when working in quiet environments or testing with `VOICEBOX_RESOLVER=script`.

### Pop-Over Bubbles (`#sqeh-deck`)
- **Files (`#sqeh-files-bubble`)**: Opens the active project file list (`#made-list`) in a compact floating pop-over card. Switch between a local directory (File System Access API) or the persistent in-browser OPFS scratchpad.
- **File Viewer (`#sqeh-reader-bubble` / `#reader`)**: Displays file contents in a floating viewer popover, opening automatically when you ask the assistant to *"open \<file\>"* or *"show me \<file\>"*. Includes a **Minimize to Bubble** (`#reader-minimize`) button and an **Open as Mini-App** (`#file-run-app`) action for `.html` files.
- **Mini-Apps (`#sqeh-actions`)**: Interactive HTML apps and games saved in the project—or created live during conversation—open in a draggable, resizable, expandable window (`#mini-app-container`) inside a double-iframe sandbox (`public/mini-app-bridge.html`, see [`17-mini-apps-architecture.md`](17-mini-apps-architecture.md)). Deleting a Mini-App removes a same-named file only when the Mini-App record owns it; saving a file as a Mini-App refuses `mini-app-name-taken` if another Mini-App already holds that slug.
- **Recent Turns (`#sqeh-toggle-history`)**: Opens `#session` displaying recent conversation turns, tool execution timings, and inline file edit chips.

### Top Bar Controls
- **Theme Toggle (`#theme-toggle`)**: Switches between Warm Paper (light), Dark, and **System (match device)**. `public/theme-boot.js` applies stored choices before first paint, while `public/style.css` declares `color-scheme: light dark` with `light-dark()` tokens so scriptless loads still follow the OS (`public/theme.mjs`).
- **Harnesses**: Inspect and activate installed coding agent harnesses (Pi, Claude Code, etc.) directly in the UI without environment variables (`public/components/harnesses-dialog.mjs`). Version probes return at their timeout even if a detached child retains output pipes.
- **Environments**: Manage local, fenced sandbox, and paired remote execution environments (`public/components/environment-list.mjs`). `public/components/environment-root-dialog.mjs` owns the root surface ("Use browser workspace", "Pick a local folder…", "Set machine root", and creating a project by name); declaring the same host twice deduplicates rows, and unreachable hosts surface the remedy.
- **Extensions**: Review extension capability disclosures, approve pending proposals, and inspect the WebAssembly tool shelf (`public/extensions-ui.mjs`).
- **Settings (⚙)**: Configure voice selection, assistant instructions, audio input/output devices (`public/components/audio-device-controller.mjs`), microphone hotkey (`public/components/mic-hotkey-controller.mjs`), and provider API keys (`public/settings-ui.mjs`). Header gear, the `open_panel` (`settings`) voice command, and quick-dock Settings all share one opener.

---

## 2. Declarative System Command Bus

Deterministic voice commands (`lib/system-commands.mjs`, catalogued in [`21-voice-system-commands.md`](21-voice-system-commands.md)) reach UI components through `public/components/system-command-bus.mjs` without growing `public/fused.js`:

```javascript
// 1. Browser client-side handler (public/components/*.mjs):
import { registerSystemCommand } from "./components/system-command-bus.mjs";

registerSystemCommand("toggle_preview", async (cmd, context) => {
  // Execute feature action in browser
  return { ok: true, active: true };
}, {
  category: "preview",
  description: "Toggles markdown preview panel",
});

// 2. Server voice vocabulary registration (lib/system-commands.mjs):
import { registerSystemCommandDeclaration } from "./lib/system-commands.mjs";

registerSystemCommandDeclaration({
  category: "preview",
  command: "toggle_preview",
  phrases: ["toggle preview", "preview panel"],
  description: "Toggles markdown preview panel",
});
```

---

## 3. Standalone UI Helpers & Built-In Mini-Apps

- **Presence & Floor Control**: `public/presence-ui.mjs`
- **Live Vision Encoding & Grounding**: `public/vision-frame-encoder.mjs`, `public/vision-grounding.mjs`
- **Audio Meters & Document-PiP**: `public/audio-meters.mjs`, `public/pip-mic.mjs`
- **Externalized Built-In Mini-Apps** (zero inline `<script>` blocks, audited by `tests/csp-report-only.test.mjs`):
  - `public/apps/agent-monitor.html` + `public/apps/agent-monitor.js`
  - `public/apps/landing-inspector.html` + `public/apps/landing-inspector.js` (reads real host answers from `POST /api/branches/merge`, verified by `tests/landing-inspector-land-status.test.mjs`)
  - `public/apps/live-vision-studio.html` + `public/apps/live-vision-studio.js`

---

## 4. Surface-Scoped Stylesheets & Visual Invariants

`public/style.css` composes five cascade-ordered stylesheets under `public/styles/`, linked directly in `public/index.html` for parallel fetch without FOUC (`tests/css-bundle.test.mjs`, `tests/served-vs-disk.test.mjs`, `tests/theme-first-paint.test.mjs`):

| Stylesheet | Surface Ownership |
|---|---|
| `public/styles/tokens.css` | `@font-face`, `light-dark()` color tokens, `--text-*` type scale (0.75rem / 12px floor), reset, utilities (`.sr-only` uses `overflow: clip`) |
| `public/styles/stage.css` | Room layout, centered `#mic` voice stage (halo-free states verified by `tests/mic-no-halo.test.mjs`), audio meters, composer (`#utterance`), presence strip |
| `public/styles/deck.css` | SQEH 3-state deck, Quick Files tiles, File Viewer (`#reader`), recent turns, project-switch outline cue (`tests/project-switch-outline.test.mjs`), activity log |
| `public/styles/dialogs.css` | Native `<dialog>` modals (Settings, Harnesses, Extensions, Environments, Change log, Branches, Doctor, Transcript) |
| `public/styles/mini-apps.css` | Mini-app window container, double-iframe bridge viewport, floating bubble dock |

Additional standalone page styling and readability guards:
- **Environment Page Palette**: `public/environment.css` (11 `light-dark()` tokens, `.sr-only` `overflow: clip`, `::placeholder` contrast).
- **Type Scale & Placeholder Contrast Guards**: `tests/type-scale-tokens.test.mjs` and `tests/type-scale.test.mjs` enforce the 12px readability floor (`rem` scaling across desktop, 375px mobile, `public/pip-mic.mjs`, `public/apps/agent-monitor.html`, `public/apps/landing-inspector.html`, and `designs/prototype.html`); `tests/placeholder-contrast-browser.test.mjs` pins opaque and composer placeholder contrast across light and dark themes.
