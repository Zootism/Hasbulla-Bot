require('dotenv').config();

const commands = [
  {
    name: 'payout',
    description: 'Calculate and distribute guild loot payouts (Cash only)',
    options: [
      {
        name: 'silver',
        description: 'Total silver pool to split',
        type: 4, // INTEGER
        required: true,
        min_value: 1
      },
      {
        name: 'account',
        description: 'Destination account (Cash only)',
        type: 3, // STRING
        required: true,
        choices: [{ name: 'Cash', value: 'cash' }]
      },
      {
        name: 'image',
        description: 'Optional screenshot #1 to scan player usernames',
        type: 11, // ATTACHMENT
        required: false
      },
      {
        name: 'image2',
        description: 'Optional screenshot #2 to scan additional player usernames',
        type: 11, // ATTACHMENT
        required: false
      },
      {
        name: 'image3',
        description: 'Optional screenshot #3 to scan additional player usernames',
        type: 11, // ATTACHMENT
        required: false
      }
    ]
  },
  {
    name: 'undo',
    description: 'Reverse the most recent guild cash payout (requires @payout)'
  },
  {
    name: 'siphoned',
    description: 'Guild siphoned energy log tools',
    options: [
      {
        name: 'logs',
        description: 'Upload a siphoned energy .txt log file and record totals',
        type: 1, // SUB_COMMAND
        options: [
          {
            name: 'file',
            description: 'In-game siphoned energy export (.txt)',
            type: 11, // ATTACHMENT
            required: true
          }
        ]
      }
    ]
  }
];

async function registerCommands() {
  const appId = (process.env.DISCORD_APPLICATION_ID || process.env.APP_ID || '').trim();
  const token = (process.env.DISCORD_TOKEN || '').trim();
  const guildId = (process.env.DISCORD_GUILD_ID || process.env.GUILD_ID || '').trim();

  if (!appId || !token) {
    console.error('Missing DISCORD_APPLICATION_ID (or APP_ID) or DISCORD_TOKEN in .env');
    process.exit(1);
  }

  const url = guildId
    ? `https://discord.com/api/v10/applications/${appId}/guilds/${guildId}/commands`
    : `https://discord.com/api/v10/applications/${appId}/commands`;

  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bot ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commands)
  });

  const data = await res.json();
  if (!res.ok) {
    console.error('Failed to register commands:', res.status, JSON.stringify(data, null, 2));
    process.exit(1);
  }

  console.log(`Registered /payout, /undo, and /siphoned logs (${guildId ? `guild ${guildId}` : 'global'}).`);
}

registerCommands();require('dotenv').config();

const commands = [
  {
    name: 'payout',
    description: 'Calculate and distribute guild loot payouts (Cash only)',
    options: [
      {
        name: 'silver',
        description: 'Total silver pool to split',
        type: 4, // INTEGER
        required: true,
        min_value: 1
      },
      {
        name: 'account',
        description: 'Destination account (Cash only)',
        type: 3, // STRING
        required: true,
        choices: [{ name: 'Cash', value: 'cash' }]
      },
      {
        name: 'image',
        description: 'Optional screenshot #1 to scan player usernames',
        type: 11, // ATTACHMENT
        required: false
      },
      {
        name: 'image2',
        description: 'Optional screenshot #2 to scan additional player usernames',
        type: 11, // ATTACHMENT
        required: false
      },
      {
        name: 'image3',
        description: 'Optional screenshot #3 to scan additional player usernames',
        type: 11, // ATTACHMENT
        required: false
      }
    ]
  },
  {
    name: 'undo',
    description: 'Reverse the most recent guild cash payout (requires @payout)'
  },
  {
    name: 'siphoned',
    description: 'Guild siphoned energy log tools',
    options: [
      {
        name: 'logs',
        description: 'Upload a siphoned energy .txt log file and record totals',
        type: 1, // SUB_COMMAND
        options: [
          {
            name: 'file',
            description: 'In-game siphoned energy export (.txt)',
            type: 11, // ATTACHMENT
            required: true
          }
        ]
      }
    ]
  }
];

async function registerCommands() {
  const appId = (process.env.DISCORD_APPLICATION_ID || process.env.APP_ID || '').trim();
  const token = (process.env.DISCORD_TOKEN || '').trim();
  const guildId = (process.env.DISCORD_GUILD_ID || process.env.GUILD_ID || '').trim();

  if (!appId || !token) {
    console.error('Missing DISCORD_APPLICATION_ID (or APP_ID) or DISCORD_TOKEN in .env');
    process.exit(1);
  }

  const url = guildId
    ? `https://discord.com/api/v10/applications/${appId}/guilds/${guildId}/commands`
    : `https://discord.com/api/v10/applications/${appId}/commands`;

  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bot ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commands)
  });

  const data = await res.json();
  if (!res.ok) {
    console.error('Failed to register commands:', res.status, JSON.stringify(data, null, 2));
    process.exit(1);
  }

  console.log(`Registered /payout, /undo, and /siphoned logs (${guildId ? `guild ${guildId}` : 'global'}).`);
}

registerCommands();require('dotenv').config();

const commands = [
  {
    name: 'payout',
    description: 'Calculate and distribute guild loot payouts (Cash only)',
    options: [
      {
        name: 'silver',
        description: 'Total silver pool to split',
        type: 4, // INTEGER
        required: true,
        min_value: 1
      },
      {
        name: 'account',
        description: 'Destination account (Cash only)',
        type: 3, // STRING
        required: true,
        choices: [{ name: 'Cash', value: 'cash' }]
      },
      {
        name: 'image',
        description: 'Optional screenshot #1 to scan player usernames',
        type: 11, // ATTACHMENT
        required: false
      },
      {
        name: 'image2',
        description: 'Optional screenshot #2 to scan additional player usernames',
        type: 11, // ATTACHMENT
        required: false
      },
      {
        name: 'image3',
        description: 'Optional screenshot #3 to scan additional player usernames',
        type: 11, // ATTACHMENT
        required: false
      }
    ]
  },
  {
    name: 'undo',
    description: 'Reverse the most recent guild cash payout (requires @payout)'
  }
];

async function registerCommands() {
  const appId = (process.env.DISCORD_APPLICATION_ID || process.env.APP_ID || '').trim();
  const token = (process.env.DISCORD_TOKEN || '').trim();
  const guildId = (process.env.DISCORD_GUILD_ID || process.env.GUILD_ID || '').trim();

  if (!appId || !token) {
    console.error('Missing DISCORD_APPLICATION_ID (or APP_ID) or DISCORD_TOKEN in .env');
    process.exit(1);
  }

  const url = guildId
    ? `https://discord.com/api/v10/applications/${appId}/guilds/${guildId}/commands`
    : `https://discord.com/api/v10/applications/${appId}/commands`;

  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bot ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commands)
  });

  const data = await res.json();
  if (!res.ok) {
    console.error('Failed to register commands:', res.status, JSON.stringify(data, null, 2));
    process.exit(1);
  }

  console.log(`Registered /payout and /undo commands (${guildId ? `guild ${guildId}` : 'global'}).`);
}

registerCommands();
