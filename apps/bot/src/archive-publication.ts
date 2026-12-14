import { randomBytes } from "node:crypto";
import { archivePublicationScope } from "@dawgostan/core";
import { InlineKeyboard, type Bot, type Context } from "grammy";
import { connectPublicationChannel, publicationAccounts, savePublicationChange, type PublicationChange } from "./archive-publication-settings.js";
import { prisma } from "./prisma.js";
import { telegramSignal } from "./rate-limit.js";

const pageSize = 8;
const draftLifetime = 10 * 60_000;
const statusLabel = { idle: "аккаунты не выбраны", active: "активен", finished: "завершён", disabled: "отключён" };
const platformLabel = { twitch: "Twitch", kick: "Kick", wtv: "w.tv" };
const deliveryLabel = { pending: "в очереди", sending: "отправляются", delivered: "отправлено", failed: "ошибка",
  unknown: "результат неизвестен", skipped: "пропущено" };
type Account = Awaited<ReturnType<typeof publicationAccounts>>[number];
type Channel = { chatId: string; title: string; revision: number };
type Preview = { key: string; change: PublicationChange };
type Draft = {
  key: string; channel: Channel; accounts: Account[]; selected: Set<string>; initial: Set<string>;
  expiresAt: number; preview?: Preview;
};

function key() { return randomBytes(8).toString("hex"); }

function accountName(account: { platform: keyof typeof platformLabel; login: string }) {
  return `${platformLabel[account.platform]} · ${account.login}`;
}

function accountLine(account: Account) {
  return `${accountName(account)} · сбор ${account.collecting ? "включён" : "выключен"}`;
}

export function destinationInput(input: string) {
  if (/^-100\d{1,13}$/.test(input)) return input;
  const username = /^(?:@|https:\/\/t\.me\/)([a-z][a-z0-9_]{3,31})\/?$/i.exec(input)?.[1];
  return username && `@${username}`;
}

export async function verifyDestination(ctx: Context, input: string) {
  try {
    const signal = telegramSignal(AbortSignal.timeout(8_000));
    const chat = await ctx.api.getChat(input, signal);
    const chatId = String(chat.id);
    if (chat.type !== "channel" || !/^-100\d+$/.test(chatId)) {
      await ctx.reply("Подключить можно Telegram-канал.");
      return;
    }
    const member = await ctx.api.getChatMember(chatId, ctx.me.id, signal);
    if (member.status === "creator" || (member.status === "administrator" && member.can_post_messages)) {
      return { chatId, title: chat.title, username: chat.username ?? null };
    }
  } catch {
    // Telegram may hide a private channel from bots without membership.
  }
  await ctx.reply("Не удалось подтвердить право публикации. Добавь этого бота в администраторы канала с правом публиковать сообщения.");
}

function listButtons(keyboard: InlineKeyboard, prefix: string, offset: number, hasNext: boolean) {
  if (offset > 0) keyboard.text("← Назад", `${prefix}:${offset - pageSize}`);
  if (hasNext) keyboard.text("Дальше →", `${prefix}:${offset + pageSize}`);
  return keyboard.row();
}

async function showChannels(ctx: Context, offset = 0) {
  const channels = await prisma.archiveChannel.findMany({ where: { OR: [{ legacy: null }, { legacyActive: true }] }, orderBy: { chatId: "asc" }, skip: offset, take: pageSize + 1 });
  const keyboard = new InlineKeyboard();
  for (const channel of channels.slice(0, pageSize)) {
    keyboard.text(`${channel.title} · ${statusLabel[channel.status]}`, `pub:open:${channel.chatId}`).row();
  }
  listButtons(keyboard, "pub:list", offset, channels.length > pageSize);
  await ctx.reply([
    "Публикация в Telegram", "", "Добавить канал: /publish @username", "Для приватного канала: /publish -100…",
  ].join("\n"), { reply_markup: keyboard });
}

async function showChannel(ctx: Context, chatId: string) {
  const channel = await prisma.archiveChannel.findUnique({ where: { chatId }, include: {
    sources: { where: { endsAt: null }, orderBy: [{ streamer: { login: "asc" } }, { streamerId: "asc" }],
      take: pageSize + 1, include: { streamer: { select: { login: true, platform: true } } } },
  } });
  if (!channel || (channel.legacy && !channel.legacyActive)) { await ctx.reply("Канал не найден. Открой /publish."); return; }
  const deliveries = await prisma.topicDelivery.groupBy({ by: ["status"], where: { chatId, scope: archivePublicationScope(channel) }, _count: true });
  const lines = [channel.title, channel.username ? `@${channel.username} · ${chatId}` : chatId, statusLabel[channel.status]];
  lines.push(...channel.sources.slice(0, pageSize).map(source => accountName(source.streamer)));
  if (channel.sources.length > pageSize) lines.push("Все выбранные аккаунты доступны при редактировании.");
  if (deliveries.length) lines.push("", ...deliveries.map(row => `${deliveryLabel[row.status]} · ${row._count}`));
  const keyboard = new InlineKeyboard().text("Выбрать аккаунты", `pub:pick:${chatId}`).row();
  if (channel.status === "active") keyboard.text("Завершить", `pub:finish:${chatId}`);
  if (channel.status === "active" || channel.status === "finished") keyboard.text("Отключить сразу", `pub:disable:${chatId}`);
  keyboard.row().text("История", `history:channel:${chatId}`);
  keyboard.row().text("Обновить", `pub:open:${chatId}`).text("Каналы", "pub:list:0");
  await ctx.reply(lines.join("\n"), { reply_markup: keyboard });
}

async function showSelection(ctx: Context, draft: Draft, offset: number, edit: boolean) {
  const keyboard = new InlineKeyboard();
  const lines = [draft.channel.title, `Выбрано аккаунтов: ${draft.selected.size}`, ""];
  for (const [index, account] of draft.accounts.slice(offset, offset + pageSize).entries()) {
    const selected = draft.selected.has(account.id);
    lines.push(`${selected ? "✓ " : ""}${accountLine(account)}`);
    keyboard.text(`${selected ? "Убрать" : "Выбрать"} ${accountName(account)}`,
      `pub:set:${draft.key}:${selected ? "0" : "1"}:${offset + index}`).row();
  }
  if (!draft.accounts.length) lines.push("Доступных аккаунтов пока нет.");
  listButtons(keyboard, `pub:page:${draft.key}`, offset, offset + pageSize < draft.accounts.length);
  keyboard.text("Проверить выбор", `pub:review:${draft.key}`).text("Отмена", `pub:open:${draft.channel.chatId}`);
  const options = { reply_markup: keyboard };
  if (edit) await ctx.editMessageText(lines.join("\n"), options);
  else await ctx.reply(lines.join("\n"), options);
}

export function registerArchivePublication(bot: Bot, answerCallback: (ctx: Context) => Promise<void>): void {
  const drafts = new Map<number, Draft>();

  function getDraft(ctx: Context, token: string) {
    const draft = drafts.get(ctx.from!.id);
    return draft?.key === token && draft.expiresAt > Date.now() ? draft : undefined;
  }

  async function expired(ctx: Context) { await ctx.reply("Настройка устарела. Открой /publish и повтори действие."); }

  bot.command("publish", async ctx => {
    if (!ctx.from) return;
    drafts.delete(ctx.from.id);
    const input = ctx.match.trim();
    if (!input) return showChannels(ctx);
    const reference = destinationInput(input);
    if (!reference) { await ctx.reply("Формат: /publish @username, /publish https://t.me/username или /publish -100…"); return; }
    const destination = await verifyDestination(ctx, reference);
    if (!destination) return;
    const channel = await connectPublicationChannel(destination, ctx.from.id);
    if (!channel) { await ctx.reply("Канал уже используется конфигурацией архива. Подключи другой канал."); return; }
    await showChannel(ctx, channel.chatId);
  });

  bot.callbackQuery(/^pub:list:(\d{1,6})$/, async ctx => {
    await answerCallback(ctx);
    drafts.delete(ctx.from.id);
    await showChannels(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^pub:open:(-100\d+)$/, async ctx => {
    await answerCallback(ctx);
    drafts.delete(ctx.from.id);
    await showChannel(ctx, ctx.match[1]!);
  });
  bot.callbackQuery(/^pub:(pick|finish|disable):(-100\d+)$/, async ctx => {
    await answerCallback(ctx);
    const chatId = ctx.match[2]!;
    const channel = await prisma.archiveChannel.findUnique({ where: { chatId }, include: {
      sources: { where: { endsAt: null }, select: { streamerId: true } },
    } });
    if (!channel || (channel.legacy && !channel.legacyActive)) return expired(ctx);
    const draft: Draft = { key: key(), channel, selected: new Set(), initial: new Set(), accounts: [], expiresAt: Date.now() + draftLifetime };
    drafts.set(ctx.from.id, draft);
    const action = ctx.match[1];
    if (action === "pick") {
      draft.accounts = await publicationAccounts();
      draft.initial = new Set(channel.sources.map(source => source.streamerId));
      draft.selected = new Set(draft.accounts.filter(account => draft.initial.has(account.id)).map(account => account.id));
      await showSelection(ctx, draft, 0, false);
      return;
    }
    if (action !== "finish" && action !== "disable") return;
    if (channel.status !== "active" && (action !== "disable" || channel.status !== "finished")) return showChannel(ctx, chatId);
    draft.preview = { key: key(), change: { kind: action } };
    const effect = action === "finish"
      ? "Новые сообщения не попадут в этот канал. Медиа, принятые до завершения, будут допубликованы."
      : "Ожидающие отправки будут отменены. Результаты уже начатых отправок сохранятся.";
    await ctx.reply(`${action === "finish" ? "Завершить" : "Отключить"} публикацию в «${channel.title}»?\n${effect}`, {
      reply_markup: new InlineKeyboard().text("Подтвердить", `pub:confirm:${draft.key}:${draft.preview.key}`).text("Отмена", `pub:open:${chatId}`),
    });
  });
  bot.callbackQuery(/^pub:page:([a-f0-9]{16}):(\d{1,6})$/, async ctx => {
    await answerCallback(ctx);
    const draft = getDraft(ctx, ctx.match[1]!);
    if (!draft) return expired(ctx);
    await showSelection(ctx, draft, Number(ctx.match[2]), true);
  });
  bot.callbackQuery(/^pub:set:([a-f0-9]{16}):([01]):(\d{1,6})$/, async ctx => {
    await answerCallback(ctx);
    const draft = getDraft(ctx, ctx.match[1]!);
    const index = Number(ctx.match[3]);
    const account = draft?.accounts[index];
    if (!draft || !account) return expired(ctx);
    const select = ctx.match[2] === "1";
    if (draft.selected.has(account.id) === select) return;
    if (select) draft.selected.add(account.id);
    else draft.selected.delete(account.id);
    draft.preview = undefined;
    await showSelection(ctx, draft, index - index % pageSize, true);
  });
  bot.callbackQuery(/^pub:review:([a-f0-9]{16})$/, async ctx => {
    await answerCallback(ctx);
    const draft = getDraft(ctx, ctx.match[1]!);
    if (!draft) return expired(ctx);
    const selected = draft.accounts.filter(account => draft.selected.has(account.id));
    if (draft.initial.size === selected.length && selected.every(account => draft.initial.has(account.id))) {
      await ctx.reply("Список аккаунтов не изменился.");
      return;
    }
    draft.preview = { key: key(), change: { kind: "sources", streamerIds: selected.map(account => account.id) } };
    for (let offset = 0; offset < selected.length; offset += 20) {
      await ctx.reply([`Публикация в «${draft.channel.title}»`, ...selected.slice(offset, offset + 20).map(accountLine)].join("\n"));
    }
    await ctx.reply(selected.length
      ? "Подтвердить выбор? Новые привязки начнут публикацию с этого момента."
      : "Подтвердить пустой список? Канал допубликует только медиа, принятые ранее.", {
      reply_markup: new InlineKeyboard().text("Подтвердить", `pub:confirm:${draft.key}:${draft.preview.key}`).text("Отмена", `pub:open:${draft.channel.chatId}`),
    });
  });
  bot.callbackQuery(/^pub:confirm:([a-f0-9]{16}):([a-f0-9]{16})$/, async ctx => {
    await answerCallback(ctx);
    const draft = getDraft(ctx, ctx.match[1]!);
    if (!draft?.preview || draft.preview.key !== ctx.match[2]) return expired(ctx);
    const { channel, preview: { change } } = draft;
    drafts.delete(ctx.from.id);
    if (change.kind === "sources" && change.streamerIds.some(id => !draft.initial.has(id)) && !await verifyDestination(ctx, channel.chatId)) return;
    const result = await savePublicationChange(channel.chatId, channel.revision, change, ctx.from.id);
    if (result === "stale" || result === "ineligible") return expired(ctx);
    if (result === "reserved") { await ctx.reply("Канал уже используется конфигурацией архива."); return; }
    await showChannel(ctx, channel.chatId);
  });
}
