# Mock engine server

For development and visual checks: a fake engine dashboard that lives in memory, with invented data. It never touches a real engine.

1. Start the mock: `pnpm mock` (port 9799 by default). Option: `--emit-review-after <seconds>`, after which a new `review_requested` event arrives, to try out the notification.
2. In another terminal start the app against it: `NISSO_BASE_URL=http://127.0.0.1:9799 pnpm dev` (works in development mode only).
3. Signing in: the mock redirects back at once, so there is nothing to do after the "Sign in" button. Without a GUI: `NISSO_AUTOLOGIN=1` signs in by itself; `NISSO_SCREENSHOT=/path/picture.png` saves a PNG of the window after about 8 seconds.
4. PATCH requests and comments change the state of the mock, and it sends the matching kanban events (`completed`, `review_reopened`, `unblocked`) over the events WebSocket, as the real engine does. A restart resets everything.
5. Chat: `prompt.submit` gives a streamed answer with one tool call.
6. Trigger words in the prompt: `think` (reasoning), `meanwhile` (an interim message between two tools), `ask me` (clarify), `password` (sudo), `approve` (approval), `screen` (steps on the screen; `screen request` waits for an approval first), `forward` (queued, forwarded), `taken` (4090 SESSION_NOT_OWNED), `error` (error event), `media` (`MEDIA:` pictures and a video from the `NISSO_MOCK_MEDIA_DIR` folder, `/tmp/nisso-mock-media` by default).
7. `NISSO_AUTOLOGIN=1` works against the mock only: its authorize endpoint redirects by itself. A real server does not; there you sign in in the browser.
8. Managing the engine: skills (`/api/skills*`), MCP servers (switching the `kanban` plugin server answers 409), memory entries in `/api/learning/graph` (they can be edited and deleted), model (`/api/model/*`). Switching to the model `claude-opus-5-5-max` first answers `confirm_required`.
9. First-run wizard: `GET /api/providers/oauth`, `POST /api/providers/validate` (the key `bad` gives `invalid_key`, the key `nocredit` gives `insufficient_credit`, anything else is `ok`), `GET /api/model/recommended-default?provider=`, `PUT /api/env` (the value is neither stored nor returned), and `POST /api/plugins/kanban/tasks?board=` (a new card, visible on `/board`).
10. Projects: the app keeps them in its own userData, not in the engine. `pnpm mock --projects-into "$HOME/Library/Application Support/nisso-dev"` (or the folder of your `NISSO_DEV_SLOT`) writes the fixtures' `nisso-projects.json` there, if that folder has none yet: two projects with conversations, a scheduled job and tasks (one by its board), an archived one, a proposal of Mira that waits in Needs you, and conversations without a project. Start the dev app after it. Delete the file to start again. `POST /api/plugins/kanban/boards` makes the board of a project when it is first needed, and "Run now" on a scheduled job (`POST /api/cron/jobs/<id>/trigger`) leaves a finished run with its conversation at once. A session is found only under its own bot (`GET /api/sessions/<id>?profile=`), as in the engine. Documents of a project live in the documents folder; with `NISSO_DOCS_HOME=<folder>` the dev app keeps them there.

## Phone development

1. `pnpm build`, then `pnpm mock`, and in another terminal `NISSO_BASE_URL=http://127.0.0.1:9799 NISSO_MOBILE_DEV=1 pnpm dev`.
2. In the dev app turn on phone access under Settings › Phone. Tailscale must be running. The phone app appears on its own port, 8781 (`tailscale serve status`), and does not touch services published on ports 443 and 8443.
3. Open the printed `https://<machine>.ts.net:8781/` address in a browser at phone size (390×844), or `http://127.0.0.1:9781/` directly. `NISSO_MOBILE_DEV=1` turns off the check of the Tailscale account in development mode only.
   If the installed Nisso is running too (it holds port 9781 and Tailscale's port 8781), start the dev app with `NISSO_MOBILE_PORT=9782` as well. The dev app then leaves Tailscale alone, and the phone app is at `http://127.0.0.1:9782/`. This works only with `NISSO_MOBILE_DEV=1` and not in an installed app.
4. Pair the phone and enter the code. The mock's chat and "Needs you" work as they do on the Mac (see the trigger words above).
5. After the device is revoked, the phone app falls back to the pairing screen at once.
6. The dev app has its own data folder (`~/Library/Application Support/nisso-dev`), so it does not touch the installed Nisso.
7. Go through the other tabs of the phone app: Bots, then the entries of the More menu. Each must open and show the mock's data. The back arrow leads to the More menu.
8. Notifications (Web Push) and the app's badge:
   1. The notifications part on top of More › Settings offers its button only in an installed (standalone) app. An ordinary browser tab only says to open the app from the home screen. In desktop Chrome either install the app (the install button in the address bar, then use the window that opens), or override it in the DevTools console: `Object.defineProperty(navigator, 'standalone', { value: true })`, then reopen the Settings view (a reload drops the override).
   2. Notifications need the service worker, so use the output of `pnpm build`, not the dev server. `localhost` and `127.0.0.1` are secure contexts, so push works in Chrome.
   3. Turn notifications on and allow them in the browser's question. The Mac's list of phones then shows, without a reload, that this device has notifications on.
   4. "Test notification" sends one to this device at once, whatever the Mac is doing, so delivery can be checked without locking the Mac.
   5. A real notification is sent only when the Mac is away (locked screen, or idle for 5 minutes), phone access is on, and the phone app is not in the foreground. `--emit-review-after 25` makes an item that waits for an approval.
   6. The badge follows the number of "Needs you" items: in an open app it updates at once (watch the `navigator.setAppBadge` / `clearAppBadge` calls in DevTools).
   7. Turning notifications off deletes the subscription in the browser and on the Mac. After a revoke and a new pairing the phone registers its subscription again by itself.
