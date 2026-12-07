/**
 * Parse a Slack message or thread link into { channel, threadTs, messageTs, workspace, rawUrl }.
 *
 * Supported formats:
 * - https://<workspace>.slack.com/archives/<CHANNEL>/p<16-digit-ts>
 * - https://<workspace>.slack.com/archives/<CHANNEL>/p<16-digit-ts>?thread_ts=1712345678.123456&cid=...
 * - https://<org>.enterprise.slack.com/archives/<CHANNEL>/p<16-digit-ts>
 * - https://app.slack.com/client/<TEAM>/<CHANNEL>/thread/<CHANNEL>-<ts>
 */

const SLACK_URL_RE = /https?:\/\/[^\s<>"]*slack\.com\/[^\s<>"]*/i;

export function pTimestampToTs(pValue) {
  const digits = pValue.replace(/^p/i, '');
  if (!/^\d{10,16}$/.test(digits)) {
    return null;
  }
  if (digits.length === 10) {
    return `${digits}.000000`;
  }
  const padded = digits.padEnd(16, '0');
  return `${padded.slice(0, 10)}.${padded.slice(10, 16)}`;
}

export function extractSlackUrl(input) {
  if (!input || typeof input !== 'string') return null;
  const match = input.trim().match(SLACK_URL_RE);
  if (!match) return null;
  // Strip common trailing punctuation when pasted from prose
  return match[0].replace(/[),.;!?]+$/, '');
}

export function parseSlackUrl(input) {
  const rawUrl = extractSlackUrl(input);
  if (!rawUrl) {
    throw new Error(
      '未检测到有效的 Slack 链接。\n' +
        '示例：https://<workspace>.slack.com/archives/C01234567/p1712345678123456'
    );
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`无法解析链接：${rawUrl}`);
  }

  const host = url.hostname.toLowerCase();
  const workspace =
    host.endsWith('.slack.com') && host !== 'app.slack.com'
      ? host.slice(0, -'.slack.com'.length)
      : null;

  // Format 1: /archives/<CHANNEL>/p<TS>
  const archiveMatch = url.pathname.match(/^\/archives\/([A-Z0-9]+)\/(p\d{10,16})\/?$/i);
  if (archiveMatch) {
    const channel = archiveMatch[1];
    const messageTs = pTimestampToTs(archiveMatch[2]);
    const queryThreadTs = url.searchParams.get('thread_ts');
    const threadTs =
      queryThreadTs && /^\d+\.\d+$/.test(queryThreadTs) ? queryThreadTs : messageTs;
    const cid = url.searchParams.get('cid');

    return {
      channel: cid && /^[A-Z0-9]+$/i.test(cid) ? cid : channel,
      threadTs,
      messageTs,
      hasExplicitThreadTs: Boolean(queryThreadTs),
      workspace,
      rawUrl,
    };
  }

  // Format 2: /client/<TEAM>/<CHANNEL>/thread/<PARENT_CHANNEL>-<TS>
  const clientThreadMatch = url.pathname.match(
    /^\/client\/[A-Z0-9]+\/([A-Z0-9]+)\/thread\/([A-Z0-9]+)-(\d+\.\d+)\/?$/i
  );
  if (clientThreadMatch) {
    const channel = clientThreadMatch[2] || clientThreadMatch[1];
    const ts = clientThreadMatch[3];
    return {
      channel,
      threadTs: ts,
      messageTs: ts,
      hasExplicitThreadTs: true,
      workspace,
      rawUrl,
    };
  }

  throw new Error(
    `不支持的 Slack 链接格式：${rawUrl}\n` +
      '请在 Slack 消息右上角点击「Copy link」后再试。'
  );
}
