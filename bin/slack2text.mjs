#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { stdin as input, stdout as output } from 'node:process';
import { parseChannelTarget, parseSlackUrl } from '../src/parse-url.mjs';
import { DEFAULT_CONFIG_PATH, loadConfig, saveConfig } from '../src/config.mjs';
import { SlackClient, isSlackAuthError } from '../src/slack-client.mjs';
import { collectUserIds, formatThreadAsJson, formatThreadAsText } from '../src/format.mjs';
import {
  extractSlackAuthFromCdp,
  extractSlackAuthWithGuidedLogin,
} from '../src/chrome-extract.mjs';

function printHelp() {
  console.log(`slack2text — 将 Slack 消息/线程链接转为包含发言人和全部回复的纯文本，并支持发消息与回复线程

用法:
  slack2text login [--profile <name>]           从本机 Chrome 自动同步凭据（未登录时自动打开登录页等待）
  slack2text login --cdp [port]                 通过 Chrome 调试端口提取（推荐 Windows Chrome 127+）
  slack2text <slack-url> [选项]                 拉取链接对应的主消息与全部线程回复
  echo "<slack-url>" | slack2text               从 stdin 管道读取链接
  slack2text send <channel> -m "<text>"         在指定频道发送消息（支持频道链接、频道 ID 或 #频道名）
  slack2text reply <slack-url> -m "<text>"      在指定消息/线程下发送回复
  echo "<text>" | slack2text reply <slack-url>  从 stdin 读取多行文本并回复到线程

选项:
  --profile <name>    指定 Chrome Profile 名称/目录/邮箱（用于 login，默认自动扫描）
  --cdp [port]        连接已开启 --remote-debugging-port 的 Chrome 提取凭据（默认端口 9222）
  --open              未登录时在平常的 Chrome 打开登录页后立即返回（适合 Agent 引导登录）
  --no-browser        未登录或过期时不自动打开 Chrome 登录页等待
  --setup             手动粘贴配置 Slack Token / Cookie（保存到 ${DEFAULT_CONFIG_PATH}）
  -m, --message <txt> 消息/回复正文（用于 send / reply；未指定时从 stdin 读取）
  --mention <target>  @ 指定用户/Bot/here/channel（可重复传入；支持姓名、用户名、邮箱或 User ID）
  --dry-run           仅解析频道和 @ 对象并预览，不实际发送（用于 send / reply）
  --broadcast         回复时同时发送到频道（Also send to channel，用于 reply）
  -o, --out <file>    将结果同时保存到指定文件
  --json              以 JSON 格式输出
  -h, --help          显示帮助信息

环境变量（优先于配置文件）:
  SLACK_TOKEN       xoxc-... / xoxp-... / xoxb-...
  SLACK_COOKIE      浏览器 d cookie（xoxd-...，使用 xoxc- 时必填）
`);
}

export function parseArgs(argv) {
  const opts = {
    command: 'fetch',
    url: null,
    message: null,
    mentions: [],
    dryRun: false,
    broadcast: false,
    profile: null,
    cdpPort: null,
    open: false,
    noBrowser: false,
    setup: false,
    json: false,
    out: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === 'login' && !opts.url && opts.command === 'fetch') {
      opts.command = 'login';
    } else if (arg === 'reply' && !opts.url && opts.command === 'fetch') {
      opts.command = 'reply';
    } else if (arg === 'send' && !opts.url && opts.command === 'fetch') {
      opts.command = 'send';
    } else if (arg === '-m' || arg === '--message') {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} 需要指定消息内容`);
      opts.message = next;
    } else if (arg === '--mention' || arg === '--at') {
      const next = argv[++i];
      if (!next) throw new Error(`${arg} 需要指定要 @ 的用户名、邮箱或 User ID`);
      opts.mentions.push(next);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--broadcast') {
      opts.broadcast = true;
    } else if (arg === '--profile') {
      const next = argv[++i];
      if (!next) throw new Error(`${arg} 需要指定 Chrome Profile 名称`);
      opts.profile = next;
    } else if (arg === '--open') {
      opts.open = true;
    } else if (arg === '--no-browser') {
      opts.noBrowser = true;
    } else if (arg === '--cdp') {
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        opts.cdpPort = Number(next);
        i++;
      } else {
        opts.cdpPort = 9222;
      }
    } else if (arg === '--setup') {
      opts.setup = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '-o' || arg === '--out') {
      const next = argv[++i];
      if (!next) throw new Error(`${arg} 需要指定文件路径`);
      opts.out = next;
    } else if (arg.startsWith('-')) {
      throw new Error(`未知选项：${arg}（使用 --help 查看用法）`);
    } else if (!opts.url) {
      opts.url = arg;
    } else {
      throw new Error(`多余的参数：${arg}`);
    }
  }

  return opts;
}

async function readStdinIfPiped() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function runLogin(opts) {
  let targetWorkspace = null;
  let targetChannel = null;
  if (opts.url) {
    try {
      const parsed = parseSlackUrl(opts.url);
      targetWorkspace = parsed.workspace;
      targetChannel = parsed.channel;
    } catch {
      targetWorkspace = opts.url;
    }
  }

  const isTty = Boolean(process.stdin.isTTY);
  const result = opts.cdpPort
    ? await extractSlackAuthFromCdp({ port: opts.cdpPort })
    : await extractSlackAuthWithGuidedLogin({
        profileQuery: opts.profile,
        targetWorkspace,
        targetChannel,
        openBrowser: opts.open || (!opts.noBrowser && isTty),
        waitForLogin: !opts.open && !opts.noBrowser && isTty,
      });

  const savedPath = saveConfig({
    token: result.token,
    cookie: result.cookie,
    workspaces: result.workspaces,
    mergeExisting: Boolean(targetWorkspace),
  });

  console.log(`\n✓ Slack 凭据同步成功，已验证并保存到 ${savedPath}`);
  console.log('已关联工作区：');
  for (const ws of result.workspaces) {
    const label = ws.domain ? `${ws.name} (${ws.domain}.slack.com)` : ws.name;
    const who = ws.user ? ` — 用户: ${ws.user}` : '';
    console.log(`  - ${label}${who}`);
  }
}

function canAutoRelogin(opts) {
  return !opts.noBrowser && Boolean(process.stdin.isTTY) && !process.env.SLACK_TOKEN;
}

async function withAutoAuthRecovery({ opts, workspace, channel = null, action }) {
  const execute = () => {
    const config = loadConfig({ workspace });
    const client = new SlackClient({
      token: config.token,
      cookie: config.cookie,
    });
    return action(client);
  };

  try {
    return await execute();
  } catch (err) {
    if (!isSlackAuthError(err) || !canAutoRelogin(opts)) {
      throw err;
    }

    process.stderr.write(`检测到 Slack 凭据缺失或已过期（${err.code || 'auth_error'}），正在从本机 Chrome 自动同步...\n`);
    const result = await extractSlackAuthWithGuidedLogin({
      profileQuery: opts.profile,
      targetWorkspace: workspace,
      targetChannel: channel,
      waitForLogin: true,
    });

    saveConfig({
      token: result.token,
      cookie: result.cookie,
      workspaces: result.workspaces,
      mergeExisting: true,
    });
    process.stderr.write('✓ 已更新 Slack 凭据，正在重试请求...\n');

    return execute();
  }
}

async function runSetup() {
  const rl = readline.createInterface({ input, output });
  try {
    console.log('=== slack2text 手动凭据配置 ===');
    console.log('提示：也可以直接运行 `slack2text login` 从 Chrome 自动同步。\n');
    const token = (await rl.question('Slack Token (xoxc-/xoxp-/xoxb-): ')).trim();
    if (!token) {
      throw new Error('Token 不能为空。');
    }

    let cookie = '';
    if (token.startsWith('xoxc-')) {
      cookie = (await rl.question('浏览器 `d` Cookie (xoxd-...): ')).trim();
      if (!cookie) {
        throw new Error('使用 xoxc- Token 时必须提供 `d` Cookie。');
      }
    }

    const savedPath = saveConfig({ token, cookie });
    console.log(`\n✓ 已保存到 ${savedPath}`);
  } finally {
    rl.close();
  }
}

async function runSend(opts) {
  if (!opts.url) {
    throw new Error(
      '请传入目标频道（频道链接、频道 ID 或 #频道名）。\n' +
        '用法：slack2text send "https://<workspace>.slack.com/archives/C01234567" -m "你好" --mention "Alice"'
    );
  }

  const text = opts.message !== null ? opts.message : await readStdinIfPiped();
  if (!text || !text.trim()) {
    throw new Error(
      '请通过 -m "<text>" 或 stdin 传入消息内容。\n' +
        '示例：slack2text send "#general" -m "你好"'
    );
  }

  const target = parseChannelTarget(opts.url);
  const { posted, channelName } = await withAutoAuthRecovery({
    opts,
    workspace: target.workspace,
    channel: target.channelId,
    action: async (client) => {
      const result = await client.postMessage({
        channel: target,
        text,
        mentions: opts.mentions,
        dryRun: opts.dryRun,
      });
      const chName = await client.getChannelName(result.channel);
      return { posted: result, channelName: chName };
    },
  });

  if (opts.json) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          dryRun: posted.dryRun,
          channel: posted.channel,
          channelName,
          ts: posted.ts,
          mentions: posted.mentions,
          text: posted.text,
        },
        null,
        2
      ) + '\n'
    );
  } else if (posted.dryRun) {
    const mentionSummary =
      posted.mentions.length > 0
        ? `\n  @对象: ${posted.mentions.map((m) => `${m.label} (${m.token})`).join(', ')}`
        : '';
    process.stdout.write(
      `[Dry-run] 未实际发送\n  频道: ${channelName} (${posted.channel})${mentionSummary}\n  正文: ${posted.text}\n`
    );
  } else {
    process.stdout.write(`✓ 已发送到 ${channelName} (${posted.channel})\n`);
  }
}

async function runReply(opts) {
  if (!opts.url) {
    throw new Error(
      '请传入要回复的 Slack 链接。\n' +
        '用法：slack2text reply "https://<workspace>.slack.com/archives/C01234567/p1712345678123456" -m "回复内容"'
    );
  }

  const text = opts.message !== null ? opts.message : await readStdinIfPiped();
  if (!text || !text.trim()) {
    throw new Error(
      '请通过 -m "<text>" 或 stdin 传入回复内容。\n' +
        '示例：slack2text reply "<slack-url>" -m "已收到，正在处理"'
    );
  }

  const parsed = parseSlackUrl(opts.url);
  const [posted, channelName] = await withAutoAuthRecovery({
    opts,
    workspace: parsed.workspace,
    channel: parsed.channel,
    action: (client) =>
      Promise.all([
        client.postReply({
          channel: parsed.channel,
          threadTs: parsed.threadTs,
          text,
          mentions: opts.mentions,
          broadcast: opts.broadcast,
          hasExplicitThreadTs: parsed.hasExplicitThreadTs,
          dryRun: opts.dryRun,
        }),
        client.getChannelName(parsed.channel),
      ]),
  });

  if (opts.json) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          dryRun: posted.dryRun,
          channel: posted.channel,
          channelName,
          threadTs: posted.threadTs,
          ts: posted.ts,
          broadcast: posted.broadcast,
          mentions: posted.mentions,
          text: posted.text,
        },
        null,
        2
      ) + '\n'
    );
  } else if (posted.dryRun) {
    const mentionSummary =
      posted.mentions.length > 0
        ? `\n  @对象: ${posted.mentions.map((m) => `${m.label} (${m.token})`).join(', ')}`
        : '';
    process.stdout.write(
      `[Dry-run] 未实际发送\n  频道: ${channelName} 线程 ${posted.threadTs}${mentionSummary}\n  正文: ${posted.text}\n`
    );
  } else {
    const mode = posted.broadcast ? '（已同步到频道）' : '';
    process.stdout.write(`✓ 已回复到 ${channelName} 线程 ${posted.threadTs}${mode}\n`);
  }
}

export async function run(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.command === 'login') {
    await runLogin(opts);
    return;
  }

  if (opts.command === 'send') {
    await runSend(opts);
    return;
  }

  if (opts.command === 'reply') {
    await runReply(opts);
    return;
  }

  if (opts.setup) {
    await runSetup();
    return;
  }

  const rawInput = opts.url || (await readStdinIfPiped());
  if (!rawInput) {
    throw new Error(
      '请传入 Slack 链接。\n' +
        '用法：slack2text "https://<workspace>.slack.com/archives/C01234567/p1712345678123456"'
    );
  }

  const parsed = parseSlackUrl(rawInput);

  const { messages, userMap, channelName } = await withAutoAuthRecovery({
    opts,
    workspace: parsed.workspace,
    channel: parsed.channel,
    action: async (client) => {
      const msgs = await client.fetchThread({
        channel: parsed.channel,
        threadTs: parsed.threadTs,
        hasExplicitThreadTs: parsed.hasExplicitThreadTs,
      });

      if (msgs.length === 0) {
        throw new Error('该链接下未获取到任何消息。');
      }

      const userIds = collectUserIds(msgs);
      const [uMap, chName] = await Promise.all([
        client.resolveUsers(userIds),
        client.getChannelName(parsed.channel),
      ]);
      return { messages: msgs, userMap: uMap, channelName: chName };
    },
  });

  const formatter = opts.json ? formatThreadAsJson : formatThreadAsText;
  const formatted = formatter({
    messages,
    userMap,
    channelName,
    rawUrl: parsed.rawUrl,
  });

  if (opts.out) {
    fs.writeFileSync(opts.out, formatted, 'utf8');
  }

  process.stdout.write(formatted);

  const suffix = opts.out ? `（已保存到 ${opts.out}）` : '';
  process.stderr.write(`✓ 已抓取 ${messages.length} 条消息${suffix}\n`);
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    const argvPath = fs.realpathSync(process.argv[1]);
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    if (process.platform === 'win32') {
      return path.resolve(argvPath).toLowerCase() === path.resolve(selfPath).toLowerCase();
    }
    return argvPath === selfPath;
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  run().catch((err) => {
    process.stderr.write(`错误：${err.message}\n`);
    process.exit(1);
  });
}
