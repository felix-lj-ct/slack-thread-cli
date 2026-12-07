export function collectUserIds(messages) {
  const ids = new Set();
  const mentionRe = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

  for (const msg of messages) {
    if (msg.user) ids.add(msg.user);
    const texts = [msg.text || ''];
    if (Array.isArray(msg.attachments)) {
      for (const att of msg.attachments) {
        if (att.pretext) texts.push(att.pretext);
        if (att.text) texts.push(att.text);
        if (att.fallback) texts.push(att.fallback);
      }
    }
    for (const t of texts) {
      for (const match of t.matchAll(mentionRe)) {
        ids.add(match[1]);
      }
    }
  }

  return [...ids];
}

export function unescapeSlackHtml(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

export function cleanSlackMrkdwn(text, userMap = new Map()) {
  if (!text) return '';

  let result = text;

  // User mentions: <@U12345> or <@U12345|alice>
  result = result.replace(/<@([UW][A-Z0-9]+)(?:\|([^>]+))?>/g, (_, id, label) => {
    const name = userMap.get(id) || label || id;
    return `@${name}`;
  });

  // Channel mentions: <#C12345|general> or <#C12345>
  result = result.replace(/<#([CG][A-Z0-9]+)(?:\|([^>]+))?>/g, (_, id, name) => {
    return name ? `#${name}` : `#${id}`;
  });

  // Subteam / usergroup mentions: <!subteam^S123|@backend>
  result = result.replace(/<!subteam\^[A-Z0-9]+\|([^>]+)>/g, (_, label) => label);

  // Special mentions: <!here>, <!channel>, <!everyone>, <!date^...>
  result = result.replace(/<!(here|channel|everyone)(?:\|[^>]+)?>/g, (_, kind) => `@${kind}`);
  result = result.replace(/<!date\^\d+\^[^|>]+\|([^>]+)>/g, (_, fallback) => fallback);

  // Links: <https://example.com|label> or <https://example.com> or <mailto:a@b.com|a@b.com>
  result = result.replace(/<((?:https?:\/\/|mailto:)[^|>]+)(?:\|([^>]+))?>/g, (_, href, label) => {
    const cleanHref = href.startsWith('mailto:') ? href.slice('mailto:'.length) : href;
    if (!label || label === cleanHref || label === href) {
      return cleanHref;
    }
    return `${label} (${cleanHref})`;
  });

  return unescapeSlackHtml(result);
}

export function formatTimestamp(ts, timeZone) {
  const sec = Number(ts);
  if (!Number.isFinite(sec)) return '';
  const date = new Date(sec * 1000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}`;
}

export function resolveAuthor(msg, userMap = new Map()) {
  if (msg.user && userMap.has(msg.user)) {
    return userMap.get(msg.user);
  }
  const inlineProfile = msg.user_profile;
  if (inlineProfile) {
    const inlineName =
      inlineProfile.display_name ||
      inlineProfile.real_name ||
      inlineProfile.name;
    if (inlineName) return inlineName;
  }
  if (msg.bot_profile?.name) return msg.bot_profile.name;
  if (msg.username) return msg.username;
  if (msg.user) return msg.user;
  return 'Unknown';
}

function extractBlockText(blocks, userMap) {
  if (!Array.isArray(blocks) || blocks.length === 0) return '';
  const parts = [];
  for (const block of blocks) {
    if (block.text?.text) {
      parts.push(cleanSlackMrkdwn(block.text.text, userMap).trim());
    }
    if (Array.isArray(block.fields)) {
      for (const field of block.fields) {
        if (field?.text) {
          parts.push(cleanSlackMrkdwn(field.text, userMap).trim());
        }
      }
    }
  }
  return parts.filter(Boolean).join('\n');
}

function formatMessageBody(msg, userMap) {
  const lines = [];
  const mainText = cleanSlackMrkdwn(msg.text || '', userMap).trim();
  if (mainText) {
    lines.push(mainText);
  } else {
    const blockText = extractBlockText(msg.blocks, userMap);
    if (blockText) {
      lines.push(blockText);
    }
  }

  if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
    for (const att of msg.attachments) {
      const parts = [];
      if (att.pretext) parts.push(cleanSlackMrkdwn(att.pretext, userMap).trim());
      if (att.title) {
        const title = cleanSlackMrkdwn(att.title, userMap).trim();
        parts.push(att.title_link ? `${title} (${att.title_link})` : title);
      }
      if (att.text) {
        parts.push(cleanSlackMrkdwn(att.text, userMap).trim());
      } else if (!parts.length && att.fallback) {
        parts.push(cleanSlackMrkdwn(att.fallback, userMap).trim());
      }
      const joined = parts.filter(Boolean).join('\n');
      if (joined && joined !== mainText) {
        lines.push(joined.split('\n').map((l) => `> ${l}`).join('\n'));
      }
    }
  }

  if (Array.isArray(msg.files) && msg.files.length > 0) {
    for (const file of msg.files) {
      const label = file.title || file.name || file.id || 'unnamed';
      const link = file.permalink || file.url_private || '';
      lines.push(link ? `[文件] ${label} (${link})` : `[文件] ${label}`);
    }
  }

  if (lines.length === 0) {
    return '(无文本内容)';
  }
  return lines.join('\n');
}

export function formatThreadAsText({
  messages,
  userMap = new Map(),
  channelName = '',
  rawUrl = '',
  timeZone,
}) {
  const headerLines = [];
  if (channelName) {
    headerLines.push(`频道: ${channelName}`);
  }
  if (rawUrl) {
    headerLines.push(`链接: ${rawUrl}`);
  }
  headerLines.push(`消息数: ${messages.length}`);

  const blocks = [headerLines.join('\n')];

  messages.forEach((msg, index) => {
    const author = resolveAuthor(msg, userMap);
    const time = formatTimestamp(msg.ts, timeZone);
    const tag = index === 0 ? '[主消息]' : `[回复 ${index}]`;
    const body = formatMessageBody(msg, userMap);
    blocks.push(`${tag} ${author} (${time})\n${body}`);
  });

  return blocks.join('\n\n---\n\n') + '\n';
}

export function formatThreadAsJson({
  messages,
  userMap = new Map(),
  channelName = '',
  rawUrl = '',
  timeZone,
}) {
  return JSON.stringify(
    {
      channel: channelName,
      url: rawUrl,
      count: messages.length,
      messages: messages.map((msg, index) => ({
        index,
        isParent: index === 0,
        ts: msg.ts,
        time: formatTimestamp(msg.ts, timeZone),
        userId: msg.user || null,
        author: resolveAuthor(msg, userMap),
        text: formatMessageBody(msg, userMap),
      })),
    },
    null,
    2
  ) + '\n';
}
