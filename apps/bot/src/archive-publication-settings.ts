import { archivePublicationScope, parseWtvChannel } from "@dawgostan/core";
import type { Prisma } from "@prisma/client";
import { env, privateStreamerLogins } from "./env.js";
import { prisma } from "./prisma.js";
import { activeArchiveAccounts, baselineLogins } from "./twitch-collection.js";

type Destination = { chatId: string; title: string; username: string | null };
export type PublicationChange = { kind: "sources"; streamerIds: string[] } | { kind: "finish" } | { kind: "disable" };

async function isReservedDestination(tx: Prisma.TransactionClient, chatId: string): Promise<boolean> {
  const configuredChannels = [env.TELEGRAM_STORAGE_CHAT_ID, env.TELEGRAM_PUBLIC_CHANNEL_ID,
    env.TELEGRAM_DELETED_CHANNEL_ID, env.TELEGRAM_CONVERTER_TEST_CHANNEL_ID];
  return configuredChannels.some(id => id?.trim() === chatId) ||
    !!await tx.archiveEvent.findFirst({ where: { chatId }, select: { id: true } });
}

export async function connectPublicationChannel(destination: Destination, adminId: number) {
  return prisma.$transaction(async tx => {
    const { chatId } = destination;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${chatId}))`;
    const existing = await tx.archiveChannel.findUnique({ where: { chatId } });
    if (existing) return !existing.legacy || existing.legacyActive ? existing : null;
    if (await isReservedDestination(tx, chatId)) return null;
    const channel = await tx.archiveChannel.create({ data: destination });
    await tx.adminAuditLog.create({ data: {
      adminUsername: String(adminId), action: "archive_channel_connect", entityType: "archive_channel", entityId: chatId,
      metadata: { title: destination.title },
    } });
    return channel;
  });
}

export async function publicationAccounts() {
  const baseline = {
    twitch: new Set(baselineLogins()),
    kick: new Set(env.KICK_CHANNELS.split(",").map(login => login.trim().toLowerCase()).filter(Boolean)),
    wtv: new Set(env.WTV_CHANNELS.split(",").map(parseWtvChannel).filter(Boolean)),
  };
  const events = await activeArchiveAccounts();
  const eventIds = new Set(events.map(account => `${account.platform}:${account.externalId}`));
  const accounts = await prisma.streamer.findMany({
    select: { id: true, login: true, platform: true, twitchUserId: true, twitchCollection: { select: { enabled: true } }, platformCollection: { select: { enabled: true } } },
    orderBy: [{ login: "asc" }, { platform: "asc" }],
  });
  return accounts.filter(account => !privateStreamerLogins.has(account.login.toLowerCase())).map(account => ({
    id: account.id, login: account.login, platform: account.platform,
    collecting: (account.platform === "twitch" ? account.twitchCollection : account.platformCollection)?.enabled ??
      (baseline[account.platform].has(account.login.toLowerCase()) ||
        (account.platform === "wtv" && baseline.wtv.has(account.twitchUserId.slice(4))) ||
        eventIds.has(`${account.platform}:${account.twitchUserId}`)),
  }));
}

export async function savePublicationChange(chatId: string, revision: number, change: PublicationChange, adminId: number) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${chatId}))`;
    const channel = await tx.archiveChannel.findUnique({ where: { chatId }, include: {
      sources: { where: { endsAt: null }, select: { streamerId: true } },
    } });
    if (!channel || channel.revision !== revision || (channel.legacy && !channel.legacyActive)) return "stale";
    const currentIds = channel.sources.map(source => source.streamerId);
    const nextIds = change.kind === "sources" ? [...new Set(change.streamerIds)] : [];
    const added = nextIds.filter(id => !currentIds.includes(id));
    const removed = currentIds.filter(id => !nextIds.includes(id));
    const status = change.kind === "disable" ? "disabled" : nextIds.length ? "active" : "finished";
    if (channel.status === status && !added.length && !removed.length) return "unchanged";
    if (change.kind === "sources") {
      if (!channel.legacyActive && await isReservedDestination(tx, chatId)) return "reserved";
      const nextAccounts = await tx.streamer.findMany({ where: { id: { in: nextIds } }, select: { login: true } });
      if (nextAccounts.length !== nextIds.length || nextAccounts.some(account => privateStreamerLogins.has(account.login.toLowerCase()))) return "ineligible";
    }

    // Use the database clock after acquiring the lock for a common boundary across processes.
    const [{ now }] = await tx.$queryRaw<[{ now: Date }]>`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
    if (removed.length) await tx.archiveChannelSource.updateMany({
      where: { chatId, streamerId: { in: removed }, endsAt: null }, data: { endsAt: now },
    });
    if (added.length) await tx.archiveChannelSource.createMany({
      data: added.map(streamerId => ({ chatId, streamerId, startsAt: now })),
    });
    if (change.kind === "disable") {
      await tx.archiveChannelSource.updateMany({ where: { chatId, retiredAt: null }, data: { retiredAt: now } });
      await tx.archiveBackfill.updateMany({ where: { chatId, status: { in: ["active", "paused"] } }, data: { status: "cancelled", enqueuing: false } });
      // Keep requests that already started and uncertain results visible for reconciliation.
      await tx.$executeRaw`
        UPDATE topic_deliveries SET
          "destinationRetired" = true, "updatedAt" = ${now},
          status = CASE WHEN status IN ('pending', 'failed') THEN 'skipped'::"TopicDeliveryStatus" ELSE status END,
          "nextAttemptAt" = NULL,
          "lastError" = CASE WHEN status IN ('pending', 'failed') THEN 'Destination disabled' ELSE "lastError" END
        WHERE "chatId" = ${chatId} AND scope = ${archivePublicationScope(channel)} AND NOT "destinationRetired"
          AND status IN ('pending', 'failed', 'sending', 'unknown')`;
    }
    await tx.archiveChannel.update({ where: { chatId }, data: { status, revision: { increment: 1 } } });
    await tx.adminAuditLog.create({ data: {
      adminUsername: String(adminId), action: `archive_channel_${change.kind}`, entityType: "archive_channel", entityId: chatId,
      metadata: { added, removed, status },
    } });
    return "saved";
  });
}
