import type { Prisma, StreamPlatform } from "@prisma/client";
import { env, twitchChannels, wtvChannels, kickChannels } from "../env.js";
import { prisma } from "../prisma.js";

export function isOriginalPublicSource(login: string, platform: StreamPlatform = "twitch"): boolean {
  const channels = platform === "kick" ? kickChannels : platform === "wtv" ? wtvChannels : twitchChannels;
  return channels.includes(login.toLowerCase());
}

export type OriginalSource = { streamerLogin: string; sourcePlatform?: StreamPlatform; streamerId?: string; postedAt?: Date };

export async function mayPublishOriginal(source: OriginalSource, client: Pick<Prisma.TransactionClient, "archiveChannel"> = prisma): Promise<boolean> {
  const chatId = env.TELEGRAM_PUBLIC_CHANNEL_ID;
  if (!chatId) return false;
  const postedAt = source.postedAt ?? new Date();
  const channel = await client.archiveChannel.findFirst({
    where: { chatId, legacy: "original", legacyActive: true },
    select: { sources: { where: {
      ...(source.streamerId ? { streamerId: source.streamerId } : { streamer: {
        platform: source.sourcePlatform ?? "twitch", login: source.streamerLogin.toLowerCase(),
      } }),
      startsAt: { lte: postedAt }, retiredAt: null, OR: [{ endsAt: null }, { endsAt: { gt: postedAt } }],
    }, select: { id: true }, take: 1 } },
  });
  return channel ? channel.sources.length > 0 : isOriginalPublicSource(source.streamerLogin, source.sourcePlatform);
}

export async function beginOriginalPublication<T>(source: OriginalSource, send: () => Promise<T>) {
  const chatId = env.TELEGRAM_PUBLIC_CHANNEL_ID;
  if (!chatId) return null;
  let request: Promise<T> | undefined;
  try {
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${chatId}))`;
      if (!await mayPublishOriginal(source, tx)) return;
      request = send();
      void request.catch(() => {});
    });
  } catch (error) {
    // The transaction admits the request using the same lock as publication settings.
    if (!request) throw error;
  }
  return request ? { request } : null;
}
