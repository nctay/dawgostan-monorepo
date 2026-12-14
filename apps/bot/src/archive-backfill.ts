import { randomUUID } from "node:crypto";
import { archivePublicationScope, ignoredChatAuthors } from "@dawgostan/core";
import { Prisma } from "@prisma/client";
import { InlineKeyboard, type Bot, type Context } from "grammy";
import { destinationInput, verifyDestination } from "./archive-publication.js";
import { privateStreamerLogins } from "./env.js";
import { prisma } from "./prisma.js";

const dayMs = 86_400_000;
const previewLifetimeMs = 5 * 60_000;
const jobLabels = { active: "в работе", paused: "на паузе", completed: "обработан", cancelled: "отменён" };
const deliveryLabels = { pending: "в очереди", sending: "отправляются", delivered: "отправлено",
  failed: "ошибка", unknown: "результат неизвестен", skipped: "пропущено" };
const dateFormat = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", dateStyle: "short" });

type Plan = { channel: { chatId: string; title: string; legacyEventId: string | null; revision: number };
  streamerIds: string[]; startsAt: Date; endsAt: Date; planned: number; key: string; expiresAt: number };

class ChangedVolume extends Error {}

function dateBoundary(input: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) return;
  const utc = new Date(`${input}T00:00:00Z`);
  if (!Number.isFinite(+utc) || utc.toISOString().slice(0, 10) !== input) return;
  return new Date(`${input}T00:00:00+03:00`);
}

function period({ startsAt, endsAt }: Pick<Plan, "startsAt" | "endsAt">) {
  return `${dateFormat.format(startsAt)} — ${dateFormat.format(new Date(+endsAt - 1))} МСК`;
}

function candidates(plan: Omit<Plan, "planned" | "key" | "expiresAt">) {
  return Prisma.sql`
    SELECT DISTINCT p."assetId" FROM archive_routable_posts(${plan.channel.chatId}, ${archivePublicationScope(plan.channel)}, 0, true) p
    WHERE p."streamerId" = ANY(${plan.streamerIds}::text[]) AND p."postedAt" >= ${plan.startsAt} AND p."postedAt" < ${plan.endsAt}
      AND lower(btrim(p."authorName")) <> ALL(${[...ignoredChatAuthors]}::text[])
      AND lower(p.login) <> ALL(${[...privateStreamerLogins]}::text[])`;
}

async function findChannel(reference: string) {
  return prisma.archiveChannel.findFirst({
    where: { AND: [
      reference.startsWith("@") ? { username: { equals: reference.slice(1), mode: "insensitive" } } : { chatId: reference },
      { OR: [{ legacy: null }, { legacyActive: true }] },
    ] },
    include: { sources: { where: { endsAt: null }, include: { streamer: true } } },
  });
}

async function showBackfills(ctx: Context, chatId?: string) {
  const jobs = await prisma.archiveBackfill.findMany({
    where: { chatId, channel: { OR: [{ legacy: null }, { legacyActive: true }] } },
    include: { channel: { select: { title: true } } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 8,
  });
  const keyboard = new InlineKeyboard();
  for (const job of jobs) keyboard.text(`${job.channel.title} · ${jobLabels[job.status]} · ${dateFormat.format(job.startsAt)}`, `history:job:${job.id}`).row();
  if (chatId) keyboard.text("Канал", `pub:open:${chatId}`);
  await ctx.reply(`Публикация истории\n\n/history ${chatId ?? "@канал"} ГГГГ-ММ-ДД ГГГГ-ММ-ДД\nМожно указать аккаунты после дат, например twitch:melharucos.`,
    { reply_markup: keyboard });
}

async function showJob(ctx: Context, id: string) {
  const job = await prisma.archiveBackfill.findUnique({ where: { id }, include: { channel: true } });
  if (!job) { await ctx.reply("Задание не найдено. Открой /history."); return; }
  const groups = await prisma.topicDelivery.groupBy({ by: ["status"], where: { backfillId: id }, _count: true });
  const staged = groups.reduce((count, row) => count + row._count, 0);
  const lines = [job.channel.title, period(job), jobLabels[job.status], `Подготовлено медиа · ${staged} из ${job.planned}`];
  lines.push(...groups.map(row => `${deliveryLabels[row.status]} · ${row._count}`));
  if (!job.enqueuing && staged < job.planned) lines.push(`Уже опубликовано или недоступно · ${job.planned - staged}`);
  const keyboard = new InlineKeyboard();
  if (job.status === "active") keyboard.text("Пауза", `history:pause:${id}`);
  if (job.status === "paused" && (!job.channel.legacy || job.channel.legacyActive)) keyboard.text("Продолжить", `history:resume:${id}`);
  keyboard.row().text("Обновить", `history:job:${id}`).text("Задания", `history:channel:${job.chatId}`);
  await ctx.reply(lines.join("\n"), { reply_markup: keyboard });
}

async function confirm(plan: Plan, adminId: number) {
  return prisma.$transaction(async tx => {
    const { chatId } = plan.channel;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${chatId}))`;
    const channel = await tx.archiveChannel.findUnique({ where: { chatId } });
    if (!channel || channel.revision !== plan.channel.revision || channel.status !== "active" || (channel.legacy && !channel.legacyActive)) return "stale";
    if (await tx.archiveBackfill.findFirst({ where: { chatId, status: { in: ["active", "paused"] } }, select: { id: true } })) return "busy";
    const job = await tx.archiveBackfill.create({ data: {
      chatId, streamerIds: plan.streamerIds, startsAt: plan.startsAt, endsAt: plan.endsAt, planned: plan.planned,
    } });
    const inserted = await tx.$executeRaw`
      INSERT INTO archive_backfill_items ("backfillId", "assetId")
      SELECT ${job.id}, eligible."assetId" FROM (${candidates(plan)}) eligible`;
    if (inserted !== plan.planned) throw new ChangedVolume();
    await tx.adminAuditLog.create({ data: {
      adminUsername: String(adminId), action: "archive_backfill_start", entityType: "archive_backfill", entityId: job.id,
      metadata: { chatId, planned: plan.planned, streamerIds: plan.streamerIds, startsAt: plan.startsAt.toISOString(), endsAt: plan.endsAt.toISOString() },
    } });
    return job;
  });
}

export function registerArchiveBackfill(bot: Bot, answerCallback: (ctx: Context) => Promise<void>) {
  const plans = new Map<number, Plan>();
  bot.command("history", async ctx => {
    if (!ctx.from) return;
    plans.delete(ctx.from.id);
    const input = ctx.match.trim();
    if (!input) return showBackfills(ctx);
    const [target, start, end, ...accounts] = input.split(/\s+/);
    const reference = destinationInput(target ?? "");
    const startsAt = dateBoundary(start ?? "");
    const lastDay = dateBoundary(end ?? "");
    if (!reference || !startsAt || !lastDay || lastDay < startsAt || startsAt > new Date()) {
      await ctx.reply("Отправь /history @канал ГГГГ-ММ-ДД ГГГГ-ММ-ДД. Период включительно, по Москве.");
      return;
    }
    const endsAt = new Date(Math.min(+lastDay + dayMs, Date.now()));
    const channel = await findChannel(reference);
    if (!channel || channel.status !== "active") { await ctx.reply("Канал должен быть активен в /publish."); return; }
    const selected = channel.sources.map(({ streamer }) => streamer).filter(streamer => !privateStreamerLogins.has(streamer.login.toLowerCase()));
    const names = new Set(accounts.map(account => account.toLowerCase()));
    const chosen = names.size ? selected.filter(streamer => names.has(`${streamer.platform}:${streamer.login.toLowerCase()}`)) : selected;
    if (!chosen.length || (names.size && names.size !== chosen.length)) {
      await ctx.reply("Укажи подключённые к каналу аккаунты в формате twitch:логин, kick:логин или wtv:логин.");
      return;
    }
    if (!await verifyDestination(ctx, channel.chatId)) return;
    const request = { channel, startsAt, endsAt, streamerIds: chosen.map(streamer => streamer.id) };
    const [{ count }] = await prisma.$queryRaw<[{ count: number }]>`SELECT count(*)::int AS count FROM (${candidates(request)}) eligible`;
    if (!count) { await ctx.reply("За этот период нет медиа для публикации."); return; }
    const preview = { ...request, planned: count, key: randomUUID(), expiresAt: Date.now() + previewLifetimeMs };
    plans.set(ctx.from.id, preview);
    for (let offset = 0; offset < chosen.length; offset += 20) {
      await ctx.reply([channel.title, period(preview), ...chosen.slice(offset, offset + 20).map(streamer => `${streamer.platform} · ${streamer.login}`)].join("\n"));
    }
    await ctx.reply(`Готово к публикации · ${count} медиа. Запустить?`, { reply_markup: new InlineKeyboard()
      .text("Подтвердить", `history:confirm:${preview.key}`).text("Отмена", `history:channel:${channel.chatId}`) });
  });
  bot.callbackQuery(/^history:channel:(-100\d+)$/, async ctx => {
    await answerCallback(ctx);
    plans.delete(ctx.from.id);
    await showBackfills(ctx, ctx.match[1]!);
  });
  bot.callbackQuery(/^history:job:([a-z0-9]{20,30})$/, async ctx => {
    await answerCallback(ctx);
    await showJob(ctx, ctx.match[1]!);
  });
  bot.callbackQuery(/^history:confirm:([a-f0-9-]{36})$/, async ctx => {
    await answerCallback(ctx);
    const plan = plans.get(ctx.from.id);
    if (!plan || plan.key !== ctx.match[1] || plan.expiresAt < Date.now()) {
      await ctx.reply("Подтверждение устарело. Открой /history и повтори команду.");
      return;
    }
    plans.delete(ctx.from.id);
    if (!await verifyDestination(ctx, plan.channel.chatId)) return;
    try {
      const job = await confirm(plan, ctx.from.id);
      if (job === "stale") { await ctx.reply("Настройки канала изменились. Повтори /history."); return; }
      if (job === "busy") { await ctx.reply("В канале уже есть незавершённое задание. Открой /history."); return; }
      await showJob(ctx, job.id);
    } catch (error) {
      if (!(error instanceof ChangedVolume)) throw error;
      await ctx.reply("Количество доступных медиа изменилось. Повтори /history, чтобы увидеть новый объём.");
    }
  });
  bot.callbackQuery(/^history:(pause|resume):([a-z0-9]{20,30})$/, async ctx => {
    await answerCallback(ctx);
    const id = ctx.match[2]!;
    const pause = ctx.match[1] === "pause";
    const job = await prisma.archiveBackfill.findUnique({ where: { id }, select: { chatId: true } });
    if (!job) return showJob(ctx, id);
    if (!pause && !await verifyDestination(ctx, job.chatId)) return;
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${job.chatId}))`;
      const updated = await tx.archiveBackfill.updateMany({
        where: { id, status: pause ? "active" : "paused", channel: { OR: [{ legacy: null }, { legacyActive: true }] } },
        data: { status: pause ? "paused" : "active" },
      });
      if (updated.count) await tx.adminAuditLog.create({ data: {
        adminUsername: String(ctx.from.id), action: pause ? "archive_backfill_pause" : "archive_backfill_resume",
        entityType: "archive_backfill", entityId: id,
      } });
    });
    await showJob(ctx, id);
  });
}
