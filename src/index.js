import { ActivityType, Client, Events, GatewayIntentBits, OAuth2Scopes, PermissionFlagsBits } from 'discord.js';
import { config } from './config.js';
import { definitions, handleInteraction } from './commands.js';
import { replaceHelper, startHelper, stopHelper } from './helper.js';
import { allSessions, getSession } from './session.js';
import { storeFor } from './store.js';
import { startSync, stopReading } from './sync.js';
import { startTailscale } from './tailscale.js';
import { warmUpAudio } from './audio.js';
import { loadTranscriber } from './voice/transcriber.js';
import { startWindow } from './window-server.js';
import { updateYtdlp } from './ytdlp-install.js';

// Skipper.exe reads lines that start with "@" to know what to show in its window.
const inApp = process.env.SKIPPER_APP === '1';
const tellApp = (line) => { if (inApp) console.log(`@${line}`); };

if (!config.token) {
  if (inApp) { tellApp('needtoken'); process.exit(1); }
  console.error('There\'s no bot token yet. Run "npm run setup" first.');
  process.exit(1);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  presence: { activities: [{ name: '/play', type: ActivityType.Listening }] },
});

const register = (guild) => guild.commands.set(definitions)
  .catch((error) => console.error(`Couldn't add commands to ${guild.name}: ${error.message}`));

client.once(Events.ClientReady, async () => {
  const invite = client.generateInvite({
    scopes: [OAuth2Scopes.Bot, OAuth2Scopes.ApplicationsCommands],
    permissions: [
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks,
      PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak, PermissionFlagsBits.UseVAD,
    ],
  });
  await startWindow(client).catch((error) => console.error(`The Discord window is off: ${error.message}`));
  startTailscale().catch(() => {});
  await Promise.all(client.guilds.cache.map(register));
  startSync(() => client.guilds.cache.map((g) => storeFor(g.id)));
  tellApp(`invite ${invite}`);
  tellOnline();
  // If voice commands are on somewhere, load the speech model now so it's ready when someone joins.
  if (client.guilds.cache.some((g) => storeFor(g.id).settings.voice)) loadTranscriber().catch(() => {});
  if (inApp) return;
  console.log(`\n${client.user.username} is online in ${client.guilds.cache.size} server(s).`);
  console.log(`Add it to a server with this link:\n\n  ${invite}\n\nLeave this window open. Press Ctrl+C to stop the bot.\n`);
});
const tellOnline = () => tellApp(`online ${client.guilds.cache.size}`);
client.on(Events.GuildCreate, (guild) => { register(guild); tellOnline(); });
client.on(Events.GuildDelete, tellOnline);
client.on(Events.InteractionCreate, handleInteraction);
client.on(Events.VoiceStateUpdate, (before, after) => {
  if (before.channelId !== after.channelId) getSession(after.guild.id)?.checkAlone();
});
client.on(Events.Error, (error) => console.error('Discord:', error.message));
process.on('uncaughtException', (error) => console.error('Unexpected problem:', error)); // one hiccup shouldn't end everyone's music
process.on('unhandledRejection', (error) => console.error('Unexpected problem:', error));

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  const sessions = allSessions();
  for (const session of sessions) session.leave();
  stopHelper();
  stopReading();
  // Give the player messages a moment to be removed, so no dead buttons stay behind.
  await Promise.race([Promise.all(sessions.map((s) => s.cleaned)), new Promise((r) => { setTimeout(r, 1500); })]);
  await client.destroy();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
if (inApp) process.stdin.resume().on('end', shutdown).on('error', shutdown); // the window was closed

startHelper();
warmUpAudio();
const update = () => updateYtdlp().then((changed) => { if (changed) replaceHelper(); }).catch((error) => console.error(`Couldn't check for a yt-dlp update: ${error.message}`));
update();
setInterval(update, 24 * 60 * 60_000).unref();

client.login(config.token).catch((error) => {
  if (inApp && error.code === 'TokenInvalid') {
    tellApp('badtoken Discord doesn\'t accept this token anymore. Reset it on the Bot page, copy the new one, and paste it here.');
    process.exit(1);
  }
  console.error(error.code === 'TokenInvalid'
    ? 'Discord rejected the bot token. Copy a new one from the Developer Portal, then run "npm run setup" to replace it.'
    : `Couldn't connect to Discord: ${error.message}`);
  process.exit(1);
});
