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
    '  直接运行 `slack2text login`（可加 `<slack-url>` 指定工作区，或 `--profile "Profile 1"` 指定 Chrome Profile）。',
    '  如果 Chrome 中尚未登录或会话已过期，会自动用你平常的 Chrome 打开 Slack 登录页并等待你登录完成后同步。',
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
      const aliases = Array.isArray(w.aliases)
        ? w.aliases.map((a) => String(a).toLowerCase())
        : [];
      return (
        dom === target ||
        name === target ||
        aliases.includes(target) ||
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
    const err = new Error(authSetupHelp(configPath));
    err.code = 'MISSING_AUTH';
    err.isAuthError = true;
    throw err;
  }

  if (token.startsWith('xoxc-') && !cookie) {
    const err = new Error(
      '检测到 xoxc- Token，但缺少浏览器 `d` Cookie（xoxd-...）。\n' +
        '请运行 `slack2text login` 重新同步，或设置环境变量 `SLACK_COOKIE="xoxd-..."`。'
    );
    err.code = 'MISSING_COOKIE';
    err.isAuthError = true;
    throw err;
  }

  return { token, cookie, configPath };
}

export function mergeWorkspaces(existing = [], incoming = []) {
  const byKey = new Map();
  const makeKey = (w) => {
    if (!w) return '';
    if (w.id) return `id:${w.id}`;
    if (w.domain) return `dom:${w.domain.toLowerCase()}`;
    return `tok:${w.token || ''}`;
  };

  for (const w of existing) {
    if (w && typeof w.token === 'string') {
      byKey.set(makeKey(w), w);
    }
  }
  for (const w of incoming) {
    if (w && typeof w.token === 'string') {
      const k = makeKey(w);
      const prev = byKey.get(k);
      const mergedAliases = [
        ...new Set([...(prev?.aliases || []), ...(w.aliases || [])]),
      ];
      byKey.set(k, mergedAliases.length > 0 ? { ...w, aliases: mergedAliases } : w);
    }
  }
  return [...byKey.values()];
}

export function saveConfig({
  token,
  cookie,
  workspaces,
  mergeExisting = false,
  configPath = DEFAULT_CONFIG_PATH,
}) {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  let existingWorkspaces = [];
  if (mergeExisting && fs.existsSync(configPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (Array.isArray(prev.workspaces)) {
        existingWorkspaces = prev.workspaces;
      }
    } catch {
      // ignore corrupted previous config
    }
  }

  const data = { token: token.trim() };
  if (cookie && cookie.trim()) {
    data.cookie = cookie.trim();
  }
  const finalWorkspaces =
    mergeExisting && Array.isArray(workspaces)
      ? mergeWorkspaces(existingWorkspaces, workspaces)
      : workspaces;
  if (Array.isArray(finalWorkspaces) && finalWorkspaces.length > 0) {
    data.workspaces = finalWorkspaces;
  }
  fs.writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    // Ignore on platforms/filesystems that don't support POSIX chmod
  }
  return configPath;
}
