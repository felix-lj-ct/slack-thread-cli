# slack-thread-cli (`slack2text`)

[中文](#中文) | [English](#english)

> **For AI Agents**: This repository includes a standalone, zero-dependency Agent Skill under [`skills/slack-thread-text/`](skills/slack-thread-text/).
> - **Skill entry point**: [`skills/slack-thread-text/SKILL.md`](skills/slack-thread-text/SKILL.md)
> - **Auth & troubleshooting reference** (load only on auth errors): [`skills/slack-thread-text/references/auth.md`](skills/slack-thread-text/references/auth.md)
> - **Bundled CLI executable**: [`skills/slack-thread-text/scripts/slack2text.mjs`](skills/slack-thread-text/scripts/slack2text.mjs) (self-contained with `scripts/lib/`)

---

<a id="中文"></a>

## 中文

传入一个 Slack 消息或线程链接（在 Slack 中点击 **Copy link** 获得），拉取主消息及该线程下的全部回复（包含每条消息的发言人、时间、正文、`@人名` 还原、附件与文件），输出为纯文本或 JSON；同时支持以当前账号身份**回复指定线程**或**向指定频道发送消息并触发真实 `@人` / `@Bot` 提醒**。

- 支持 **macOS** 和 **Windows**
- 零外部依赖，仅需 **Node.js >= 22.5**（推荐 Node 24 LTS，使用内置 `fetch`、`WebSocket`、`node:sqlite`）
- 内置开箱即用的 **Agent Skill**：[`skills/slack-thread-text/SKILL.md`](skills/slack-thread-text/SKILL.md)

### 适用场景

- **不需要申请/创建 Slack App**：直接复用你本机 Chrome 中已登录的 Slack 网页版会话，特别适合公司 IT/安全策略严格、不方便自建或审批 Slack App 的场景。
- **直接使用个人账号权限**：天然具备你本人可访问的公开频道、私有频道、私聊（DM）及 Enterprise Grid 权限，无需把 Bot 逐个拉进频道。
- **多 Slack Workspace 跨区协作**：例如你的 Bot / Agent 接入在 Workspace A 接收任务，但任务里的讨论链接指向另一个 Workspace B（该 Bot 未安装或无权访问）。只要你在 Chrome 中登录过这些工作区，`slack2text login` 会一次同步多个工作区凭据，运行时自动按链接域名（如 `team-b.slack.com`、`org.enterprise.slack.com`）匹配对应 Workspace 拉取或回复。
- **为 AI Agent 提供完整上下文并辅助回复**：一键把冗长的 Slack 讨论转成纯文本或结构化 JSON 供 Agent 总结、提取结论或排查问题，并可在人工确认后直接回复到原线程。

> 注意：跨 Workspace 自动匹配依赖链接中的工作区域名（通过 Slack「Copy link」复制的 `https://<workspace>.slack.com/archives/...` 或 Enterprise Grid 链接）。若使用不含工作区域名的 `app.slack.com/client/...` 链接，将默认使用配置文件中的第一个工作区。

---

### 1. 安装

进入项目目录，全局链接 `slack2text` 命令：

#### macOS
```bash
cd /path/to/slack-thread-cli
npm link
```

#### Windows (PowerShell)
```powershell
cd C:\path\to\slack-thread-cli
npm link
```

验证安装成功：
```bash
slack2text --help
```

> 也可以不执行 `npm link`，直接用 `node /path/to/slack-thread-cli/bin/slack2text.mjs ...` 运行。

---

### 2. 登录（获取 Slack 凭据）

不需要申请或创建 Slack App，直接复用你在 Google Chrome 中已登录的 Slack 网页版会话。凭据会经过 `auth.test` 校验后保存在本地配置文件中：

- **macOS**：`~/.config/slack-thread-text/config.json`（权限 `600`）
- **Windows**：`%APPDATA%\slack-thread-text\config.json`

#### macOS 登录步骤

1. 在终端直接运行：
   ```bash
   slack2text login
   # 指定目标链接或工作区（未登录时直达该工作区登录页）：
   slack2text login "https://your-workspace.slack.com/archives/C01234567/p1712345678123456"
   # 如果 Chrome 有多个账号 Profile，可以按名称、目录或邮箱指定：
   slack2text login --profile "Profile 1"
   # 非交互 / Agent 场景：未登录时打开平常的 Chrome 登录页后立即返回，不阻塞等待
   slack2text login "https://your-workspace.slack.com/..." --open
   ```
2. **自动引导登录**：
   - 如果 Chrome 里已经登录了目标工作区，会直接提取并校验同步；
   - 如果尚未登录或会话已过期，CLI 会自动用你平常的 **Google Chrome**（保留原有 Profile / 公司 SSO）打开对应工作区的登录页并在终端等待；你在 Chrome 完成登录进入频道列表后，CLI 会自动检测并完成同步（也可按回车立即检测）。
   - 支持 **Enterprise Grid**：即使链接使用子工作区域名（如 `team.slack.com`），而组织认证域名为 `org.enterprise.slack.com`，也会自动校验频道可达性并建立域名别名映射。
3. 首次运行可能弹出 macOS 钥匙串授权（读取 `Chrome Safe Storage`），点「允许」或「始终允许」即可。
4. 看到 `✓ Slack 凭据同步成功` 和工作区列表即完成。

#### Windows 登录步骤

##### 方式一：直接同步（适用于 Chrome 未锁定或未启用 v20 加密的环境）
1. 在 **Google Chrome** 中打开 `https://app.slack.com/client` 并登录进入目标工作区。
2. 在 PowerShell 中运行：
   ```powershell
   slack2text login
   # 指定特定 Chrome Profile：
   slack2text login --profile "Profile 1"
   ```

##### 方式二：CDP 模式（推荐，完全兼容 Windows Chrome 127+ App-Bound Encryption）
新版 Windows Chrome 启用了 App-Bound Encryption (`v20`)，不允许外部程序直接解密磁盘上的 Cookie 文件。遇到该提示时，按以下 3 步通过 Chrome 调试端口一键提取：

1. **完全关闭所有 Chrome 窗口**（含系统托盘后台进程）。
2. 在 PowerShell 中用调试端口启动 Chrome 并打开 Slack：
   ```powershell
   & "$env:ProgramFiles\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 "https://app.slack.com/client"
   ```
   > 若需指定工作账号 Profile，追加 `--profile-directory="Profile 1"`。
3. 确认页面进入目标 Slack 工作区后，在 PowerShell 中运行：
   ```powershell
   slack2text login --cdp
   ```
   同步完成后即可正常关闭该调试 Chrome 窗口，之后日常使用不再需要开启调试端口。

#### 备选：官方 Slack App Token / 手动配置

如果已有官方 Token（`xoxp-` / `xoxb-`）或想手动粘贴凭据，可在任意平台运行：

```bash
slack2text --setup
```

或直接通过环境变量传入（优先级高于配置文件）：

- **macOS (zsh/bash)**：
  ```bash
  export SLACK_TOKEN="xoxp-..."
  # 使用 xoxc- 时同时设置：
  export SLACK_COOKIE="xoxd-..."
  ```
- **Windows (PowerShell)**：
  ```powershell
  $env:SLACK_TOKEN = "xoxp-..."
  # 使用 xoxc- 时同时设置：
  $env:SLACK_COOKIE = "xoxd-..."
  ```

#### 会话过期或未登录如何处理

- **交互式终端中**：直接运行 `slack2text "<url>"` 或 `slack2text reply "<url>" ...` 时，如果检测到未配置凭据或会话过期（`invalid_auth` / `token_expired`），会自动从本机 Chrome 同步；若 Chrome 中也未登录，会自动用你平常的 Chrome 打开目标工作区登录页并等待登录完成后自动重试原命令（可加 `--no-browser` 关闭自动打开浏览器）。
- **非交互 / Agent 场景**：先执行 `slack2text login "<url>" --open`（若未登录会自动在 Chrome 打开登录页并立即返回登录链接），等用户在 Chrome 登录后再执行 `slack2text login "<url>"` 并重试原命令。
- **Windows 新版 Chrome**：若遇到 `v20` 加密限制，使用 `slack2text login --cdp` 刷新。

---

### 3. 使用方式

在 Slack 桌面端或网页版中，右键任意主消息或线程回复 → 点击 **Copy link**，然后运行：

```bash
# 直接输出纯文本（包含频道名、主消息与全部线程回复、发言人、时间）
slack2text "https://your-workspace.slack.com/archives/C01234567/p1712345678123456"

# 通过 stdin 管道传入链接
echo "https://your-workspace.slack.com/archives/C01234567/p1712345678123456" | slack2text

# 同时保存到文件
slack2text "https://your-workspace.slack.com/archives/C01234567/p1712345678123456" -o thread.txt

# 输出结构化 JSON（便于脚本或 AI 二次处理）
slack2text "https://your-workspace.slack.com/archives/C01234567/p1712345678123456" --json

# 在指定频道发送消息（支持频道链接、频道 ID 或 #频道名；可用 --mention 触发真实 @提醒，支持真人、Bot、here/channel）
slack2text send "https://your-workspace.slack.com/archives/C01234567" --mention "Alice" -m "帮忙看下这个发布问题"
slack2text send "#general" --mention "Release Bot" -m "你好"

# 先用 --dry-run 预览解析出的频道 ID 和 <@USER_ID>，确认无误后再去掉 --dry-run 发送
slack2text send "#general" --mention "Alice" -m "你好" --dry-run

# 回复该消息/线程（以当前登录账号身份发送，同样支持 --mention 和 --dry-run）
slack2text reply "https://your-workspace.slack.com/archives/C01234567/p1712345678123456" -m "已收到，正在处理"

# 通过 stdin 发送多行回复（可加 --broadcast 同时发送到频道，或 --json 输出结果）
cat <<'EOF' | slack2text reply "https://your-workspace.slack.com/archives/C01234567/p1712345678123456"
已排查原因：
1. 配置项缺失
2. 修复 PR 已提交
EOF
```

> 注意：在 PowerShell 或 zsh 中，包含 `?thread_ts=...&cid=...` 的链接务必用双引号 `"..."` 包起来，防止 `&` 被 shell 解释。

#### 输出示例

```text
频道: #eng-releases
链接: https://your-workspace.slack.com/archives/C01234567/p1712345678123456
消息数: 3

---

[主消息] Alice (2026-12-07 10:15)
@Bob 帮忙看下这个发布问题

---

[回复 1] Bob (2026-12-07 10:18)
已定位，是配置缺失，正在修复

---

[回复 2] Charlie (2026-12-07 10:21)
已合入 PR #42 (https://github.com/org/repo/pull/42)
```

---

### 4. 作为 Agent Skill 安装使用

本仓库内置了面向 AI Agent 的独立 Skill 包，位于 `skills/slack-thread-text/`（自包含零依赖脚本与登录排障参考，复制整个目录即可使用，无需单独 `npm link`）：

| 文件 / 目录 | 给 Agent 的用途 |
| --- | --- |
| `skills/slack-thread-text/SKILL.md` | **Skill 入口文件**（触发描述、拉取/回复流程、人工确认与安全边界） |
| `skills/slack-thread-text/references/auth.md` | 认证失败或未登录时按需读取的登录/排障指南 |
| `skills/slack-thread-text/scripts/slack2text.mjs` | Skill 内置可执行脚本（配合同级 `lib/` 独立运行） |

#### 安装到 Agent（Claude Code / Codex / Cursor 等）

将 `skills/slack-thread-text` 整个目录软链接或复制到对应 Agent 的 skills 目录：

```bash
# 克隆仓库后软链接到 Claude Code 全局 skills 目录
git clone https://github.com/felix-lj-ct/slack-thread-cli.git
ln -s "$(pwd)/slack-thread-cli/skills/slack-thread-text" ~/.claude/skills/slack-thread-text

# 或直接复制目录分发到其他 Agent / 机器
cp -R slack-thread-cli/skills/slack-thread-text ~/.claude/skills/slack-thread-text
```

你也可以直接把本仓库链接发给 Agent，让它阅读 `skills/slack-thread-text/SKILL.md` 并把 `skills/slack-thread-text/` 安装到它的 skills 目录。

安装后，在对话中直接粘贴 Slack 消息/线程链接（如「总结一下这个 Slack thread：https://...」或「帮我起草并回复这条 Slack 线程」）即可自动触发。

---

### 5. 开发与测试

```bash
npm test
```

---

<a id="english"></a>

## English

Pass a copied Slack message or thread URL (via **Copy link** in Slack) to fetch the parent message and all thread replies — with resolved author names, timestamps, `@mentions`, attachments, and file links — as plain text or JSON, and optionally **reply to threads** or **send channel messages with real `@user` / `@bot` mentions**.

- Supports **macOS** and **Windows**
- **Zero external dependencies**, requires only **Node.js >= 22.5** (Node 24 LTS recommended; uses built-in `fetch`, `WebSocket`, `node:sqlite`)
- Ships with a standalone **Agent Skill**: [`skills/slack-thread-text/SKILL.md`](skills/slack-thread-text/SKILL.md)

### When To Use This

- **No Slack App required**: Reuses your existing Google Chrome Slack web session directly — ideal for corporate environments where creating or approving custom Slack Apps is restricted.
- **Uses your personal account permissions**: Accesses any public channel, private channel, DM, or Enterprise Grid workspace that your own Slack account can see, without inviting a bot into every channel.
- **Cross-workspace collaboration**: Ideal when your bot or AI agent operates in Workspace A, while incoming tasks reference Slack thread links in Workspace B (where the bot is not installed). As long as you are signed into those workspaces in Chrome, `slack2text login` syncs all of them at once and automatically selects the right credentials by URL host (e.g., `team-b.slack.com`, `org.enterprise.slack.com`).
- **Context ingestion & human-approved replies for AI Agents**: Feeds full Slack threads into an agent as plain text or JSON, and lets the agent draft and post thread replies after explicit user confirmation.

> Note: Automatic multi-workspace routing relies on the workspace hostname in the URL (standard **Copy link** URLs such as `https://<workspace>.slack.com/archives/...` or Enterprise Grid URLs). Links under `app.slack.com/client/...` without a workspace subdomain fall back to the default workspace in your config.

---

### 1. Installation

Link the `slack2text` CLI globally from the repository root:

#### macOS
```bash
cd /path/to/slack-thread-cli
npm link
```

#### Windows (PowerShell)
```powershell
cd C:\path\to\slack-thread-cli
npm link
```

Verify installation:
```bash
slack2text --help
```

> Or run directly without `npm link`: `node /path/to/slack-thread-cli/bin/slack2text.mjs ...`

---

### 2. Login (Sync Slack Credentials)

No Slack App setup is needed. Credentials are verified via `auth.test` and saved locally:

- **macOS**: `~/.config/slack-thread-text/config.json` (mode `600`)
- **Windows**: `%APPDATA%\slack-thread-text\config.json`

#### macOS

1. Run in your terminal:
   ```bash
   slack2text login
   # Or target a specific Slack URL/workspace directly:
   slack2text login "https://your-workspace.slack.com/archives/C01234567/p1712345678123456"
   # Target a specific Chrome profile by name, directory, or email:
   slack2text login --profile "Profile 1"
   # Non-interactive / AI Agent mode: open Chrome login page and return immediately
   slack2text login "https://your-workspace.slack.com/..." --open
   ```
2. **Guided login**:
   - If Chrome already has a valid session for the workspace, credentials sync immediately.
   - If not signed in or expired, the CLI opens the workspace login URL in your **regular Google Chrome** (preserving your usual profile/SSO) and polls until sign-in completes (or press Enter to check immediately).
   - **Enterprise Grid** sub-workspace hostnames (e.g. `team.slack.com` under `org.enterprise.slack.com`) are automatically verified and saved as workspace aliases.
3. On first run, click **Allow** (or **Always Allow**) if macOS prompts for Keychain access to `Chrome Safe Storage`.

#### Windows

##### Option A: Direct Sync (Chrome without v20 App-Bound Encryption lock)
```powershell
slack2text login
# Optional profile filter:
slack2text login --profile "Profile 1"
```

##### Option B: CDP Mode (Recommended for Windows Chrome 127+ App-Bound Encryption `v20`)
1. Close all Chrome windows (including background tray processes).
2. Launch Chrome with a local debugging port and open Slack:
   ```powershell
   & "$env:ProgramFiles\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 "https://app.slack.com/client"
   ```
   Append `--profile-directory="Profile 1"` if needed.
3. Once logged in to your workspace(s), run:
   ```powershell
   slack2text login --cdp
   ```
   After sync succeeds, you can close the debugging Chrome window.

#### Alternative: Official Token or Environment Variables

For an official `xoxp-` / `xoxb-` token or manual entry, run:
```bash
slack2text --setup
```

Or set environment variables (which take precedence over the config file):
- `SLACK_TOKEN` (`xoxp-...`, `xoxb-...`, or `xoxc-...`)
- `SLACK_COOKIE` (`xoxd-...`, required when using `xoxc-`)

When credentials are missing or expired (`invalid_auth` / `token_expired`):
- **Interactive terminal**: running `slack2text "<url>"` or `slack2text reply` automatically syncs from Chrome, opens the target workspace login page in your normal Chrome if needed, waits for sign-in, and retries the original command (pass `--no-browser` to disable).
- **Non-interactive / AI Agent**: run `slack2text login "<url>" --open` to open the login page and return the URL immediately, then re-run `slack2text login "<url>"` after the user signs in.
- **Windows Chrome 127+**: use `slack2text login --cdp` if `v20` App-Bound Encryption blocks disk decryption.

---

### 3. Usage

Right-click any message or thread reply in Slack → **Copy link**, then run:

```bash
# Fetch full thread as plain text
slack2text "https://your-workspace.slack.com/archives/C01234567/p1712345678123456"

# Read link from stdin
echo "https://your-workspace.slack.com/archives/C01234567/p1712345678123456" | slack2text

# Save output to a file
slack2text "https://your-workspace.slack.com/archives/C01234567/p1712345678123456" -o thread.txt

# Output structured JSON
slack2text "https://your-workspace.slack.com/archives/C01234567/p1712345678123456" --json

# Send a message to a channel (by channel URL, channel ID, or #channel-name; --mention resolves real users, bots, or here/channel)
slack2text send "https://your-workspace.slack.com/archives/C01234567" --mention "Alice" -m "Please take a look at this release"
slack2text send "#general" --mention "Release Bot" -m "Hello"

# Preview resolved channel ID and <@USER_ID> mentions without sending
slack2text send "#general" --mention "Alice" -m "Hello" --dry-run

# Post a reply to the thread as your logged-in account (also supports --mention and --dry-run)
slack2text reply "https://your-workspace.slack.com/archives/C01234567/p1712345678123456" -m "Got it, looking into this now."

# Multi-line reply via stdin (optional: --broadcast to also send to channel, --json for JSON output)
cat <<'EOF' | slack2text reply "https://your-workspace.slack.com/archives/C01234567/p1712345678123456"
Root cause identified:
1. Missing config entry
2. Fix PR opened
EOF
```

> Always double-quote URLs containing `?thread_ts=...&cid=...` so `&` is not interpreted by your shell.

---

### 4. Installing As An Agent Skill

Copy or symlink the self-contained `skills/slack-thread-text/` directory into your agent's skills directory (no `npm link` or `npm install` needed):

| Path | Purpose For Agents |
| --- | --- |
| `skills/slack-thread-text/SKILL.md` | **Skill entry point** (triggers, read/reply workflows, confirmation & safety rules) |
| `skills/slack-thread-text/references/auth.md` | On-demand auth setup & troubleshooting reference |
| `skills/slack-thread-text/scripts/slack2text.mjs` | Self-contained CLI script (runs with sibling `lib/`) |

```bash
git clone https://github.com/felix-lj-ct/slack-thread-cli.git
ln -s "$(pwd)/slack-thread-cli/skills/slack-thread-text" ~/.claude/skills/slack-thread-text
```

You can also share this repository URL directly with your agent and ask it to read `skills/slack-thread-text/SKILL.md` and install `skills/slack-thread-text/`.

---

### 5. Development & Tests

```bash
npm test
```
