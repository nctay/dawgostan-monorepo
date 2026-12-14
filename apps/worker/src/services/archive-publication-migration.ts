import { createHash } from "node:crypto";
import { z } from "zod";
import type { ArchiveChannelLegacy, Prisma, StreamPlatform } from "@prisma/client";
import { env, kickChannels, privateStreamerLogins, twitchChannels, wtvChannels } from "../env.js";
import { prisma } from "../prisma.js";
import { eventAccountWindow, eventRosterSchema } from "./archive-event-config.js";

const personalEventId = "melharucos-channel";
type Source = { streamerId: string; startsAt: Date; endsAt: Date | null };
type Channel = { chatId: string; title: string; username: string | null; legacy: ArchiveChannelLegacy; legacyEventId: string | null; sources: Source[] };

const chatDescription = z.object({ id: z.number(), type: z.literal("channel"), title: z.string(), username: z.string().optional() });
const memberDescription = z.object({ status: z.string(), can_post_messages: z.boolean().optional() });

async function telegram(method: string, parameters: Record<string, string | number> = {}) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("Telegram publisher is missing");
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(parameters), signal: AbortSignal.timeout(8000),
    });
    const data = z.object({ ok: z.literal(true), result: z.unknown() }).parse(await response.json());
    return data.result;
  } catch {
    throw new Error(`Telegram publisher check failed (${method})`);
  }
}

async function blueprint(): Promise<Channel[]> {
  const originalChat = env.TELEGRAM_PUBLIC_CHANNEL_ID;
  if (!originalChat || !/^-100\d+$/.test(originalChat) || originalChat === env.TELEGRAM_STORAGE_CHAT_ID) throw new Error("Original channel is missing or is the archive storage");
  const personal = await prisma.archiveEvent.findUniqueOrThrow({ where: { id: personalEventId } });
  if (!personal.startsAt || personal.endsAt || personal.supersededAt || personal.chatId === originalChat || personal.chatId === env.TELEGRAM_STORAGE_CHAT_ID) {
    throw new Error("Personal route is not active or overlaps another destination");
  }
  const [roster] = eventRosterSchema.parse(personal.roster);
  if (!roster?.personalChannel || roster.accounts.length !== 1 || roster.accounts[0]?.login !== "melharucos") {
    throw new Error("Unexpected personal route roster");
  }
  const account = roster.accounts[0];
  const personalStreamer = await prisma.streamer.findUniqueOrThrow({ where: {
    platform_twitchUserId: { platform: account.platform, twitchUserId: account.externalId },
  } });
  if (personalStreamer.login !== account.login || privateStreamerLogins.has(personalStreamer.login)) {
    throw new Error("Personal streamer identity or privacy changed");
  }
  const legacyLogins: Record<StreamPlatform, string[]> = { twitch: twitchChannels, kick: kickChannels, wtv: wtvChannels };
  const expected = Object.entries(legacyLogins).flatMap(([platform, logins]) =>
    [...new Set(logins)].filter(login => !privateStreamerLogins.has(login)).map(login => ({ platform: platform as StreamPlatform, login })));
  const originalStreamers = await prisma.streamer.findMany({
    where: { OR: expected }, orderBy: [{ platform: "asc" }, { login: "asc" }], select: { id: true },
  });
  if (!expected.length || originalStreamers.length !== expected.length) {
    throw new Error(`Legacy source identities differ (expected ${expected.length}, resolved ${originalStreamers.length})`);
  }
  const { id: publisher } = z.object({ id: z.number() }).parse(await telegram("getMe"));
  async function verify(chatId: string) {
    const chat = chatDescription.parse(await telegram("getChat", { chat_id: chatId }));
    const member = memberDescription.parse(await telegram("getChatMember", { chat_id: chat.id, user_id: publisher }));
    if (String(chat.id) !== chatId || (member.status !== "creator" && (member.status !== "administrator" || !member.can_post_messages))) {
      throw new Error("Publisher lacks rights for a legacy destination");
    }
    return { chatId, title: chat.title, username: chat.username ?? null };
  }
  return [
    { ...await verify(originalChat), legacy: "original", legacyEventId: null,
      sources: originalStreamers.map(streamer => ({ streamerId: streamer.id, startsAt: new Date(0), endsAt: null })) },
    { ...await verify(personal.chatId), legacy: "personal", legacyEventId: personal.id,
      sources: [{ streamerId: personalStreamer.id, ...eventAccountWindow({ startsAt: personal.startsAt, endsAt: null }, account) }] },
  ];
}

const scope = (channel: Pick<Channel, "chatId" | "legacy" | "legacyEventId" | "sources">) =>
  [channel.chatId, channel.legacy, channel.legacyEventId, [...channel.sources].sort((a, b) => a.streamerId.localeCompare(b.streamerId))];

async function apply(channels: Channel[]) {
  return prisma.$transaction(async tx => {
    for (const { chatId } of [...channels].sort((a, b) => a.chatId.localeCompare(b.chatId))) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${chatId}))`;
    }
    const result = [];
    for (const { sources, ...channel } of channels) {
      const current = await tx.archiveChannel.findUnique({
        where: { chatId: channel.chatId }, include: { sources: { where: { retiredAt: null }, select: { streamerId: true, startsAt: true, endsAt: true } } },
      });
      if (current) {
        if (current.legacy !== channel.legacy || current.legacyEventId !== channel.legacyEventId) throw new Error("Destination belongs to a different configuration");
        if (current.legacyActive) { result.push("already_active"); continue; }
        if (JSON.stringify(scope({ ...current, legacy: channel.legacy })) !== JSON.stringify(scope({ ...channel, sources }))) {
          throw new Error("Configuration changed after rollback. Reconcile assigned accounts before applying again.");
        }
        await tx.archiveChannel.update({ where: { chatId: channel.chatId }, data: { legacyActive: true, revision: { increment: 1 } } });
      } else {
        const data = { ...channel, legacyActive: true, status: "active", sources: { create: sources } } satisfies Prisma.ArchiveChannelCreateInput;
        await tx.archiveChannel.create({ data });
      }
      await tx.adminAuditLog.create({ data: {
        adminUsername: "deployment", action: "archive_channel_migrate", entityType: "archive_channel",
        entityId: channel.chatId, metadata: { legacy: channel.legacy, sourceCount: sources.length },
      } });
      result.push("activated");
    }
    return result;
  });
}

async function rollback() {
  return prisma.$transaction(async tx => {
    const channels = await tx.archiveChannel.findMany({ where: { legacyActive: true }, orderBy: { chatId: "asc" } });
    for (const channel of channels) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${channel.chatId}))`;
      await tx.archiveChannel.update({ where: { chatId: channel.chatId }, data: { legacyActive: false, revision: { increment: 1 } } });
      await tx.archiveBackfill.updateMany({ where: { chatId: channel.chatId, status: "active" }, data: { status: "paused" } });
      await tx.adminAuditLog.create({ data: {
        adminUsername: "deployment", action: "archive_channel_migration_rollback", entityType: "archive_channel", entityId: channel.chatId,
      } });
    }
    return channels.length;
  });
}

export async function migratePublication(mode = "check", expectedFingerprint?: string) {
  if (mode === "rollback") return { rollback: await rollback() };
  if (mode !== "check" && mode !== "apply") throw new Error("Expected check, apply or rollback");
  const channels = await blueprint();
  const fingerprint = createHash("sha256").update(JSON.stringify(channels.map(scope))).digest("hex");
  if (mode === "apply" && expectedFingerprint !== fingerprint) throw new Error("Migration plan differs from the checked fingerprint");
  const result = mode === "apply" ? await apply(channels) : undefined;
  return { fingerprint, counts: Object.fromEntries(channels.map(channel => [channel.legacy, channel.sources.length])), result };
}
