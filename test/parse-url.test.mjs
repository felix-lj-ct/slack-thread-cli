import test from 'node:test';
import assert from 'node:assert/strict';
import { extractSlackUrl, parseSlackUrl, pTimestampToTs } from '../src/parse-url.mjs';

test('pTimestampToTs converts 16-digit Slack p-timestamp', () => {
  assert.equal(pTimestampToTs('p1712345678123456'), '1712345678.123456');
  assert.equal(pTimestampToTs('p1712345678'), '1712345678.000000');
  assert.equal(pTimestampToTs('invalid'), null);
});

test('parseSlackUrl parses standard archive parent link', () => {
  const res = parseSlackUrl(
    'https://myteam.slack.com/archives/C01234567/p1712345678123456'
  );
  assert.equal(res.channel, 'C01234567');
  assert.equal(res.threadTs, '1712345678.123456');
  assert.equal(res.messageTs, '1712345678.123456');
  assert.equal(res.hasExplicitThreadTs, false);
  assert.equal(res.workspace, 'myteam');
});

test('parseSlackUrl uses thread_ts and cid when copying a reply link', () => {
  const res = parseSlackUrl(
    'https://myteam.slack.com/archives/C01234567/p1712345999000100?thread_ts=1712345678.123456&cid=C01234567'
  );
  assert.equal(res.channel, 'C01234567');
  assert.equal(res.threadTs, '1712345678.123456');
  assert.equal(res.messageTs, '1712345999.000100');
  assert.equal(res.hasExplicitThreadTs, true);
});

test('parseSlackUrl parses app.slack.com client thread URL', () => {
  const res = parseSlackUrl(
    'https://app.slack.com/client/T012345/C01234567/thread/C01234567-1712345678.123456'
  );
  assert.equal(res.channel, 'C01234567');
  assert.equal(res.threadTs, '1712345678.123456');
  assert.equal(res.hasExplicitThreadTs, true);
});

test('extractSlackUrl extracts link surrounded by text/punctuation', () => {
  const url = extractSlackUrl(
    '请看这个讨论：(https://myteam.slack.com/archives/C01234567/p1712345678123456).'
  );
  assert.equal(url, 'https://myteam.slack.com/archives/C01234567/p1712345678123456');
});

test('parseSlackUrl throws clear error on non-slack text', () => {
  assert.throws(() => parseSlackUrl('hello world'), /未检测到有效的 Slack 链接/);
});
