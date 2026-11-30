import { Api, Bot } from "grammy";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./env.js", () => ({
  env: { TELEGRAM_BOT_TOKEN: "1:admin" },
  allowedUserIds: new Set([42]), privateStreamerLogins: new Set(),
}));
vi.mock("./prisma.js", () => ({ prisma: { $disconnect: async () => {} } }));

const viewer = { id: 1, is_bot: false, first_name: "Viewer" };
const admin = { id: 42, is_bot: false, first_name: "Admin" };
const message = { message_id: 1, date: 1 };
const command = { text: "/start", entities: [{ type: "bot_command" as const, offset: 0, length: 6 }] };
const group = { id: -100, type: "supergroup" as const, title: "NASRAL" };
const privateChat = { id: 42, type: "private" as const, first_name: "Admin" };
const signals = ["SIGINT", "SIGTERM"] as const;
let previousListeners: Set<NodeJS.SignalsListener>;
let bot: Bot;

beforeEach(async () => {
  vi.resetModules();
  previousListeners = new Set(signals.flatMap(signal => process.listeners(signal)));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(Api.prototype, "setMyCommands").mockResolvedValue(true);
  vi.spyOn(Api.prototype, "getMe").mockResolvedValue({
    id: 2, is_bot: true, first_name: "Archive", username: "archive_bot", can_join_groups: true,
    can_read_all_group_messages: false, supports_inline_queries: false, can_manage_bots: false,
    can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
  });
  vi.spyOn(Bot.prototype, "start").mockImplementation(async function (this: Bot) { bot = this; });
  await import("./bot.js");
  await bot.init();
});

afterEach(() => {
  for (const signal of signals) {
    for (const listener of process.listeners(signal)) {
      if (!previousListeners.has(listener)) process.off(signal, listener);
    }
  }
  vi.restoreAllMocks();
});

it("keeps the storage bot silent for group messages, topic creation, and admin commands in a group", async () => {
  const sent = vi.spyOn(Api.prototype, "sendMessage").mockResolvedValue({ ...message, chat: privateChat, text: "reply" });
  await bot.handleUpdate({ update_id: 1, message: {
    ...message, chat: group, from: { ...viewer, id: 2, is_bot: true },
    forum_topic_created: { name: "praden", icon_color: 13338331 },
  } });
  await bot.handleUpdate({ update_id: 2, message: { ...message, chat: group, from: viewer, text: "hello" } });
  await bot.handleUpdate({ update_id: 3, message: { ...message, chat: group, from: admin, ...command } });
  expect(sent).not.toHaveBeenCalled();
});

it("still denies other users and serves the permitted admin in private chats", async () => {
  const sent = vi.spyOn(Api.prototype, "sendMessage").mockResolvedValue({ ...message, chat: privateChat, text: "reply" });
  await bot.handleUpdate({ update_id: 1, message: { ...message, chat: { ...privateChat, id: 1 }, from: viewer, ...command } });
  await bot.handleUpdate({ update_id: 2, message: { ...message, chat: privateChat, from: admin, ...command } });
  expect(sent.mock.calls.map(([chatId, text]) => ({ chatId, text }))).toEqual([
    { chatId: 1, text: "Доступ закрыт." },
    { chatId: 42, text: "Архив Twitch media." },
  ]);
});
