import { verifyKey, InteractionType, InteractionResponseType } from 'discord-interactions';

export const config = {
  api: {
    bodyParser: false
  }
};

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function parseIdsFromField(embed, fieldNamePrefix) {
  const field = embed?.fields?.find((f) => f.name?.startsWith(fieldNamePrefix));
  if (!field?.value || field.value === '*None selected*') return [];
  const firstLine = field.value.split('\n')[0] || '';
  return [...firstLine.matchAll(/<@(\d+)>/g)].map((m) => m[1]);
}

function buildPayload(silver, account, fullUsers, halfUsers) {
  const totalShares = fullUsers.length * 1.0 + halfUsers.length * 0.5;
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
            name: `100% Split (${fullUsers.length} players)`,
            value:
              fullUsers.length > 0
                ? `${fullUsers.map((id) => `<@${id}>`).join(', ')}\n→ **${fullShare.toLocaleString()}** silver each`
                : '*None selected*'
          },
          {
            name: `50% Split (${halfUsers.length} players)`,
            value:
              halfUsers.length > 0
                ? `${halfUsers.map((id) => `<@${id}>`).join(', ')}\n→ **${halfShare.toLocaleString()}** silver each`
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
            placeholder: 'Select members for 100% split...',
            min_values: 0,
            max_values: 25
          }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 5,
            custom_id: `half|${baseId}`,
            placeholder: 'Select members for 50% split (optional)...',
            min_values: 0,
            max_values: 25
          }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: 'Send Payouts',
            custom_id: `confirm|${baseId}`,
            disabled: totalShares === 0
          },
          {
            type: 2,
            style: 4,
            label: 'Cancel',
            custom_id: 'cancel'
          }
        ]
      }
    ]
  };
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

      if (action === 'full') {
        fullUsers = Array.isArray(interaction.data.values) ? interaction.data.values : [];
        halfUsers = halfUsers.filter((id) => !fullUsers.includes(id));
        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: buildPayload(silver, account, fullUsers, halfUsers)
        });
      }

      if (action === 'half') {
        halfUsers = Array.isArray(interaction.data.values) ? interaction.data.values : [];
        fullUsers = fullUsers.filter((id) => !halfUsers.includes(id));
        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: buildPayload(silver, account, fullUsers, halfUsers)
        });
      }

      if (action === 'confirm') {
        const totalShares = fullUsers.length * 1.0 + halfUsers.length * 0.5;
        const fullShare = totalShares > 0 ? Math.floor(silver / totalShares) : 0;
        const halfShare = totalShares > 0 ? Math.floor(fullShare * 0.5) : 0;

        const payouts = [
          ...fullUsers.map((id) => ({ id, amount: fullShare, pct: '100%' })),
          ...halfUsers.map((id) => ({ id, amount: halfShare, pct: '50%' }))
        ];

        const ubToken = process.env.UNBELIEVABOAT_TOKEN?.trim() || '';
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

        async function payUserWithRetry(p, attempt = 0) {
          const ubRes = await fetch(
            `https://unbelievaboat.com/api/v1/guilds/${interaction.guild_id}/users/${p.id}`,
            {
              method: 'PATCH',
              headers: {
                Authorization: ubToken,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                [account]: p.amount,
                reason: 'Guild Content Payout'
              })
            }
          );

          const text = await ubRes.text();

          if (ubRes.status === 429 && attempt < 2) {
            let waitMs = 1500;
            try {
              const parsed = JSON.parse(text);
              if (typeof parsed.retry_after === 'number') {
                waitMs = Math.min(parsed.retry_after + 150, 6000);
              }
            } catch {
              const headerRetry = Number(ubRes.headers.get('retry-after'));
              if (!Number.isNaN(headerRetry) && headerRetry > 0) {
                waitMs = Math.min(headerRetry * 1000 + 150, 6000);
              }
            }
            await sleep(waitMs);
            return payUserWithRetry(p, attempt + 1);
          }

          if (!ubRes.ok) {
            throw new Error(`HTTP ${ubRes.status}: ${text}`);
          }

          return `✅ <@${p.id}> (${p.pct}): **+${p.amount.toLocaleString()}** (${account})`;
        }

        const results = await Promise.all(
          payouts.map(async (p, index) => {
            if (index > 0) {
              await sleep(index * 120);
            }
            try {
              return await payUserWithRetry(p);
            } catch (err) {
              return `❌ <@${p.id}>: Failed (${err.message})`;
            }
          })
        );

        const payerId = interaction.member?.user?.id || interaction.user?.id || 'Unknown';

        await fetch(`https://discord.com/api/v10/channels/${interaction.channel_id}/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bot ${process.env.DISCORD_TOKEN?.trim()}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            content: '✅ **Payout complete!**',
            embeds: [
              {
                title: '💸 Guild Loot Distributed',
                color: 0x2ecc71,
                description:
                  `**Total Pool:** ${silver.toLocaleString()} silver\n` +
                  `**Paid By:** <@${payerId}>\n\n` +
                  results.join('\n'),
                timestamp: new Date().toISOString()
              }
            ]
          })
        });

        return res.status(200).json({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: { content: '✅ Payout complete!', embeds: [], components: [] }
        });
      }
    }

    return res.status(400).send('Unhandled interaction');
  } catch (err) {
    console.error('Handler error:', err);
    return res.status(500).send(`Function error: ${err.message}`);
  }
}