import { verifyKey, InteractionType, InteractionResponseType } from 'discord-interactions';
import { waitUntil } from '@vercel/functions';

export const config = {
  api: {
    bodyParser: false
  }
};

const inFlightMessages = new Set();

function normalizeAccount(val) {
  return String(val || 'cash').toLowerCase() === 'bank' ? 'bank' : 'cash';
}

function parseCsvSet(envValue) {
  return new Set(
    String(envValue || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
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

function dedupeLists(fullUsers = [], halfUsers = []) {
  const full = [...new Set(fullUsers)];
  const half = [...new Set(halfUsers)].filter((id) => !full.includes(id));
  return { full, half };
}

function parseIdsFromField(embed, fieldNamePrefix) {
  const field = embed?.fields?.find((f) => f.name?.startsWith(fieldNamePrefix));
  if (!field?.value || field.value === '*None selected*') return [];
  const firstLine = field.value.split('\n')[0] || '';
  return [...firstLine.matchAll(/<@(\d+)>/g)].map((m) => m[1]);
}

function calculateSplit(silver, fullCount, halfCount) {
  const safeSilver = Math.max(0, Math.floor(Number(silver) || 0));
  const totalShares = fullCount * 1.0 + halfCount * 0.5;
  const fullShare = totalShares > 0 ? Math.floor(safeSilver / totalShares) : 0;
  const halfShare = totalShares > 0 ? Math.floor(fullShare * 0.5) : 0;
  const distributed = fullCount * fullShare + halfCount * halfShare;
  const remainder = totalShares > 0 ? Math.max(0, safeSilver - distributed) : safeSilver;

  return {
    silver: safeSilver,
    totalShares,
    fullShare,
    halfShare,
    remainder
  };
}

async function acquirePayoutLock(messageId) {
  const restUrl = process.env.UPSTASH_REDIS_REST_URL?.trim()?.replace(/\/+$/, '');
  const restToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();

  if (!restUrl || !restToken || !messageId) {
    return true;
  }

  const res = await fetch(`${restUrl}/set/${encodeURIComponent(`payout:${messageId}`)}/1/EX/86400/NX`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${restToken}` }
  });

  if (!res.ok) {
    throw new Error(`Redis lock failed (${res.status}): ${await res.text()}`);
  }

  const data = await res.json();
  return data?.result === 'OK';
}

function buildPayload(silver, account, rawFull, rawHalf, options = {}) {
  const { disabled = false, statusNote = '' } = options;
  const cleanAccount = normalizeAccount(account);
  const { full, half } = dedupeLists(rawFull, rawHalf);
  const split = calculateSplit(silver, full.length, half.length);
  const baseId = `${split.silver}|${cleanAccount}`;

  const remainderMode = (process.env.PAYOUT_REMAINDER_MODE || 'keep').toLowerCase();
  const remainderHint =
    split.remainder > 0
      ? remainderMode === 'payer'
        ? ` (+${split.remainder.toLocaleString()} to payer)`
        : remainderMode === 'guild_bank' && process.env.PAYOUT_GUILD_BANK_USER_ID?.trim()
          ? ` (+${split.remainder.toLocaleString()} to guild bank)`
          : ''
      : '';

  const safeNote = statusNote.length > 1900 ? `${statusNote.slice(0, 1897)}...` : statusNote;

  return {
    flags: 64,
    content: safeNote || undefined,
    embeds: [
      {
        title: '💰 Guild Payout Calculator',
        color: 0xf1c40f,
        fields: [
          { name: 'Total Loot', value: `**${split.silver.toLocaleString()}** silver`, inline: true },
          { name: 'Destination', value: `**${cleanAccount.toUpperCase()}**`, inline: true },
          { name: 'Total Shares', value: `**${split.totalShares}**`, inline: true },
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
            value: `**${split.remainder.toLocaleString()}** silver${remainderHint}`,
            inline: true
          }
        ]
      }
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 5,
            custom_id: `full|${baseId}`,
            placeholder: 'Add members to 100% split...',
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
            placeholder: 'Add members to 50% split (optional)...',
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
  const parsed = JSON.parse(jsonSlice);
  return Array.isArray(parsed) ? parsed.map((n) => String(n).trim()).filter(Boolean) : [];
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
    ]
  });

  const models = ['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'];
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
        const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text || '[]';
        return parseJsonStringArray(rawText);
      }

      const errText = await geminiRes.text();
      lastError = `Vision API error (${geminiRes.status} on ${model}): ${errText}`;

      if ((geminiRes.status === 503 || geminiRes.status === 429) && attempt < 1) {
        await sleep(1000);
        continue;
      }

      if (geminiRes.status === 503 || geminiRes.status === 429 || geminiRes.status === 404) {
        break;
      }

      throw new Error(lastError);
    }
  }

  throw new Error(lastError);
}

async function extractUsernamesFromImages(attachments) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('Missing GEMINI_API_KEY environment variable');
  }

  const allNames = [];
  for (const attachment of attachments) {
    const names = await extractUsernamesFromSingleImage(attachment, apiKey);
    allNames.push(...names);
  }

  const seen = new Set();
  const deduped = [];
  for (const name of allNames) {
    const key = name.toLowerCase().trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(name.trim());
  }

  return deduped;
}

function normalizeForFuzzyMatch(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

async function fetchGuildMembers(guildId, discordToken) {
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
  silver,
  account,
  attachments
}) {
  try {
    const discordToken = process.env.DISCORD_TOKEN?.trim() || '';
    if (!discordToken) {
      throw new Error('Missing DISCORD_TOKEN');
    }

    const scannedNames = await extractUsernamesFromImages(attachments);
    const { matchedIds, unmatchedNames } = await matchNamesToGuildMembers(
      scannedNames,
      guildId,
      discordToken
    );

    const imgLabel = attachments.length > 1 ? ` across **${attachments.length}** images` : '';
    const statusNote =
      unmatchedNames.length > 0
        ? `📷 Scanned **${scannedNames.length}** unique names${imgLabel}, matched **${matchedIds.length}**. Couldn't match: *${unmatchedNames.join(', ')}*`
        : `📷 Scanned **${scannedNames.length}** unique names${imgLabel} and matched **${matchedIds.length}** members to 100% split.`;

    await editOriginalResponse(
      appId,
      interactionToken,
      buildPayload(silver, account, matchedIds, [], { statusNote })
    );
  } catch (err) {
    console.error('Image scan error:', err);
    const shortErr = String(err.message || err).slice(0, 200);
    await editOriginalResponse(
      appId,
      interactionToken,
      buildPayload(silver, account, [], [], {
        statusNote: `⚠️ Image scan failed (${shortErr}). You can still select members manually below.`
      })
    );
  }
}

function buildResultEmbeds(silver, payerId, remainder, results) {
  const remainderLine = remainder > 0 ? `\n**Remainder Leftover:** ${remainder.toLocaleString()} silver` : '';
  const header = `**Total Pool:** ${silver.toLocaleString()} silver${remainderLine}\n**Paid By:** <@${payerId}>\n\n`;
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
    title: idx === 0 ? '💸 Guild Loot Distributed' : `💸 Guild Loot Distributed (Part ${idx + 1})`,
    color: 0x2ecc71,
    description: desc,
    ...(idx === chunks.length - 1 ? { timestamp: new Date().toISOString() } : {})
  }));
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

  try {
    const gotLock = await acquirePayoutLock(messageId);
    if (!gotLock) {
      await editOriginalResponse(appId, interactionToken, {
        content: '⚠️ Payout already processed for this message.',
        embeds: [],
        components: []
      });
      return;
    }

    const { full, half } = dedupeLists(rawFull, rawHalf);
    const split = calculateSplit(silver, full.length, half.length);

    if (split.silver <= 0 || split.totalShares <= 0) {
      await editOriginalResponse(appId, interactionToken, {
        content: '❌ Invalid silver amount or no members selected.',
        embeds: [],
        components: []
      });
      return;
    }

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

    const ubToken = process.env.UNBELIEVABOAT_TOKEN?.trim() || '';
    const discordToken = process.env.DISCORD_TOKEN?.trim() || '';
    const logChannelId = process.env.PAYOUT_LOG_CHANNEL_ID?.trim() || channelId;
    const results = [];

    async function paySingle(p, attempt = 0) {
      const ubRes = await fetch(
        `https://unbelievaboat.com/api/v1/guilds/${guildId}/users/${p.id}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: ubToken,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            [cleanAccount]: p.amount,
            reason: `Guild Content Payout (${interactionId})`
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
        return paySingle(p, attempt + 1);
      }

      if (!ubRes.ok) {
        throw new Error(`HTTP ${ubRes.status}: ${text}`);
      }

      return `✅ <@${p.id}> (${p.pct}): **+${p.amount.toLocaleString()}** (${cleanAccount})`;
    }

    for (let i = 0; i < payouts.length; i++) {
      if (i > 0) {
        await sleep(120);
      }
      try {
        results.push(await paySingle(payouts[i]));
      } catch (err) {
        results.push(`❌ <@${payouts[i].id}>: Failed (${err.message})`);
      }
    }

    await fetch(`https://discord.com/api/v10/channels/${logChannelId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${discordToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        content: '✅ **Payout complete!**',
        embeds: buildResultEmbeds(split.silver, payerId, remainderRecipientId ? 0 : split.remainder, results)
      })
    });

    const doneNote =
      logChannelId && logChannelId !== channelId
        ? `✅ Payout complete! Logged in <#${logChannelId}>.`
        : '✅ Payout complete!';

    await editOriginalResponse(appId, interactionToken, {
      content: doneNote,
      embeds: [],
      components: []
    });
  } catch (err) {
    console.error('Payout error:', err);
    await editOriginalResponse(appId, interactionToken, {
      content: `❌ Payout error: ${err.message}`,
      embeds: [],
      components: []
    });
  } finally {
    if (messageId) inFlightMessages.delete(messageId);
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

    if (interaction.type === InteractionType.APPLICATION_COMMAND && interaction.data?.name === 'payout') {
      if (!isAuthorizedPayer(interaction)) {
        return res.status(200).json({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            flags: 64,
            content: '❌ You do not have permission to use `/payout`.'
          }
        });
      }

      const options = interaction.data.options || [];
      const silver = Number(options.find((o) => o.name === 'silver')?.value || 0);
      const account = normalizeAccount(options.find((o) => o.name === 'account')?.value);

      const resolvedAttachments = interaction.data?.resolved?.attachments || {};
      const attachments = ['image', 'image2', 'image3']
        .map((optName) => options.find((o) => o.name === optName)?.value)
        .filter(Boolean)
        .map((id) => resolvedAttachments[id])
        .filter(Boolean);

      if (attachments.length === 0) {
        return res.status(200).json({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: buildPayload(silver, account, [], [])
        });
      }

      waitUntil(
        handleImagePayoutCommand({
          appId: interaction.application_id,
          interactionToken: interaction.token,
          guildId: interaction.guild_id,
          silver,
          account,
          attachments
        })
      );

      return res.status(200).json({
        type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
        data: { flags: 64 }
      });
    }

    if (interaction.type === InteractionType.MESSAGE_COMPONENT) {
      if (!isAuthorizedPayer(interaction)) {
        return res.status(200).json({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            flags: 64,
            content: '❌ You do not have permission to interact with payout controls.'
          }
        });
      }

      const customId = interaction.data?.custom_id || '';
      const messageId = interaction.message?.id || '';

      if (customId === 'cancel') {
        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: { content: '❌ Payout cancelled.', embeds: [], components: [] }
        });
      }

      const [action, silverStr = '0', rawAccount = 'cash'] = customId.split('|');
      const silver = Number(silverStr) || 0;
      const account = normalizeAccount(rawAccount);
      const currentEmbed = interaction.message?.embeds?.[0];

      let fullUsers = parseIdsFromField(currentEmbed, '100% Split');
      let halfUsers = parseIdsFromField(currentEmbed, '50% Split');

      if (action === 'clear') {
        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: buildPayload(silver, account, [], [])
        });
      }

      if (action === 'full') {
        const picked = Array.isArray(interaction.data.values) ? interaction.data.values : [];
        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: buildPayload(silver, account, [...fullUsers, ...picked], halfUsers)
        });
      }

      if (action === 'half') {
        const picked = Array.isArray(interaction.data.values) ? interaction.data.values : [];
        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: buildPayload(silver, account, fullUsers, [...halfUsers, ...picked])
        });
      }

      if (action === 'confirm') {
        if (messageId && inFlightMessages.has(messageId)) {
          return res.status(200).json({
            type: InteractionResponseType.DEFERRED_UPDATE_MESSAGE
          });
        }

        if (messageId) inFlightMessages.add(messageId);

        const payerId = interaction.member?.user?.id || interaction.user?.id || 'Unknown';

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
