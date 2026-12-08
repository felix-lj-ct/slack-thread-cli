# Slack Authentication & Troubleshooting

Read this reference when `scripts/slack2text.mjs` reports missing credentials or an expired/invalid Slack session (`invalid_auth`, `not_authed`, `token_revoked`, `token_expired`).

Credentials are validated via `auth.test` and stored locally (never printed to stdout):
- **macOS**: `~/.config/slack-thread-text/config.json` (mode `600`)
- **Windows**: `%APPDATA%\slack-thread-text\config.json`

## macOS: Guided Sync From Chrome (Default)

1. Run `login` with `--open` and pass the user's Slack link (so it targets the exact workspace):
   ```bash
   node "<skill-dir>/scripts/slack2text.mjs" login "<slack-url>" --open
   ```
   - If Chrome already has a valid session for that workspace, this succeeds immediately and you can retry fetching the thread right away.
   - If the workspace is not logged in or the session expired, `--open` automatically opens the exact workspace login URL (e.g. `https://<workspace>.slack.com` or `https://app.slack.com/client`) in the user's **regular Google Chrome profile** and returns immediately without hanging.
   - If Chrome has multiple profiles, you can add `--profile "Profile 1"` (by name, directory, or email).
2. If `--open` reports that login is required:
   - Inform the user that the Slack login page has been opened in their regular Google Chrome (also include the login URL from the CLI output so they can click it if needed).
   - Ask them to sign in to the workspace until they can see the channel list, then let you know.
   - Remind them that on first sync, macOS may show a Keychain prompt for `Chrome Safe Storage` — click **Allow** (or **Always Allow**).
3. After the user confirms they have signed in, run sync again and retry the original command:
   ```bash
   node "<skill-dir>/scripts/slack2text.mjs" login "<slack-url>"
   ```

## Windows: Sync From Chrome

### Option A: Direct Sync (Chrome without v20 App-Bound Encryption lock)
```powershell
node "<skill-dir>\scripts\slack2text.mjs" login
# Optional profile filter:
node "<skill-dir>\scripts\slack2text.mjs" login --profile "Profile 1"
```

### Option B: CDP Mode (Recommended for Windows Chrome 127+ App-Bound Encryption `v20`)
If direct sync fails with a `v20` / App-Bound Encryption error, ask the user to run these steps (do **not** kill Chrome yourself):
1. Close all Chrome windows (including background tray processes).
2. Launch Chrome with a local debugging port and open Slack:
   ```powershell
   & "$env:ProgramFiles\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 "https://app.slack.com/client"
   ```
   Append `--profile-directory="Profile 1"` if a specific profile is needed.
3. Once logged in to the target workspace, run:
   ```powershell
   node "<skill-dir>\scripts\slack2text.mjs" login --cdp
   ```
   (Pass a custom port if not `9222`, e.g. `login --cdp 9333`.) After sync succeeds, the user can close the debugging Chrome window.

## Alternative: Official Token or Manual Setup

For an official Slack App token (`xoxp-` / `xoxb-`) or manual configuration, ask the user to run interactively in their own terminal (never paste tokens into chat):
```bash
node "<skill-dir>/scripts/slack2text.mjs" --setup
```

Environment variables also work and take precedence over the config file:
- `SLACK_TOKEN` (`xoxp-...`, `xoxb-...`, or `xoxc-...`)
- `SLACK_COOKIE` (`xoxd-...`, required when `SLACK_TOKEN` starts with `xoxc-`)
