import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decryptChromeCookieValue,
  decryptWindowsChromeCookieValue,
  getDefaultChromeUserDataDir,
  resolveCookiesDbPath,
  scanXoxcTokensFromProfile,
} from '../src/chrome-extract.mjs';
import { getDefaultConfigDir, loadConfig, saveConfig } from '../src/config.mjs';
import { parseSlackUrl } from '../src/parse-url.mjs';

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
