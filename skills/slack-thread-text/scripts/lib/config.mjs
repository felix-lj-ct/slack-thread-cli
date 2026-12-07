import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getDefaultConfigDir(platform = process.platform, env = process.env) {
  if (platform === 'win32' && env.APPDATA) {
    return path.join(env.APPDATA, 'slack-thread-text');
  }
  return path.join(os.homedir(), '.config', 'slack-thread-text');
}

export const DEFAULT_CONFIG_DIR = getDefaultConfigDir();
export const DEFAULT_CONFIG_PATH = path.join(DEFAULT_CONFIG_DIR, 'config.json');

export function normalizeCookie(cookie) {
  if (!cookie) return null;
  const trimmed = cookie.trim();
  if (!trimmed) return null;
  if (trimmed.includes('=')) {
    return trimmed;
  }
  return `d=${trimmed}`;
}

export function authSetupHelp(configPath = DEFAULT_CONFIG_PATH) {
  return [
    '缺少 Slack 认证凭据，请任选以下一种方式配置：',
    '',
    '方式 A（推荐 — 从本机 Chrome 自动同步登录态）：',
    '  1. 在 Google Chrome 中打开并登录你的 Slack 工作区网页版',
    '  2. 运行 `slack2text login`（可加 `--profile "Profile 1"` 指定工作账号）',
    '  后续会话过期时，在 Chrome 重新登录后再跑一次 `slack2text login` 即可。',
    '',
    '方式 B（手动配置官方 Slack App Token 或 xoxc）：',
    '  运行 `slack2text --setup`，或设置环境变量：',
    '    SLACK_TOKEN="xoxp-..."',
    '',
    `配置文件位置：${configPath}`,
  ].join('\n');
}

export function pickCredentialsForWorkspace(fileConfig, workspace) {
  if (workspace && Array.isArray(fileConfig.workspaces)) {
    const target = workspace.toLowerCase();
    const matched = fileConfig.workspaces.find((w) => {
      if (!w || typeof w.token !== 'string') return false;
      const dom = (w.domain || '').toLowerCase();
      const name = (w.name || '').toLowerCase();
      return (
        dom === target ||
        name === target ||
        (dom && target.startsWith(`${dom}.`)) ||
        (dom && dom.startsWith(`${target}.`))
      );
    });
    if (matched) {
      return {
        token: matched.token.trim(),
        cookie: (matched.cookie || fileConfig.cookie || '').trim(),
      };
    }
  }
  return {
    token: (fileConfig.token || '').trim(),
    cookie: (fileConfig.cookie || '').trim(),
  };
}

export function loadConfig({
  env = process.env,
  configPath = DEFAULT_CONFIG_PATH,
  workspace = null,
} = {}) {
  let fileConfig = {};
  if (fs.existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
      throw new Error(`配置文件解析失败（${configPath}）：${err.message}`);
    }
  }

  const picked = pickCredentialsForWorkspace(fileConfig, workspace);
  const token = (env.SLACK_TOKEN || picked.token || '').trim();
  const rawCookie = (env.SLACK_COOKIE || picked.cookie || '').trim();
  const cookie = normalizeCookie(rawCookie);

  if (!token) {
    throw new Error(authSetupHelp(configPath));
  }

  if (token.startsWith('xoxc-') && !cookie) {
    throw new Error(
      '检测到 xoxc- Token，但缺少浏览器 `d` Cookie（xoxd-...）。\n' +
        '请运行 `slack2text login` 重新同步，或设置环境变量 `SLACK_COOKIE="xoxd-..."`。'
    );
  }

  return { token, cookie, configPath };
}

export function saveConfig({
  token,
  cookie,
  workspaces,
  configPath = DEFAULT_CONFIG_PATH,
}) {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const data = { token: token.trim() };
  if (cookie && cookie.trim()) {
    data.cookie = cookie.trim();
  }
  if (Array.isArray(workspaces) && workspaces.length > 0) {
    data.workspaces = workspaces;
  }
  fs.writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    // Ignore on platforms/filesystems that don't support POSIX chmod
  }
  return configPath;
}
