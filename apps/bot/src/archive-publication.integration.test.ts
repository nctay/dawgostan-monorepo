import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import { promisify } from "node:util";
import { PrismaClient } from "@prisma/client";
import { Api, Bot, type InlineKeyboard } from "grammy";
import { describe, expect, it, vi } from "vitest";

const databaseUrl = process.env.PUBLIC_BOT_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("archive publication in the admin bot", () => {
  it("verifies permissions, previews sources, and independently finishes or disables a channel", async () => {
    const suffix = randomInt(100_000, 999_999);
    const schema = `publication_${suffix}`;
    const fixture = new URL(databaseUrl!);
    fixture.searchParams.set("schema", schema);
    const db = new PrismaClient({ datasourceUrl: fixture.href });
    const chatId = `-100123${suffix}`;
    const channel = { id: Number(chatId), type: "channel" as const, title: "Test publication", username: "test_publication" };
    const admin = { id: 42, is_bot: false, first_name: "Admin" };
    const privateChat = { id: 42, type: "private" as const, first_name: "Admin" };
    const login = `archive_publication_${suffix}`;
    const streamerKey = { platform: "twitch" as const, twitchUserId: `${suffix}0001` };
    const signals = ["SIGINT", "SIGTERM"] as const;
    const previousListeners = new Set(signals.flatMap(signal => process.listeners(signal)));
    let bot!: Bot;
    let update = 0;
    vi.stubEnv("DATABASE_URL", fixture.href);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "1:admin");
    vi.stubEnv("TELEGRAM_STORAGE_CHAT_ID", "-100");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "42");
    vi.stubEnv("TELEGRAM_PUBLIC_BOT_TOKEN", "");
    vi.stubEnv("TELEGRAM_CONVERTER_BOT_TOKEN", "");
    vi.stubEnv("TWITCH_CHANNELS", "");
    vi.spyOn(Api.prototype, "setMyCommands").mockResolvedValue(true);
    vi.spyOn(Api.prototype, "answerCallbackQuery").mockResolvedValue(true);
    const botUser = {
      id: 1, is_bot: true as const, first_name: "Archive", username: "archive_bot", can_join_groups: true,
      can_read_all_group_messages: false, supports_inline_queries: false, can_manage_bots: false,
      can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    };
    vi.spyOn(Api.prototype, "getMe").mockResolvedValue(botUser);
    vi.spyOn(Bot.prototype, "start").mockImplementation(async function (this: Bot) { bot = this; });
    const getChat = vi.spyOn(Api.prototype, "getChat").mockResolvedValue(channel as Awaited<ReturnType<Api["getChat"]>>);
    const member = vi.spyOn(Api.prototype, "getChatMember").mockResolvedValue({ status: "member", user: botUser });
    const send = vi.spyOn(Api.prototype, "sendMessage").mockResolvedValue({ message_id: 1, date: 1, chat: privateChat, text: "ok" });
    const edit = vi.spyOn(Api.prototype, "editMessageText").mockResolvedValue(true);
    const message = (user = admin) => ({
      message_id: 1, date: 1, from: user, chat: { ...privateChat, id: user.id },
    });
    const command = (text: string, user = admin) => bot.handleUpdate({ update_id: ++update, message: {
      ...message(user), text, entities: [{ type: "bot_command", offset: 0, length: 8 }],
    } });
    const callback = (data: string, user = admin) => bot.handleUpdate({ update_id: ++update, callback_query: {
      id: String(update), data, from: user, chat_instance: "fixture", message: { ...message(user), text: "menu" },
    } });
    function button(prefix: string, options: unknown = send.mock.calls.at(-1)?.[2]) {
      const match = (options as { reply_markup?: InlineKeyboard } | undefined)?.reply_markup?.inline_keyboard.flat()
        .find(item => "callback_data" in item && item.callback_data.startsWith(prefix));
      if (!match || !("callback_data" in match)) throw new Error(`Missing button ${prefix}`);
      return match.callback_data;
    }
    const deliveryKey = { chatId, scope: "archive-channel" };
    try {
      await promisify(execFile)("pnpm", ["-w", "db:migrate"]);
      await import("./bot.js");
      await bot.init();
      const streamer = await db.streamer.create({ data: { ...streamerKey, login, displayName: login,
        twitchCollection: { create: { enabled: false, status: "applied" } } } });
      await command("/publish @test_publication", { ...admin, id: 43 });
      expect(send.mock.calls.at(-1)?.[1]).toBe("Доступ закрыт.");
      expect(getChat).not.toHaveBeenCalled();
      await command("/publish @test_publication");
      expect(await db.archiveChannel.findUnique({ where: { chatId } })).toBeNull();

      member.mockResolvedValue({ status: "administrator", user: botUser, can_post_messages: true } as unknown as Awaited<ReturnType<Api["getChatMember"]>>);
      await command("/publish https://t.me/test_publication");
      expect(await db.archiveChannel.findUnique({ where: { chatId } })).toMatchObject({ status: "idle", revision: 0 });
      await callback(button("pub:pick:"));
      expect(send.mock.calls.at(-1)?.[1]).toContain(`${login} · сбор выключен`);
      await callback(button("pub:set:"));
      await callback(button("pub:review:", edit.mock.calls.at(-1)?.[3]));
      expect(send.mock.calls.at(-2)?.[1]).toContain(`${login} · сбор выключен`);
      expect(await db.archiveChannelSource.count({ where: { chatId } })).toBe(0);
      const confirmation = button("pub:confirm:");
      await callback(confirmation, { ...admin, id: 43 });
      expect(await db.archiveChannelSource.count({ where: { chatId } })).toBe(0);
      await callback(confirmation);
      expect(await db.archiveChannelSource.findFirst({ where: { chatId } })).toMatchObject({ streamerId: streamer.id, endsAt: null });
      expect(await db.twitchCollectionSetting.findUnique({ where: { streamerId: streamer.id } }))
        .toMatchObject({ enabled: false, revision: 1 });
      expect(await db.archiveChannel.findUnique({ where: { chatId } })).toMatchObject({ status: "active", revision: 1 });

      const historicUrl = `https://media.example/${suffix}-history.jpg`;
      const historicDate = new Date("2026-11-30T12:00:00Z");
      await db.chatPost.create({ data: {
        streamSession: { create: { streamerId: streamer.id, startedAt: historicDate } },
        authorName: "viewer", messageText: historicUrl, originalUrl: historicUrl, normalizedUrl: historicUrl,
        postedAt: historicDate, status: "stored",
        asset: { create: { originalUrl: historicUrl, normalizedUrl: historicUrl, mediaType: "image", status: "stored",
          telegramChatId: "-100", telegramMessageId: 123 } },
      } });
      await command(`/history ${chatId} 2026-11-30 2026-11-30`);
      expect(send.mock.calls.at(-1)?.[1]).toContain("1 медиа");
      expect(await db.archiveBackfill.count()).toBe(0);
      await callback(button("history:confirm:"));
      const job = await db.archiveBackfill.findFirstOrThrow({ include: { items: true } });
      expect(job).toMatchObject({ planned: 1, status: "active", items: [expect.objectContaining({ backfillId: job.id })] });
      await callback(button("history:pause:"));
      expect(await db.archiveBackfill.findUnique({ where: { id: job.id } })).toMatchObject({ status: "paused" });
      await callback(button("history:resume:"));
      expect(await db.archiveBackfill.findUnique({ where: { id: job.id } })).toMatchObject({ status: "active" });
      await callback(`pub:open:${chatId}`);

      const url = `https://media.example/${suffix}.jpg`;
      const post = await db.chatPost.create({ data: {
        streamSession: { create: { streamerId: streamer.id, startedAt: new Date() } },
        authorName: "viewer", messageText: url, originalUrl: url, normalizedUrl: url, postedAt: new Date(),
        asset: { create: { originalUrl: url, normalizedUrl: url, mediaType: "image" } },
      } });
      const base = { ...deliveryKey, messageThreadId: 0, assetId: post.assetId!, chatPostId: post.id };
      const pending = await db.topicDelivery.create({ data: base });
      const inFlight = await db.topicDelivery.create({ data: { ...base, assetId: (await db.asset.create({
        data: { originalUrl: `${url}?album`, normalizedUrl: `${url}?album`, mediaType: "image" },
      })).id, status: "sending" } });
      await callback(button("pub:finish:"));
      await callback(button("pub:confirm:"));
      expect(await db.archiveChannelSource.findFirst({ where: { chatId } })).toMatchObject({ endsAt: expect.any(Date), retiredAt: null });
      expect(await db.topicDelivery.findUnique({ where: { id: pending.id } })).toMatchObject({ status: "pending" });

      await callback(button("pub:disable:"));
      await callback(button("pub:confirm:"));
      expect(await db.archiveChannelSource.findFirst({ where: { chatId } })).toMatchObject({ retiredAt: expect.any(Date) });
      expect(await db.topicDelivery.findUnique({ where: { id: pending.id } })).toMatchObject({ status: "skipped", destinationRetired: true });
      expect(await db.topicDelivery.findUnique({ where: { id: inFlight.id } })).toMatchObject({ status: "sending", destinationRetired: true });
      expect(await db.adminAuditLog.count({ where: { entityType: "archive_channel", entityId: chatId } })).toBe(4);
      expect(await db.archiveBackfill.findUnique({ where: { id: job.id } })).toMatchObject({ status: "cancelled" });
    } finally {
      await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await db.$disconnect();
      for (const signal of signals) {
        for (const listener of process.listeners(signal)) if (!previousListeners.has(listener)) process.off(signal, listener);
      }
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  }, 30_000);
});
