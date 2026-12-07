import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanSlackMrkdwn,
  collectUserIds,
  formatThreadAsJson,
  formatThreadAsText,
} from '../src/format.mjs';

test('cleanSlackMrkdwn resolves mentions, channels, links, and entities', () => {
  const userMap = new Map([
    ['U111', 'Alice'],
    ['U222', 'Bob'],
  ]);
  const raw =
    'Hi <@U111> &amp; <@U222|bob>, check <#C999|backend> <!here> <https://example.com|docs> <https://plain.dev> &lt;ok&gt;';
  const out = cleanSlackMrkdwn(raw, userMap);
  assert.equal(
    out,
    'Hi @Alice & @Bob, check #backend @here docs (https://example.com) https://plain.dev <ok>'
  );
});

test('collectUserIds gathers authors and mentioned users', () => {
  const ids = collectUserIds([
    { user: 'U1', text: 'ping <@U2>' },
    { user: 'U2', text: 'cc <@U3|charlie>', attachments: [{ text: 'from <@U4>' }] },
  ]);
  assert.deepEqual(ids.sort(), ['U1', 'U2', 'U3', 'U4']);
});

test('formatThreadAsText formats parent, replies, attachments, and files', () => {
  const userMap = new Map([
    ['U1', 'Alice'],
    ['U2', 'Bob'],
  ]);
  const text = formatThreadAsText({
    channelName: '#eng',
    rawUrl: 'https://team.slack.com/archives/C1/p1700000000000000',
    timeZone: 'UTC',
    userMap,
    messages: [
      {
        ts: '1700000000.000000',
        user: 'U1',
        text: 'Issue with <@U2>',
        files: [{ title: 'error.png', permalink: 'https://files.slack.com/error.png' }],
      },
      {
        ts: '1700000060.000000',
        user: 'U2',
        text: 'Fixed!',
        attachments: [{ title: 'PR #42', title_link: 'https://github.com/org/repo/pull/42' }],
      },
    ],
  });

  assert.match(text, /频道: #eng/);
  assert.match(text, /消息数: 2/);
  assert.match(text, /\[主消息\] Alice \(2023-11-14 22:13\)\nIssue with @Bob/);
  assert.match(text, /\[文件\] error\.png \(https:\/\/files\.slack\.com\/error\.png\)/);
  assert.match(text, /\[回复 1\] Bob \(2023-11-14 22:14\)\nFixed!\n> PR #42 \(https:\/\/github\.com\/org\/repo\/pull\/42\)/);
});

test('formatThreadAsJson outputs structured payload', () => {
  const json = JSON.parse(
    formatThreadAsJson({
      channelName: '#eng',
      rawUrl: 'https://team.slack.com/archives/C1/p1700000000000000',
      timeZone: 'UTC',
      userMap: new Map([['U1', 'Alice']]),
      messages: [{ ts: '1700000000.000000', user: 'U1', text: 'hello' }],
    })
  );
  assert.equal(json.count, 1);
  assert.equal(json.messages[0].author, 'Alice');
  assert.equal(json.messages[0].isParent, true);
});

test('formatThreadAsText falls back to inline user_profile and blocks text', () => {
  const text = formatThreadAsText({
    channelName: '#ops',
    rawUrl: 'https://team.slack.com/archives/C2/p1700000000000000',
    timeZone: 'UTC',
    userMap: new Map(),
    messages: [
      {
        ts: '1700000000.000000',
        user: 'U99',
        user_profile: { display_name: 'AlertBot' },
        text: '',
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Deploy finished for <#C2|ops>' } }],
      },
    ],
  });

  assert.match(text, /\[主消息\] AlertBot \(2023-11-14 22:13\)\nDeploy finished for #ops/);
});
