require('dotenv').config();

const commands = [
  {
    name: 'payout',
    description: 'Calculate and distribute guild loot via UnbelievaBoat',
    default_member_permissions: String(1 << 28), // ManageRoles
    options: [
      {
        name: 'silver',
        description: 'Total silver made during the content',
        type: 4, // INTEGER
        required: true,
        min_value: 1
      },
      {
        name: 'account',
        description: 'Where to deposit the silver (defaults to Cash)',
        type: 3, // STRING
        required: false,
        choices: [
          { name: 'Cash', value: 'cash' },
          { name: 'Bank', value: 'bank' }
        ]
      }
    ]
  }
];

async function register() {
  const url = `https://discord.com/api/v10/applications/${process.env.CLIENT_ID}/guilds/${process.env.GUILD_ID}/commands`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bot ${process.env.DISCORD_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commands)
  });

  if (!res.ok) {
    console.error('Failed to register:', await res.text());
    process.exit(1);
  }
  console.log('✅ Slash command registered!');
}

register();