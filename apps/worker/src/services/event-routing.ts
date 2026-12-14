import { archiveChannelDeliveryScope } from "@dawgostan/core";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma.js";
import { privateStreamerLogins } from "../env.js";
import { ignoredChatAuthors } from "./chat-filter.js";
import { eventAccountWindow, eventRosterSchema } from "./archive-event-config.js";
import { enqueueTopicDelivery } from "./topic-delivery.js";

/** Reconcile durable stored posts, including late completions in a closed event window. */
export async function processEventRouting(signal?: AbortSignal): Promise<void> {
  const events = await prisma.archiveEvent.findMany({ where: { startsAt: { not: null }, supersededAt: null }, orderBy: { id: "asc" } });
  for (const event of events) {
    for (const person of eventRosterSchema.parse(event.roster)) {
      if (signal?.aborted) return;
      const scope = `${event.id}:${person.messageThreadId === 0 ? "channel" : person.id}`;
      const bindings = person.accounts.map(account => {
        const window = eventAccountWindow({ startsAt: event.startsAt!, endsAt: event.endsAt }, account);
        return Prisma.sql`(s.platform = ${account.platform}::"StreamPlatform" AND s."twitchUserId" = ${account.externalId}
          AND p."postedAt" >= ${window.startsAt} ${window.endsAt ? Prisma.sql`AND p."postedAt" < ${window.endsAt}` : Prisma.empty})`;
      });
      const posts = await findRoutablePosts(scope, event.chatId, person.messageThreadId, !!person.personalChannel, Prisma.sql`
        (${Prisma.join(bindings, " OR ")}) AND EXISTS (SELECT FROM archive_events e WHERE e.id = ${event.id}
          AND (e."endsAt" IS NULL OR p."postedAt" < e."endsAt"))`);
      for (const post of posts) {
        if (signal?.aborted) return;
        await enqueueTopicDelivery({ scope, destination: { chatId: event.chatId, messageThreadId: person.messageThreadId }, chatPostId: post.id, assetId: post.assetId });
      }
    }
  }
}

/** Independently reconcile stored media in confirmed publication windows. */
export async function processArchiveChannelRouting(signal?: AbortSignal): Promise<void> {
  const channels = await prisma.archiveChannel.findMany({
    where: { sources: { some: { retiredAt: null } } }, orderBy: { chatId: "asc" }, select: { chatId: true },
  });
  for (const { chatId } of channels) {
    if (signal?.aborted) return;
    const posts = await findRoutablePosts(archiveChannelDeliveryScope, chatId, 0, true, Prisma.sql`
      EXISTS (SELECT FROM archive_channel_sources source WHERE source."chatId" = ${chatId}
        AND source."streamerId" = s.id AND source."retiredAt" IS NULL
        AND p."postedAt" >= source."startsAt" AND (source."endsAt" IS NULL OR p."postedAt" < source."endsAt"))`);
    for (const post of posts) {
      if (signal?.aborted) return;
      await enqueueTopicDelivery({ scope: archiveChannelDeliveryScope, destination: { chatId, messageThreadId: 0 },
        chatPostId: post.id, assetId: post.assetId });
    }
  }
}

function findRoutablePosts(scope: string, chatId: string, messageThreadId: number, chronological: boolean, binding: Prisma.Sql) {
  // Permission predicates precede DISTINCT: a private first reference cannot hide a public one.
  return prisma.$queryRaw<Array<{ id: string; assetId: string }>>`
    SELECT selected.id, selected."assetId" FROM (
    SELECT DISTINCT ON (p."assetId") p.id, p."assetId", p."postedAt"
    FROM chat_posts p JOIN stream_sessions session ON session.id = p."streamSessionId"
    JOIN streamers s ON s.id = session."streamerId" JOIN assets a ON a.id = p."assetId"
    WHERE ${binding}
      AND p.status = 'stored' AND NOT p."skipTelegramPublic"
      AND lower(btrim(p."authorName")) <> ALL(${[...ignoredChatAuthors]}::text[])
      AND lower(s.login) <> ALL(${[...privateStreamerLogins]}::text[])
      AND a.status = 'stored' AND a.visibility = 'public' AND a."deletedAt" IS NULL
      AND a."storageProvider" = 'telegram' AND a."telegramChatId" IS NOT NULL AND a."telegramChatId" <> '' AND a."telegramMessageId" > 0
      AND NOT EXISTS (SELECT FROM blocked_media b WHERE b."sourceAssetId" = a.id
        OR b."normalizedUrl" IN (p."normalizedUrl", a."normalizedUrl") OR b.sha256 = a.sha256 OR b.sha256 = ANY(a.sha256s))
      AND NOT EXISTS (SELECT FROM topic_deliveries d WHERE d.scope = ${scope} AND d."chatId" = ${chatId}
        AND d."messageThreadId" = ${messageThreadId} AND d."assetId" = a.id
        AND NOT (d.status = 'skipped' AND (NOT d."destinationRetired" OR d.scope = ${archiveChannelDeliveryScope})
          AND d."nextFileOffset" = 0 AND cardinality(d."messageIds") = 0
          AND NOT d."hadUncertainOutcome" AND NOT EXISTS (SELECT FROM topic_delivery_attempts attempt
            WHERE attempt."deliveryId" = d.id AND attempt.status IN ('sending', 'delivered', 'unknown'))))
    ORDER BY p."assetId", p."postedAt", p.id) selected
    ORDER BY ${chronological ? Prisma.sql`selected."postedAt", selected.id` : Prisma.sql`selected."assetId"`} LIMIT 50`;
}
