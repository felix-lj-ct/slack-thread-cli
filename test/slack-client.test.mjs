import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SlackClient } from '../src/slack-client.mjs';
import { loadConfig, normalizeCookie, saveConfig } from '../src/config.mjs';
import { parseChannelTarget } from '../src/parse-url.mjs';
import { parseArgs } from '../bin/slack2text.mjs';

test('SlackClient handles pagination, cookie header, and reply-to-parent redirect', async () => {
  const calls = [];
  const fetchImpl = async (urlStr, init) => {
    const url = new URL(urlStr);
    const method = url.pathname.replace('/api/', '');
    calls.push({ method, params: Object.fromEntries(url.searchParams), headers: init.headers });

    if (method === 'conversations.replies' && url.searchParams.get('ts') === '1700000050.000000') {
      // Simulates linking directly to a reply without ?thread_ts=
      return new Response(
        JSON.stringify({
          ok: true,
          messages: [{ ts: '1700000050.000000', thread_ts: '1700000000.000000', user: 'U2', text: 'reply 1' }],
        })
      );
    }

    if (method === 'conversations.replies' && !url.searchParams.get('cursor')) {
      return new Response(
        JSON.stringify({
          ok: true,
          messages: [{ ts: '1700000000.000000', user: 'U1', text: 'parent' }],
          response_metadata: { next_cursor: 'page2' },
        })
      );
    }

    if (method === 'conversations.replies' && url.searchParams.get('cursor') === 'page2') {
      return new Response(
        JSON.stringify({
          ok: true,
          messages: [{ ts: '1700000050.000000', user: 'U2', text: 'reply 1' }],
          response_metadata: { next_cursor: '' },
        })
      );
    }

    if (method === 'users.info') {
      const uid = url.searchParams.get('user');
      return new Response(
        JSON.stringify({
          ok: true,
          user: { profile: { display_name: uid === 'U1' ? 'Alice' : 'Bob' } },
        })
      );
    }

    throw new Error(`Unexpected call: ${urlStr}`);
  };

  const client = new SlackClient({
    token: 'xoxc-test-token',
    cookie: 'd=xoxd-test-cookie',
    fetchImpl,
  });

  const messages = await client.fetchThread({
    channel: 'C123',
    threadTs: '1700000050.000000',
    hasExplicitThreadTs: false,
  });

  assert.equal(messages.length, 2);
  assert.equal(messages[0].text, 'parent');
  assert.equal(messages[1].text, 'reply 1');
  assert.equal(calls[0].headers.Authorization, 'Bearer xoxc-test-token');
  assert.equal(calls[0].headers.Cookie, 'd=xoxd-test-cookie');

  const users = await client.resolveUsers(['U1', 'U2']);
  assert.equal(users.get('U1'), 'Alice');
  assert.equal(users.get('U2'), 'Bob');
});

test('SlackClient retries on HTTP 429', async () => {
  let count = 0;
  const fetchImpl = async () => {
    count++;
    if (count === 1) {
      return new Response('', { status: 429, headers: { 'retry-after': '1' } });
    }
    return new Response(JSON.stringify({ ok: true, messages: [{ ts: '1.0', text: 'ok' }] }));
  };

  const sleeps = [];
  const client = new SlackClient({
    token: 'xoxp-test',
    fetchImpl,
    sleepImpl: async (ms) => sleeps.push(ms),
  });

  const messages = await client.fetchReplies('C1', '1.0');
  assert.equal(messages.length, 1);
  assert.deepEqual(sleeps, [1000]);
});

test('config loads, normalizes cookie, and fails fast when xoxc lacks cookie', () => {
  assert.equal(normalizeCookie('xoxd-abc'), 'd=xoxd-abc');
  assert.equal(normalizeCookie('d=xoxd-abc'), 'd=xoxd-abc');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-thread-text-'));
  const cfgPath = path.join(tmpDir, 'config.json');

  assert.throws(() => loadConfig({ env: {}, configPath: cfgPath }), /缺少 Slack 认证凭据/);
  assert.throws(
    () => loadConfig({ env: { SLACK_TOKEN: 'xoxc-123' }, configPath: cfgPath }),
    /缺少浏览器 `d` Cookie/
  );

  saveConfig({ token: 'xoxc-123', cookie: 'xoxd-456', configPath: cfgPath });
  const loaded = loadConfig({ env: {}, configPath: cfgPath });
  assert.equal(loaded.token, 'xoxc-123');
  assert.equal(loaded.cookie, 'd=xoxd-456');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SlackClient.postReply resolves parent thread_ts and posts message', async () => {
  const calls = [];
  const fetchImpl = async (urlStr, init) => {
    const url = new URL(urlStr);
    const method = url.pathname.replace('/api/', '');
    calls.push({
      method,
      httpMethod: init.method,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : null,
    });

    if (method === 'conversations.replies') {
      return new Response(
        JSON.stringify({
          ok: true,
          messages: [{ ts: '1700000050.000000', thread_ts: '1700000000.000000', text: 'reply 1' }],
        })
      );
    }

    if (method === 'chat.postMessage') {
      return new Response(
        JSON.stringify({
          ok: true,
          channel: 'C123',
          ts: '1700000099.000000',
          message: { thread_ts: '1700000000.000000', text: '收到，马上看' },
        })
      );
    }

    throw new Error(`Unexpected call: ${urlStr}`);
  };

  const client = new SlackClient({
    token: 'xoxc-test-token',
    cookie: 'd=xoxd-test-cookie',
    fetchImpl,
  });

  const posted = await client.postReply({
    channel: 'C123',
    threadTs: '1700000050.000000',
    text: '收到，马上看',
    broadcast: true,
    hasExplicitThreadTs: false,
  });

  assert.equal(posted.channel, 'C123');
  assert.equal(posted.threadTs, '1700000000.000000');
  assert.equal(posted.ts, '1700000099.000000');
  assert.equal(posted.broadcast, true);

  const postCall = calls.find((c) => c.method === 'chat.postMessage');
  assert.equal(postCall.httpMethod, 'POST');
  assert.equal(postCall.headers.Authorization, 'Bearer xoxc-test-token');
  assert.equal(postCall.headers.Cookie, 'd=xoxd-test-cookie');
  assert.deepEqual(postCall.body, {
    channel: 'C123',
    thread_ts: '1700000000.000000',
    text: '收到，马上看',
    reply_broadcast: true,
  });

  await assert.rejects(
    () => client.postReply({ channel: 'C123', threadTs: '1.0', text: '   ' }),
    /回复内容不能为空/
  );
});

test('parseArgs parses reply subcommand and flags', () => {
  const opts = parseArgs([
    'reply',
    'https://team.slack.com/archives/C1/p1700000000000000',
    '-m',
    'hello',
    '--broadcast',
    '--json',
  ]);
  assert.equal(opts.command, 'reply');
  assert.equal(opts.url, 'https://team.slack.com/archives/C1/p1700000000000000');
  assert.equal(opts.message, 'hello');
  assert.equal(opts.broadcast, true);
  assert.equal(opts.json, true);
});

test('parseArgs parses send subcommand with repeated --mention and --dry-run', () => {
  const opts = parseArgs([
    'send',
    '#eng-alerts',
    '--mention',
    'Alice',
    '--at',
    'Release Bot',
    '-m',
    '你好',
    '--dry-run',
    '--json',
  ]);
  assert.equal(opts.command, 'send');
  assert.equal(opts.url, '#eng-alerts');
  assert.deepEqual(opts.mentions, ['Alice', 'Release Bot']);
  assert.equal(opts.message, '你好');
  assert.equal(opts.dryRun, true);
  assert.equal(opts.json, true);
});

test('parseChannelTarget handles archive URL, client URL, ID, and #name', () => {
  assert.deepEqual(
    parseChannelTarget('https://acme.enterprise.slack.com/archives/C0123456789'),
    {
      channelId: 'C0123456789',
      channelName: null,
      workspace: 'acme.enterprise',
      rawInput: 'https://acme.enterprise.slack.com/archives/C0123456789',
    }
  );
  assert.equal(
    parseChannelTarget('https://app.slack.com/client/E123/C0123456789').channelId,
    'C0123456789'
  );
  assert.equal(parseChannelTarget('C0123456789').channelId, 'C0123456789');
  assert.deepEqual(parseChannelTarget('#eng-alerts'), {
    channelId: null,
    channelName: 'eng-alerts',
    workspace: null,
    rawInput: '#eng-alerts',
  });
});

test('SlackClient.postMessage resolves #channel via userBoot and @mentions via edgeapi (humans + bots)', async () => {
  const calls = [];
  const fetchImpl = async (urlStr, init) => {
    calls.push({ url: urlStr, method: init.method, body: init.body ? JSON.parse(init.body) : null });

    if (urlStr.includes('/api/client.userBoot')) {
      return new Response(
        JSON.stringify({
          ok: true,
          channels: [{ id: 'C0123456789', name: 'eng-alerts', is_private: true }],
        })
      );
    }
    if (urlStr.includes('/api/auth.test')) {
      return new Response(
        JSON.stringify({
          ok: true,
          enterprise_id: 'E0123456789',
          team_id: 'E0123456789',
          team: 'Acme Corp',
        })
      );
    }
    if (urlStr.startsWith('https://edgeapi.slack.com/cache/E0123456789/users/search')) {
      const body = JSON.parse(init.body);
      assert.equal(body.filter, 'everyone');
      assert.deepEqual(body.channels, ['C0123456789']);
      if (body.query === 'Release Bot') {
        return new Response(
          JSON.stringify({
            ok: true,
            results: [
              {
                id: 'U0987654321',
                name: 'release_bot',
                real_name: 'Release Bot',
                is_bot: true,
                profile: { display_name: '' },
              },
            ],
          })
        );
      }
      if (body.query === 'Ambiguous') {
        return new Response(
          JSON.stringify({
            ok: true,
            results: [
              { id: 'U1', name: 'amb1', real_name: 'Ambiguous One', profile: {} },
              { id: 'U2', name: 'amb2', real_name: 'Ambiguous Two', profile: {} },
            ],
          })
        );
      }
      return new Response(JSON.stringify({ ok: true, results: [] }));
    }
    if (urlStr.includes('/api/chat.postMessage')) {
      const body = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          ok: true,
          channel: body.channel,
          ts: '1700000100.000000',
          message: { text: body.text },
        })
      );
    }
    throw new Error(`Unexpected call: ${urlStr}`);
  };

  const client = new SlackClient({
    token: 'xoxc-test-token',
    cookie: 'd=xoxd-test-cookie',
    fetchImpl,
  });

  // Dry-run does not call chat.postMessage
  const dry = await client.postMessage({
    channel: parseChannelTarget('#eng-alerts'),
    text: '你好',
    mentions: ['Release Bot', 'here'],
    dryRun: true,
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.channel, 'C0123456789');
  assert.equal(dry.text, '<@U0987654321> <!here> 你好');
  assert.equal(calls.some((c) => c.url.includes('chat.postMessage')), false);

  // Actual send posts formatted mentions
  const sent = await client.postMessage({
    channel: parseChannelTarget('#eng-alerts'),
    text: '你好',
    mentions: ['Release Bot'],
  });
  assert.equal(sent.dryRun, false);
  assert.equal(sent.channel, 'C0123456789');
  assert.equal(sent.text, '<@U0987654321> 你好');
  const postCall = calls.find((c) => c.url.includes('chat.postMessage'));
  assert.deepEqual(postCall.body, { channel: 'C0123456789', text: '<@U0987654321> 你好' });

  // Ambiguous mention fails safely without posting
  await assert.rejects(
    () =>
      client.postMessage({
        channel: { channelId: 'C0123456789' },
        text: 'hi',
        mentions: ['Ambiguous'],
      }),
    /匹配到多个用户/
  );
});
