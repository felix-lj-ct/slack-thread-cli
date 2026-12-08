import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSlackLoginUrl,
  decryptChromeCookieValue,
  decryptWindowsChromeCookieValue,
  extractSlackAuthWithGuidedLogin,
  getDefaultChromeUserDataDir,
  matchesWorkspace,
  resolveCookiesDbPath,
  scanXoxcTokensFromProfile,
} from '../src/chrome-extract.mjs';
import { getDefaultConfigDir, loadConfig, mergeWorkspaces, saveConfig } from '../src/config.mjs';
import { parseSlackUrl } from '../src/parse-url.mjs';
import { SlackClient, isSlackAuthError } from '../src/slack-client.mjs';

test('decryptChromeCookieValue decrypts macOS Chromium >=130 v10 cookie with host_key hash prefix', () => {
  const password = 'test-chrome-password';
  const hostKey = '.slack.com';
  const cookieVal = 'xoxd-abc%2F123%3D';

  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  const iv = Buffer.alloc(16, 0x20);
  const hashPrefix = crypto.createHash('sha256').update(hostKey).digest();
  const plaintext = Buffer.concat([hashPrefix, Buffer.from(cookieVal, 'utf8')]);

  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  const encrypted = Buffer.concat([Buffer.from('v10'), cipher.update(plaintext), cipher.final()]);

  assert.equal(decryptChromeCookieValue(encrypted, password, hostKey), cookieVal);
});

test('decryptWindowsChromeCookieValue decrypts Windows v10 AES-256-GCM cookie and detects v20', () => {
  const masterKey = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(12);
  const hostKey = '.slack.com';
  const cookieVal = 'xoxd-win%2F456%3D';

  const hashPrefix = crypto.createHash('sha256').update(hostKey).digest();
  const plaintext = Buffer.concat([hashPrefix, Buffer.from(cookieVal, 'utf8')]);

  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const encrypted = Buffer.concat([Buffer.from('v10'), nonce, ciphertext, tag]);

  assert.deepEqual(decryptWindowsChromeCookieValue(encrypted, masterKey, hostKey), {
    value: cookieVal,
    appBound: false,
  });

  const v20Buf = Buffer.concat([Buffer.from('v20'), crypto.randomBytes(32)]);
  assert.deepEqual(decryptWindowsChromeCookieValue(v20Buf, masterKey, hostKey), {
    value: null,
    appBound: true,
  });
});

test('platform path helpers return expected Windows and macOS directories', () => {
  assert.match(
    getDefaultConfigDir('win32', { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' }),
    /AppData[\\/]Roaming[\\/]slack-thread-text$/
  );
  assert.match(
    getDefaultChromeUserDataDir('win32', { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' }),
    /Google[\\/]Chrome[\\/]User Data$/
  );
  assert.match(
    getDefaultChromeUserDataDir('darwin', {}),
    /Library\/Application Support\/Google\/Chrome$/
  );
});

test('resolveCookiesDbPath prefers Network/Cookies over legacy Cookies', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-cookie-path-'));
  fs.mkdirSync(path.join(tmpDir, 'Network'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'Cookies'), '');
  fs.writeFileSync(path.join(tmpDir, 'Network', 'Cookies'), '');

  assert.equal(resolveCookiesDbPath(tmpDir), path.join(tmpDir, 'Network', 'Cookies'));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('scanXoxcTokensFromProfile extracts unique xoxc tokens from leveldb files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-ldb-'));
  const ldbDir = path.join(tmpDir, 'Local Storage', 'leveldb');
  fs.mkdirSync(ldbDir, { recursive: true });
  fs.writeFileSync(
    path.join(ldbDir, '000001.ldb'),
    'noise "token":"xoxc-111-aaa" more "token":"xoxc-222-bbb" dup "xoxc-111-aaa"'
  );

  const tokens = scanXoxcTokensFromProfile(tmpDir);
  assert.deepEqual(tokens, ['xoxc-111-aaa', 'xoxc-222-bbb']);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('parseSlackUrl preserves enterprise workspace host and matches config', () => {
  const parsed = parseSlackUrl(
    'https://acme.enterprise.slack.com/archives/C01234567/p1712345678123456'
  );
  assert.equal(parsed.workspace, 'acme.enterprise');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-ws-'));
  const cfgPath = path.join(tmpDir, 'config.json');

  saveConfig({
    token: 'xoxc-default',
    cookie: 'xoxd-default',
    workspaces: [
      {
        id: 'E1',
        name: 'Acme',
        domain: 'acme.enterprise',
        token: 'xoxc-acme',
        cookie: 'xoxd-acme',
      },
    ],
    configPath: cfgPath,
  });

  const loaded = loadConfig({ env: {}, configPath: cfgPath, workspace: parsed.workspace });
  assert.equal(loaded.token, 'xoxc-acme');
  assert.equal(loaded.cookie, 'd=xoxd-acme');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('buildSlackLoginUrl and matchesWorkspace handle workspace and enterprise hosts', () => {
  assert.equal(buildSlackLoginUrl(null), 'https://app.slack.com/client');
  assert.equal(buildSlackLoginUrl('team-b'), 'https://team-b.slack.com');
  assert.equal(buildSlackLoginUrl('acme.enterprise'), 'https://acme.enterprise.slack.com');
  assert.equal(buildSlackLoginUrl('https://team-b.slack.com/'), 'https://team-b.slack.com');
  assert.equal(matchesWorkspace({ domain: 'team-b', name: 'Team B' }, 'team-b'), true);
  assert.equal(matchesWorkspace({ domain: 'team-a', name: 'Team A' }, 'team-b'), false);
});

test('extractSlackAuthWithGuidedLogin opens Chrome login URL and polls until valid', async () => {
  const opened = [];
  const statuses = [];
  let attempts = 0;

  const result = await extractSlackAuthWithGuidedLogin({
    targetWorkspace: 'team-b',
    profileQuery: 'Profile 1',
    waitForLogin: true,
    pollIntervalMs: 10,
    timeoutMs: 2000,
    onStatus: (msg) => statuses.push(msg),
    openUrlImpl: (url, opts) => {
      opened.push({ url, opts });
      return { opened: true };
    },
    extractImpl: async ({ cachedSecrets, skipPairs }) => {
      attempts++;
      assert.ok(cachedSecrets && typeof cachedSecrets === 'object');
      assert.ok(skipPairs instanceof Set);
      if (attempts < 3) {
        const err = new Error('not logged in');
        err.code = attempts === 1 ? 'NO_SLACK_SESSION' : 'AUTH_EXPIRED';
        err.profiles = [{ dir: 'Profile 1', name: 'Work' }];
        throw err;
      }
      return {
        token: 'xoxc-fresh',
        cookie: 'xoxd-fresh',
        workspaces: [{ id: 'T2', name: 'Team B', domain: 'team-b', token: 'xoxc-fresh', cookie: 'xoxd-fresh' }],
      };
    },
  });

  assert.equal(attempts, 3);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].url, 'https://team-b.slack.com');
  assert.equal(opened[0].opts.profileDir, 'Profile 1');
  assert.equal(result.token, 'xoxc-fresh');
  assert.ok(statuses.some((s) => s.includes('https://team-b.slack.com')));
});

test('extractSlackAuthWithGuidedLogin with openBrowser=true & waitForLogin=false opens Chrome and returns LOGIN_REQUIRED immediately', async () => {
  const opened = [];
  await assert.rejects(
    () =>
      extractSlackAuthWithGuidedLogin({
        targetWorkspace: 'team-c',
        openBrowser: true,
        waitForLogin: false,
        openUrlImpl: (url, opts) => {
          opened.push({ url, opts });
          return { opened: true };
        },
        extractImpl: async () => {
          const err = new Error('no session');
          err.code = 'NO_SLACK_SESSION';
          throw err;
        },
      }),
    (err) =>
      err.code === 'LOGIN_REQUIRED' &&
      err.loginUrl === 'https://team-c.slack.com' &&
      err.openedInChrome === true
  );
  assert.equal(opened.length, 1);
  assert.equal(opened[0].url, 'https://team-c.slack.com');
});

test('mergeWorkspaces and saveConfig(mergeExisting) preserve other workspaces', () => {
  const merged = mergeWorkspaces(
    [{ id: 'T1', domain: 'team-a', token: 'xoxc-a', cookie: 'xoxd-a' }],
    [{ id: 'T2', domain: 'team-b', token: 'xoxc-b', cookie: 'xoxd-b' }]
  );
  assert.equal(merged.length, 2);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-merge-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  saveConfig({
    token: 'xoxc-a',
    cookie: 'xoxd-a',
    workspaces: [{ id: 'T1', domain: 'team-a', token: 'xoxc-a', cookie: 'xoxd-a' }],
    configPath: cfgPath,
  });
  saveConfig({
    token: 'xoxc-b',
    cookie: 'xoxd-b',
    workspaces: [{ id: 'T2', domain: 'team-b', token: 'xoxc-b', cookie: 'xoxd-b' }],
    mergeExisting: true,
    configPath: cfgPath,
  });

  assert.equal(loadConfig({ env: {}, configPath: cfgPath, workspace: 'team-a' }).token, 'xoxc-a');
  assert.equal(loadConfig({ env: {}, configPath: cfgPath, workspace: 'team-b' }).token, 'xoxc-b');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SlackClient marks auth errors so CLI can trigger auto recovery', async () => {
  const client = new SlackClient({
    token: 'xoxc-expired',
    cookie: 'd=xoxd-expired',
    fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: 'token_expired' })),
  });
  await assert.rejects(
    () => client.call('auth.test'),
    (err) => isSlackAuthError(err) && err.code === 'token_expired'
  );
});
