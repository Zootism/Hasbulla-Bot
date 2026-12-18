import { verifyKey, InteractionType, InteractionResponseType } from 'discord-interactions';
import { waitUntil } from '@vercel/functions';

export const config = {
  api: {
    bodyParser: false
  }
};

const memberCache = new Map();
const MEMBER_CACHE_TTL_MS = 90_000;
const MAX_MEMBER_CACHE_GUILDS = 50;
const BIG_POOL_THRESHOLD = 250_000_000;
const MAX_SIPHON_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SIPHON_TEXT_CHARS = 2_500_000;
const SNOWFLAKE_RE = /^\d{17,20}$/;

function fetchWithTimeout(url, options = {}, timeoutMs = 12_000) {
  const signal = options.signal || AbortSignal.timeout(timeoutMs);
  return fetch(url, { ...options, signal });
}

function clampStr(str, max) {
  const s = String(str ?? '');
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 3))}...`;
}

function chunkLines(lines, header = '', maxLen = 3900) {
  const chunks = [];
  let current = header;
  for (const rawLine of lines) {
    const line = clampStr(rawLine, maxLen - 100);
    const sep = current === header ? '' : '\n';
    if (current.length + sep.length + line.length > maxLen && current.length > 0) {
      chunks.push(current);
      current = line;
    } else {
      current += sep + line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function capEmbedsTotalChars(embeds, maxTotal = 5800) {
  const kept = [];
  let total = 0;
  for (const embed of embeds) {
    const size =
      String(embed.title || '').length +
      String(embed.description || '').length +
      String(embed.footer?.text || '').length +
      (embed.fields || []).reduce(
        (acc, f) => acc + String(f.name || '').length + String(f.value || '').length,
        0
      );
    if (kept.length > 0 && total + size > maxTotal) break;
    kept.push(embed);
    total += size;
  }
  return kept;
}

function normalizeAccount() {
  return 'cash';
}

function formatSigned(num) {
  const n = Number(num) || 0;
  return `${n >= 0 ? '+' : '-'}${Math.abs(n).toLocaleString()}`;
}

function sanitizeTableText(val) {
  return String(val || '')
    .replace(/[\u0000-\u001F\u007F`]/g, '')
    .trim();
}

function parseCsvSet(envValue) {
  return new Set(
    String(envValue || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

function getTaxPercent() {
  const raw = Number(process.env.PAYOUT_TAX_PERCENT || 0);
  if (!Number.isFinite(raw)) return 0;
  return Math.min(95, Math.max(0, raw));
}

function getGeminiModels() {
  const fromEnv = String(process.env.GEMINI_MODELS || '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  return fromEnv.length > 0
    ? fromEnv
    : ['gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'gemini-3.8-flash'];
}

function isAuthorizedPayer(interaction) {
  const allowedUsers = parseCsvSet(process.env.PAYOUT_ALLOWED_USER_IDS);
  const allowedRoles = parseCsvSet(process.env.PAYOUT_ALLOWED_ROLE_IDS);

  if (allowedUsers.size === 0 && allowedRoles.size === 0) {
    return true;
  }

  const userId = interaction.member?.user?.id || interaction.user?.id || '';
  const memberRoles = Array.isArray(interaction.member?.roles) ? interaction.member.roles : [];

  if (userId && allowedUsers.has(userId)) {
    return true;
  }

  return memberRoles.some((roleId) => allowedRoles.has(roleId));
}

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function dedupeLists(fullUsers = [], halfUsers = [], priority = 'full') {
  const fullUnique = [...new Set(fullUsers.filter((id) => SNOWFLAKE_RE.test(String(id))))];
  const halfUnique = [...new Set(halfUsers.filter((id) => SNOWFLAKE_RE.test(String(id))))];

  if (priority === 'half') {
    const half = halfUnique;
    const full = fullUnique.filter((id) => !half.includes(id));
    return { full, half };
  }

  const full = fullUnique;
  const half = halfUnique.filter((id) => !full.includes(id));
  return { full, half };
}

function parseIdsFromField(embed, fieldNamePrefix) {
  const field = embed?.fields?.find((f) => f.name?.startsWith(fieldNamePrefix));
  if (!field?.value || field.value === '*None selected*') return [];
  const firstLine = field.value.split('\n')[0] || '';
  return [...firstLine.matchAll(/<@(\d{17,20})>/g)].map((m) => m[1]);
}

function calculateSplit(silver, fullCount, halfCount, taxPercent = 0) {
  const safeSilver = Math.max(0, Math.floor(Number(silver) || 0));
  const taxAmount = Math.floor((safeSilver * taxPercent) / 100);
  const distributableSilver = Math.max(0, safeSilver - taxAmount);

  const totalShares = fullCount * 1.0 + halfCount * 0.5;
  const fullShare = totalShares > 0 ? Math.floor(distributableSilver / totalShares) : 0;
  const halfShare = totalShares > 0 ? Math.floor(fullShare * 0.5) : 0;
  const distributed = fullCount * fullShare + halfCount * halfShare;
  const remainder = totalShares > 0 ? Math.max(0, distributableSilver - distributed) : distributableSilver;

  return {
    silver: safeSilver,
    taxPercent,
    taxAmount,
    distributableSilver,
    totalShares,
    fullShare,
    halfShare,
    remainder
  };
}

function buildFinalPayoutPlan(full, half, split, payerId) {
  const payouts = [
    ...full.map((id) => ({ id, amount: split.fullShare, pct: '100%' })),
    ...half.map((id) => ({ id, amount: split.halfShare, pct: '50%' }))
  ];

  const remainderMode = (process.env.PAYOUT_REMAINDER_MODE || 'keep').toLowerCase();
  const guildBankUserId = process.env.PAYOUT_GUILD_BANK_USER_ID?.trim() || '';
  let remainderRecipientId = '';

  if (split.remainder > 0) {
    if (remainderMode === 'payer' && payerId && SNOWFLAKE_RE.test(payerId)) {
      remainderRecipientId = payerId;
    } else if (remainderMode === 'guild_bank' && SNOWFLAKE_RE.test(guildBankUserId)) {
      remainderRecipientId = guildBankUserId;
    }
  }

  if (remainderRecipientId) {
    const existing = payouts.find((p) => p.id === remainderRecipientId);
    if (existing) {
      existing.amount += split.remainder;
      existing.pct = `${existing.pct} + rem`;
    } else {
      payouts.push({
        id: remainderRecipientId,
        amount: split.remainder,
        pct: 'Remainder'
      });
    }
  }

  return {
    payouts,
    remainderRecipientId,
    remainderMode,
    finalRemainder: remainderRecipientId ? 0 : split.remainder
  };
}

function getRedisConfig() {
  const restUrl = process.env.UPSTASH_REDIS_REST_URL?.trim()?.replace(/\/+$/, '');
  const restToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  return restUrl && restToken ? { restUrl, restToken } : null;
}

function requireRedisOrThrow() {
  const redis = getRedisConfig();
  if (redis) return redis;
  if (String(process.env.ALLOW_NO_REDIS || '').toLowerCase() === 'true') {
    return null;
  }
  throw new Error(
    'Upstash Redis is not configured (set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in Vercel).'
  );
}

async function redisPipeline(commands) {
  const redis = getRedisConfig();
  if (!redis) return null;

  const res = await fetchWithTimeout(
    `${redis.restUrl}/pipeline`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redis.restToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(commands)
    },
    8_000
  );

  if (!res.ok) {
    throw new Error(`Redis pipeline error (${res.status}): ${await res.text()}`);
  }

  return res.json();
}

async function acquireLock(key, ttlSeconds = 86400) {
  const redis = getRedisConfig();
  if (!redis || !key) return true;

  const data = await redisPipeline([['SET', key, '1', 'EX', ttlSeconds, 'NX']]);
  return data?.[0]?.result === 'OK';
}

async function releaseLock(key) {
  const redis = getRedisConfig();
  if (!redis || !key) return;

  try {
    await redisPipeline([['DEL', key]]);
  } catch (err) {
    console.error('Failed to release Redis lock:', err);
  }
}

async function savePayoutRecord(guildId, record) {
  const redis = getRedisConfig();
  if (!redis || !guildId) return;

  const serialized = JSON.stringify(record);
  const commands = [
    ['LPUSH', `payout:history:${guildId}`, serialized],
    ['LTRIM', `payout:history:${guildId}`, '0', '24']
  ];
  if (Array.isArray(record.entries) && record.entries.length > 0) {
    commands.unshift(['SET', `payout:last:${guildId}`, serialized, 'EX', 604800]);
  }
  await redisPipeline(commands);
}

async function getLastPayoutRecord(guildId) {
  const redis = getRedisConfig();
  if (!redis || !guildId) return null;

  const data = await redisPipeline([['GET', `payout:last:${guildId}`]]);
  const raw = data?.[0]?.result;
  if (!raw) return null;

  if (typeof raw === 'object') return raw;

  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function updateLastPayoutUndoState(guildId, record, { reversedKeys, reversed, reversedBy }) {
  const redis = getRedisConfig();
  if (!redis || !guildId || !record) return;

  const updated = {
    ...record,
    reversedKeys: [...new Set(reversedKeys || [])],
    reversed: Boolean(reversed),
    reversedAt: new Date().toISOString(),
    reversedBy
  };
  await redisPipeline([['SET', `payout:last:${guildId}`, JSON.stringify(updated), 'EX', 604800]]);
}

async function saveSiphonLogRecord(guildId, record) {
  const redis = getRedisConfig();
  if (!redis || !guildId) return;

  const serialized = JSON.stringify(record);
  await redisPipeline([
    ['SET', `siphon:last:${guildId}`, serialized, 'EX', 2592000],
    ['LPUSH', `siphon:history:${guildId}`, serialized],
    ['LTRIM', `siphon:history:${guildId}`, '0', '24']
  ]);
}

async function postChannelReceipt(channelId, discordToken, body) {
  const safeBody = {
    ...body,
    content: body.content ? clampStr(body.content, 2000) : undefined,
    embeds: Array.isArray(body.embeds) ? capEmbedsTotalChars(body.embeds) : undefined
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetchWithTimeout(
      `https://discord.com/api/v10/channels/${channelId}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bot ${discordToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(safeBody)
      },
      10_000
    );
    if (res.ok) return { ok: true, status: res.status };
    if (res.status === 429 && attempt === 0) {
      const retryHeader = Number(res.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryHeader) && retryHeader > 0 ? Math.min(retryHeader * 1000, 4000) : 1200;
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    const errText = await res.text().catch(() => '');
    return { ok: false, status: res.status, errText };
  }
  return { ok: false, status: 429, errText: 'Rate limited' };
}

async function postReceiptWithFallback(preferredChannelId, fallbackChannelId, discordToken, body) {
  const target = preferredChannelId || fallbackChannelId;
  const first = await postChannelReceipt(target, discordToken, body);
  if (first.ok) return target;

  if (fallbackChannelId && target !== fallbackChannelId) {
    const second = await postChannelReceipt(fallbackChannelId, discordToken, body);
    if (second.ok) return fallbackChannelId;
  }

  const permHint =
    first.status === 403
      ? ' (check bot View Channel / Send Messages / Embed Links permissions)'
      : '';
  throw new Error(`Failed to post receipt to log and fallback channels [HTTP ${first.status}]${permHint}`);
}

async function editOriginalResponse(appId, token, payload) {
  const res = await fetchWithTimeout(
    `https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    },
    10_000
  );

  if (!res.ok) {
    console.error('Failed to edit original response:', res.status, await res.text());
  }
}

function unquoteCell(val) {
  return String(val || '').trim().replace(/^"+|"+$/g, '').trim();
}

function splitLogRow(line) {
  if (line.includes('\t')) {
    return line.split('\t');
  }
  const cols = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cols.push(current);
  return cols;
}

function parseLogTimestamp(dateStr) {
  const cleaned = String(dateStr || '').trim();
  const match = cleaned.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  if (!match) return null;
  const [, y, m, d, hh, mm, ss] = match;
  const ms = Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss));
  return Number.isFinite(ms) ? ms : null;
}

function parseSiphonedLogsText(rawText) {
  const lines = String(rawText || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const byPlayer = new Map();
  let totalDeposit = 0;
  let totalWithdrawal = 0;
  let rowCount = 0;
  let skippedRows = 0;
  let minMs = Infinity;
  let maxMs = -Infinity;
  let minDateStr = '';
  let maxDateStr = '';

  for (const line of lines) {
    const cols = splitLogRow(line);
    if (cols.length < 4) {
      skippedRows += 1;
      continue;
    }

    const dateCol = unquoteCell(cols[0]);
    const playerCol = sanitizeTableText(unquoteCell(cols[1]));
    const reasonCol = unquoteCell(cols[2]);
    const amountCol = unquoteCell(cols[3]);

    if (
      dateCol.toLowerCase() === 'date' &&
      playerCol.toLowerCase() === 'player' &&
      reasonCol.toLowerCase() === 'reason'
    ) {
      continue;
    }

    const amount = Number(amountCol.replace(/,/g, ''));
    if (!playerCol || !Number.isFinite(amount)) {
      skippedRows += 1;
      continue;
    }

    const ts = parseLogTimestamp(dateCol);
    if (ts !== null) {
      if (ts < minMs) {
        minMs = ts;
        minDateStr = dateCol;
      }
      if (ts > maxMs) {
        maxMs = ts;
        maxDateStr = dateCol;
      }
    }

    rowCount += 1;
    const key = playerCol.toLowerCase();
    const stats = byPlayer.get(key) || {
      player: playerCol,
      deposit: 0,
      withdrawal: 0,
      net: 0,
      count: 0
    };

    const reasonLower = reasonCol.toLowerCase();
    const absAmt = Math.abs(amount);
    if (reasonLower.includes('withdraw') || amount < 0) {
      stats.withdrawal += absAmt;
      totalWithdrawal += absAmt;
      stats.net -= absAmt;
    } else {
      stats.deposit += absAmt;
      totalDeposit += absAmt;
      stats.net += absAmt;
    }

    stats.count += 1;
    byPlayer.set(key, stats);
  }

  const spanDays =
    Number.isFinite(minMs) && Number.isFinite(maxMs) && maxMs >= minMs
      ? (maxMs - minMs) / (1000 * 60 * 60 * 24)
      : 0;

  const players = [...byPlayer.values()].sort((a, b) =>
    a.player.localeCompare(b.player, undefined, { sensitivity: 'base' })
  );

  return {
    rowCount,
    skippedRows,
    totalDeposit,
    totalWithdrawal,
    totalNet: totalDeposit - totalWithdrawal,
    minDateStr,
    maxDateStr,
    spanDays,
    isShortSpan: rowCount > 0 && spanDays < 7,
    players
  };
}

function buildSiphonResultEmbeds(filename, officerId, parsed) {
  const safeFilename = sanitizeTableText(filename);
  const rangeText =
    parsed.minDateStr && parsed.maxDateStr
      ? `\`${sanitizeTableText(parsed.minDateStr)}\` → \`${sanitizeTableText(parsed.maxDateStr)}\` (${parsed.spanDays.toFixed(1)}d)`
      : 'Unknown';

  const nameWidth = Math.min(18, Math.max(6, ...parsed.players.map((p) => p.player.length)));
  const pad = (str, len) => String(str).slice(0, len).padEnd(len, ' ');

  const tableRows = parsed.players.map((p) => {
    const name = pad(p.player, nameWidth);
    const dep = `+${p.deposit.toLocaleString()}`;
    const wit = `-${p.withdrawal.toLocaleString()}`;
    const net = formatSigned(p.net);
    return `${name}  IN ${dep.padStart(8)}  OUT ${wit.padStart(8)}  NET ${net.padStart(8)}`;
  });

  const headerLine = `${pad('Player', nameWidth)}  ${'Deposited'.padStart(11)}  ${'Withdrawn'.padStart(12)}  ${'Net'.padStart(12)}`;
  const divider = '-'.repeat(headerLine.length);

  const blocks = [];
  let currentRows = [];
  let currentLen = 0;

  for (const row of tableRows) {
    if (currentLen + row.length + 1 > 3400 && currentRows.length > 0) {
      blocks.push(currentRows);
      currentRows = [row];
      currentLen = row.length;
    } else {
      currentRows.push(row);
      currentLen += row.length + 1;
    }
  }
  if (currentRows.length > 0) blocks.push(currentRows);

  const embeds = blocks.slice(0, 10).map((rows, idx) => {
    const embed = {
      title:
        idx === 0
          ? '⚡ Siphoned Energy Report'
          : `⚡ Siphoned Energy Report (${idx + 1}/${blocks.length})`,
      color: parsed.isShortSpan ? 0xe67e22 : 0x1abc9c,
      description: `\`\`\`text\n${headerLine}\n${divider}\n${rows.join('\n')}\n\`\`\``,
      footer: {
        text: clampStr(`File: ${safeFilename} • Rows: ${parsed.rowCount} (skipped ${parsed.skippedRows})`, 2000)
      }
    };

    if (idx === 0) {
      embed.fields = [
        { name: 'Window', value: clampStr(rangeText, 1024), inline: false },
        { name: 'Total Deposited', value: `**+${parsed.totalDeposit.toLocaleString()}**`, inline: true },
        { name: 'Total Withdrawn', value: `**-${parsed.totalWithdrawal.toLocaleString()}**`, inline: true },
        { name: 'Net Change', value: `**${formatSigned(parsed.totalNet)}**`, inline: true },
        { name: 'Logged By', value: `<@${officerId}>`, inline: true },
        {
          name: 'Log Health',
          value: parsed.isShortSpan ? '⚠️ Under 7 days (possible truncation)' : '✅ Full window',
          inline: true
        }
      ];
    }

    if (idx === blocks.length - 1) {
      embed.timestamp = new Date().toISOString();
    }

    return embed;
  });

  return capEmbedsTotalChars(embeds);
}

async function handleSiphonedLogsCommand({
  appId,
  interactionToken,
  guildId,
  channelId,
  officerId,
  attachment
}) {
  try {
    const discordToken = process.env.DISCORD_TOKEN?.trim() || '';
    if (!discordToken) throw new Error('Missing DISCORD_TOKEN');

    const filename = sanitizeTableText(attachment.filename || 'siphon.txt').slice(0, 100) || 'siphon.txt';
    if (typeof attachment.size === 'number' && attachment.size > MAX_SIPHON_FILE_BYTES) {
      throw new Error('Log file exceeds 2 MB limit');
    }

    const fileRes = await fetchWithTimeout(attachment.url, {}, 15_000);
    if (!fileRes.ok) {
      throw new Error(`Failed to download log file (${fileRes.status})`);
    }

    const rawText = await fileRes.text();
    if (rawText.length > MAX_SIPHON_TEXT_CHARS) {
      throw new Error('Log file exceeds 2 MB text limit');
    }

    const parsed = parseSiphonedLogsText(rawText);

    if (parsed.rowCount === 0) {
      await editOriginalResponse(appId, interactionToken, {
        content: '❌ No valid siphoned energy rows found in that file.',
        embeds: [],
        components: []
      });
      return;
    }

    const preferredLogChannel = process.env.PAYOUT_LOG_CHANNEL_ID?.trim() || channelId;
    const embeds = buildSiphonResultEmbeds(filename, officerId, parsed);
    const postedToChannel = await postReceiptWithFallback(
      preferredLogChannel,
      channelId,
      discordToken,
      {
        content: parsed.isShortSpan
          ? '⚠️ **Siphoned log recorded (under 7 days — possible in-game truncation).**'
          : '⚡ **Siphoned log recorded.**',
        embeds
      }
    );

    try {
      await saveSiphonLogRecord(guildId, {
        at: new Date().toISOString(),
        officerId,
        filename,
        minDateStr: parsed.minDateStr,
        maxDateStr: parsed.maxDateStr,
        spanDays: Number(parsed.spanDays.toFixed(2)),
        isShortSpan: parsed.isShortSpan,
        rowCount: parsed.rowCount,
        totalDeposit: parsed.totalDeposit,
        totalWithdrawal: parsed.totalWithdrawal,
        totalNet: parsed.totalNet,
        players: parsed.players
      });
    } catch (redisErr) {
      console.error('Failed to save siphon log to Redis:', redisErr);
    }

    const warningNote = parsed.isShortSpan ? ' ⚠️ Warning: log spans under 7 days.' : '';
    await editOriginalResponse(appId, interactionToken, {
      content: clampStr(`⚡ Logged **${parsed.rowCount}** entries from \`${filename}\` in <#${postedToChannel}>.${warningNote}`, 2000),
      embeds: [],
      components: []
    });
  } catch (err) {
    console.error('Siphoned log error:', err);
    await editOriginalResponse(appId, interactionToken, {
      content: clampStr(`❌ Failed to process siphoned log: ${err.message}`, 2000),
      embeds: [],
      components: []
    });
  }
}

function buildPayload(silver, _account, rawFull, rawHalf, options = {}) {
  const { disabled = false, statusNote = '', priority = 'full', payerId = 'Unknown' } = options;
  const taxPercent = getTaxPercent();
  const { full, half } = dedupeLists(rawFull, rawHalf, priority);
  const split = calculateSplit(silver, full.length, half.length, taxPercent);
  const { payouts, remainderMode } = buildFinalPayoutPlan(full, half, split, payerId);
  const baseId = `${split.silver}|cash`;

  const guildBankId = process.env.PAYOUT_GUILD_BANK_USER_ID?.trim() || '';
  const remainderNote =
    split.remainder > 0
      ? remainderMode === 'payer'
        ? ' (→ payer)'
        : remainderMode === 'guild_bank' && guildBankId
          ? ` (→ <@${guildBankId}>)`
          : ' (undistributed)'
      : '';

  const notes = [];
  if (split.silver >= BIG_POOL_THRESHOLD) {
    notes.push(`⚠️ Large pool check: **${split.silver.toLocaleString()}** silver. Double-check before sending.`);
  }
  if (statusNote) notes.push(statusNote);
  const safeNote = clampStr(notes.join('\n'), 1900);

  const fields = [
    { name: 'Total Loot', value: `**${split.silver.toLocaleString()}** silver`, inline: true },
    { name: 'Destination', value: '**CASH**', inline: true },
    { name: 'Total Shares', value: `**${split.totalShares}**`, inline: true }
  ];

  if (split.taxPercent > 0) {
    fields.push({
      name: `Guild Tax (${split.taxPercent}%)`,
      value: `**${split.taxAmount.toLocaleString()}** silver`,
      inline: true
    });
  }

  fields.push(
    { name: 'Remainder', value: `**${split.remainder.toLocaleString()}** silver${remainderNote}`, inline: true },
    {
      name: `100% Split (${full.length})`,
      value:
        full.length > 0
          ? clampStr(`${full.map((id) => `<@${id}>`).join(', ')}\n→ **${split.fullShare.toLocaleString()}** silver each`, 1024)
          : '*None selected*',
      inline: false
    },
    {
      name: `50% Split (${half.length})`,
      value:
        half.length > 0
          ? clampStr(`${half.map((id) => `<@${id}>`).join(', ')}\n→ **${split.halfShare.toLocaleString()}** silver each`, 1024)
          : '*None selected*',
      inline: false
    }
  );

  if (payouts.length > 0) {
    const previewLines = payouts
      .slice(0, 20)
      .map((p) => `<@${p.id}>: **${p.amount.toLocaleString()}** (${p.pct})`);
    if (payouts.length > 20) previewLines.push(`...and ${payouts.length - 20} more`);
    fields.push({
      name: 'Final Totals Preview',
      value: clampStr(previewLines.join(' • '), 1024),
      inline: false
    });
  }

  return {
    flags: 64,
    content: safeNote || undefined,
    embeds: [
      {
        title: '💰 Guild Payout Calculator',
        color: 0xf1c40f,
        fields,
        footer: {
          text: `Cash-Only • Tax: ${split.taxPercent}% • Remainder: ${remainderMode}`
        }
      }
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 5,
            custom_id: `full|${baseId}`,
            placeholder: 'Add or move members to 100% split...',
            min_values: 1,
            max_values: 25,
            disabled
          }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 5,
            custom_id: `half|${baseId}`,
            placeholder: 'Add or move members to 50% split (optional)...',
            min_values: 1,
            max_values: 25,
            disabled
          }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: disabled ? 'Processing...' : 'Send Payouts',
            custom_id: `confirm|${baseId}`,
            disabled: disabled || split.totalShares === 0 || split.silver <= 0
          },
          {
            type: 2,
            style: 2,
            label: 'Remove Last',
            custom_id: `undo|${baseId}`,
            disabled: disabled || split.totalShares === 0
          },
          {
            type: 2,
            style: 2,
            label: 'Clear',
            custom_id: `clear|${baseId}`,
            disabled: disabled || split.totalShares === 0
          },
          {
            type: 2,
            style: 4,
            label: 'Cancel',
            custom_id: 'cancel',
            disabled
          }
        ]
      }
    ]
  };
}

function parseJsonStringArray(rawText) {
  const cleaned = String(rawText || '').replace(/```json|```/gi, '').trim();
  const match = cleaned.match(/\[[\s\S]*\]/);
  const jsonSlice = match ? match[0] : cleaned;

  try {
    const parsed = JSON.parse(jsonSlice);
    if (Array.isArray(parsed)) {
      return parsed.map((n) => String(n).trim()).filter(Boolean);
    }
  } catch {
    // Fallback for truncated or malformed JSON arrays
  }

  const quotedMatches = [...cleaned.matchAll(/"([^"\r\n]+)"/g)];
  if (quotedMatches.length > 0) {
    return quotedMatches.map((m) => m[1].trim()).filter(Boolean);
  }

  return cleaned
    .split(/[\n,]/)
    .map((s) => s.replace(/^[\s\[\]"'`-]+|[\s\]"'`,-]+$/g, '').trim())
    .filter(Boolean);
}

async function extractUsernamesFromSingleImage(attachment, apiKey) {
  const imgRes = await fetchWithTimeout(attachment.url, {}, 15_000);
  if (!imgRes.ok) {
    throw new Error(`Failed to download image (${imgRes.status})`);
  }

  const arrayBuffer = await imgRes.arrayBuffer();
  const base64Data = Buffer.from(arrayBuffer).toString('base64');
  const mimeType = attachment.content_type || 'image/png';
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const requestBody = JSON.stringify({
    contents: [
      {
        parts: [
          {
            text: 'Extract all player usernames or character names visible in this screenshot. Return ONLY a JSON array of strings, e.g. ["PlayerOne", "PlayerTwo"]. No markdown or extra text.'
          },
          {
            inline_data: {
              mime_type: mimeType,
              data: base64Data
            }
          }
        ]
      }
    ],
    generationConfig: {
      maxOutputTokens: 2048,
      thinkingConfig: {
        thinkingLevel: 'low'
      }
    }
  });

  const models = getGeminiModels();
  let lastError = 'Unknown vision API error';

  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const geminiRes = await fetchWithTimeout(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: requestBody
        },
        18_000
      );

      if (geminiRes.ok) {
        const json = await geminiRes.json();
        const parts = json?.candidates?.[0]?.content?.parts || [];
        const rawText = parts.map((p) => p?.text || '').join('\n').trim() || '[]';
        return parseJsonStringArray(rawText);
      }

      const errText = await geminiRes.text();
      lastError = `Vision API error (${geminiRes.status} on ${model}): ${errText}`;

      if (geminiRes.status === 503 || geminiRes.status === 429) {
        if (attempt < 1) {
          const backoff = 800 + Math.floor(Math.random() * 400);
          await sleep(backoff);
          continue;
        }
        break;
      }

      if (geminiRes.status === 404) {
        break;
      }

      throw new Error(lastError);
    }
  }

  throw new Error(lastError);
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current], current);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, runWorker);
  await Promise.all(workers);
  return results;
}

async function extractUsernamesFromImages(labeledAttachments) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing GEMINI_API_KEY environment variable');

  const settled = await mapWithConcurrency(labeledAttachments, 2, async ({ slot, attachment }) => {
    try {
      const names = await extractUsernamesFromSingleImage(attachment, apiKey);
      return { slot, names, error: '' };
    } catch (err) {
      return { slot, names: [], error: String(err.message || err).slice(0, 120) };
    }
  });

  const seen = new Set();
  const deduped = [];
  const errors = [];
  let succeededImages = 0;

  for (const item of settled) {
    if (item.error) {
      errors.push(`${item.slot}: ${item.error}`);
      continue;
    }
    succeededImages += 1;
    for (const name of item.names) {
      const key = name.toLowerCase().trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      deduped.push(name.trim());
    }
  }

  if (succeededImages === 0 && errors.length > 0) {
    throw new Error(errors.join(' | '));
  }

  return { names: deduped, errors, succeededImages };
}

function normalizeForFuzzyMatch(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function pruneMemberCache(now = Date.now()) {
  for (const [key, entry] of memberCache.entries()) {
    if (!entry || now - entry.fetchedAt >= MEMBER_CACHE_TTL_MS) {
      memberCache.delete(key);
    }
  }
  while (memberCache.size >= MAX_MEMBER_CACHE_GUILDS) {
    const oldestKey = memberCache.keys().next().value;
    if (oldestKey === undefined) break;
    memberCache.delete(oldestKey);
  }
}

async function fetchGuildMembers(guildId, discordToken) {
  const now = Date.now();
  pruneMemberCache(now);

  const cached = memberCache.get(guildId);
  if (cached && now - cached.fetchedAt < MEMBER_CACHE_TTL_MS) {
    return cached.members;
  }

  const members = [];
  let after = '0';

  while (true) {
    const url = `https://discord.com/api/v10/guilds/${guildId}/members?limit=1000&after=${after}`;
    const res = await fetchWithTimeout(
      url,
      {
        headers: { Authorization: `Bot ${discordToken}` }
      },
      12_000
    );

    if (!res.ok) {
      const errText = await res.text();
      if (res.status === 403 || errText.includes('50001')) {
        throw new Error('Missing Server Members Intent or guild access (enable Server Members Intent in Discord Developer Portal).');
      }
      throw new Error(`Failed to fetch guild members (${res.status}): ${errText}`);
    }

    const page = await res.json();
    if (!Array.isArray(page) || page.length === 0) break;

    members.push(...page);
    if (page.length < 1000) break;
    after = page[page.length - 1]?.user?.id || '0';
  }

  memberCache.set(guildId, { members, fetchedAt: Date.now() });
  return members;
}

async function matchNamesToGuildMembers(scannedNames, guildId, discordToken) {
  const members = await fetchGuildMembers(guildId, discordToken);
  const matchedIds = [];
  const unmatchedNames = [];

  const memberProfiles = members
    .filter((m) => m?.user?.id)
    .map((m) => {
      const u = m.user || {};
      const rawCandidates = [m.nick, u.global_name, u.username]
        .filter(Boolean)
        .map((s) => String(s).toLowerCase().trim());
      const normCandidates = rawCandidates.map(normalizeForFuzzyMatch).filter(Boolean);
      return {
        id: m.user.id,
        rawCandidates,
        normCandidates
      };
    });

  for (const rawName of scannedNames) {
    const targetLower = rawName.toLowerCase().replace(/^@/, '').trim();
    const targetNorm = normalizeForFuzzyMatch(targetLower);
    if (!targetLower && !targetNorm) continue;

    const exactMatch = memberProfiles.find((p) => p.rawCandidates.includes(targetLower));
    if (exactMatch) {
      matchedIds.push(exactMatch.id);
      continue;
    }

    if (targetNorm.length >= 2) {
      const normMatches = memberProfiles.filter((p) => p.normCandidates.includes(targetNorm));
      if (normMatches.length === 1) {
        matchedIds.push(normMatches[0].id);
        continue;
      }

      if (targetNorm.length >= 5) {
        const partialMatches = memberProfiles.filter((p) =>
          p.normCandidates.some(
            (c) => c.length >= 5 && (c.includes(targetNorm) || targetNorm.includes(c))
          )
        );
        if (partialMatches.length === 1) {
          matchedIds.push(partialMatches[0].id);
          continue;
        }
      }
    }

    unmatchedNames.push(rawName);
  }

  return {
    matchedIds: [...new Set(matchedIds)],
    unmatchedNames
  };
}

async function handleImagePayoutCommand({
  appId,
  interactionToken,
  guildId,
  payerId,
  silver,
  account,
  labeledAttachments
}) {
  try {
    const discordToken = process.env.DISCORD_TOKEN?.trim() || '';
    if (!discordToken) throw new Error('Missing DISCORD_TOKEN');

    const { names: scannedNames, errors, succeededImages } = await extractUsernamesFromImages(
      labeledAttachments
    );
    const { matchedIds, unmatchedNames } = await matchNamesToGuildMembers(
      scannedNames,
      guildId,
      discordToken
    );

    const imgLabel =
      labeledAttachments.length > 1
        ? ` across **${succeededImages}/${labeledAttachments.length}** images`
        : '';
    const parts = [
      `Scanned **${scannedNames.length}** unique names${imgLabel}, matched **${matchedIds.length}** to 100% split.`
    ];
    if (unmatchedNames.length > 0) {
      parts.push(`Couldn't match: *${unmatchedNames.join(', ')}*`);
    }
    if (errors.length > 0) {
      parts.push(`Partial scan warnings: *${errors.join(' | ')}*`);
    }

    await editOriginalResponse(
      appId,
      interactionToken,
      buildPayload(silver, account, matchedIds, [], {
        statusNote: parts.join(' '),
        payerId
      })
    );
  } catch (err) {
    console.error('Image scan error:', err);
    const shortErr = String(err.message || err).slice(0, 200);
    await editOriginalResponse(
      appId,
      interactionToken,
      buildPayload(silver, account, [], [], {
        statusNote: `Image scan failed (${shortErr}). You can still select members manually below.`,
        payerId
      })
    );
  }
}

function buildResultEmbeds(silver, payerId, taxAmount, remainder, results, failedIds = []) {
  const taxLine = taxAmount > 0 ? `\n**Guild Tax Deducted:** ${taxAmount.toLocaleString()} silver` : '';
  const remainderLine = remainder > 0 ? `\n**Remainder Leftover:** ${remainder.toLocaleString()} silver` : '';
  const retryLine =
    failedIds.length > 0
      ? `\n**Failed IDs to Retry:** ${failedIds.map((id) => `<@${id}>`).join(', ')}`
      : '';

  const header = `**Total Pool:** ${silver.toLocaleString()} silver${taxLine}${remainderLine}${retryLine}\n**Paid By:** <@${payerId}>\n\n`;
  const chunks = chunkLines(results, header, 3900);

  const embeds = chunks.slice(0, 10).map((desc, idx) => ({
    title: idx === 0 ? '✅ Guild Loot Distributed' : `✅ Guild Loot Distributed (Part ${idx + 1})`,
    color: failedIds.length > 0 ? 0xe67e22 : 0x2ecc71,
    description: desc,
    ...(idx === chunks.length - 1 ? { timestamp: new Date().toISOString() } : {})
  }));

  return capEmbedsTotalChars(embeds);
}

function normalizeRetryAfterMs(rawRetryAfter) {
  const num = Number(rawRetryAfter);
  if (!Number.isFinite(num) || num <= 0) return 2000;
  const ms = num < 120 ? num * 1000 : num;
  return Math.min(Math.max(ms + 150, 500), 8000);
}

async function patchUnbelievaBoatCash({ guildId, userId, amount, reason, ubToken, sleep }) {
  async function attemptPatch(attempt = 0) {
    const ubRes = await fetchWithTimeout(
      `https://unbelievaboat.com/api/v1/guilds/${guildId}/users/${userId}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: ubToken,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          cash: amount,
          reason
        })
      },
      12_000
    );

    const text = await ubRes.text();

    if (ubRes.status === 429 && attempt < 3) {
      let waitMs = 2000;
      let parsedRetry = false;
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed.retry_after === 'number') {
          waitMs = normalizeRetryAfterMs(parsed.retry_after);
          parsedRetry = true;
        }
      } catch {
        // Non-JSON 429 body
      }
      if (!parsedRetry) {
        const headerRetry = ubRes.headers.get('retry-after');
        if (headerRetry !== null) {
          waitMs = normalizeRetryAfterMs(headerRetry);
        }
      }
      await sleep(waitMs);
      return attemptPatch(attempt + 1);
    }

    if (!ubRes.ok) {
      throw new Error(`HTTP ${ubRes.status}: ${text}`);
    }
  }

  return attemptPatch(0);
}

async function runPayouts({
  appId,
  interactionToken,
  interactionId,
  guildId,
  channelId,
  payerId,
  messageId,
  silver,
  account,
  rawFull,
  rawHalf
}) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const cleanAccount = normalizeAccount(account);
  const taxPercent = getTaxPercent();
  const doneLockKey = messageId ? `payout:done:${messageId}` : '';
  const inflightLockKey = messageId ? `payout:inflight:${messageId}` : '';
  let acquiredDoneLock = false;

  try {
    const ubToken = process.env.UNBELIEVABOAT_TOKEN?.trim() || '';
    const discordToken = process.env.DISCORD_TOKEN?.trim() || '';
    if (!ubToken) throw new Error('Missing UNBELIEVABOAT_TOKEN');
    if (!discordToken) throw new Error('Missing DISCORD_TOKEN');

    requireRedisOrThrow();

    if (doneLockKey) {
      const firstTime = await acquireLock(doneLockKey, 86400);
      if (!firstTime) {
        await editOriginalResponse(appId, interactionToken, {
          content: 'Payout already processed for this message.',
          embeds: [],
          components: []
        });
        return;
      }
      acquiredDoneLock = true;
    }

    if (inflightLockKey) {
      const acquired = await acquireLock(inflightLockKey, 180);
      if (!acquired) {
        await editOriginalResponse(appId, interactionToken, {
          content: 'Payout is already in progress for this message.',
          embeds: [],
          components: []
        });
        return;
      }
    }

    const { full, half } = dedupeLists(rawFull, rawHalf, 'full');
    const split = calculateSplit(silver, full.length, half.length, taxPercent);

    if (split.silver <= 0 || split.totalShares <= 0) {
      await editOriginalResponse(appId, interactionToken, {
        content: 'Invalid silver amount or no members selected.',
        embeds: [],
        components: []
      });
      return;
    }

    const { payouts, finalRemainder } = buildFinalPayoutPlan(full, half, split, payerId);
    const preferredLogChannel = process.env.PAYOUT_LOG_CHANNEL_ID?.trim() || channelId;
    const results = [];
    const failedIds = [];
    const succeededEntries = [];

    for (let i = 0; i < payouts.length; i++) {
      if (i > 0) await sleep(120);
      const p = payouts[i];
      try {
        await patchUnbelievaBoatCash({
          guildId,
          userId: p.id,
          amount: p.amount,
          reason: `Guild Content Payout (${interactionId})`,
          ubToken,
          sleep
        });
        succeededEntries.push({ id: p.id, amount: p.amount, pct: p.pct });
        results.push(`OK <@${p.id}> (${p.pct}): **+${p.amount.toLocaleString()}** (cash)`);
      } catch (err) {
        failedIds.push(p.id);
        results.push(`FAIL <@${p.id}>: ${err.message}`);
      }
    }

    const postedToChannel = await postReceiptWithFallback(
      preferredLogChannel,
      channelId,
      discordToken,
      {
        content:
          failedIds.length > 0 ? '**Payout finished with some failures.**' : '**Payout complete!**',
        embeds: buildResultEmbeds(
          split.silver,
          payerId,
          split.taxAmount,
          finalRemainder,
          results,
          failedIds
        )
      }
    );

    try {
      await savePayoutRecord(guildId, {
        id: interactionId,
        at: new Date().toISOString(),
        payerId,
        logChannelId: postedToChannel,
        silver: split.silver,
        taxAmount: split.taxAmount,
        account: cleanAccount,
        entries: succeededEntries,
        failedIds,
        reversedKeys: [],
        reversed: false
      });
    } catch (redisErr) {
      console.error('Failed to save payout record to Redis:', redisErr);
    }

    const doneNote =
      failedIds.length > 0
        ? `Payout finished with ${failedIds.length} failure(s). Check <#${postedToChannel}> for retry IDs.`
        : postedToChannel !== channelId
          ? `Payout complete! Logged in <#${postedToChannel}>.`
          : 'Payout complete!';

    await editOriginalResponse(appId, interactionToken, {
      content: doneNote,
      embeds: [],
      components: []
    });
  } catch (err) {
    console.error('Payout error:', err);
    if (acquiredDoneLock && doneLockKey) await releaseLock(doneLockKey);
    await editOriginalResponse(appId, interactionToken, {
      content: clampStr(`Payout error: ${err.message}`, 2000),
      embeds: [],
      components: []
    });
  } finally {
    if (inflightLockKey) await releaseLock(inflightLockKey);
  }
}

async function runUndoLastPayout({
  appId,
  interactionToken,
  guildId,
  channelId,
  officerId
}) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let undoLockKey = '';

  try {
    const ubToken = process.env.UNBELIEVABOAT_TOKEN?.trim() || '';
    const discordToken = process.env.DISCORD_TOKEN?.trim() || '';
    if (!ubToken) throw new Error('Missing UNBELIEVABOAT_TOKEN');
    if (!discordToken) throw new Error('Missing DISCORD_TOKEN');

    requireRedisOrThrow();

    const last = await getLastPayoutRecord(guildId);
    if (!last || !Array.isArray(last.entries) || last.entries.length === 0) {
      await editOriginalResponse(appId, interactionToken, {
        content: 'No recent payout found to undo.',
        embeds: [],
        components: []
      });
      return;
    }

    const hasReversedKeys = Array.isArray(last.reversedKeys) && last.reversedKeys.length > 0;
    const legacyReversedIds = new Set(
      !hasReversedKeys && Array.isArray(last.reversedIds) ? last.reversedIds : []
    );
    const alreadyReversedKeys = new Set(
      Array.isArray(last.reversedKeys) ? last.reversedKeys : []
    );

    const keyedEntries = last.entries.map((entry, idx) => ({
      key: `${entry.id}:${idx}`,
      entry
    }));
    const pendingEntries = keyedEntries.filter(
      ({ key, entry }) => !alreadyReversedKeys.has(key) && !legacyReversedIds.has(entry.id)
    );

    if (last.reversed || pendingEntries.length === 0) {
      await editOriginalResponse(appId, interactionToken, {
        content: `Payout \`${last.id}\` was already reversed.`,
        embeds: [],
        components: []
      });
      return;
    }

    undoLockKey = `undo:inflight:${last.id}`;
    const gotUndoLock = await acquireLock(undoLockKey, 180);
    if (!gotUndoLock) {
      await editOriginalResponse(appId, interactionToken, {
        content: `Undo is already in progress for payout \`${last.id}\`.`,
        embeds: [],
        components: []
      });
      return;
    }

    const preferredLogChannel = last.logChannelId || process.env.PAYOUT_LOG_CHANNEL_ID?.trim() || channelId;
    const lines = [];
    const failedUndo = [];
    const newlyReversedKeys = [...alreadyReversedKeys];
    let statePersistError = null;

    for (let i = 0; i < pendingEntries.length; i++) {
      if (i > 0) await sleep(120);
      const { key, entry } = pendingEntries[i];
      try {
        await patchUnbelievaBoatCash({
          guildId,
          userId: entry.id,
          amount: -Math.abs(Number(entry.amount) || 0),
          reason: `Undo Payout (${last.id}) by ${officerId}`,
          ubToken,
          sleep
        });
        newlyReversedKeys.push(key);
        lines.push(`UNDO <@${entry.id}>: **-${Number(entry.amount).toLocaleString()}** (cash)`);
      } catch (err) {
        failedUndo.push(entry.id);
        lines.push(`FAIL <@${entry.id}>: ${err.message}`);
      }
    }

    const allDone = failedUndo.length === 0;
    try {
      await updateLastPayoutUndoState(guildId, last, {
        reversedKeys: newlyReversedKeys,
        reversed: allDone,
        reversedBy: officerId
      });
    } catch (redisErr) {
      statePersistError = redisErr;
      console.error('Failed to persist undo state to Redis:', redisErr);
    }

    const undoChunks = chunkLines(
      lines,
      `**Reversed By:** <@${officerId}>\n**Original Payer:** <@${last.payerId}>\n\n`,
      3900
    );
    const undoEmbeds = capEmbedsTotalChars(
      undoChunks.slice(0, 10).map((desc, idx) => ({
        title: idx === 0 ? '↩️ Payout Reversal Receipt' : `↩️ Payout Reversal Receipt (Part ${idx + 1})`,
        color: allDone && !statePersistError ? 0x3498db : 0xe67e22,
        description: desc,
        ...(idx === undoChunks.length - 1 ? { timestamp: new Date().toISOString() } : {})
      }))
    );

    let postedToChannel = preferredLogChannel;
    let receiptError = null;
    try {
      postedToChannel = await postReceiptWithFallback(
        preferredLogChannel,
        channelId,
        discordToken,
        {
          content: allDone
            ? `**Payout \`${last.id}\` Reversed**`
            : `**Partial Undo for Payout \`${last.id}\`**`,
          embeds: undoEmbeds
        }
      );
    } catch (err) {
      receiptError = err;
      console.error('Failed to post undo receipt:', err);
    }

    const warnings = [];
    if (statePersistError) warnings.push('Redis state save failed — verify balances before retrying.');
    if (receiptError) warnings.push(`Receipt post failed: ${receiptError.message}`);
    const warningSuffix = warnings.length > 0 ? ` ⚠️ ${warnings.join(' ')}` : '';

    await editOriginalResponse(appId, interactionToken, {
      content: clampStr(
        allDone
          ? `Reversed last payout (\`${last.id}\`)${receiptError ? '' : ` and logged in <#${postedToChannel}>`}.${warningSuffix}`
          : `Partial undo for \`${last.id}\` (${newlyReversedKeys.length}/${last.entries.length} reversed). Run \`/undo\` again to retry remaining.${warningSuffix}`,
        2000
      ),
      embeds: [],
      components: []
    });
  } catch (err) {
    console.error('Undo payout error:', err);
    await editOriginalResponse(appId, interactionToken, {
      content: clampStr(`Undo error: ${err.message}`, 2000),
      embeds: [],
      components: []
    });
  } finally {
    if (undoLockKey) await releaseLock(undoLockKey);
  }
}

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST') {
      return res.status(405).send('Method Not Allowed');
    }

    const publicKey = process.env.DISCORD_PUBLIC_KEY?.trim();
    if (!publicKey) {
      return res.status(500).send('Missing DISCORD_PUBLIC_KEY');
    }

    const signature = req.headers['x-signature-ed25519'];
    const timestamp = req.headers['x-signature-timestamp'];
    const rawBody = await readRawBody(req);

    const isValidRequest = await verifyKey(rawBody, signature, timestamp, publicKey);
    if (!isValidRequest) {
      return res.status(401).send('Invalid request signature');
    }

    let interaction;
    try {
      interaction = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return res.status(400).send('Invalid JSON payload');
    }

    if (interaction.type === InteractionType.PING) {
      return res.status(200).json({ type: InteractionResponseType.PONG });
    }

    if (!interaction.guild_id) {
      return res.status(200).json({
        type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          flags: 64,
          content: 'This bot can only be used inside a server.'
        }
      });
    }

    if (interaction.type === InteractionType.APPLICATION_COMMAND) {
      const commandName = interaction.data?.name;

      if (commandName === 'siphoned') {
        if (!isAuthorizedPayer(interaction)) {
          return res.status(200).json({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: {
              flags: 64,
              content: 'You do not have permission to use `/siphoned logs`.'
            }
          });
        }

        const sub = interaction.data?.options?.[0];
        if (sub?.name === 'logs') {
          const fileId = sub.options?.find((o) => o.name === 'file')?.value;
          const attachment = fileId
            ? interaction.data?.resolved?.attachments?.[fileId]
            : null;

          if (!attachment) {
            return res.status(200).json({
              type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
              data: {
                flags: 64,
                content: '❌ Please attach a valid `.txt` siphoned log file.'
              }
            });
          }

          const officerId = interaction.member?.user?.id || interaction.user?.id || 'Unknown';

          waitUntil(
            handleSiphonedLogsCommand({
              appId: interaction.application_id,
              interactionToken: interaction.token,
              guildId: interaction.guild_id,
              channelId: interaction.channel_id,
              officerId,
              attachment
            })
          );

          return res.status(200).json({
            type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
            data: { flags: 64 }
          });
        }
      }

      if (commandName === 'undo') {
        if (!isAuthorizedPayer(interaction)) {
          return res.status(200).json({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: {
              flags: 64,
              content: 'You do not have permission to use `/undo`.'
            }
          });
        }

        const officerId = interaction.member?.user?.id || interaction.user?.id || 'Unknown';

        waitUntil(
          runUndoLastPayout({
            appId: interaction.application_id,
            interactionToken: interaction.token,
            guildId: interaction.guild_id,
            channelId: interaction.channel_id,
            officerId
          })
        );

        return res.status(200).json({
          type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          data: { flags: 64 }
        });
      }

      if (commandName === 'payout') {
        if (!isAuthorizedPayer(interaction)) {
          return res.status(200).json({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: {
              flags: 64,
              content: 'You do not have permission to use `/payout`.'
            }
          });
        }

        const payerId = interaction.member?.user?.id || interaction.user?.id || 'Unknown';
        const options = Array.isArray(interaction.data?.options) ? interaction.data.options : [];
        const rawSilver = Number(options.find((o) => o.name === 'silver')?.value || 0);
        const silver = Number.isFinite(rawSilver) && rawSilver > 0 ? Math.floor(rawSilver) : 0;
        const account = normalizeAccount();

        const resolvedAttachments = interaction.data?.resolved?.attachments || {};
        const seenIds = new Set();
        const labeledAttachments = ['image', 'image2', 'image3']
          .map((optName) => {
            const id = options.find((o) => o.name === optName)?.value;
            if (!id || seenIds.has(id)) return null;
            const attachment = resolvedAttachments[id];
            if (!attachment) return null;
            seenIds.add(id);
            return { slot: optName, attachment };
          })
          .filter(Boolean);

        if (labeledAttachments.length === 0) {
          return res.status(200).json({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: buildPayload(silver, account, [], [], { payerId })
          });
        }

        waitUntil(
          handleImagePayoutCommand({
            appId: interaction.application_id,
            interactionToken: interaction.token,
            guildId: interaction.guild_id,
            payerId,
            silver,
            account,
            labeledAttachments
          })
        );

        return res.status(200).json({
          type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          data: { flags: 64 }
        });
      }
    }

    if (interaction.type === InteractionType.MESSAGE_COMPONENT) {
      if (!isAuthorizedPayer(interaction)) {
        return res.status(200).json({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            flags: 64,
            content: 'You do not have permission to interact with payout controls.'
          }
        });
      }

      const customId = interaction.data?.custom_id || '';
      const messageId = interaction.message?.id || '';
      const payerId = interaction.member?.user?.id || interaction.user?.id || 'Unknown';

      if (customId === 'cancel') {
        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: { content: 'Payout cancelled.', embeds: [], components: [] }
        });
      }

      const [action, silverStr = '0'] = customId.split('|');
      const silver = Math.max(0, Math.floor(Number(silverStr) || 0));
      const account = normalizeAccount();
      const currentEmbed = interaction.message?.embeds?.[0];

      let fullUsers = parseIdsFromField(currentEmbed, '100% Split');
      let halfUsers = parseIdsFromField(currentEmbed, '50% Split');

      if (action === 'clear') {
        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: buildPayload(silver, account, [], [], { payerId })
        });
      }

      if (action === 'undo') {
        if (halfUsers.length > 0) {
          halfUsers = halfUsers.slice(0, -1);
        } else if (fullUsers.length > 0) {
          fullUsers = fullUsers.slice(0, -1);
        }
        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: buildPayload(silver, account, fullUsers, halfUsers, { payerId })
        });
      }

      if (action === 'full') {
        const picked = Array.isArray(interaction.data.values)
          ? interaction.data.values.filter((id) => SNOWFLAKE_RE.test(String(id)))
          : [];
        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: buildPayload(silver, account, [...fullUsers, ...picked], halfUsers, {
            priority: 'full',
            payerId
          })
        });
      }

      if (action === 'half') {
        const picked = Array.isArray(interaction.data.values)
          ? interaction.data.values.filter((id) => SNOWFLAKE_RE.test(String(id)))
          : [];
        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: buildPayload(silver, account, fullUsers, [...halfUsers, ...picked], {
            priority: 'half',
            payerId
          })
        });
      }

      if (action === 'confirm') {
        waitUntil(
          runPayouts({
            appId: interaction.application_id,
            interactionToken: interaction.token,
            interactionId: interaction.id,
            guildId: interaction.guild_id,
            channelId: interaction.channel_id,
            payerId,
            messageId,
            silver,
            account,
            rawFull: fullUsers,
            rawHalf: halfUsers
          })
        );

        return res.status(200).json({
          type: InteractionResponseType.DEFERRED_UPDATE_MESSAGE
        });
      }
    }

    return res.status(400).send('Unhandled interaction');
  } catch (err) {
    console.error('Handler error:', err);
    return res.status(500).send(`Function error: ${err.message}`);
  }
}
