import { Bot } from "grammy";
import { telegramFetch } from "@dawgostan/core/telegram-fetch";
import { z } from "zod";
import { env } from "../env.js";
import { KickApi } from "@dawgostan/core/kick-api";
import type { ArchiveEventConfig } from "./archive-event-config.js";

/** Read-only preflight: verify exact account IDs and the existing destination publisher. */
export async function verifyEventDestinations(config: ArchiveEventConfig): Promise<void> {
  const accounts = config.roster.flatMap(person => person.accounts).filter(account => !account.validUntil);
  const signal = AbortSignal.timeout(60_000);
  const json = async (url: string, init?: RequestInit): Promise<unknown> => {
    const response = await fetch(url, { ...init, signal });
    if (!response.ok) throw new Error(`Account verification failed: HTTP ${response.status}`);
    return response.json();
  };
  const twitch = accounts.filter(account => account.platform === "twitch");
  if (twitch.length) {
    if (!env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) throw new Error("Twitch API credentials are required to verify event accounts");
    const token = z.object({ access_token: z.string().min(1) }).parse(await json("https://id.twitch.tv/oauth2/token", {
      method: "POST", body: new URLSearchParams({ client_id: env.TWITCH_CLIENT_ID, client_secret: env.TWITCH_CLIENT_SECRET, grant_type: "client_credentials" }),
    }));
    for (let offset = 0; offset < twitch.length; offset += 100) {
      const page = twitch.slice(offset, offset + 100);
      const params = new URLSearchParams(page.map(account => ["login", account.login]));
      const users = z.object({ data: z.array(z.object({ id: z.string(), login: z.string() })) }).parse(await json(`https://api.twitch.tv/helix/users?${params}`, {
        headers: { "Client-ID": env.TWITCH_CLIENT_ID, Authorization: `Bearer ${token.access_token}` },
      }));
      for (const account of page) if (!users.data.some(user => user.id === account.externalId && user.login.toLowerCase() === account.login)) {
        throw new Error(`Twitch identity mismatch: ${account.login}`);
      }
    }
  }
  const kick = new KickApi(fetch, signal);
  for (const account of accounts.filter(account => account.platform !== "twitch")) {
    if (account.platform === "kick") {
      const channel = await kick.channel(account.login);
      if (`kick:${channel.id}` !== account.externalId || channel.login !== account.login) throw new Error(`Kick identity mismatch: ${account.login}`);
    } else {
      const profile = z.object({ profile: z.object({ userId: z.string(), nickname: z.string() }) }).parse(await json(
        `https://profiles-service.w.tv/api/v1/profiles/by-nickname/${encodeURIComponent(account.login)}?user_lang=en&platform=web`,
        { headers: { Accept: "application/json", Referer: `https://w.tv/${account.login}`, "User-Agent": "Mozilla/5.0" } },
      ));
      if (`wtv:${profile.profile.userId}` !== account.externalId || profile.profile.nickname.toLowerCase() !== account.login) throw new Error(`W.tv identity mismatch: ${account.login}`);
    }
  }
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is required to verify the destination publisher");
  const bot = new Bot(env.TELEGRAM_BOT_TOKEN, { client: { fetch: telegramFetch, timeoutSeconds: 20 } });
  const telegramSignal = signal as Parameters<typeof bot.api.getMe>[0];
  try {
    const chat = await bot.api.getChat(config.chatId, telegramSignal);
    const channelFeed = config.roster.every(person => person.messageThreadId === 0);
    if (channelFeed ? chat.type !== "channel" : chat.type !== "supergroup" || !chat.is_forum) throw new Error("The event destination type does not match the delivery mode");
    const me = await bot.api.getMe(telegramSignal);
    const member = await bot.api.getChatMember(config.chatId, me.id, telegramSignal);
    if (member.status !== "creator" && (member.status !== "administrator" || (channelFeed ? !member.can_post_messages : !member.can_manage_topics))) throw new Error("The publisher bot lacks posting or topic permissions");
  } catch {
    // grammY error objects include request URLs containing the bot token.
    throw new Error("Publisher verification failed: check destination type and bot posting/topic permissions");
  }
}
