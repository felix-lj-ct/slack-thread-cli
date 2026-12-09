const SLACK_API_BASE = 'https://slack.com/api';
const SLACK_EDGE_API_BASE = 'https://edgeapi.slack.com/cache';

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
    this.authCache = null;
  }

  async getAuthInfo() {
    if (this.authCache) return this.authCache;
    this.authCache = await this.call('auth.test');
    return this.authCache;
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

  async resolveChannelId(target) {
    if (typeof target === 'string') {
      return target;
    }
    if (target.channelId) {
      return target.channelId;
    }
    const targetName = (target.channelName || '').toLowerCase();
    if (!targetName) {
      throw new Error('缺少有效的目标频道。');
    }

    // 1. Try client.userBoot first (single request, works on Enterprise Grid & standard workspaces)
    if (this.token.startsWith('xoxc-')) {
      try {
        const boot = await this.call('client.userBoot', { _x_reason: 'deferred-data' });
        const hit = (boot.channels || []).find(
          (ch) => ch && typeof ch.name === 'string' && ch.name.toLowerCase() === targetName
        );
        if (hit?.id) return hit.id;
      } catch (err) {
        if (isSlackAuthError(err)) throw err;
      }
    }

    // 2. Fallback to users.conversations (works for xoxp-/xoxb- and non-restricted workspaces)
    try {
      let cursor;
      for (let page = 0; page < 10; page++) {
        const data = await this.call('users.conversations', {
          types: 'public_channel,private_channel',
          exclude_archived: true,
          limit: 200,
          cursor,
        });
        const hit = (data.channels || []).find(
          (ch) => ch && typeof ch.name === 'string' && ch.name.toLowerCase() === targetName
        );
        if (hit?.id) return hit.id;
        cursor = data.response_metadata?.next_cursor || '';
        if (!cursor) break;
      }
    } catch (err) {
      if (isSlackAuthError(err)) throw err;
    }

    throw new Error(
      `找不到频道 #${targetName}（请确认当前账号已加入该频道，或直接传入频道链接 / 频道 ID）。`
    );
  }

  async searchUsers(query, { channelId = null } = {}) {
    const clean = String(query || '').trim();
    if (!clean) return [];

    // 1. Browser session (xoxc- + cookie): use Slack web edgeapi (works on Enterprise Grid, includes bots)
    if (this.cookie) {
      const auth = await this.getAuthInfo();
      const teamId = auth.enterprise_id || auth.team_id;
      if (teamId) {
        const body = {
          token: this.token,
          query: clean,
          count: 10,
          filter: 'everyone',
        };
        if (channelId) {
          body.channels = [channelId];
        }
        const res = await this.fetch(`${SLACK_EDGE_API_BASE}/${teamId}/users/search`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            Accept: 'application/json',
            Cookie: this.cookie,
          },
          body: JSON.stringify(body),
        });
        if (res.ok) {
          const data = await res.json();
          if (data.ok && Array.isArray(data.results)) {
            return data.results.map((u) => ({
              id: u.id,
              name: u.name || '',
              realName: u.real_name || u.profile?.real_name || '',
              displayName: u.profile?.display_name || '',
              email: u.profile?.email || '',
              isBot: Boolean(u.is_bot),
            }));
          }
        }
      }
    }

    // 2. Fallback for official tokens (xoxp-/xoxb-): lookupByEmail or users.list
    if (clean.includes('@')) {
      try {
        const data = await this.call('users.lookupByEmail', { email: clean });
        if (data.user?.id) {
          return [
            {
              id: data.user.id,
              name: data.user.name || '',
              realName: data.user.real_name || data.user.profile?.real_name || '',
              displayName: data.user.profile?.display_name || '',
              email: data.user.profile?.email || '',
              isBot: Boolean(data.user.is_bot),
            },
          ];
        }
      } catch (err) {
        if (isSlackAuthError(err)) throw err;
      }
    }

    const matches = [];
    const qLower = clean.toLowerCase();
    const qCompact = qLower.replace(/\s+/g, '');
    try {
      let cursor;
      for (let page = 0; page < 5; page++) {
        const data = await this.call('users.list', { limit: 200, cursor });
        for (const u of data.members || []) {
          if (u.deleted) continue;
          const fields = [
            u.name || '',
            u.real_name || '',
            u.profile?.real_name || '',
            u.profile?.display_name || '',
            u.profile?.email || '',
          ];
          const hit = fields.some((f) => {
            const fl = f.toLowerCase();
            return fl.includes(qLower) || fl.replace(/\s+/g, '').includes(qCompact);
          });
          if (hit) {
            matches.push({
              id: u.id,
              name: u.name || '',
              realName: u.real_name || u.profile?.real_name || '',
              displayName: u.profile?.display_name || '',
              email: u.profile?.email || '',
              isBot: Boolean(u.is_bot),
            });
          }
        }
        cursor = data.response_metadata?.next_cursor || '';
        if (!cursor || matches.length >= 10) break;
      }
    } catch (err) {
      if (isSlackAuthError(err)) throw err;
    }

    return matches;
  }

  async resolveMention(mentionInput, { channelId = null } = {}) {
    const raw = String(mentionInput || '').trim();
    if (!raw) {
      throw new Error('--mention 不能为空。');
    }

    // Already formatted Slack mention (<@U...> or <!here>)
    const formattedUser = raw.match(/^<@([UW][A-Z0-9]+)>$/i);
    if (formattedUser) {
      const id = formattedUser[1].toUpperCase();
      return { id, token: `<@${id}>`, label: id, isBot: false };
    }
    const formattedSpecial = raw.match(/^<!(here|channel|everyone)>$/i);
    if (formattedSpecial) {
      const key = formattedSpecial[1].toLowerCase();
      return { id: key, token: `<!${key}>`, label: `@${key}`, isSpecial: true };
    }

    const clean = raw.replace(/^@/, '').trim();
    const lower = clean.toLowerCase();
    if (lower === 'here' || lower === 'channel' || lower === 'everyone') {
      return { id: lower, token: `<!${lower}>`, label: `@${lower}`, isSpecial: true };
    }

    if (/^[UW][A-Z0-9]{8,}$/i.test(clean)) {
      const id = clean.toUpperCase();
      return { id, token: `<@${id}>`, label: id, isBot: false };
    }

    const candidates = await this.searchUsers(clean, { channelId });
    if (candidates.length === 0) {
      throw new Error(`未找到可 @ 的用户或 Bot：「${mentionInput}」`);
    }

    const compact = lower.replace(/\s+/g, '');
    const exact = candidates.filter((u) => {
      const vals = [u.name, u.displayName, u.realName, u.email].filter(Boolean);
      return vals.some((v) => {
        const vl = v.toLowerCase();
        return vl === lower || vl.replace(/\s+/g, '') === compact;
      });
    });

    const chosen = exact.length === 1 ? exact[0] : candidates.length === 1 ? candidates[0] : null;
    if (!chosen) {
      const list = (exact.length > 1 ? exact : candidates)
        .slice(0, 8)
        .map((u) => {
          const title = u.displayName || u.realName || u.name || u.id;
          const extra = [u.name && `@${u.name}`, u.email, u.isBot && 'Bot', u.id]
            .filter(Boolean)
            .join(', ');
          return `  - ${title} (${extra})`;
        })
        .join('\n');
      throw new Error(
        `「${mentionInput}」匹配到多个用户，请使用更精确的名称、邮箱或直接传入 User ID：\n${list}`
      );
    }

    return {
      id: chosen.id,
      token: `<@${chosen.id}>`,
      label: chosen.displayName || chosen.realName || chosen.name || chosen.id,
      name: chosen.name,
      email: chosen.email,
      isBot: chosen.isBot,
    };
  }

  async applyMentions(text, mentions = [], { channelId = null } = {}) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) {
      throw new Error('消息内容不能为空。');
    }
    if (!Array.isArray(mentions) || mentions.length === 0) {
      return { text: trimmed, resolvedMentions: [] };
    }

    const resolvedMentions = [];
    const prefixes = [];
    for (const m of mentions) {
      const resolved = await this.resolveMention(m, { channelId });
      resolvedMentions.push(resolved);
      if (!trimmed.includes(resolved.token) && !prefixes.includes(resolved.token)) {
        prefixes.push(resolved.token);
      }
    }

    const finalText = prefixes.length > 0 ? `${prefixes.join(' ')} ${trimmed}` : trimmed;
    return { text: finalText, resolvedMentions };
  }

  async postMessage({ channel, text, mentions = [], dryRun = false }) {
    const channelId = await this.resolveChannelId(channel);
    const { text: finalText, resolvedMentions } = await this.applyMentions(text, mentions, {
      channelId,
    });

    if (dryRun) {
      return {
        dryRun: true,
        channel: channelId,
        ts: null,
        text: finalText,
        mentions: resolvedMentions,
      };
    }

    const data = await this.post('chat.postMessage', {
      channel: channelId,
      text: finalText,
    });
    return {
      dryRun: false,
      channel: data.channel || channelId,
      ts: data.ts || null,
      text: data.message?.text || finalText,
      mentions: resolvedMentions,
    };
  }

  async postReply({
    channel,
    threadTs,
    text,
    mentions = [],
    broadcast = false,
    hasExplicitThreadTs = false,
    dryRun = false,
  }) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) {
      throw new Error('回复内容不能为空。');
    }

    const { text: finalText, resolvedMentions } = await this.applyMentions(trimmed, mentions, {
      channelId: channel,
    });

    const resolvedThreadTs = await this.resolveParentThreadTs({
      channel,
      threadTs,
      hasExplicitThreadTs,
    });

    if (dryRun) {
      return {
        dryRun: true,
        channel,
        ts: null,
        threadTs: resolvedThreadTs,
        text: finalText,
        mentions: resolvedMentions,
        broadcast: Boolean(broadcast),
      };
    }

    const payload = {
      channel,
      thread_ts: resolvedThreadTs,
      text: finalText,
    };
    if (broadcast) {
      payload.reply_broadcast = true;
    }

    const data = await this.post('chat.postMessage', payload);
    return {
      dryRun: false,
      channel: data.channel || channel,
      ts: data.ts || null,
      threadTs: data.message?.thread_ts || resolvedThreadTs,
      text: data.message?.text || finalText,
      mentions: resolvedMentions,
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
