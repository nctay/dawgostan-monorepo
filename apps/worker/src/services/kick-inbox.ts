import { prisma } from "../prisma.js";
import { ingestChatMessage } from "./twitch.js";
import { kickLog } from "@dawgostan/core/kick-api";

let lastCleanupAt = 0;
let activeBatch: Promise<void> | undefined;

// Captured work outlives the source roster; concurrent pollers share one bounded batch.
export function processKickInbox(signal: AbortSignal): Promise<void> {
  if (activeBatch) return activeBatch;
  if (signal.aborted) return Promise.resolve();
  activeBatch = consumeKickInbox(signal).finally(() => { activeBatch = undefined; });
  return activeBatch;
}

async function consumeKickInbox(signal: AbortSignal): Promise<void> {
  const batch = await prisma.kickChatInbox.findMany({ where: { processedAt: null, nextAttemptAt: { lte: new Date() } },
    orderBy: { capturedAt: "asc" }, take: 4, include: { session: { include: { streamer: true } } } });
  for (const row of batch) {
    if (signal.aborted) return;
    try {
      const result = await ingestChatMessage({ platform: "kick", streamerLogin: row.session.streamer.login,
        streamerExternalId: row.session.streamer.twitchUserId, twitchMessageId: row.messageId,
        authorName: row.authorName, authorTwitchId: row.authorId ?? undefined, messageText: row.messageText, postedAt: row.postedAt,
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }, {
        streamerId: row.session.streamerId, streamerExternalId: row.session.streamer.twitchUserId, streamSessionId: row.sessionId,
        startedAt: row.session.startedAt, youtubeDisabledUntil: row.session.streamer.youtubeDisabledUntil,
      });
      if (signal.aborted) return;
      await prisma.kickChatInbox.update({ where: { channelId_messageId: { channelId: row.channelId, messageId: row.messageId } },
        data: result === "retry" ? { nextAttemptAt: new Date(Date.now() + 30_000) } : { processedAt: new Date() } });
    } catch {
      if (signal.aborted) return;
      kickLog("inbox_retry", row.session.streamer.login);
      await prisma.kickChatInbox.update({ where: { channelId_messageId: { channelId: row.channelId, messageId: row.messageId } },
        data: { nextAttemptAt: new Date(Date.now() + 30_000) } });
    }
  }
  if (Date.now() - lastCleanupAt > 3_600_000) {
    await prisma.kickChatInbox.deleteMany({ where: { processedAt: { lt: new Date(Date.now() - 24 * 3_600_000) } } });
    lastCleanupAt = Date.now();
  }
}
