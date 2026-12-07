# Slack Authentication & Troubleshooting

Read this reference when `scripts/slack2text.mjs` reports missing credentials or an expired/invalid Slack session (`invalid_auth`, `not_authed`, `token_revoked`, `token_expired`).

Credentials are validated via `auth.test` and stored locally (never printed to stdout):
- **macOS**: `~/.config/slack-thread-text/config.json` (mode `600`)
- **Windows**: `%APPDATA%\slack-thread-text\config.json`

## macOS: Sync From Chrome

1. Ensure the target Slack workspace is logged in at `https://app.slack.com/client` in Google Chrome.
2. Run:
   ```bash
   node "<skill-dir>/scripts/slack2text.mjs" login
   ```
   If Chrome has multiple profiles, target the work profile by name, directory, or email:
   ```bash
   node "<skill-dir>/scripts/slack2text.mjs" login --profile "Profile 1"
   ```
3. On first run, macOS may prompt for Keychain access to `Chrome Safe Storage` — ask the user to click **Allow**.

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
