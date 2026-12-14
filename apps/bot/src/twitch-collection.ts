import { randomUUID } from "node:crypto";
import { InlineKeyboard, type Bot, type Context } from "grammy";
import { parseWtvChannel } from "@dawgostan/core";
import { KickApi, KickError } from "@dawgostan/core/kick-api";
import { fetchWtvProfileByNickname, fetchWtvJson, WtvApiError } from "@dawgostan/core/wtv-api";
import type { Prisma, StreamPlatform } from "@prisma/client";
import { z } from "zod";
import { env, privateStreamerLogins } from "./env.js";
import { prisma } from "./prisma.js";

const pageSize = 10;
const confirmationMs = 5 * 60_000;
const loginPattern = /^[a-z0-9_]{1,25}$/;
const profileSchema = z.object({ id: z.string().regex(/^\d+$/), login: z.string().regex(loginPattern), display_name: z.string() });
type Profile = z.infer<typeof profileSchema> & { platform: StreamPlatform };
type OtherPlatform = Exclude<StreamPlatform, "twitch">;
const platformName = { twitch: "Twitch", kick: "Kick", wtv: "w.tv" };
const wtvIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const otherLogin = /^\/([a-z0-9_-]{1,128})\/?$/;
type Confirmation = { token: string; profile: Profile; enabled: boolean; revision: number; expiresAt: number };
const eventRoster = z.array(z.object({ accounts: z.array(z.object({
  platform: z.enum(["twitch", "kick", "wtv"]), login: z.string(), externalId: z.string(),
  validFrom: z.string().optional(), validUntil: z.string().optional(),
})) }));

const statusText = { pending: "ожидает применения", applied: "применено", error: "применено не полностью, worker повторит попытку" };

function collectionLink(input: string): { platform: StreamPlatform; login: string } | undefined {
  try {
    const url = new URL(input);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port) return;
    const host = url.hostname.replace(/^(?:www|m)\./, "");
    const platform = host === "twitch.tv" ? "twitch" : host === "kick.com" ? "kick" : host === "w.tv" ? "wtv" : undefined;
    const login = url.pathname.toLowerCase().match(otherLogin)?.[1];
    if (platform && login && (platform !== "twitch" || loginPattern.test(login))) return { platform, login };
  } catch {
    return;
  }
}

async function resolveOtherProfile(platform: OtherPlatform, login: string): Promise<Profile | undefined> {
  const signal = AbortSignal.timeout(10_000);
  try {
    if (platform === "kick") {
      const account = await new KickApi(fetch, signal).channel(login);
      return account.login === login ? { platform, id: `kick:${account.id}`, login, display_name: account.login } : undefined;
    }
    const profile = wtvIdPattern.test(login)
      ? await (async () => {
        const { channel } = z.object({ channel: z.object({ channelId: z.string().regex(wtvIdPattern), name: z.string() }) }).parse(
          await fetchWtvJson(`https://streams-search-service.w.tv/api/v1/channels/${encodeURIComponent(login)}`, login, signal),
        );
        return { userId: channel.channelId, nickname: channel.name };
      })()
      : (await fetchWtvProfileByNickname(login, signal)).profile;
    const accountLogin = profile.nickname.toLowerCase();
    if (!otherLogin.test(`/${accountLogin}`) || (wtvIdPattern.test(login) ? profile.userId.toLowerCase() !== login : accountLogin !== login)) return;
    return { platform, id: `wtv:${profile.userId}`, login: accountLogin, display_name: profile.nickname };
  } catch (error) {
    if ((error instanceof KickError && error.code === "rest_http_404") || (error instanceof WtvApiError && error.status === 404)) return;
    throw error;
  }
}

async function resolveTwitchProfile(login: string): Promise<Profile | undefined> {
  const { TWITCH_CLIENT_ID: client, TWITCH_CLIENT_SECRET: secret } = env;
  if (!client || !secret) throw new Error("Twitch credentials unavailable");
  const signal = AbortSignal.timeout(10_000);
  const credentials = await fetch("https://id.twitch.tv/oauth2/token", { method: "POST",
    body: new URLSearchParams({ client_id: client, client_secret: secret, grant_type: "client_credentials" }), signal });
  if (!credentials.ok) throw new Error("Twitch token request failed");
  const { access_token } = z.object({ access_token: z.string().min(1) }).parse(await credentials.json());
  const response = await fetch(`https://api.twitch.tv/helix/users?${new URLSearchParams({ login })}`, {
    headers: { "Client-ID": client, Authorization: `Bearer ${access_token}` }, signal,
  });
  if (!response.ok) throw new Error("Twitch account lookup failed");
  const account = z.object({ data: z.array(profileSchema) }).parse(await response.json()).data.find(account => account.login === login);
  return account && { ...account, platform: "twitch" };
}

export function baselineLogins(): string[] {
  return (env.TWITCH_CHANNELS ?? "").split(",").map(login => login.trim().toLowerCase().replace(/^#+/, "")).filter(Boolean);
}

export async function activeArchiveAccounts(db: Pick<Prisma.TransactionClient, "archiveEvent"> = prisma) {
  const now = new Date();
  const events = await db.archiveEvent.findMany({
    where: { startsAt: { lte: now }, supersededAt: null, OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
    select: { id: true, name: true, roster: true },
  });
  return events.flatMap(event => eventRoster.parse(event.roster).flatMap(person => person.accounts
    .filter(account => (!account.validFrom || new Date(account.validFrom) <= now) &&
      (!account.validUntil || new Date(account.validUntil) > now))
    .map(account => ({ ...account, name: event.name, eventId: event.id }))));
}

function navigation(keyboard: InlineKeyboard) {
  keyboard.row().text("Twitch", "collect:list:0").text("Kick", "collect:platform:kick:0").text("w.tv", "collect:platform:wtv:0");
}

async function otherAccounts(platform: OtherPlatform, db: Pick<Prisma.TransactionClient, "archiveEvent" | "streamer"> = prisma) {
  const inherited = new Map((platform === "kick"
    ? env.KICK_CHANNELS.split(",").map(login => login.trim().toLowerCase()).filter(Boolean)
    : env.WTV_CHANNELS.split(",").map(parseWtvChannel).filter(Boolean)).map(login => [login, login]));
  for (const account of await activeArchiveAccounts(db)) if (account.platform === platform) inherited.set(account.login, account.externalId);
  const known = await db.streamer.findMany({
    where: { platform, OR: [{ login: { in: [...inherited.keys()] } }, { twitchUserId: { in: [...inherited.values(),
      ...[...inherited.keys()].map(login => `${platform}:${login}`)] } }, { platformCollection: { isNot: null } }] },
    select: { twitchUserId: true, login: true, platformCollection: { select: { enabled: true, status: true } } },
  });
  const result = known.map(account => {
    for (const [login, id] of inherited) if (login === account.login || id === account.twitchUserId || `${platform}:${login}` === account.twitchUserId) inherited.delete(login);
    return { login: account.login, enabled: account.platformCollection?.enabled ?? true, status: account.platformCollection?.status };
  });
  for (const login of inherited.keys()) result.push({ login, enabled: true, status: undefined });
  return result.sort((a, b) => a.login.localeCompare(b.login));
}

async function showCollection(ctx: Context, offset = 0): Promise<void> {
  const eventAccounts = (await activeArchiveAccounts()).filter(account => account.platform === "twitch");
  const inherited = new Set(baselineLogins());
  const streamers = await prisma.streamer.findMany({
    where: { platform: "twitch", OR: [{ login: { in: [...inherited] } }, { twitchUserId: { in: eventAccounts.map(account => account.externalId) } }, { twitchCollection: { isNot: null } }] },
    select: { login: true, twitchUserId: true, twitchCollection: { select: { enabled: true, status: true } } },
  });
  const byId = new Map(streamers.map(streamer => [streamer.twitchUserId, streamer]));
  for (const account of eventAccounts) {
    const current = byId.get(account.externalId);
    if (!current?.twitchCollection) inherited.add(account.login);
  }
  const settings = new Map(streamers.filter(streamer => streamer.twitchCollection || inherited.has(streamer.login))
    .map(streamer => [streamer.login, streamer.twitchCollection]));
  const logins = [...new Set([...inherited, ...settings.keys()])].sort();
  const page = logins.slice(offset, offset + pageSize);
  const keyboard = new InlineKeyboard();
  const lines = page.map(login => {
    const setting = settings.get(login);
    const enabled = setting?.enabled ?? inherited.has(login);
    keyboard.text(`${enabled ? "Остановить" : "Включить"} ${login}`, `collect:edit:${enabled ? "off" : "on"}:${login}`).row();
    return `${login} · ${enabled ? "включён" : "выключен"}${setting ? ` · ${statusText[setting.status]}` : ""}`;
  });
  if (offset > 0) keyboard.text("← Назад", `collect:list:${offset - pageSize}`);
  if (offset + pageSize < logins.length) keyboard.text("Дальше →", `collect:list:${offset + pageSize}`);
  keyboard.row().text("Обновить", `collect:list:${offset}`);
  navigation(keyboard);
  await ctx.reply(["Сбор Twitch", ...lines, "", "Добавить аккаунт: /collect https://www.twitch.tv/имя"].join("\n"),
    { reply_markup: keyboard, link_preview_options: { is_disabled: true } });
}

async function saveSetting(confirmation: Confirmation, adminId: number) {
  const { profile, enabled, revision } = confirmation;
  return prisma.$transaction(async tx => {
    const lock = profile.platform === "kick" ? "kick-collection" : `${profile.platform}-collection:${profile.id}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lock}))`;
    const key = { platform: profile.platform, twitchUserId: profile.id };
    const existing = await tx.streamer.findUnique({ where: { platform_twitchUserId: key }, include: { twitchCollection: true, platformCollection: true } });
    const setting = profile.platform === "twitch" ? existing?.twitchCollection : existing?.platformCollection;
    const rename = enabled && existing && existing.login !== profile.login;
    if (rename && privateStreamerLogins.has(existing.login) && !privateStreamerLogins.has(profile.login)) return "private_rename";
    if (!rename && setting?.enabled === enabled) return setting.status;
    if ((setting?.revision ?? 0) !== revision) return "stale";
    if (enabled && profile.platform === "kick") {
      const active = (await otherAccounts("kick", tx)).filter(account => account.enabled);
      if (active.length >= 32 && !active.some(account => account.login === (existing?.login ?? profile.login))) return "limit";
    }
    const streamer = existing ?? await tx.streamer.create({ data: { ...key, login: profile.login, displayName: profile.display_name } });
    // The verified ID owns the setting even if the display name changes.
    if (rename) {
      await tx.streamer.update({ where: { id: streamer.id }, data: { login: profile.login, displayName: profile.display_name } });
    }
    const data = {
      where: { streamerId: streamer.id },
      create: { streamerId: streamer.id, enabled },
      update: { enabled, revision: { increment: 1 }, status: "pending" as const, requestedAt: new Date() },
    };
    if (profile.platform === "twitch") await tx.twitchCollectionSetting.upsert(data);
    else await tx.platformCollectionSetting.upsert(data);
    await tx.adminAuditLog.create({ data: {
      adminUsername: String(adminId), action: `${profile.platform}_collection_${enabled ? "enable" : "disable"}`,
      entityType: "streamer", entityId: streamer.id, metadata: { adminTelegramId: adminId, externalId: profile.id, login: profile.login },
    } });
    return "pending";
  });
}

export function registerTwitchCollection(bot: Bot, answerCallback: (ctx: Context) => Promise<void>): void {
  // One short-lived confirmation per permitted admin. Restarting clears unfinished confirmations.
  const confirmations = new Map<number, Confirmation>();
  const pages = new Map<number, { key: string; platform: OtherPlatform; accounts: Awaited<ReturnType<typeof otherAccounts>>; expiresAt: number }>();
  async function showOther(ctx: Context, platform: OtherPlatform, offset: number) {
    const keyboard = new InlineKeyboard();
    const roster = await otherAccounts(platform);
    const accounts = roster.slice(offset, offset + pageSize);
    const token = randomUUID();
    pages.set(ctx.from!.id, { key: token, platform, accounts, expiresAt: Date.now() + confirmationMs });
    const lines = accounts.map((account, index) => {
      keyboard.text(`${account.enabled ? "Остановить" : "Включить"} ${account.login}`, `collect:account:${token}:${index}`).row();
      return `${account.login} · ${account.enabled ? "включён" : "выключен"}${account.status ? ` · ${statusText[account.status]}` : ""}`;
    });
    if (offset > 0) keyboard.text("← Назад", `collect:platform:${platform}:${offset - pageSize}`);
    if (offset + pageSize < roster.length) keyboard.text("Дальше →", `collect:platform:${platform}:${offset + pageSize}`);
    keyboard.row().text("Обновить", `collect:platform:${platform}:${offset}`);
    navigation(keyboard);
    await ctx.reply([`Сбор ${platformName[platform]}`, ...lines, "", `Добавить аккаунт: /collect https://${platform === "kick" ? "kick.com" : "w.tv"}/имя`].join("\n"),
      { reply_markup: keyboard, link_preview_options: { is_disabled: true } });
  }
  async function preview(ctx: Context, login: string, enabled: boolean, platform: StreamPlatform = "twitch") {
    const adminId = ctx.from!.id;
    let profile: Profile | undefined;
    try {
      const existing = !enabled && await prisma.streamer.findUnique({
        where: { platform_login: { platform, login } },
        select: { twitchUserId: true, displayName: true },
      });
      profile = existing ? { platform, id: existing.twitchUserId, login, display_name: existing.displayName }
        : platform === "twitch" ? await resolveTwitchProfile(login) : await resolveOtherProfile(platform, login);
    } catch {
      await ctx.reply(`Не удалось проверить аккаунт в ${platformName[platform]}. Попробуй ещё раз.`);
      return;
    }
    if (!profile) {
      await ctx.reply(`Канал ${platformName[platform]} не найден.`);
      return;
    }
    const streamer = await prisma.streamer.findUnique({
      where: { platform_twitchUserId: { platform, twitchUserId: profile.id } },
      select: { login: true, twitchCollection: { select: { revision: true } }, platformCollection: { select: { revision: true } },
        publicationWindows: { where: { endsAt: null, channel: { OR: [{ legacy: null }, { legacyActive: true }] } },
          select: { channel: { select: { title: true } } } } },
    });
    const token = randomUUID();
    confirmations.set(adminId, { token, profile, enabled, revision: (platform === "twitch" ? streamer?.twitchCollection : streamer?.platformCollection)?.revision ?? 0,
      expiresAt: Date.now() + confirmationMs });
    const destinations: string[] = [];
    if (!enabled && !privateStreamerLogins.has(profile.login) && (!streamer || !privateStreamerLogins.has(streamer.login))) {
      const migrated = await prisma.archiveChannel.findMany({ where: { legacyActive: true }, select: { legacy: true, legacyEventId: true } });
      const legacyLogins = platform === "twitch" ? baselineLogins() : platform === "wtv"
        ? env.WTV_CHANNELS.split(",").map(parseWtvChannel) : env.KICK_CHANNELS.split(",").map(login => login.trim().toLowerCase());
      if (env.TELEGRAM_PUBLIC_CHANNEL_ID && !migrated.some(channel => channel.legacy === "original") && legacyLogins.includes(profile.login)) {
        destinations.push("Dawgostan");
      }
      const managedEvents = new Set(migrated.map(channel => channel.legacyEventId));
      for (const account of await activeArchiveAccounts()) {
        if (account.platform === platform && account.externalId === profile.id && !managedEvents.has(account.eventId)) destinations.push(account.name);
      }
      destinations.push(...(streamer?.publicationWindows ?? []).map(window => window.channel.title));
    }
    await ctx.reply(`${enabled ? "Включить" : "Остановить"} сбор аккаунта ${platformName[platform]} · ${profile.login}?` +
      (destinations.length ? `\nНовые медиа перестанут поступать в: ${[...new Set(destinations)].join(", ")}.` : ""), {
      reply_markup: new InlineKeyboard().text("Подтвердить", `collect:confirm:${token}`).text("Отмена", platform === "twitch" ? "collect:list:0" : `collect:platform:${platform}:0`),
    });
  }

  bot.command("collect", async ctx => {
    const input = ctx.match.trim();
    if (!input) return showCollection(ctx);
    const account = collectionLink(input);
    if (!account) { await ctx.reply("Пришли ссылку на канал Twitch, Kick или w.tv. Например: /collect https://kick.com/имя"); return; }
    await preview(ctx, account.login, true, account.platform);
  });
  bot.callbackQuery(/^collect:list:(\d{1,5})$/, async ctx => {
    await answerCallback(ctx);
    confirmations.delete(ctx.from.id);
    await showCollection(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^collect:edit:(on|off):([a-z0-9_]{1,25})$/, async ctx => {
    await answerCallback(ctx);
    await preview(ctx, ctx.match[2]!, ctx.match[1] === "on");
  });
  bot.callbackQuery(/^collect:platform:(kick|wtv):(\d{1,5})$/, async ctx => {
    await answerCallback(ctx);
    confirmations.delete(ctx.from.id);
    await showOther(ctx, ctx.match[1] as OtherPlatform, Number(ctx.match[2]));
  });
  bot.callbackQuery(/^collect:account:([a-f0-9-]{36}):(\d)$/, async ctx => {
    await answerCallback(ctx);
    const page = pages.get(ctx.from.id);
    const account = page?.accounts[Number(ctx.match[2])];
    if (!page || page.key !== ctx.match[1] || !account || page.expiresAt <= Date.now()) {
      await ctx.reply("Список устарел. Открой /collect.");
      return;
    }
    await preview(ctx, account.login, !account.enabled, page.platform);
  });
  bot.callbackQuery(/^collect:confirm:([a-f0-9-]{36})$/, async ctx => {
    await answerCallback(ctx);
    const confirmation = confirmations.get(ctx.from.id);
    if (!confirmation || confirmation.token !== ctx.match[1] || confirmation.expiresAt <= Date.now()) {
      await ctx.reply("Подтверждение устарело. Открой /collect и повтори действие.");
      return;
    }
    confirmations.delete(ctx.from.id);
    const status = await saveSetting(confirmation, ctx.from.id);
    const platform = confirmation.profile.platform;
    await ctx.reply(status === "limit" ? "Лимит сбора Kick — 32 аккаунта. Сначала останови сбор одного из них."
      : status === "stale" ? "Настройка уже изменилась. Открой /collect и повтори действие."
      : status === "private_rename" ? "Старый логин защищён настройкой приватности. Перед подключением нового логина добавь его в список приватных."
      : `${confirmation.profile.login} · сбор ${confirmation.enabled ? "включён" : "выключен"} · ${statusText[status]}`, {
      reply_markup: new InlineKeyboard().text("Статус сбора", platform === "twitch" ? "collect:list:0" : `collect:platform:${platform}:0`),
    });
  });
}
