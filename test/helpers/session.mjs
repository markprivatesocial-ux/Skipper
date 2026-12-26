import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { getVoiceConnection, VoiceConnectionStatus } from '@discordjs/voice';
import { Collection } from 'discord.js';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'skipper-session-'));
process.env.SKIPPER_DATA_DIR = folder;
after(() => fs.rmSync(folder, { recursive: true, force: true }));
const { joinFor } = await import('../../src/session.js');
const { storeFor } = await import('../../src/store.js');

let id = 0;
export async function join(t, voice = false) {
  const guild = {
    id: String(++id), channels: { cache: new Map() },
    voiceAdapterCreator: () => ({ sendPayload: () => true, destroy() {} }),
  };
  const channel = { guild, id: '10', joinable: true, speakable: true, members: new Collection() };
  guild.channels.cache.set(channel.id, channel);
  storeFor(guild.id).set({ voice });
  const messages = [];
  const pending = joinFor({ voice: { channel } }, {
    send(view) {
      messages.push(view);
      return { edit: (next) => messages.push(next), delete() {} };
    },
  });
  await Promise.resolve();
  const connection = getVoiceConnection(guild.id);
  t.after(() => { if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy(); });
  connection.state = { ...connection.state, status: VoiceConnectionStatus.Ready };
  return { session: await pending, messages, channel };
}
