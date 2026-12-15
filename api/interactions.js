import { verifyKey, InteractionType, InteractionResponseType } from 'discord-interactions';
import { waitUntil } from '@vercel/functions';

export const config = {
  api: {
    bodyParser: false
  }
};

const inFlightMessages = new Set();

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

function buildPayload(silver, account, rawFull, rawHalf, disabled = false) {
  const { full, half } = dedupeLists(rawFull, rawHalf);
  const totalShares = full.length * 1.0 + half.length * 0.5;
  const fullShare = totalShares > 0 ? Math.floor(silver / totalShares) : 0;
  const halfShare = totalShares > 0 ? Math.floor(fullShare * 0.5) : 0;
  const baseId = `${silver}|${account}`;

  return {
    flags: 64,
    embeds: [
      {
        title: '💰 Guild Payout Calculator',
        color: 0xf1c40f,
        fields: [
          { name: 'Total Loot', value: `**${silver.toLocaleString()}** silver`, inline: true },
          { name: 'Destination', value: `**${account.toUpperCase()}**`, inline: true },
          { name: 'Total Shares', value: `**${totalShares}**`, inline: true },
          {
            name: `100% Split (${full.length} players)`,
            value:
              full.length > 0
                ? `${full.map((id) => `<@${id}>`).join(', ')}\n→ **${fullShare.toLocaleString()}** silver each`
                : '*None selected*'
          },
          {
            name: `50% Split (${half.length} players)`,
            value:
              half.length > 0
                ? `${half.map((id) => `<@${id}>`).join(', ')}\n→ **${halfShare.toLocaleString()}** silver each`
                : '*None selected*'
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
            disabled: disabled || totalShares === 0 || silver <= 0
          },
          {
            type: 2,
            style: 2,
            label: 'Clear',
            custom_id: `clear|${baseId}`,
            disabled: disabled || totalShares === 0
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
  await fetch(`https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

function buildResultEmbeds(silver, payerId, results) {
  const header = `**Total Pool:** ${silver.toLocaleString()} silver\n**Paid By:** <@${payerId}>\n\n`;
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
    const totalShares = full.length * 1.0 + half.length * 0.5;

    if (silver <= 0 || totalShares <= 0) {
      await editOriginalResponse(appId, interactionToken, {
        content: '❌ Invalid silver amount or no members selected.',
        embeds: [],
        components: []
      });
      return;
    }

    const fullShare = Math.floor(silver / totalShares);
    const halfShare = Math.floor(fullShare * 0.5);

    const payouts = [
      ...full.map((id) => ({ id, amount: fullShare, pct: '100%' })),
      ...half.map((id) => ({ id, amount: halfShare, pct: '50%' }))
    ];

    const ubToken = process.env.UNBELIEVABOAT_TOKEN?.trim() || '';
    const discordToken = process.env.DISCORD_TOKEN?.trim() || '';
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
            [account]: p.amount,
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

      return `✅ <@${p.id}> (${p.pct}): **+${p.amount.toLocaleString()}** (${account})`;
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

    await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${discordToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        content: '✅ **Payout complete!**',
        embeds: buildResultEmbeds(silver, payerId, results)
      })
    });

    await editOriginalResponse(appId, interactionToken, {
      content: '✅ Payout complete!',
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
      const options = interaction.data.options || [];
      const silver = Number(options.find((o) => o.name === 'silver')?.value || 0);
      const account = String(options.find((o) => o.name === 'account')?.value || 'cash');

      return res.status(200).json({
        type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
        data: buildPayload(silver, account, [], [])
      });
    }

    if (interaction.type === InteractionType.MESSAGE_COMPONENT) {
      const customId = interaction.data?.custom_id || '';
      const messageId = interaction.message?.id || '';

      if (customId === 'cancel') {
        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: { content: '❌ Payout cancelled.', embeds: [], components: [] }
        });
      }

      const [action, silverStr = '0', account = 'cash'] = customId.split('|');
      const silver = Number(silverStr) || 0;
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