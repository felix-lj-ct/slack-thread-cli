const SLACK_API_BASE = 'https://slack.com/api';

export const SLACK_AUTH_ERROR_CODES = new Set([
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'token_expired',
]);

export function isSlackAuthError(err) {
  return Boolean(err && (err.isAuthError || SLACK_AUTH_ERROR_CODES.has(err.code)));
}

function createSlackApiError(method, errorCode, neededScope) {
  const err = new Error(formatSlackApiError(method, errorCode, neededScope));
  err.code = errorCode;
  err.method = method;
  if (SLACK_AUTH_ERROR_CODES.has(errorCode)) {
    err.isAuthError = true;
  }
  return err;
}

function formatSlackApiError(method, errorCode, neededScope) {
  switch (errorCode) {
    case 'invalid_auth':
    case 'not_authed':
    case 'token_revoked':
    case 'token_expired':
      return (
        `Slack 认证失败（${errorCode}）。` +
        '登录态可能已过期，请重新运行 `slack2text login` 登录刷新凭据。'
      );
    case 'missing_scope':
      return `Slack Token 缺少权限（${method} 需要 ${neededScope || 'history/read scope'}）。`;
    case 'channel_not_found':
      return '找不到该频道或无权访问（如果是私有频道/私聊，Bot Token 需要被邀请进频道，或改用你的 User Token / xoxc）。';
    case 'thread_not_found':
      return '找不到该消息或线程，请确认链接是否正确且消息未被删除。';
    case 'not_in_channel':
      return '当前账号/Bot 不在该频道中，无法发送消息。';
    case 'is_archived':
      return '该频道已归档，无法发送消息。';
    case 'msg_too_long':
      return '消息内容过长，超出 Slack 单条消息限制。';
    case 'no_text':
      return '回复内容不能为空。';
    default:
      return `Slack API ${method} 调用失败：${errorCode}`;
  }
}

export class SlackClient {
  constructor({ token, cookie = null, fetchImpl = globalThis.fetch, sleepImpl }) {
    this.token = token;
    this.cookie = cookie;
    this.fetch = fetchImpl;
    this.sleep = sleepImpl || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.userCache = new Map();
  }

  async call(method, params = {}, attempt = 0) {
    const url = new URL(`${SLACK_API_BASE}/${method}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }

    const headers = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/json',
    };
    if (this.cookie) {
      headers.Cookie = this.cookie;
    }

    const res = await this.fetch(url.toString(), { method: 'GET', headers });

    if (res.status === 429 && attempt < 3) {
      const retryAfterSec = Number(res.headers.get('retry-after')) || 1;
      await this.sleep(retryAfterSec * 1000);
      return this.call(method, params, attempt + 1);
    }

    if (!res.ok) {
      throw new Error(`Slack API ${method} HTTP ${res.status} ${res.statusText}`);
    }

    const data = await res.json();
    if (!data.ok) {
      throw createSlackApiError(method, data.error, data.needed);
    }
    return data;
  }

  async post(method, body = {}, attempt = 0) {
    const url = `${SLACK_API_BASE}/${method}`;
    const headers = {
      Authorization: `Bearer ${this.token}`,
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'application/json',
    };
    if (this.cookie) {
      headers.Cookie = this.cookie;
    }

    const res = await this.fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

    if (res.status === 429 && attempt < 3) {
      const retryAfterSec = Number(res.headers.get('retry-after')) || 1;
      await this.sleep(retryAfterSec * 1000);
      return this.post(method, body, attempt + 1);
    }

    if (!res.ok) {
      throw new Error(`Slack API ${method} HTTP ${res.status} ${res.statusText}`);
    }

    const data = await res.json();
    if (!data.ok) {
      throw createSlackApiError(method, data.error, data.needed);
    }
    return data;
  }

  async resolveParentThreadTs({ channel, threadTs, hasExplicitThreadTs = false }) {
    if (hasExplicitThreadTs) return threadTs;
    try {
      const messages = await this.fetchReplies(channel, threadTs);
      if (messages.length === 1) {
        const first = messages[0];
        if (first.thread_ts && first.thread_ts !== first.ts) {
          return first.thread_ts;
        }
      }
    } catch {
      // Fall back to the parsed ts if lookup fails; chat.postMessage will report auth/channel errors
    }
    return threadTs;
  }

  async postReply({ channel, threadTs, text, broadcast = false, hasExplicitThreadTs = false }) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) {
      throw new Error('回复内容不能为空。');
    }

    const resolvedThreadTs = await this.resolveParentThreadTs({
      channel,
      threadTs,
      hasExplicitThreadTs,
    });

    const payload = {
      channel,
      thread_ts: resolvedThreadTs,
      text: trimmed,
    };
    if (broadcast) {
      payload.reply_broadcast = true;
    }

    const data = await this.post('chat.postMessage', payload);
    return {
      channel: data.channel || channel,
      ts: data.ts || null,
      threadTs: data.message?.thread_ts || resolvedThreadTs,
      text: data.message?.text || trimmed,
      broadcast: Boolean(broadcast),
    };
  }

  async fetchReplies(channel, ts) {
    const messages = [];
    let cursor;

    do {
      const data = await this.call('conversations.replies', {
        channel,
        ts,
        limit: 200,
        cursor,
      });
      if (Array.isArray(data.messages)) {
        messages.push(...data.messages);
      }
      cursor = data.response_metadata?.next_cursor || '';
    } while (cursor);

    return messages;
  }

  async fetchThread({ channel, threadTs, hasExplicitThreadTs = false }) {
    let messages = await this.fetchReplies(channel, threadTs);

    // If the link pointed to a reply without ?thread_ts=..., follow its parent thread_ts
    if (!hasExplicitThreadTs && messages.length === 1) {
      const first = messages[0];
      if (first.thread_ts && first.thread_ts !== first.ts) {
        messages = await this.fetchReplies(channel, first.thread_ts);
      }
    }

    // Deduplicate by ts and sort chronologically
    const seen = new Set();
    const deduped = [];
    for (const msg of messages) {
      if (msg.ts && seen.has(msg.ts)) continue;
      if (msg.ts) seen.add(msg.ts);
      deduped.push(msg);
    }
    deduped.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));

    return deduped;
  }

  async getUserName(userId) {
    if (!userId) return 'Unknown';
    if (this.userCache.has(userId)) {
      return this.userCache.get(userId);
    }

    try {
      const data = await this.call('users.info', { user: userId });
      const profile = data.user?.profile || {};
      const name =
        profile.display_name_normalized ||
        profile.display_name ||
        profile.real_name_normalized ||
        profile.real_name ||
        data.user?.real_name ||
        data.user?.name ||
        userId;
      this.userCache.set(userId, name);
      return name;
    } catch {
      this.userCache.set(userId, userId);
      return userId;
    }
  }

  async resolveUsers(userIds) {
    const unique = [...new Set(userIds.filter(Boolean))];
    const map = new Map();
    const concurrency = 6;
    let idx = 0;

    async function worker(client) {
      while (idx < unique.length) {
        const current = unique[idx++];
        const name = await client.getUserName(current);
        map.set(current, name);
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(concurrency, unique.length) }, () => worker(this))
    );
    return map;
  }

  async getChannelName(channelId) {
    try {
      const data = await this.call('conversations.info', { channel: channelId });
      const ch = data.channel;
      if (!ch) return channelId;
      if (ch.name) return `#${ch.name}`;
      if (ch.is_im && ch.user) {
        const userName = await this.getUserName(ch.user);
        return `DM (@${userName})`;
      }
      return channelId;
    } catch {
      return channelId;
    }
  }
}
