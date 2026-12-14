import { archivePublicationScope } from "@dawgostan/core";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma.js";
import { privateStreamerLogins } from "../env.js";
import { ignoredChatAuthors } from "./chat-filter.js";
import { eventAccountWindow, eventRosterSchema } from "./archive-event-config.js";
import { enqueueTopicDelivery } from "./topic-delivery.js";

/** Reconcile durable stored posts, including late completions in a closed event window. */
export async function processEventRouting(signal?: AbortSignal): Promise<void> {
  const managed = await prisma.archiveChannel.findMany({ where: { legacyActive: true, legacyEventId: { not: null } }, select: { legacyEventId: true } });
  const events = await prisma.archiveEvent.findMany({ where: {
    startsAt: { not: null }, supersededAt: null, id: { notIn: managed.flatMap(channel => channel.legacyEventId ?? []) },
  }, orderBy: { id: "asc" } });
  for (const event of events) {
    for (const person of eventRosterSchema.parse(event.roster)) {
      if (signal?.aborted) return;
      const scope = `${event.id}:${person.messageThreadId === 0 ? "channel" : person.id}`;
      const bindings = person.accounts.map(account => {
        const window = eventAccountWindow({ startsAt: event.startsAt!, endsAt: event.endsAt }, account);
        return Prisma.sql`(p.platform = ${account.platform}::"StreamPlatform" AND p."externalId" = ${account.externalId}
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
    where: { sources: { some: { retiredAt: null } }, OR: [{ legacy: null }, { legacy: "personal", legacyActive: true }] },
    orderBy: { chatId: "asc" }, select: { chatId: true, legacyEventId: true },
  });
  for (const channel of channels) {
    if (signal?.aborted) return;
    const { chatId } = channel;
    const scope = archivePublicationScope(channel);
    const posts = await findRoutablePosts(scope, chatId, 0, true, Prisma.sql`
      EXISTS (SELECT FROM archive_channel_sources source WHERE source."chatId" = ${chatId}
        AND source."streamerId" = p."streamerId" AND source."retiredAt" IS NULL
        AND p."postedAt" >= source."startsAt" AND (source."endsAt" IS NULL OR p."postedAt" < source."endsAt"))`);
    for (const post of posts) {
      if (signal?.aborted) return;
      await enqueueTopicDelivery({ scope, destination: { chatId, messageThreadId: 0 },
        chatPostId: post.id, assetId: post.assetId });
    }
  }
}

/** Stage small batches in the same persistent queue used for live publication. */
export async function processArchiveBackfills(signal?: AbortSignal): Promise<void> {
  const jobs = await prisma.archiveBackfill.findMany({
    where: { status: "active" }, orderBy: { createdAt: "asc" }, include: { channel: true },
  });
  for (const job of jobs) {
    if (signal?.aborted) return;
    if (job.channel.legacy && !job.channel.legacyActive) continue;
    const scope = archivePublicationScope(job.channel);
    const posts = job.enqueuing ? await findRoutablePosts(scope, job.chatId, 0, true, Prisma.sql`
      p."streamerId" = ANY(${job.streamerIds}::text[]) AND p."postedAt" >= ${job.startsAt} AND p."postedAt" < ${job.endsAt}
      AND EXISTS (SELECT FROM archive_backfill_items i WHERE i."backfillId" = ${job.id} AND i."assetId" = p."assetId")`, true) : [];
    for (const post of posts) {
      if (signal?.aborted) return;
      await enqueueTopicDelivery({ scope, destination: { chatId: job.chatId, messageThreadId: 0 },
        chatPostId: post.id, assetId: post.assetId, backfillId: job.id });
    }
    if (!posts.length) {
      await prisma.archiveBackfill.updateMany({ where: { id: job.id, status: "active", enqueuing: true },
        data: { enqueuing: false } });
      await prisma.archiveBackfill.updateMany({ where: { id: job.id, status: "active", enqueuing: false,
        deliveries: { none: { status: { in: ["pending", "sending"] } } } }, data: { status: "completed" } });
    }
  }
}

function findRoutablePosts(scope: string, chatId: string, messageThreadId: number, chronological: boolean, binding: Prisma.Sql, historical = false) {
  return prisma.$queryRaw<Array<{ id: string; assetId: string }>>`
    SELECT selected.id, selected."assetId" FROM (
    SELECT DISTINCT ON (p."assetId") p.id, p."assetId", p."postedAt"
    FROM archive_routable_posts(${chatId}, ${scope}, ${messageThreadId}::int, ${historical}) p
    WHERE ${binding}
      AND lower(btrim(p."authorName")) <> ALL(${[...ignoredChatAuthors]}::text[])
      AND lower(p.login) <> ALL(${[...privateStreamerLogins]}::text[])
    ORDER BY p."assetId", p."postedAt", p.id) selected
    ORDER BY ${chronological ? Prisma.sql`selected."postedAt", selected.id` : Prisma.sql`selected."assetId"`} LIMIT 50`;
}
