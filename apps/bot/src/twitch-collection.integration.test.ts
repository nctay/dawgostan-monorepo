import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { Api, Bot, type InlineKeyboard } from "grammy";
import { describe, expect, it, vi } from "vitest";

const databaseUrl = process.env.PUBLIC_BOT_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("admin chat collection", () => {
  it("verifies and confirms one account, rejects outsiders, and reports the worker status", async () => {
    const db = new PrismaClient({ datasourceUrl: databaseUrl! });
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
    const login = `collection_${suffix}`;
    const renamed = `renamed_${suffix}`;
    const externalId = BigInt(`0x${suffix}`).toString();
    const wtvId = randomUUID();
    const platforms = [
      { platform: "kick" as const, domain: "kick.com", twitchUserId: `kick:${externalId}` },
      { platform: "wtv" as const, domain: "w.tv", twitchUserId: `wtv:${wtvId}` },
    ];
    const admin = { id: 42, is_bot: false, first_name: "Admin" };
    const chat = { id: 42, type: "private" as const, first_name: "Admin" };
    const signals = ["SIGINT", "SIGTERM"] as const;
    const previousListeners = new Set(signals.flatMap(signal => process.listeners(signal)));
    let bot!: Bot;
    let update = 0;
    vi.stubEnv("DATABASE_URL", databaseUrl!);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "1:admin");
    vi.stubEnv("TELEGRAM_STORAGE_CHAT_ID", "-100");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "42");
    vi.stubEnv("TELEGRAM_PUBLIC_BOT_TOKEN", "");
    vi.stubEnv("TELEGRAM_CONVERTER_BOT_TOKEN", "");
    vi.stubEnv("TELEGRAM_PRIVATE_STREAMER_LOGINS", login);
    vi.stubEnv("TWITCH_CLIENT_ID", "client");
    vi.stubEnv("TWITCH_CLIENT_SECRET", "fixture");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).startsWith("https://kick.com/")) {
        return Response.json({ id: externalId, user_id: "321", slug: renamed, chatroom: { id: "456" }, livestream: null });
      }
      if (String(url).startsWith("https://profiles-service.w.tv/")) {
        return Response.json({ profile: { userId: wtvId, nickname: renamed } });
      }
      if (new URL(url).pathname === "/oauth2/token") return Response.json({ access_token: "fixture" });
      const requested = new URL(url).searchParams.get("login");
      expect([login, renamed]).toContain(requested);
      return Response.json({ data: [{ id: externalId, login: requested, display_name: requested }] });
    }));
    vi.spyOn(Api.prototype, "setMyCommands").mockResolvedValue(true);
    vi.spyOn(Api.prototype, "answerCallbackQuery").mockResolvedValue(true);
    vi.spyOn(Api.prototype, "getMe").mockResolvedValue({
      id: 1, is_bot: true, first_name: "Archive", username: "archive_bot", can_join_groups: true,
      can_read_all_group_messages: false, supports_inline_queries: false, can_manage_bots: false,
      can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    });
    vi.spyOn(Bot.prototype, "start").mockImplementation(async function (this: Bot) { bot = this; });
    const send = vi.spyOn(Api.prototype, "sendMessage").mockResolvedValue({ message_id: 1, date: 1, chat, text: "ok" });
    const command = (text: string, user = admin) => bot.handleUpdate({ update_id: ++update, message: {
      message_id: update, date: 1, from: user, chat: { ...chat, id: user.id }, text,
      entities: [{ type: "bot_command", offset: 0, length: 8 }],
    } });
    const callback = (data: string, user = admin) => bot.handleUpdate({ update_id: ++update, callback_query: {
      id: String(update), data, from: user, chat_instance: "fixture", message: { message_id: 1, date: 1, chat: { ...chat, id: user.id }, text: "menu" },
    } });
    const confirmation = () => {
      const options = send.mock.calls.at(-1)?.[2] as { reply_markup?: InlineKeyboard } | undefined;
      const button = options?.reply_markup?.inline_keyboard[0]?.[0];
      if (!button || !("callback_data" in button)) throw new Error("Missing confirmation button");
      return button.callback_data;
    };
    const key = { platform: "twitch" as const, twitchUserId: externalId };
    try {
      await import("./bot.js");
      await bot.init();
      const link = `/collect https://www.twitch.tv/${login}`;
      await command(link, { ...admin, id: 43 });
      expect(send.mock.calls.at(-1)?.[1]).toBe("Доступ закрыт.");
      expect(fetch).not.toHaveBeenCalled();
      await command(link);
      const token = confirmation();
      expect(await db.streamer.findUnique({ where: { platform_twitchUserId: key } })).toBeNull();
      await callback(token, { ...admin, id: 43 });
      expect(await db.streamer.findUnique({ where: { platform_twitchUserId: key } })).toBeNull();
      await callback(token);
      const streamer = await db.streamer.findUniqueOrThrow({ where: { platform_twitchUserId: key }, include: { twitchCollection: true } });
      expect(streamer.twitchCollection).toMatchObject({ enabled: true, revision: 1, status: "pending" });
      await command(link);
      await callback(confirmation());
      expect(await db.adminAuditLog.count({ where: { entityId: streamer.id } })).toBe(1);

      await command(`/collect https://www.twitch.tv/${renamed}`);
      await callback(confirmation());
      expect(send.mock.calls.at(-1)?.[1]).toContain("защищён настройкой приватности");
      expect(await db.streamer.findUnique({ where: { platform_twitchUserId: key } })).toMatchObject({ login });

      await db.twitchCollectionSetting.update({ where: { streamerId: streamer.id }, data: { status: "applied" } });
      await command("/collect");
      expect(send.mock.calls.at(-1)?.[1]).toContain(`${login} · включён · применено`);
      await callback(`collect:edit:off:${login}`);
      await callback(confirmation());
      expect(await db.twitchCollectionSetting.findUnique({ where: { streamerId: streamer.id } }))
        .toMatchObject({ enabled: false, revision: 2, status: "pending" });

      for (const { platform, domain, twitchUserId } of platforms) {
        const extraKey = { platform, twitchUserId };
        await command(`/collect https://${domain}/${renamed}`);
        const confirm = confirmation();
        expect(await db.streamer.findUnique({ where: { platform_twitchUserId: extraKey } })).toBeNull();
        await callback(confirm);
        const account = await db.streamer.findUniqueOrThrow({ where: { platform_twitchUserId: extraKey } });
        const setting = { streamerId: account.id };
        expect(await db.platformCollectionSetting.findUnique({ where: setting })).toMatchObject({ enabled: true, revision: 1 });
        await db.platformCollectionSetting.update({ where: setting, data: { status: "applied" } });
        await callback(`collect:platform:${platform}:0`);
        expect(send.mock.calls.at(-1)?.[1]).toContain(`${renamed} · включён · применено`);
        await callback(confirmation());
        await callback(confirmation());
        expect(await db.platformCollectionSetting.findUnique({ where: setting })).toMatchObject({ enabled: false, revision: 2, status: "pending" });
      }
    } finally {
      for (const { platform, twitchUserId } of platforms) {
        const account = await db.streamer.findUnique({ where: { platform_twitchUserId: { platform, twitchUserId } } });
        if (!account) continue;
        await db.adminAuditLog.deleteMany({ where: { entityId: account.id } });
        await db.streamer.delete({ where: { id: account.id } });
      }
      const streamer = await db.streamer.findUnique({ where: { platform_twitchUserId: key } });
      if (streamer) {
        await db.adminAuditLog.deleteMany({ where: { entityId: streamer.id } });
        await db.streamer.delete({ where: { id: streamer.id } });
      }
      await db.$disconnect();
      for (const signal of signals) {
        for (const listener of process.listeners(signal)) if (!previousListeners.has(listener)) process.off(signal, listener);
      }
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});
