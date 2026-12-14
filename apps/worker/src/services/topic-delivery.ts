import type { Prisma } from "@prisma/client";
import { archiveChannelDeliveryScope, archivePublicationScope } from "@dawgostan/core";
import { env, privateStreamerLogins } from "../env.js";
import { prisma } from "../prisma.js";
import { logServiceAlert } from "../alert-log.js";
import { isIgnoredChatAuthor } from "./chat-filter.js";
import { publicChannelCaption, publicChannelSendLimiter, publicRepeatWindowMs, sendStoredTelegramMediaBatch, telegramMediaGroupMaxItems } from "./telegram-storage.js";
import { eventRosterSchema } from "./archive-event-config.js";

type Destination = { chatId: string; messageThreadId: number };
export type TopicDeliveryInput = { scope: string; destination: Destination; chatPostId: string; assetId: string; backfillId?: string };
const postInclude = { asset: true, streamSession: { include: { streamer: true } } } satisfies Prisma.ChatPostInclude;
type SourcePost = Prisma.ChatPostGetPayload<{ include: typeof postInclude }>;

function eligible(post: SourcePost | null, assetId: string): post is SourcePost & { asset: NonNullable<SourcePost["asset"]> } {
  return !!post && post.assetId === assetId && post.status === "stored" && !post.skipTelegramPublic && !isIgnoredChatAuthor(post.authorName) &&
    !privateStreamerLogins.has(post.streamSession.streamer.login.toLowerCase()) && !!post.asset &&
    post.asset.status === "stored" && post.asset.visibility === "public" && post.asset.storageProvider === "telegram" &&
    !!post.asset.telegramChatId && !!post.asset.telegramMessageId;
}

async function allowedPost(client: Prisma.TransactionClient, chatPostId: string, assetId: string) {
  const post = await client.chatPost.findUnique({ where: { id: chatPostId }, include: postInclude });
  if (!eligible(post, assetId) || post.asset.deletedAt) return null;
  const hashes = [...post.asset.sha256s, ...(post.asset.sha256 ? [post.asset.sha256] : [])];
  const blocked = await client.blockedMedia.findFirst({ where: { OR: [
    { sourceAssetId: assetId }, { normalizedUrl: { in: [post.normalizedUrl, post.asset.normalizedUrl] } },
    ...(hashes.length ? [{ sha256: { in: hashes } }] : []),
  ] }, select: { id: true } });
  return blocked ? null : post;
}

/** scope identifies the caller's deduplication boundary, e.g. `${eventId}:${participantId}`. */
export async function enqueueTopicDelivery(input: TopicDeliveryInput) {
  const { scope, destination: { chatId, messageThreadId }, chatPostId, assetId, backfillId } = input;
  if (!scope.trim() || !/^-100\d+$/.test(chatId) || !Number.isSafeInteger(messageThreadId) || messageThreadId < 0 || messageThreadId > 2_147_483_647) {
    throw new Error("An explicit channel/supergroup chat_id and nonnegative thread key are required");
  }
  const post = await allowedPost(prisma, chatPostId, assetId);
  if (!post) return null;
  return prisma.$transaction(async tx => {
    const rootChannel = messageThreadId === 0;
    if (rootChannel) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${chatId}))`;
    const channel = rootChannel ? await tx.archiveChannel.findUnique({ where: { chatId } }) : null;
    const migrated = channel?.legacyActive && archivePublicationScope(channel) === scope;
    const managedChannel = scope === archiveChannelDeliveryScope || migrated;
    if (backfillId) {
      if (!channel || !managedChannel || (channel.legacy && !channel.legacyActive)) return null;
      const backfill = await tx.archiveBackfill.findFirst({ where: {
        id: backfillId, chatId, status: "active", enqueuing: true, streamerIds: { has: post.streamSession.streamerId },
        startsAt: { lte: post.postedAt }, endsAt: { gt: post.postedAt }, items: { some: { assetId } },
      }, select: { id: true } });
      if (!backfill) return null;
    } else if (managedChannel) {
      if (!rootChannel || channel?.legacy === "original") return null;
      const source = await tx.archiveChannelSource.findFirst({ where: {
        chatId, streamerId: post.streamSession.streamerId, retiredAt: null, startsAt: { lte: post.postedAt },
        OR: [{ endsAt: null }, { endsAt: { gt: post.postedAt } }],
      }, select: { streamerId: true } });
      if (!source) return null;
    }
    await tx.topicDelivery.createMany({ data: [{ scope, chatId, messageThreadId, chatPostId, assetId, backfillId }], skipDuplicates: true });
    const delivery = await tx.topicDelivery.findUniqueOrThrow({
      where: { scope_chatId_messageThreadId_assetId: { scope, chatId, messageThreadId, assetId } },
    });
    // Let a new eligible source claim an asset whose earlier delivery was conclusively unsent.
    if (delivery.status === "skipped") await tx.topicDelivery.updateMany({
      where: { id: delivery.id, status: "skipped", ...(!managedChannel ? { destinationRetired: false } : {}),
        nextFileOffset: 0, messageIds: { isEmpty: true }, hadUncertainOutcome: false,
        attempts: { none: { status: { in: ["sending", "delivered", "unknown"] } } } },
      data: { chatPostId, backfillId: backfillId ?? null, destinationRetired: false, status: "pending", nextAttemptAt: new Date(), lastError: null },
    });
    return tx.topicDelivery.findUniqueOrThrow({ where: { id: delivery.id } });
  });
}

export async function getTopicDelivery(id: string) {
  return prisma.topicDelivery.findUnique({ where: { id }, include: { attempts: { orderBy: [{ startedAt: "asc" }, { id: "asc" }] } } });
}

/** Only a known refusal is retryable without reconciliation. */
export async function retryTopicDelivery(id: string): Promise<boolean> {
  const retried = await prisma.topicDelivery.updateMany({ where: { id, status: "failed", destinationRetired: false },
    data: { status: "pending", nextAttemptAt: new Date(), lastError: null } });
  return retried.count > 0;
}

async function skipRetiredDelivery(tx: Prisma.TransactionClient, id: string) {
  await tx.topicDelivery.updateMany({ where: { id, destinationRetired: true, status: { in: ["pending", "failed"] } },
    data: { status: "skipped", nextAttemptAt: null, lastError: "Destination has been retired" } });
}

/** Operator reconciliation only: Telegram cannot supply an idempotency key for a lost response. */
export async function resolveUnknownTopicDelivery(id: string, result: { outcome: "sent"; messageIds: number[] } | { outcome: "not_sent" }): Promise<boolean> {
  return prisma.$transaction(async tx => {
    const claimed = await tx.topicDelivery.updateMany({ where: { id, status: "unknown" }, data: { status: "unknown" } });
    if (!claimed.count) return false;
    const delivery = await tx.topicDelivery.findUniqueOrThrow({ where: { id }, include: {
      asset: { select: { telegramFileIds: true } }, attempts: { where: { status: "unknown" }, orderBy: { startedAt: "desc" }, take: 1 },
    } });
    const attempt = delivery.attempts[0];
    if (!attempt || attempt.fileOffset !== delivery.nextFileOffset) throw new Error("No unresolved batch at the current file offset");
    if (result.outcome === "not_sent") {
      if (attempt.messageIds.length) throw new Error("This batch already contains confirmed messages; reconcile its full message IDs");
      await tx.topicDelivery.update({ where: { id }, data: { status: "pending", nextAttemptAt: new Date(), lastError: null } });
      await tx.topicDeliveryAttempt.update({ where: { id: attempt.id }, data: { status: "failed", lastError: "Operator confirmed not sent", finishedAt: new Date() } });
      if (delivery.backfillId && delivery.chatId === env.TELEGRAM_PUBLIC_CHANNEL_ID && attempt.fileOffset === 0) {
        await releaseOriginalHistoryClaim(tx, delivery.assetId, attempt.startedAt);
      }
    } else {
      const ids = result.messageIds;
      if (ids.length !== attempt.itemCount || new Set(ids).size !== ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0) ||
          attempt.messageIds.some(known => !ids.includes(known))) throw new Error("Supply every message ID of the uncertain batch, including previously confirmed IDs");
      const next = delivery.nextFileOffset + attempt.itemCount;
      const complete = next >= Math.max(delivery.asset.telegramFileIds.length, 1);
      await tx.topicDelivery.update({ where: { id }, data: { status: complete ? "delivered" : "pending", nextFileOffset: next,
        messageIds: { push: ids }, nextAttemptAt: complete ? null : new Date(), lastError: null } });
      await tx.topicDeliveryAttempt.update({ where: { id: attempt.id }, data: { status: "delivered", messageIds: ids, lastError: null, finishedAt: new Date() } });
      if (delivery.backfillId && delivery.chatId === env.TELEGRAM_PUBLIC_CHANNEL_ID && attempt.fileOffset === 0) {
        await tx.asset.updateMany({ where: { id: delivery.assetId, publicTelegramPublishedAt: attempt.startedAt },
          data: { publicTelegramChatId: delivery.chatId, publicTelegramMessageId: ids[0],
            publicTelegramPublishedAt: new Date(), publicTelegramConfirmedAt: new Date() } });
      }
    }
    if (delivery.destinationRetired) await skipRetiredDelivery(tx, id);
    return true;
  });
}

const sendingAllowed = { OR: [
  { backfillId: null }, { backfill: { status: { in: ["active", "completed"] } } },
] } satisfies Prisma.TopicDeliveryWhereInput;

async function releaseOriginalHistoryClaim(tx: Prisma.TransactionClient, assetId: string, claimedAt: Date) {
  await tx.asset.updateMany({ where: { id: assetId, publicTelegramPublishedAt: claimedAt }, data: { publicTelegramPublishedAt: null } });
}

async function reserveBatch(id: string) {
  return prisma.$transaction(async tx => {
    const target = await tx.topicDelivery.findUnique({ where: { id }, select: { chatId: true } });
    if (!target) return;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${target.chatId}))`;
    const delivery = await tx.topicDelivery.findUnique({ where: { id }, include: { chatPost: { select: { postedAt: true } } } });
    if (!delivery) return;
    const now = new Date();
    const claim = await tx.topicDelivery.updateMany({
      where: { id, status: "pending", nextAttemptAt: { lte: now }, ...sendingAllowed }, data: { status: "sending", nextAttemptAt: null },
    });
    if (!claim.count) return;
    if (delivery.destinationRetired) {
      await tx.topicDelivery.update({ where: { id }, data: { status: "skipped", nextAttemptAt: null, lastError: "Destination has been retired" } });
      return;
    }
    const event = delivery.messageThreadId === 0 && delivery.scope.endsWith(":channel")
      ? await tx.archiveEvent.findUnique({ where: { id: delivery.scope.slice(0, -":channel".length) }, select: { chatId: true, roster: true } }) : null;
    const personalChannel = event?.chatId === delivery.chatId && eventRosterSchema.parse(event.roster).some(person => person.personalChannel);
    if (personalChannel) {
      const staging = await tx.archiveBackfill.findFirst({ where: { chatId: delivery.chatId, enqueuing: true,
        status: { in: ["active", "paused"] }, startsAt: { lte: delivery.chatPost.postedAt } }, select: { id: true } });
      if (staging && delivery.nextFileOffset === 0 && !delivery.hadUncertainOutcome) {
        await tx.topicDelivery.update({ where: { id }, data: { status: "pending", nextAttemptAt: new Date(+now + 5000) } });
        return;
      }
      // Finish started/uncertain media before an older late arrival; otherwise drain oldest first.
      const inFlight = await tx.topicDelivery.findFirst({ where: { scope: delivery.scope, chatId: delivery.chatId,
        id: { not: id }, status: "sending", destinationRetired: false }, select: { id: true, nextAttemptAt: true } });
      const head = inFlight ?? await tx.topicDelivery.findFirst({ where: { scope: delivery.scope, chatId: delivery.chatId, destinationRetired: false,
        status: { in: ["pending", "sending", "failed", "unknown"] } },
        orderBy: [{ hadUncertainOutcome: "desc" }, { nextFileOffset: "desc" }, { chatPost: { postedAt: "asc" } }, { chatPostId: "asc" }, { id: "asc" }], select: { id: true, nextAttemptAt: true } });
      if (head && head.id !== id) {
        await tx.topicDelivery.update({ where: { id }, data: { status: "pending",
          nextAttemptAt: head.nextAttemptAt && head.nextAttemptAt > now ? head.nextAttemptAt : new Date(now.getTime() + (head.nextAttemptAt ? 1100 : 30_000)) } });
        return;
      }
    }
    const post = await allowedPost(tx, delivery.chatPostId, delivery.assetId);
    if (!post) {
      await tx.topicDelivery.update({ where: { id }, data: { status: "skipped", lastError: "Source is no longer eligible for public delivery" } });
      return;
    }
    const group = await tx.topicDeliveryGroup.upsert({ where: { chatId: delivery.chatId },
      create: { chatId: delivery.chatId, nextSendAt: now }, update: {} });
    if (group.nextSendAt > now) {
      await tx.topicDelivery.update({ where: { id }, data: { status: "pending", nextAttemptAt: group.nextSendAt } });
      return;
    }
    const itemCount = Math.min(telegramMediaGroupMaxItems, Math.max(post.asset.telegramFileIds.length, 1) - delivery.nextFileOffset);
    const recent = await tx.topicDeliveryAttempt.findMany({
      where: { delivery: { chatId: delivery.chatId }, startedAt: { gt: new Date(now.getTime() - 60_000) } },
      orderBy: { startedAt: "asc" }, select: { itemCount: true, startedAt: true },
    });
    let used = recent.reduce((total, attempt) => total + attempt.itemCount, 0);
    if (used + itemCount > 20) {
      let retryAt = now;
      for (const attempt of recent) {
        used -= attempt.itemCount;
        retryAt = new Date(attempt.startedAt.getTime() + 60_001);
        if (used + itemCount <= 20) break;
      }
      await tx.topicDelivery.update({ where: { id }, data: { status: "pending", nextAttemptAt: retryAt } });
      return;
    }
    const originalHistory = !!delivery.backfillId && delivery.chatId === env.TELEGRAM_PUBLIC_CHANNEL_ID && delivery.nextFileOffset === 0;
    if (originalHistory) {
      if (post.asset.publicTelegramChatId === delivery.chatId && (post.asset.publicTelegramConfirmedAt || post.asset.publicTelegramMessageId)) {
        await tx.topicDelivery.update({ where: { id }, data: { status: "skipped", lastError: "Already published to the original channel" } });
        return;
      }
      const claim = await tx.asset.updateMany({ where: { id: post.asset.id, OR: [
        { publicTelegramPublishedAt: null }, { publicTelegramPublishedAt: { lte: new Date(+now - publicRepeatWindowMs) } },
      ] }, data: { publicTelegramPublishedAt: now } });
      if (!claim.count) {
        await tx.topicDelivery.update({ where: { id }, data: { status: "pending", nextAttemptAt: new Date(+now + 30_000) } });
        return;
      }
    }
    const attempt = await tx.topicDeliveryAttempt.create({ data: { deliveryId: id, fileOffset: delivery.nextFileOffset, itemCount, startedAt: now } });
    await tx.topicDeliveryGroup.update({ where: { chatId: delivery.chatId }, data: { nextSendAt: new Date(now.getTime() + 1100) } });
    const caption = publicChannelCaption({ ...post, streamerLogin: post.streamSession.streamer.login,
      sourcePlatform: post.streamSession.streamer.platform, streamStartedAt: post.streamSession.startedAt }, { omitStreamerTag: personalChannel });
    return { delivery, attempt, asset: post.asset, caption, originalHistory };
  });
}

async function recoverAbandonedBatches() {
  const cutoff = new Date(Date.now() - 120_000);
  const abandoned = await prisma.topicDelivery.findMany({ where: { status: "sending", attempts: { some: { status: "sending", startedAt: { lte: cutoff } } } }, select: { id: true } });
  for (const { id } of abandoned) {
    await prisma.$transaction(async tx => {
      const lastError = "Worker stopped before recording the Telegram result";
      const claimed = await tx.topicDelivery.updateMany({ where: { id, status: "sending", attempts: { some: { status: "sending", startedAt: { lte: cutoff } } } }, data: { status: "unknown", hadUncertainOutcome: true, nextAttemptAt: null, lastError } });
      if (claimed.count) await tx.topicDeliveryAttempt.updateMany({ where: { deliveryId: id, status: "sending" }, data: { status: "unknown", finishedAt: new Date(), lastError } });
    });
  }
}

async function startArchiveChannelSend(where: Prisma.TopicDeliveryWhereInput, chatId: string, signal: AbortSignal,
  send: () => ReturnType<typeof sendStoredTelegramMediaBatch>) {
  let request: ReturnType<typeof sendStoredTelegramMediaBatch> | undefined;
  try {
    await prisma.$transaction(async tx => {
      // Share the stop action's lock up to dispatch, without keeping it during the Telegram round trip.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${chatId}))`;
      const active = await tx.topicDelivery.findFirst({ where: { ...where, destinationRetired: false, ...sendingAllowed }, select: { id: true } });
      if (!active || signal.aborted) return;
      request = send();
      void request.catch(() => {});
    });
  } catch (error) {
    // The transaction only reads. Once dispatch starts, record its Telegram result even if the lock transaction fails.
    if (!request) throw error;
  }
  return request && { request };
}

export async function processTopicDeliveries(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await recoverAbandonedBatches();
  while (!signal?.aborted) {
    const candidate = await prisma.topicDelivery.findFirst({ where: { status: "pending", nextAttemptAt: { lte: new Date() }, ...sendingAllowed },
      orderBy: [{ nextAttemptAt: "asc" }, { createdAt: "asc" }, { id: "asc" }], select: { id: true } });
    if (!candidate) return;
    const batch = await reserveBatch(candidate.id);
    if (!batch) continue;
    const sendingWhere = { id: batch.delivery.id, status: "sending", attempts: { some: { id: batch.attempt.id, status: "sending" } } } satisfies Prisma.TopicDeliveryWhereInput;
    let messageIds: number[];
    const managedChannel = batch.delivery.messageThreadId === 0;
    try {
      const requestSignal = AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
      const send = () => sendStoredTelegramMediaBatch(batch.delivery.chatId, batch.asset, batch.caption, batch.delivery.nextFileOffset,
        { messageThreadId: batch.delivery.messageThreadId || undefined, signal: requestSignal });
      const start = () => signal?.aborted ? Promise.resolve(undefined) : managedChannel
        ? startArchiveChannelSend(sendingWhere, batch.delivery.chatId, requestSignal, send) : Promise.resolve({ request: send() });
      const started = batch.delivery.backfillId && batch.delivery.chatId === env.TELEGRAM_PUBLIC_CHANNEL_ID
        ? await publicChannelSendLimiter.schedule(async () => {
          const dispatch = await start();
          return dispatch && { request: Promise.resolve(await dispatch.request) };
        }) : await start();
      if (!started) {
        await prisma.$transaction(async tx => {
          const claimed = await tx.topicDelivery.updateMany({ where: sendingWhere, data: { status: "pending", nextAttemptAt: new Date() } });
          if (claimed.count) await tx.topicDeliveryAttempt.update({ where: { id: batch.attempt.id }, data: { status: "failed", lastError: "Cancelled before request", finishedAt: new Date() } });
          if (claimed.count && batch.originalHistory) await releaseOriginalHistoryClaim(tx, batch.asset.id, batch.attempt.startedAt);
          if (managedChannel) await skipRetiredDelivery(tx, candidate.id);
        });
        continue;
      }
      const sent = await started.request;
      messageIds = sent.message_ids ?? [sent.message_id];
      if (messageIds.length !== batch.attempt.itemCount || new Set(messageIds).size !== messageIds.length || messageIds.some(id => !Number.isSafeInteger(id) || id <= 0)) {
        messageIds = [...new Set(messageIds.filter(id => Number.isSafeInteger(id) && id > 0))];
        await prisma.$transaction(async tx => {
          const claimed = await tx.topicDelivery.updateMany({ where: sendingWhere, data: { status: "unknown", hadUncertainOutcome: true, lastError: "Incomplete Telegram acknowledgement" } });
          if (claimed.count) await tx.topicDeliveryAttempt.update({ where: { id: batch.attempt.id }, data: { status: "unknown", messageIds, finishedAt: new Date(), lastError: "Incomplete Telegram acknowledgement" } });
        });
        continue;
      }
    } catch (error) {
      const api = error as { error_code?: number; parameters?: { retry_after?: number } } | null;
      const definiteRefusal = !!api?.error_code && api.error_code >= 400 && api.error_code < 500;
      const rateLimited = api?.error_code === 429;
      const seconds = api?.parameters?.retry_after;
      const retryAt = new Date(Date.now() + (typeof seconds === "number" && Number.isFinite(seconds) ? Math.max(1, seconds) : 30) * 1000);
      const lastError = definiteRefusal ? `Telegram refused request (${api!.error_code})` : "Telegram result is uncertain";
      await prisma.$transaction(async tx => {
        if (rateLimited) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${batch.delivery.chatId}))`;
        const claimed = await tx.topicDelivery.updateMany({ where: sendingWhere, data: {
          status: rateLimited ? "pending" : definiteRefusal ? "failed" : "unknown", nextAttemptAt: rateLimited ? retryAt : null, lastError,
          ...(!definiteRefusal ? { hadUncertainOutcome: true } : {}),
        } });
        if (claimed.count) await tx.topicDeliveryAttempt.update({ where: { id: batch.attempt.id }, data: {
          status: definiteRefusal ? "failed" : "unknown", lastError, finishedAt: new Date(),
        } });
        if (claimed.count && batch.originalHistory && definiteRefusal) await releaseOriginalHistoryClaim(tx, batch.asset.id, batch.attempt.startedAt);
        if (managedChannel && definiteRefusal) await skipRetiredDelivery(tx, candidate.id);
        if (rateLimited) {
          await tx.topicDeliveryGroup.updateMany({ where: { chatId: batch.delivery.chatId, nextSendAt: { lt: retryAt } }, data: { nextSendAt: retryAt } });
        }
      });
      logServiceAlert({ code: rateLimited ? "topic_delivery_rate_limited" : definiteRefusal ? "topic_delivery_refused" : "topic_delivery_unknown",
        component: "telegram", title: "Доставка в тему не подтверждена", error,
        details: { deliveryId: batch.delivery.id, chatId: batch.delivery.chatId, messageThreadId: batch.delivery.messageThreadId, fileOffset: batch.attempt.fileOffset } });
      continue;
    }
    const next = batch.delivery.nextFileOffset + batch.attempt.itemCount;
    await prisma.$transaction(async tx => {
      const complete = next >= Math.max(batch.asset.telegramFileIds.length, 1);
      const claimed = await tx.topicDelivery.updateMany({ where: sendingWhere, data: {
        status: complete ? "delivered" : "pending", nextFileOffset: next, messageIds: { push: messageIds },
        nextAttemptAt: complete ? null : new Date(), lastError: null,
      } });
      if (claimed.count) await tx.topicDeliveryAttempt.update({ where: { id: batch.attempt.id }, data: { status: "delivered", messageIds, finishedAt: new Date() } });
      if (claimed.count && batch.originalHistory) await tx.asset.updateMany({
        where: { id: batch.asset.id, publicTelegramPublishedAt: batch.attempt.startedAt },
        data: { publicTelegramChatId: batch.delivery.chatId, publicTelegramMessageId: messageIds[0],
          publicTelegramPublishedAt: new Date(), publicTelegramConfirmedAt: new Date() },
      });
      if (managedChannel && !complete) await skipRetiredDelivery(tx, candidate.id);
    });
  }
}
