import { verifyKey, InteractionType, InteractionResponseType } from 'discord-interactions';
import { waitUntil } from '@vercel/functions';

export const config = {
  api: {
    bodyParser: false
  }
};

const memberCache = new Map();
const MEMBER_CACHE_TTL_MS = 90_000;
const BIG_POOL_THRESHOLD = 250_000_000;

function normalizeAccount() {
  return 'cash';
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
  const fullUnique = [...new Set(fullUsers)];
  const halfUnique = [...new Set(halfUsers)];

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
  return [...firstLine.matchAll(/<@(\d+)>/g)].map((m) => m[1]);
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
    if (remainderMode === 'payer' && payerId && payerId !== 'Unknown') {
      remainderRecipientId = payerId;
    } else if (remainderMode === 'guild_bank' && guildBankUserId) {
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
    finalRemainder: remainderRecipientId ? 0 : split.remainder
  };
}

function getRedisConfig() {
  const restUrl = process.env.UPSTASH_REDIS_REST_URL?.trim()?.replace(/\/+$/, '');
  const restToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  return restUrl && restToken ? { restUrl, restToken } : null;
}

async function redisPipeline(commands) {
  const redis = getRedisConfig();
  if (!redis) return null;

  const res = await fetch(`${redis.restUrl}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${redis.restToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commands)
  });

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
  await redisPipeline([
    ['SET', `payout:last:${guildId}`, serialized, 'EX', 604800],
    ['LPUSH', `payout:history:${guildId}`, serialized],
    ['LTRIM', `payout:history:${guildId}`, '0', '24']
  ]);
}

async function getLastPayoutRecord(guildId) {
  const redis = getRedisConfig();
  if (!redis || !guildId) return null;

  const data = await redisPipeline([['GET', `payout:last:${guildId}`]]);
  const raw = data?.[0]?.result;
  if (!raw) return null;

  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function markLastPayoutReversed(guildId, record, reversedBy) {
  const redis = getRedisConfig();
  if (!redis || !guildId || !record) return;

  const updated = {
    ...record,
    reversed: true,
    reversedAt: new Date().toISOString(),
    reversedBy
  };
  await redisPipeline([['SET', `payout:last:${guildId}`, JSON.stringify(updated), 'EX', 604800]]);
}

function buildPayload(silver, account, rawFull, rawHalf, options = {}) {
  const { disabled = false, statusNote = '', priority = 'full', payerId = 'Unknown' } = options;
  normalizeAccount(account);
  const taxPercent = getTaxPercent();
  const { full, half } = dedupeLists(rawFull, rawHalf, priority);
  const split = calculateSplit(silver, full.length, half.length, taxPercent);
  const { payouts } = buildFinalPayoutPlan(full, half, split, payerId);
  const baseId = `${split.silver}|cash`;

  const remainderMode = (process.env.PAYOUT_REMAINDER_MODE || 'keep').toLowerCase();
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
    notes.push(`Large pool check: **${split.silver.toLocaleString()}** silver. Double-check before sending.`);
  }
  if (statusNote) notes.push(statusNote);
  const combinedNote = notes.join('\n');
  const safeNote = combinedNote.length > 1900 ? `${combinedNote.slice(0, 1897)}...` : combinedNote;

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
    {
      name: `100% Split (${full.length} players)`,
      value:
        full.length > 0
          ? `${full.map((id) => `<@${id}>`).join(', ')}\n→ **${split.fullShare.toLocaleString()}** silver each`
          : '*None selected*'
    },
    {
      name: `50% Split (${half.length} players)`,
      value:
        half.length > 0
          ? `${half.map((id) => `<@${id}>`).join(', ')}\n→ **${split.halfShare.toLocaleString()}** silver each`
          : '*None selected*'
    },
    {
      name: 'Remainder',
      value: `**${split.remainder.toLocaleString()}** silver${remainderNote}`,
      inline: true
    }
  );

  if (payouts.length > 0) {
    const previewLines = payouts
      .slice(0, 20)
      .map((p) => `<@${p.id}>: **${p.amount.toLocaleString()}** (${p.pct})`);
    if (payouts.length > 20) previewLines.push(`...and ${payouts.length - 20} more`);
    fields.push({
      name: 'Final Totals Preview',
      value: previewLines.join(' • ')
    });
  }

  return {
    flags: 64,
    content: safeNote || undefined,
    embeds: [
      {
        title: 'Guild Payout Calculator',
        color: 0xf1c40f,
        fields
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

async function editOriginalResponse(appId, token, payload) {
  const res = await fetch(`https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    console.error('Failed to edit original response:', res.status, await res.text());
  }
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
  const imgRes = await fetch(attachment.url);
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
      const geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: requestBody
        }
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
  if (!apiKey) {
    throw new Error('Missing GEMINI_API_KEY environment variable');
  }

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

async function fetchGuildMembers(guildId, discordToken) {
  const cached = memberCache.get(guildId);
  if (cached && Date.now() - cached.fetchedAt < MEMBER_CACHE_TTL_MS) {
    return cached.members;
  }

  const members = [];
  let after = '0';

  while (true) {
    const url = `https://discord.com/api/v10/guilds/${guildId}/members?limit=1000&after=${after}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bot ${discordToken}` }
    });

    if (!res.ok) {
      throw new Error(`Failed to fetch guild members (${res.status}): ${await res.text()}`);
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

      if (targetNorm.length >= 4) {
        const partialMatches = memberProfiles.filter((p) =>
          p.normCandidates.some(
            (c) => c.length >= 4 && (c.includes(targetNorm) || targetNorm.includes(c))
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
    if (!discordToken) {
      throw new Error('Missing DISCORD_TOKEN');
    }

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
  const chunks = [];
  let current = header;

  for (const line of results) {
    if (current.length + line.length + 1 > 3900) {
      chunks.push(current);
      current = line;
    } else {
      current += (current === header ? '' : '\n') + line;
    }
  }
  if (current) chunks.push(current);

  return chunks.slice(0, 10).map((desc, idx) => ({
    title: idx === 0 ? 'Guild Loot Distributed' : `Guild Loot Distributed (Part ${idx + 1})`,
    color: failedIds.length > 0 ? 0xe67e22 : 0x2ecc71,
    description: desc,
    ...(idx === chunks.length - 1 ? { timestamp: new Date().toISOString() } : {})
  }));
}

async function patchUnbelievaBoatCash({ guildId, userId, amount, reason, ubToken, sleep }) {
  async function attemptPatch(attempt = 0) {
    const ubRes = await fetch(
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
      }
    );

    const text = await ubRes.text();

    if (ubRes.status === 429 && attempt < 3) {
      let waitMs = 2000;
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed.retry_after === 'number') {
          waitMs = Math.min(parsed.retry_after + 150, 8000);
        }
      } catch {
        const headerRetry = Number(ubRes.headers.get('retry-after'));
        if (!Number.isNaN(headerRetry) && headerRetry > 0) {
          waitMs = Math.min(headerRetry * 1000 + 150, 8000);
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

  try {
    const ubToken = process.env.UNBELIEVABOAT_TOKEN?.trim() || '';
    const discordToken = process.env.DISCORD_TOKEN?.trim() || '';
    if (!ubToken) throw new Error('Missing UNBELIEVABOAT_TOKEN');
    if (!discordToken) throw new Error('Missing DISCORD_TOKEN');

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
    const logChannelId = process.env.PAYOUT_LOG_CHANNEL_ID?.trim() || channelId;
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

    await fetch(`https://discord.com/api/v10/channels/${logChannelId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${discordToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        content: failedIds.length > 0 ? '**Payout finished with some failures.**' : '**Payout complete!**',
        embeds: buildResultEmbeds(
          split.silver,
          payerId,
          split.taxAmount,
          finalRemainder,
          results,
          failedIds
        )
      })
    });

    await savePayoutRecord(guildId, {
      id: interactionId,
      at: new Date().toISOString(),
      payerId,
      logChannelId,
      silver: split.silver,
      taxAmount: split.taxAmount,
      account: cleanAccount,
      entries: succeededEntries,
      failedIds,
      reversed: false
    });

    const doneNote =
      failedIds.length > 0
        ? `Payout finished with ${failedIds.length} failure(s). Check <#${logChannelId}> for retry IDs.`
        : logChannelId && logChannelId !== channelId
          ? `Payout complete! Logged in <#${logChannelId}>.`
          : 'Payout complete!';

    await editOriginalResponse(appId, interactionToken, {
      content: doneNote,
      embeds: [],
      components: []
    });
  } catch (err) {
    console.error('Payout error:', err);
    if (doneLockKey) await releaseLock(doneLockKey);
    await editOriginalResponse(appId, interactionToken, {
      content: `Payout error: ${err.message}`,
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

    const last = await getLastPayoutRecord(guildId);
    if (!last || !Array.isArray(last.entries) || last.entries.length === 0) {
      await editOriginalResponse(appId, interactionToken, {
        content: 'No recent payout found to undo (requires Upstash Redis).',
        embeds: [],
        components: []
      });
      return;
    }

    if (last.reversed) {
      await editOriginalResponse(appId, interactionToken, {
        content: `Payout \`${last.id}\` was already reversed.`,
        embeds: [],
        components: []
      });
      return;
    }

    undoLockKey = `undo:lock:${last.id}`;
    const gotUndoLock = await acquireLock(undoLockKey, 604800);
    if (!gotUndoLock) {
      await editOriginalResponse(appId, interactionToken, {
        content: `Undo already in progress or completed for payout \`${last.id}\`.`,
        embeds: [],
        components: []
      });
      return;
    }

    const logChannelId = last.logChannelId || process.env.PAYOUT_LOG_CHANNEL_ID?.trim() || channelId;
    const lines = [];
    const failedUndo = [];

    for (let i = 0; i < last.entries.length; i++) {
      if (i > 0) await sleep(120);
      const entry = last.entries[i];
      try {
        await patchUnbelievaBoatCash({
          guildId,
          userId: entry.id,
          amount: -Math.abs(Number(entry.amount) || 0),
          reason: `Undo Payout (${last.id}) by ${officerId}`,
          ubToken,
          sleep
        });
        lines.push(`UNDO <@${entry.id}>: **-${Number(entry.amount).toLocaleString()}** (cash)`);
      } catch (err) {
        failedUndo.push(entry.id);
        lines.push(`FAIL <@${entry.id}>: ${err.message}`);
      }
    }

    if (failedUndo.length === 0) {
      await markLastPayoutReversed(guildId, last, officerId);
    } else {
      await releaseLock(undoLockKey);
    }

    await fetch(`https://discord.com/api/v10/channels/${logChannelId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${discordToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        content:
          failedUndo.length > 0
            ? `**Partial Undo for Payout \`${last.id}\`**`
            : `**Payout \`${last.id}\` Reversed**`,
        embeds: [
          {
            title: 'Payout Reversal Receipt',
            color: failedUndo.length > 0 ? 0xe67e22 : 0x3498db,
            description: `**Reversed By:** <@${officerId}>\n**Original Payer:** <@${last.payerId}>\n\n${lines.join('\n')}`,
            timestamp: new Date().toISOString()
          }
        ]
      })
    });

    await editOriginalResponse(appId, interactionToken, {
      content:
        failedUndo.length > 0
          ? `Partial undo for \`${last.id}\`. Check <#${logChannelId}>.`
          : `Reversed last payout (\`${last.id}\`) and logged in <#${logChannelId}>.`,
      embeds: [],
      components: []
    });
  } catch (err) {
    console.error('Undo payout error:', err);
    if (undoLockKey) await releaseLock(undoLockKey);
    await editOriginalResponse(appId, interactionToken, {
      content: `Undo error: ${err.message}`,
      embeds: [],
      components: []
    });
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

    const interaction = JSON.parse(rawBody.toString('utf8'));

    if (interaction.type === InteractionType.PING) {
      return res.status(200).json({ type: InteractionResponseType.PONG });
    }

    if (interaction.type === InteractionType.APPLICATION_COMMAND) {
      const commandName = interaction.data?.name;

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
        const options = interaction.data.options || [];
        const silver = Number(options.find((o) => o.name === 'silver')?.value || 0);
        const account = normalizeAccount();

        const resolvedAttachments = interaction.data?.resolved?.attachments || {};
        const labeledAttachments = ['image', 'image2', 'image3']
          .map((optName) => {
            const id = options.find((o) => o.name === optName)?.value;
            const attachment = id ? resolvedAttachments[id] : null;
            return attachment ? { slot: optName, attachment } : null;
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
      const silver = Number(silverStr) || 0;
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
        const picked = Array.isArray(interaction.data.values) ? interaction.data.values : [];
        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: buildPayload(silver, account, [...fullUsers, ...picked], halfUsers, {
            priority: 'full',
            payerId
          })
        });
      }

      if (action === 'half') {
        const picked = Array.isArray(interaction.data.values) ? interaction.data.values : [];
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
