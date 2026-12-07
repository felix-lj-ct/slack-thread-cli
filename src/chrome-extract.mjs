import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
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

async function verifyTokenCookiePairs(pairs, meta = {}) {
  const verified = [];
  const seenTeamIds = new Set();

  for (const { token, dCookie } of pairs) {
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
      // Expired or mismatched pair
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
  platform = process.platform,
  onStatus = (msg) => process.stderr.write(`${msg}\n`),
} = {}) {
  if (platform !== 'darwin' && platform !== 'win32') {
    throw new Error(
      `自动读取本地 Chrome Cookie 仅支持 macOS 和 Windows（当前：${platform}）。\n` +
        '请使用 `slack2text login --cdp` 或 `slack2text --setup`。'
    );
  }

  const allProfiles = listChromeProfiles(userDataDir);
  if (allProfiles.length === 0) {
    throw new Error(`未找到 Chrome 配置文件目录（${userDataDir}）。`);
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
      throw new Error(`未找到匹配的 Chrome Profile「${profileQuery}」。可用：${available}`);
    }
  }

  const candidates = profiles
    .map((profile) => ({
      profile,
      tokens: scanXoxcTokensFromProfile(profile.path),
    }))
    .filter((item) => item.tokens.length > 0);

  if (candidates.length === 0) {
    throw new Error(
      '在 Chrome 中未找到已登录的 Slack 会话。\n' +
        '请先在 Google Chrome 中打开并登录你的 Slack 工作区网页版，然后再运行 `slack2text login`。'
    );
  }

  let macPassword = null;
  let winMasterKey = null;

  if (platform === 'darwin') {
    onStatus('正在从 macOS 钥匙串读取 Chrome 解密密钥（如弹出授权提示请点「允许」）...');
    macPassword = getMacChromeSafeStoragePassword();
  } else {
    onStatus('正在通过 Windows DPAPI 读取 Chrome 解密密钥...');
    winMasterKey = getWindowsChromeMasterKey(userDataDir);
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

    onStatus(`正在校验 Chrome「${profile.name}」中的 ${tokens.length} 个 Slack 凭据...`);

    const pairs = [];
    for (const dCookie of cookies) {
      for (const token of tokens) {
        pairs.push({ token, dCookie });
      }
    }

    const found = await verifyTokenCookiePairs(pairs, { chromeProfile: profile.dir });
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
      throw new Error(
        `${reason}\n` +
          '请改用 CDP 模式一键提取（完全兼容 Windows Chrome 最新版）：\n' +
          '  1. 完全关闭所有 Chrome 窗口\n' +
          '  2. 在 PowerShell 中启动带调试端口的 Chrome 并打开 Slack：\n' +
          '     & "$env:ProgramFiles\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=9222 "https://app.slack.com/client"\n' +
          '  3. 确认页面进入你的 Slack 工作区后，在终端运行：\n' +
          '     slack2text login --cdp'
      );
    }

    throw new Error(
      '在 Chrome 中找到了 Slack 记录，但登录态已过期或校验未通过。\n' +
        '请在 Chrome 中刷新你的 Slack 工作区页面确认已登录，再重新运行 `slack2text login`。'
    );
  }

  return {
    token: verified[0].token,
    cookie: verified[0].cookie,
    workspaces: verified,
  };
}
