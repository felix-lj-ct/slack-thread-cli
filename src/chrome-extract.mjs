import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeCookie } from './config.mjs';
import { SlackClient } from './slack-client.mjs';

export function getDefaultChromeUserDataDir(platform = process.platform, env = process.env) {
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'Google', 'Chrome', 'User Data');
  }
  return path.join(os.homedir(), '.config', 'google-chrome');
}

export const DEFAULT_CHROME_USER_DATA_DIR = getDefaultChromeUserDataDir();

export function listChromeProfiles(userDataDir = DEFAULT_CHROME_USER_DATA_DIR) {
  const localStatePath = path.join(userDataDir, 'Local State');
  if (!fs.existsSync(localStatePath)) {
    return [];
  }
  const data = JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
  const cache = data?.profile?.info_cache || {};
  return Object.entries(cache).map(([dir, info]) => ({
    dir,
    name: info?.name || dir,
    user: info?.user_name || '',
    path: path.join(userDataDir, dir),
  }));
}

export function resolveCookiesDbPath(profilePath) {
  // Windows Chrome (and newer Chromium) stores Cookies under Network/Cookies
  const networkCookies = path.join(profilePath, 'Network', 'Cookies');
  if (fs.existsSync(networkCookies)) return networkCookies;
  const legacyCookies = path.join(profilePath, 'Cookies');
  if (fs.existsSync(legacyCookies)) return legacyCookies;
  return null;
}

export function getMacChromeSafeStoragePassword() {
  try {
    return execFileSync(
      'security',
      ['find-generic-password', '-w', '-s', 'Chrome Safe Storage', '-a', 'Chrome'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim();
  } catch (err) {
    throw new Error(
      '无法从 macOS 钥匙串读取 Chrome Safe Storage（可能拒绝了授权弹窗）。\n' +
        `详情：${err.stderr?.toString().trim() || err.message}`
    );
  }
}

export function getWindowsChromeMasterKey(userDataDir = DEFAULT_CHROME_USER_DATA_DIR) {
  const localStatePath = path.join(userDataDir, 'Local State');
  if (!fs.existsSync(localStatePath)) {
    throw new Error(`未找到 Chrome Local State 文件（${localStatePath}）。`);
  }
  const data = JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
  const b64Key = data?.os_crypt?.encrypted_key;
  if (!b64Key) {
    throw new Error('Chrome Local State 中未找到 os_crypt.encrypted_key。');
  }

  const raw = Buffer.from(b64Key, 'base64');
  // Strip leading "DPAPI" (5 bytes)
  const dpapiBlob = raw.subarray(0, 5).toString('ascii') === 'DPAPI' ? raw.subarray(5) : raw;
  const dpapiB64 = dpapiBlob.toString('base64');

  const psScript = [
    'Add-Type -AssemblyName System.Security',
    `$bytes = [Convert]::FromBase64String('${dpapiB64}')`,
    '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Convert]::ToBase64String($plain)',
  ].join('; ');

  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim();
    return Buffer.from(out, 'base64');
  } catch (err) {
    throw new Error(
      '无法通过 Windows DPAPI 解密 Chrome 密钥。\n' +
        `详情：${err.stderr?.toString().trim() || err.message}`
    );
  }
}

function stripHostHashAndClean(decrypted, hostKey = '') {
  // Chromium >= 130 prepends SHA-256(host_key) (32 bytes) to cookie plaintext
  let payload = decrypted;
  if (hostKey && decrypted.length > 32) {
    const expectedHash = crypto.createHash('sha256').update(hostKey).digest();
    if (decrypted.subarray(0, 32).equals(expectedHash)) {
      payload = decrypted.subarray(32);
    }
  }

  const text = payload.toString('utf8');
  const xoxdIdx = text.indexOf('xoxd-');
  if (xoxdIdx >= 0) {
    return text.slice(xoxdIdx).replace(/[\x00-\x1f]+$/g, '');
  }
  return text.replace(/[\x00-\x1f]+$/g, '');
}

/**
 * Decrypt a macOS Chrome v10/v11 cookie using the Keychain password (AES-128-CBC).
 */
export function decryptChromeCookieValue(encryptedValue, password, hostKey = '') {
  if (!encryptedValue || encryptedValue.length === 0) return null;
  const buf = Buffer.isBuffer(encryptedValue) ? encryptedValue : Buffer.from(encryptedValue);
  const prefix = buf.subarray(0, 3).toString('ascii');
  if (prefix !== 'v10' && prefix !== 'v11') {
    const plain = buf.toString('utf8');
    return plain.includes('xoxd-') ? plain.slice(plain.indexOf('xoxd-')) : plain;
  }

  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  const iv = Buffer.alloc(16, 0x20);
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  const decrypted = Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]);
  return stripHostHashAndClean(decrypted, hostKey);
}

/**
 * Decrypt a Windows Chrome v10 cookie using the DPAPI-unprotected master key (AES-256-GCM).
 * Returns { value, appBound } where appBound=true if Chrome >=127 App-Bound Encryption (v20) is encountered.
 */
export function decryptWindowsChromeCookieValue(encryptedValue, masterKey, hostKey = '') {
  if (!encryptedValue || encryptedValue.length === 0) {
    return { value: null, appBound: false };
  }
  const buf = Buffer.isBuffer(encryptedValue) ? encryptedValue : Buffer.from(encryptedValue);
  const prefix = buf.subarray(0, 3).toString('ascii');

  if (prefix === 'v20') {
    return { value: null, appBound: true };
  }

  if (prefix !== 'v10' && prefix !== 'v11') {
    const plain = buf.toString('utf8');
    return {
      value: plain.includes('xoxd-') ? plain.slice(plain.indexOf('xoxd-')) : plain,
      appBound: false,
    };
  }

  const nonce = buf.subarray(3, 15);
  const tag = buf.subarray(buf.length - 16);
  const ciphertext = buf.subarray(15, buf.length - 16);

  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, nonce);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return { value: stripHostHashAndClean(decrypted, hostKey), appBound: false };
}

export function readSlackDCookiesFromProfile(
  profilePath,
  { platform = process.platform, macPassword = null, winMasterKey = null } = {}
) {
  const cookiesDbPath = resolveCookiesDbPath(profilePath);
  if (!cookiesDbPath) return { cookies: [], encounteredAppBound: false, locked: false };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack2text-cookies-'));
  try {
    const tmpDb = path.join(tmpDir, 'Cookies');
    try {
      fs.copyFileSync(cookiesDbPath, tmpDb);
      for (const suffix of ['-wal', '-shm']) {
        if (fs.existsSync(cookiesDbPath + suffix)) {
          fs.copyFileSync(cookiesDbPath + suffix, tmpDb + suffix);
        }
      }
    } catch (err) {
      if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') {
        return { cookies: [], encounteredAppBound: false, locked: true };
      }
      throw err;
    }

    const db = new DatabaseSync(tmpDb, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT host_key, value, encrypted_value
           FROM cookies
           WHERE host_key LIKE '%slack.com' AND name = 'd'
           ORDER BY last_access_utc DESC`
        )
        .all();

      const cookies = [];
      let encounteredAppBound = false;

      for (const row of rows) {
        let val = row.value || '';
        if (!val && row.encrypted_value && row.encrypted_value.length > 0) {
          if (platform === 'win32') {
            const res = decryptWindowsChromeCookieValue(
              row.encrypted_value,
              winMasterKey,
              row.host_key
            );
            if (res.appBound) encounteredAppBound = true;
            val = res.value || '';
          } else {
            val = decryptChromeCookieValue(row.encrypted_value, macPassword, row.host_key) || '';
          }
        }
        if (val.startsWith('xoxd-') && !cookies.includes(val)) {
          cookies.push(val);
        }
      }
      return { cookies, encounteredAppBound, locked: false };
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function scanXoxcTokensFromProfile(profilePath) {
  const leveldbDir = path.join(profilePath, 'Local Storage', 'leveldb');
  if (!fs.existsSync(leveldbDir)) return [];

  const files = fs
    .readdirSync(leveldbDir)
    .filter((name) => name.endsWith('.ldb') || name.endsWith('.log'))
    .map((name) => {
      const fullPath = path.join(leveldbDir, name);
      const stat = fs.statSync(fullPath);
      return { fullPath, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const tokens = [];
  const seen = new Set();
  const tokenRe = /xoxc-[0-9A-Za-z-]+/g;

  for (const file of files) {
    let raw;
    try {
      raw = fs.readFileSync(file.fullPath, 'latin1');
    } catch {
      continue;
    }
    for (const match of raw.matchAll(tokenRe)) {
      const token = match[0];
      if (!seen.has(token)) {
        seen.add(token);
        tokens.push(token);
      }
    }
  }

  return tokens;
}

function domainFromSlackUrl(urlStr) {
  if (!urlStr) return '';
  try {
    return new URL(urlStr).hostname.replace(/\.slack\.com$/i, '');
  } catch {
    return '';
  }
}

export function buildSlackLoginUrl(workspace = null) {
  if (workspace && typeof workspace === 'string') {
    const clean = workspace.trim().replace(/^https?:\/\//i, '').replace(/\.slack\.com\/?$/i, '');
    if (clean && /^[a-z0-9.-]+$/i.test(clean) && clean.toLowerCase() !== 'app') {
      return `https://${clean}.slack.com`;
    }
  }
  return 'https://app.slack.com/client';
}

export function matchesWorkspace(ws, targetWorkspace) {
  if (!targetWorkspace) return true;
  if (!ws) return false;
  const target = targetWorkspace.toLowerCase();
  const dom = (ws.domain || '').toLowerCase();
  const name = (ws.name || '').toLowerCase();
  const aliases = Array.isArray(ws.aliases)
    ? ws.aliases.map((a) => String(a).toLowerCase())
    : [];
  return (
    dom === target ||
    name === target ||
    aliases.includes(target) ||
    (dom && target.startsWith(`${dom}.`)) ||
    (dom && dom.startsWith(`${target}.`))
  );
}

export function isEnterpriseGridWorkspace(ws) {
  if (!ws) return false;
  const id = String(ws.id || '');
  const dom = String(ws.domain || '').toLowerCase();
  return id.startsWith('E') || dom.endsWith('.enterprise');
}

export function findWindowsChromeExe(env = process.env) {
  const candidates = [
    env.PROGRAMFILES && path.join(env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    env['PROGRAMFILES(X86)'] &&
      path.join(env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean);
  for (const exe of candidates) {
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

export function openUrlInChrome(url, { profileDir = null, platform = process.platform, env = process.env } = {}) {
  try {
    if (platform === 'darwin') {
      const chromeBin = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
      if (profileDir && fs.existsSync(chromeBin)) {
        const child = spawn(chromeBin, [`--profile-directory=${profileDir}`, url], {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        return { opened: true };
      }
      const child = spawn('open', ['-a', 'Google Chrome', url], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return { opened: true };
    }

    if (platform === 'win32') {
      const chromeExe = findWindowsChromeExe(env);
      if (chromeExe) {
        const args = [];
        if (profileDir) args.push(`--profile-directory=${profileDir}`);
        args.push(url);
        const child = spawn(chromeExe, args, { detached: true, stdio: 'ignore' });
        child.unref();
        return { opened: true };
      }
      const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
      child.unref();
      return { opened: true };
    }

    return { opened: false, error: `unsupported platform: ${platform}` };
  } catch (err) {
    return { opened: false, error: err.message };
  }
}

async function verifyTokenCookiePairs(pairs, meta = {}, { skipPairs = null } = {}) {
  const verified = [];
  const seenTeamIds = new Set();

  for (const { token, dCookie } of pairs) {
    const pairKey = `${token}|${dCookie}`;
    if (skipPairs && skipPairs.has(pairKey)) continue;

    try {
      const client = new SlackClient({
        token,
        cookie: normalizeCookie(dCookie),
      });
      const auth = await client.call('auth.test');
      const key = `${auth.team_id || ''}:${auth.url || ''}`;
      if (seenTeamIds.has(key)) continue;
      seenTeamIds.add(key);

      verified.push({
        id: auth.team_id || '',
        name: auth.team || domainFromSlackUrl(auth.url) || 'Slack',
        domain: domainFromSlackUrl(auth.url),
        url: auth.url || '',
        user: auth.user || '',
        token,
        cookie: dCookie,
        ...meta,
      });
    } catch {
      if (skipPairs) skipPairs.add(pairKey);
    }
  }

  return verified;
}

async function cdpEvalAndCookies(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 5000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  let nextId = 1;
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        ws.removeEventListener('message', onMsg);
        reject(new Error(`CDP ${method} 超时`));
      }, 5000);

      const onMsg = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.id !== id) return;
        clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        if (msg.error) reject(new Error(msg.error.message || `CDP ${method} failed`));
        else resolve(msg.result);
      };

      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify({ id, method, params }));
    });

  try {
    const [evalRes, cookiesRes] = await Promise.all([
      send('Runtime.evaluate', {
        expression: 'localStorage.getItem("localConfig_v2")',
        returnByValue: true,
      }),
      send('Storage.getCookies'),
    ]);
    return {
      localConfigRaw: evalRes?.result?.value || null,
      cookies: cookiesRes?.cookies || [],
    };
  } finally {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Extract Slack credentials from a running Chrome started with --remote-debugging-port=<port>.
 * Works on both Windows (including Chrome >=127 App-Bound Encryption v20) and macOS.
 */
export async function extractSlackAuthFromCdp({
  port = 9222,
  onStatus = (msg) => process.stderr.write(`${msg}\n`),
} = {}) {
  let targets;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    targets = await res.json();
  } catch (err) {
    throw new Error(
      `无法连接 Chrome 调试端口 http://127.0.0.1:${port}（${err.message}）。\n` +
        '请先关闭所有 Chrome 窗口，然后用带调试端口的命令启动 Chrome 并打开 Slack 网页版：\n' +
        '  Windows (PowerShell):\n' +
        `    & "$env:ProgramFiles\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=${port} "https://app.slack.com/client"\n` +
        '  macOS:\n' +
        `    /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --remote-debugging-port=${port} "https://app.slack.com/client"`
    );
  }

  const slackPages = targets.filter(
    (t) =>
      t.type === 'page' &&
      t.webSocketDebuggerUrl &&
      typeof t.url === 'string' &&
      /^https:\/\/([^/]+\.)?slack\.com\//i.test(t.url)
  );

  if (slackPages.length === 0) {
    throw new Error(
      `已连接到 Chrome 调试端口 ${port}，但未找到打开的 Slack 标签页。\n` +
        '请在该 Chrome 窗口中打开 https://app.slack.com 并进入你的工作区后重试。'
    );
  }

  onStatus(`正在通过 Chrome 调试端口 ${port} 提取并校验 Slack 凭据...`);

  const pairs = [];
  for (const page of slackPages) {
    try {
      const { localConfigRaw, cookies } = await cdpEvalAndCookies(page.webSocketDebuggerUrl);
      const dCookies = cookies
        .filter(
          (c) =>
            c &&
            c.name === 'd' &&
            typeof c.value === 'string' &&
            c.value.startsWith('xoxd-') &&
            typeof c.domain === 'string' &&
            c.domain.includes('slack.com')
        )
        .map((c) => c.value);

      const tokens = [];
      if (localConfigRaw) {
        try {
          const parsed = JSON.parse(localConfigRaw);
          for (const team of Object.values(parsed?.teams || {})) {
            if (typeof team?.token === 'string' && team.token.startsWith('xoxc-')) {
              tokens.push(team.token);
            }
          }
        } catch {
          // ignore
        }
      }

      for (const dCookie of dCookies) {
        for (const token of tokens) {
          pairs.push({ token, dCookie });
        }
      }
    } catch {
      // skip inaccessible page
    }
  }

  const verified = await verifyTokenCookiePairs(pairs);
  if (verified.length === 0) {
    throw new Error(
      '在打开的 Slack 标签页中未检测到有效的登录凭据。\n' +
        '请确认页面已登录进入具体工作区（能看到频道列表），然后重试。'
    );
  }

  return {
    token: verified[0].token,
    cookie: verified[0].cookie,
    workspaces: verified,
  };
}

export async function extractSlackAuthFromChrome({
  userDataDir = DEFAULT_CHROME_USER_DATA_DIR,
  profileQuery = null,
  targetWorkspace = null,
  targetChannel = null,
  platform = process.platform,
  cachedSecrets = null,
  skipPairs = null,
  quiet = false,
  onStatus = (msg) => process.stderr.write(`${msg}\n`),
} = {}) {
  const emit = (msg) => {
    if (!quiet && onStatus) onStatus(msg);
  };

  if (platform !== 'darwin' && platform !== 'win32') {
    const err = new Error(
      `自动读取本地 Chrome Cookie 仅支持 macOS 和 Windows（当前：${platform}）。\n` +
        '请使用 `slack2text login --cdp` 或 `slack2text --setup`。'
    );
    err.code = 'UNSUPPORTED_PLATFORM';
    throw err;
  }

  const allProfiles = listChromeProfiles(userDataDir);
  if (allProfiles.length === 0) {
    const err = new Error(`未找到 Chrome 配置文件目录（${userDataDir}）。`);
    err.code = 'NO_CHROME_PROFILES';
    throw err;
  }

  let profiles = allProfiles;
  if (profileQuery) {
    const q = profileQuery.toLowerCase();
    profiles = allProfiles.filter(
      (p) =>
        p.dir.toLowerCase() === q ||
        p.name.toLowerCase().includes(q) ||
        p.user.toLowerCase().includes(q)
    );
    if (profiles.length === 0) {
      const available = allProfiles
        .map((p) => `${p.dir} (${p.name}${p.user ? ` / ${p.user}` : ''})`)
        .join(', ');
      const err = new Error(`未找到匹配的 Chrome Profile「${profileQuery}」。可用：${available}`);
      err.code = 'PROFILE_NOT_FOUND';
      throw err;
    }
  }

  const candidates = profiles
    .map((profile) => ({
      profile,
      tokens: scanXoxcTokensFromProfile(profile.path),
    }))
    .filter((item) => item.tokens.length > 0);

  if (candidates.length === 0) {
    const loginUrl = buildSlackLoginUrl(targetWorkspace);
    const err = new Error(
      '在 Chrome 中未找到已登录的 Slack 会话。\n' +
        `请先在 Google Chrome 中打开 ${loginUrl} 完成登录，然后再运行 \`slack2text login\`。`
    );
    err.code = 'NO_SLACK_SESSION';
    err.profiles = profiles;
    throw err;
  }

  let macPassword = cachedSecrets?.macPassword || null;
  let winMasterKey = cachedSecrets?.winMasterKey || null;

  if (platform === 'darwin') {
    if (!macPassword) {
      emit('正在从 macOS 钥匙串读取 Chrome 解密密钥（如弹出授权提示请点「允许」或「始终允许」）...');
      macPassword = getMacChromeSafeStoragePassword();
      if (cachedSecrets) cachedSecrets.macPassword = macPassword;
    }
  } else if (!winMasterKey) {
    emit('正在通过 Windows DPAPI 读取 Chrome 解密密钥...');
    winMasterKey = getWindowsChromeMasterKey(userDataDir);
    if (cachedSecrets) cachedSecrets.winMasterKey = winMasterKey;
  }

  const verified = [];
  const seenTeamIds = new Set();
  let sawAppBound = false;
  let sawLocked = false;

  for (const { profile, tokens } of candidates) {
    const { cookies, encounteredAppBound, locked } = readSlackDCookiesFromProfile(profile.path, {
      platform,
      macPassword,
      winMasterKey,
    });
    if (encounteredAppBound) sawAppBound = true;
    if (locked) sawLocked = true;
    if (cookies.length === 0) continue;

    const pairs = [];
    for (const dCookie of cookies) {
      for (const token of tokens) {
        if (!skipPairs || !skipPairs.has(`${token}|${dCookie}`)) {
          pairs.push({ token, dCookie });
        }
      }
    }
    if (pairs.length === 0) continue;

    emit(`正在校验 Chrome「${profile.name}」中的 ${pairs.length} 组 Slack 凭据...`);

    const found = await verifyTokenCookiePairs(pairs, { chromeProfile: profile.dir }, { skipPairs });
    for (const item of found) {
      const key = `${item.id}:${item.url}`;
      if (!seenTeamIds.has(key)) {
        seenTeamIds.add(key);
        verified.push(item);
      }
    }
  }

  if (verified.length === 0) {
    if (platform === 'win32' && (sawAppBound || sawLocked)) {
      const reason = sawAppBound
        ? '当前 Windows 版 Chrome 启用了 App-Bound Encryption (v20)，不允许外部程序直接解密 Cookie 文件。'
        : 'Chrome 正在运行并锁定了 Cookie 数据库文件。';
      const err = new Error(
        `${reason}\n` +
          '请改用 CDP 模式一键提取（完全兼容 Windows Chrome 最新版）：\n' +
          '  1. 完全关闭所有 Chrome 窗口\n' +
          '  2. 在 PowerShell 中启动带调试端口的 Chrome 并打开 Slack：\n' +
          '     & "$env:ProgramFiles\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=9222 "https://app.slack.com/client"\n' +
          '  3. 确认页面进入你的 Slack 工作区后，在终端运行：\n' +
          '     slack2text login --cdp'
      );
      err.code = 'APP_BOUND_OR_LOCKED';
      throw err;
    }

    const loginUrl = buildSlackLoginUrl(targetWorkspace);
    const err = new Error(
      '在 Chrome 中找到了 Slack 记录，但登录态已过期或校验未通过。\n' +
        `请在 Chrome 中打开 ${loginUrl} 确认已登录，再重新运行 \`slack2text login\`。`
    );
    err.code = 'AUTH_EXPIRED';
    err.profiles = profiles;
    throw err;
  }

  if (targetWorkspace && !verified.some((ws) => matchesWorkspace(ws, targetWorkspace))) {
    // Enterprise Grid tokens report the org domain (e.g. org.enterprise.slack.com) in auth.test,
    // while copied links may use a sub-workspace hostname (e.g. team.slack.com).
    let gridMatched = false;
    for (const ws of verified) {
      if (!isEnterpriseGridWorkspace(ws)) continue;
      if (targetChannel) {
        try {
          const client = new SlackClient({
            token: ws.token,
            cookie: normalizeCookie(ws.cookie),
          });
          await client.call('conversations.info', { channel: targetChannel });
          ws.aliases = [...new Set([...(ws.aliases || []), targetWorkspace.toLowerCase()])];
          gridMatched = true;
          break;
        } catch {
          // This Enterprise Grid org cannot access targetChannel
        }
      } else {
        gridMatched = true;
      }
    }

    if (!gridMatched) {
      const loginUrl = buildSlackLoginUrl(targetWorkspace);
      const err = new Error(
        `已同步其他工作区，但尚未检测到目标工作区「${targetWorkspace}」的登录态。\n` +
          `请在 Chrome 中打开 ${loginUrl} 完成登录，再重新运行 \`slack2text login\`。`
      );
      err.code = 'MISSING_TARGET_WORKSPACE';
      err.verified = verified;
      err.profiles = profiles;
      throw err;
    }
  }

  const ordered = targetWorkspace
    ? [
        ...verified.filter((ws) => matchesWorkspace(ws, targetWorkspace)),
        ...verified.filter((ws) => !matchesWorkspace(ws, targetWorkspace)),
      ]
    : verified;

  return {
    token: ordered[0].token,
    cookie: ordered[0].cookie,
    workspaces: ordered,
  };
}

/**
 * Guided Chrome login flow:
 * 1. First tries to extract an already-valid session from Chrome disk.
 * 2. If missing/expired:
 *    - When openBrowser=true and waitForLogin=false (e.g. `login --open`, ideal for AI Agents):
 *      opens the Slack login URL in the user's normal Chrome browser and returns immediately
 *      with a LOGIN_REQUIRED error containing the login URL.
 *    - When waitForLogin=true (interactive terminal):
 *      opens the Slack login URL in the user's normal Chrome browser and polls Chrome disk
 *      until the user completes login and the new session passes `auth.test`.
 */
export async function extractSlackAuthWithGuidedLogin({
  userDataDir = DEFAULT_CHROME_USER_DATA_DIR,
  profileQuery = null,
  targetWorkspace = null,
  targetChannel = null,
  platform = process.platform,
  openBrowser = Boolean(process.stdin.isTTY),
  waitForLogin = Boolean(process.stdin.isTTY),
  pollIntervalMs = 2500,
  timeoutMs = 5 * 60 * 1000,
  openUrlImpl = openUrlInChrome,
  extractImpl = extractSlackAuthFromChrome,
  onStatus = (msg) => process.stderr.write(`${msg}\n`),
} = {}) {
  const cachedSecrets = {};
  const skipPairs = new Set();

  let firstErr;
  try {
    return await extractImpl({
      userDataDir,
      profileQuery,
      targetWorkspace,
      targetChannel,
      platform,
      cachedSecrets,
      skipPairs,
      onStatus,
    });
  } catch (err) {
    firstErr = err;
  }

  const recoverableCodes = new Set([
    'NO_SLACK_SESSION',
    'AUTH_EXPIRED',
    'MISSING_TARGET_WORKSPACE',
  ]);
  if ((!openBrowser && !waitForLogin) || !recoverableCodes.has(firstErr.code)) {
    throw firstErr;
  }

  const loginUrl = buildSlackLoginUrl(targetWorkspace);
  const matchedProfiles = Array.isArray(firstErr.profiles) ? firstErr.profiles : [];
  const profileDir =
    profileQuery && matchedProfiles.length === 1 ? matchedProfiles[0].dir : null;

  const openRes = openUrlImpl(loginUrl, { profileDir, platform });

  if (!waitForLogin) {
    const header = openRes.opened
      ? `未检测到有效的 Slack 登录态，已在 Chrome 中打开登录页：\n  ${loginUrl}`
      : `未检测到有效的 Slack 登录态，请使用平常的 Google Chrome 打开以下链接登录：\n  ${loginUrl}`;
    const err = new Error(
      `${header}\n` +
        '请在 Chrome 中完成登录并进入目标工作区（看到频道列表），完成后重新运行同步命令。'
    );
    err.code = 'LOGIN_REQUIRED';
    err.loginUrl = loginUrl;
    err.openedInChrome = openRes.opened;
    throw err;
  }

  if (openRes.opened) {
    onStatus(`\n未检测到有效的 Slack 登录态，已在 Chrome 中打开登录页：\n  ${loginUrl}`);
  } else {
    onStatus(`\n未检测到有效的 Slack 登录态，请使用平常的 Google Chrome 打开以下链接登录：\n  ${loginUrl}`);
  }
  onStatus('请在 Chrome 中完成登录并进入目标工作区（看到频道列表），CLI 正在自动检测...');
  onStatus('（登录完成后也可按回车立即检测，按 Ctrl+C 取消）');

  const deadline = Date.now() + timeoutMs;
  let wakeNow = null;
  let stdinAttached = false;
  const onStdinData = () => {
    if (wakeNow) {
      const fn = wakeNow;
      wakeNow = null;
      fn();
    }
  };

  if (process.stdin.isTTY) {
    stdinAttached = true;
    process.stdin.resume();
    process.stdin.on('data', onStdinData);
  }

  const sleepOrWake = (ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        wakeNow = null;
        resolve();
      }, ms);
      wakeNow = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  try {
    while (Date.now() < deadline) {
      await sleepOrWake(pollIntervalMs);
      try {
        const result = await extractImpl({
          userDataDir,
          profileQuery,
          targetWorkspace,
          targetChannel,
          platform,
          cachedSecrets,
          skipPairs,
          quiet: true,
          onStatus,
        });
        return result;
      } catch (err) {
        if (!recoverableCodes.has(err.code)) {
          throw err;
        }
      }
    }
  } finally {
    if (stdinAttached) {
      process.stdin.off('data', onStdinData);
      process.stdin.pause();
    }
  }

  throw new Error(
    `等待 Chrome 登录超时（超过 ${Math.round(timeoutMs / 60000)} 分钟）。\n` +
      `请在 Chrome 中确认已登录 ${loginUrl} 并进入工作区后，重新运行 \`slack2text login\`。`
  );
}
