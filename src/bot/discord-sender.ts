import fs from 'node:fs';
import path from 'node:path';
import type { ActionRowBuilder, ButtonBuilder, REST } from 'discord.js';

export type DiscordActionRows = ActionRowBuilder<ButtonBuilder>[];

export interface SendMessageOptions {
  components?: DiscordActionRows;
  suppressEmbeds?: boolean;
}

export interface MessageSender {
  sendMessage(
    chatId: string,
    text: string,
    options?: SendMessageOptions,
  ): Promise<void>;
  sendPhoto(
    chatId: string,
    filePath: string,
    caption: string,
    options?: Pick<SendMessageOptions, 'components'>,
  ): Promise<void>;
}

const DISCORD_MAX_MESSAGE_LENGTH = 2000;
const DISCORD_SUPPRESS_EMBEDS_FLAG = 1 << 2;

export function truncateDiscordMessage(text: string): string {
  if (text.length <= DISCORD_MAX_MESSAGE_LENGTH) {
    return text;
  }
  return `${text.slice(0, DISCORD_MAX_MESSAGE_LENGTH - 15)}\n...(terpotong)`;
}

/**
 * Lazy Discord REST API sender for the one-shot cron worker.
 * Does NOT open a WebSocket Gateway connection and only loads `discord.js`
 * when a message actually needs to be delivered.
 */
export function createDiscordRestSender(token: string): MessageSender {
  let restModulePromise: Promise<{
    rest: REST;
    routes: typeof import('discord.js').Routes;
  }> | null = null;

  const getRest = () => {
    if (!restModulePromise) {
      restModulePromise = import('discord.js').then(({ REST, Routes }) => ({
        rest: new REST({ version: '10' }).setToken(token),
        routes: Routes,
      }));
    }
    return restModulePromise;
  };

  return {
    async sendMessage(
      chatId: string,
      text: string,
      options?: SendMessageOptions,
    ): Promise<void> {
      const { rest, routes } = await getRest();
      const body: Record<string, unknown> = {
        content: truncateDiscordMessage(text),
      };
      if (options?.components && options.components.length > 0) {
        body.components = options.components.map((row) => row.toJSON());
      }
      if (options?.suppressEmbeds) {
        body.flags = DISCORD_SUPPRESS_EMBEDS_FLAG;
      }
      await rest.post(routes.channelMessages(chatId), { body });
    },

    async sendPhoto(
      chatId: string,
      filePath: string,
      caption: string,
      options?: Pick<SendMessageOptions, 'components'>,
    ): Promise<void> {
      const { rest, routes } = await getRest();
      const data = fs.readFileSync(filePath);
      const body: Record<string, unknown> = {
        content: truncateDiscordMessage(caption),
      };
      if (options?.components && options.components.length > 0) {
        body.components = options.components.map((row) => row.toJSON());
      }
      await rest.post(routes.channelMessages(chatId), {
        body,
        files: [
          {
            name: path.basename(filePath),
            data,
            contentType: 'image/png',
          },
        ],
      });
    },
  };
}
