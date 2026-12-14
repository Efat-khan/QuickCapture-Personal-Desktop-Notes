# QuickCapture — Personal Desktop Notes

Local-first desktop note capture app built with **Electron + React + SQLite**.

## Implemented MVP (v1.1 aligned)

- Floating always-on-top widget that shows only the logo; click it for all features, drag it to move
- Quick capture popup with actions for:
  - Text note
  - Voice recording
  - Dashboard
- Text note capture with title/content + timestamped local persistence
- Voice recording flow (start, pause, resume, stop, save) using MediaRecorder
- SQLite storage for note metadata (`text` and `audio` notes)
- Local audio file saving under app user-data directory
- Date-wise dashboard timeline with search and note type filters
- System tray integration for fast actions and restore/hide behavior
- Secure Electron settings:
  - `contextIsolation: true`
  - `nodeIntegration: false`
  - IPC bridge through preload only

## Keyboard shortcuts (work from any app)

| Shortcut | Action |
| --- | --- |
| `Ctrl+Alt+N` | New text note |
| `Ctrl+Alt+R` | Start recording / stop and save |
| `Ctrl+Alt+T` | Today's to-do list |
| `Ctrl+Alt+L` | Notes & recordings |
| `Ctrl+Alt+M` | Reminders |
| `Ctrl+Alt+Space` | Show / hide the widget |

Shortcuts can be turned off from the tray menu (**Keyboard Shortcuts**). If another app already
uses one of them, QuickCapture skips it and shows a notification.

**Start with Windows** (tray menu) launches QuickCapture hidden in the tray when you sign in.
When running from source, it starts the production build, so run `npm run build` first.

## Reminders

Open them with the bell (click the widget's logo first), the tray menu or `Ctrl+Alt+M`. Enter what to remember and
pick a date and time. When that moment comes, a pop-up appears in the bottom-right corner with a
chime, where you can mark the reminder as done or snooze it.

QuickCapture has to be running (hidden in the tray is enough), so turn on **Start with Windows**.
Reminders that came due while it was closed are shown the next time it starts.

## Google sync and backup

Open **Settings** (gear on the widget, tray menu, or dashboard) and click **Sign in with Google**.
Everyone uses their own Google account; there is no QuickCapture server.

- Notes, to-dos, reminders and voice recordings are copied to your Google Drive and appear on every
  PC signed in to the same account. Recordings can be left out to save space.
- It syncs when the app starts, shortly after each change, every 5 minutes and on **Sync now**.
- If a note was edited on two PCs before they synced, both versions are kept; the older one is
  named "(conflict copy)".
- A backup is made each day you use the app and the last 7 are kept. **Restore** brings back items
  deleted since that day without changing what you have now.
- The data is in a hidden app folder that only QuickCapture can read. It counts towards your Google
  storage. It is not end-to-end encrypted. To delete it, open Google Drive on the web, then
  **Settings > Manage apps > QuickCapture > Delete hidden app data**.

### One-time setup by the developer

Sign-in needs a Google client ID that belongs to the app. Users do not have to do any of this.

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the
   **Google Drive API**.
2. Open **Google Auth Platform**. Set the audience to **External**, enter the app name and support
   email, and add the scopes `openid`, `email` and `.../auth/drive.appdata`.
3. Create an OAuth client of type **Desktop app**, download its JSON and save it as
   `electron/google-client.json` (see `google-client.example.json`). Git ignores this file, and
   `npm run dist` packs it into the installer. Without it, Settings says sync is not set up.
4. While the app is in "Testing", add your Gmail address under **Audience > Test users**. Only test
   users can sign in, and they have to sign in again every 7 days.
5. To let anyone sign in, publish the app (**Audience > Publish app**). Google may keep that button
   disabled until **Branding** has a home page URL and a privacy policy URL on your own authorized
   domain.

To test two "PCs" on one computer, start another copy with its own data folder (not for the installed
app): in PowerShell, `$env:QC_USER_DATA = "$env:TEMP\qc-pc2"; npm start`.

## Tech Stack

- Electron
- React + Vite
- SQLite (`better-sqlite3`)
- Lucide React icons

## Test

```bash
npm test
```

Checks the sync rules with two simulated PCs and a stand-in for Google Drive.

## Run

```bash
npm install
npm run dev
```

## Build the Windows installer

```bash
npm run dist
```

Creates, in `release/`:

- `QuickCapture-Setup-<version>.exe`: installer (Start menu + desktop shortcuts, uninstaller,
  shows the licence in `build/license.txt`). Installs per user, no admin rights needed.
- `QuickCapture-Portable-<version>.exe`: runs without installing.

Copy either file to another Windows PC; nothing else (Node, npm, Visual Studio) is needed there.
User data lives in `%APPDATA%\QuickCapture` and is kept when uninstalling. See
[Google sync and backup](#google-sync-and-backup) before building a copy that should offer sign-in.

The installers are not code-signed yet, so Windows SmartScreen shows "Windows protected your PC"
on other machines (click **More info -> Run anyway**). Signing removes that warning.

- Version: `version` in `package.json`. Publisher: `author` / `build.copyright`.
- Icons: edit the design in `scripts/generate-icons.cjs`, then run `npm run icons`.
- `npm run dist:dir` builds an unpacked app in `release/win-unpacked` (quicker, for testing).
