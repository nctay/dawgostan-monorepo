import { extractUrls, hasSkipTelegramPublicTag, stripSkipTelegramPublicTag } from "@dawgostan/core";
import { fetchWtvJson, fetchWtvProfileByNickname } from "@dawgostan/core/wtv-api";
import type { Prisma, WtvPendingMessage } from "@prisma/client";
import { prisma } from "../prisma.js";
import { twitchChannels, wtvChannels } from "../env.js";
import { isIgnoredChatAuthor, isIgnoredChatCommand } from "./chat-filter.js";
import { ingestChatMessage } from "./twitch.js";
import { isWithinOfflineGrace, offlineGraceMs } from "./stream-grace.js";
import { isSupportedMediaCandidateUrl } from "./redirect-resolver.js";
import { logServiceAlert } from "../alert-log.js";
import { claimWtvMessages, prepareWtvMessage, scopeWtvMessageIds } from "./wtv-short-links.js";
import { PollRoster, runChangingPolls, runPolls, type PollTask } from "../polling.js";
import { unchangedSource, type CollectionSource } from "./platform-collection.js";

type WtvProfileResponse = {
  profile: {
    userId: string;
    nickname: string;
  };
};

type WtvChannelResponse = {
  channel: WtvChannel;
};

type WtvChannel = {
  channelId: string;
  name: string;
  live: boolean;
  liveStreamId?: string | null;
  liveStream?: WtvStream | null;
};

type WtvStream = {
  streamId: string;
  title: string;
  state: "started" | "finished" | string;
  startedAt: string;
  finishedAt?: string | null;
  playbackUrl?: string | null;
};

type WtvMessagesResponse = {
  messages: WtvMessage[];
};

type WtvMessage = {
  messageId: string;
  type: string;
  content?: string;
  sender?: {
    userId?: string;
    nickname?: string;
  };
  createdAt: string;
};

type PageMedia = {
  id: string;
  signature: string;
  payload: { authorName: string; authorTwitchId?: string; postedAt: Date; messageText: string; skipTelegramPublic: boolean };
  urls: string[];
  archived: boolean;
};

const searchApiUrl = "https://streams-search-service.w.tv/api/v1";
const chatApiUrl = "https://chats-service.w.tv/api/v1";
const wtvMessagePageSize = 100;
const wtvRetryBatchSize = 4;
const maxConcurrentChannelPolls = 4;
let configuredTwitchChannels = twitchChannels;
type RetainedWtvWindow = { externalId: string; startsAt: Date; endsAt: Date | null };
let eventWtvWindows: RetainedWtvWindow[] = [];
const pollRoster = new PollRoster();
let disabledWtvIds = new Set<string>();
const wtvSources = new Map<string, { source: CollectionSource; abort: AbortController; task: PollTask; applied: boolean }>();
const activeChannelPolls = new Map<string, { kind: "poll" | "expiry"; done: Promise<void> }>();
const failedPolls = new Map<string, number>();
const resolvedChannelIds = new Map<string, string>();

export function configureWtvSources(sources: { twitch: string[]; wtv: Array<string | CollectionSource> }, retainedEventWindows: RetainedWtvWindow[] = []): void {
  configuredTwitchChannels = sources.twitch;
  eventWtvWindows = retainedEventWindows;
  updateWtvSources(sources.wtv.map(source => typeof source === "string" ? { login: source } : source));
}

export function updateWtvSources(sources: CollectionSource[], disabled: string[] = []): void {
  disabledWtvIds = new Set(disabled);
  const next = new Map(sources.filter(source => {
    const id = resolvedChannelIds.get(source.login);
    return !id || !disabledWtvIds.has(`wtv:${id}`);
  }).map(source => [source.login, source]));
  for (const [login, current] of wtvSources) {
    const source = next.get(login);
    if (source && unchangedSource(current.source, source)) continue;
    current.abort.abort();
    wtvSources.delete(login);
    const resolvedId = resolvedChannelIds.get(login);
    if (!resolvedId || !disabledWtvIds.has(`wtv:${resolvedId}`)) resolvedChannelIds.delete(login);
    failedPolls.delete(login);
  }
  for (const source of next.values()) {
    if (wtvSources.has(source.login)) continue;
    const abort = new AbortController();
    const cache = new Map<string, string>();
    const current = { source, abort, applied: false, task: {
      code: "wtv_task_failed", title: "Не удалось проверить WTV-стримы", component: "wtv",
      run: async (workerSignal?: AbortSignal) => {
        const signal = workerSignal ? AbortSignal.any([workerSignal, abort.signal]) : abort.signal;
        if (signal.aborted) return;
        try {
          await pollWtvChannel(source, cache, signal);
          if (!signal.aborted) current.applied = true;
        } catch (error) {
          if (signal.aborted) return;
          current.applied = false;
          logServiceAlert({ code: "wtv_poll_failed", title: "WTV недоступен", component: "wtv", context: `channel=${source.login}`, error });
        }
      },
    } };
    wtvSources.set(source.login, current);
  }
  pollRoster.update([...wtvSources.values()].map(({ task }) => task));
}

updateWtvSources(wtvChannels.map(login => ({ login })));

export function wtvCollectionApplied(source: CollectionSource): boolean {
  const current = wtvSources.get(source.login);
  return !!current && unchangedSource(current.source, source) && current.applied;
}

export function updateTwitchSourcesForSessionCleanup(logins: string[]): void {
  configuredTwitchChannels = logins;
}

export async function pollWtvStreams(signal?: AbortSignal): Promise<void> {
  const cleanup = [{ code: "wtv_task_failed", title: "Не удалось очистить завершённые сессии", component: "database", run: cleanupUnconfiguredSessions }];
  if (!signal) await runPolls(pollRoster.tasks, maxConcurrentChannelPolls);
  await Promise.all([
    signal ? runChangingPolls(pollRoster, maxConcurrentChannelPolls, signal) : Promise.resolve(),
    runPolls(cleanup, 1, signal),
  ]);
}

function configuredWtvAccounts(): Prisma.StreamerWhereInput {
  const channels = [...wtvSources.keys()];
  const ids = [...new Set([...channels.filter(isUuid), ...channels.flatMap(login => resolvedChannelIds.get(login) ?? []),
    ...Array.from(wtvSources.values(), ({ source }) => source.externalId?.slice(4)).filter((id): id is string => !!id)])].map(id => `wtv:${id}`);
  return { platform: "wtv", OR: [{ login: { in: channels } }, { twitchUserId: { in: ids } }] };
}

function eventWindowMessages(): Prisma.WtvPendingMessageWhereInput[] {
  return eventWtvWindows.map(window => ({
    postedAt: { gte: window.startsAt, ...(window.endsAt ? { lt: window.endsAt } : {}) },
    session: { streamer: { platform: "wtv", twitchUserId: window.externalId } },
  }));
}

const managedWtvMessages = { session: { streamer: { platform: "wtv" as const, platformCollection: { isNot: null } } } };

/** Accepted retry payloads remain valid after their source collector or session is retired. */
export async function processRetiredWtvMessages(signal?: AbortSignal): Promise<void> {
  const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
  const messages = await prisma.wtvPendingMessage.findMany({
    where: { OR: [managedWtvMessages, ...eventWindowMessages()], session: { OR: [
      { status: "ended" }, { streamer: { NOT: configuredWtvAccounts() } },
    ] } },
    include: { session: { include: { streamer: true } } },
    orderBy: [{ lastAttemptAt: "asc" }, { messageId: "asc" }], take: wtvRetryBatchSize,
  });
  for (const message of messages) {
    if (deadline.aborted) return;
    const { session } = message, { streamer } = session;
    await withChannelPoll(streamer.twitchUserId.slice(4), "poll", () => retryMessages(streamer.login, [message], deadline, {
      streamerId: streamer.id, streamerExternalId: streamer.twitchUserId, streamSessionId: session.id,
      startedAt: session.startedAt, youtubeDisabledUntil: streamer.youtubeDisabledUntil,
    }));
  }
}

async function pollWtvChannel(source: CollectionSource, recentMessageIds: Map<string, string>, signal?: AbortSignal): Promise<void> {
  const configuredChannel = source.login;
  const timeout = AbortSignal.timeout(15_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const startedAt = Date.now();
  try {
    const profile = source.externalId ? { profile: { userId: source.externalId.slice(4), nickname: source.login } }
      : await fetchWtvProfile(configuredChannel, deadline);
    if (signal?.aborted) return;
    const login = profile.profile.nickname.toLowerCase();
    const channelId = profile.profile.userId;
    resolvedChannelIds.set(configuredChannel, channelId);
    if (disabledWtvIds.has(`wtv:${channelId}`)) return;
    await withChannelPoll(channelId, "poll", async () => {
      const pageSize = await pollResolvedChannel(login, channelId, recentMessageIds, deadline, source.startsAt);
      if (!signal?.aborted) await expireChannelGrace(channelId, Date.now());
      console.log(`[wtv] poll channel=${login} live=${pageSize !== null}${pageSize === null ? "" : ` messages=${pageSize}/${wtvMessagePageSize}`}`);
    });
    failedPolls.delete(configuredChannel);
  } catch (error) {
    if (!signal?.aborted) {
      failedPolls.set(configuredChannel, startedAt);
      await expireAfterFailedPoll(configuredChannel);
    }
    throw error;
  }
}

async function expireAfterFailedPoll(channel: string) {
  const id = resolvedChannelIds.get(channel) ?? (isUuid(channel) ? channel : undefined);
  const stored = await prisma.streamer.findFirst({
    where: { platform: "wtv", ...(id ? { twitchUserId: `wtv:${id}` } : { login: channel }) },
    select: { login: true, twitchUserId: true },
  });
  if (!stored) return;
  const channelId = stored.twitchUserId.slice(4);
  // A failed nickname lookup must let the UUID (and vice versa) observe a
  // reconnect. Expire only grace periods that elapsed before every failed poll began.
  let checkedAt = Infinity;
  for (const alias of wtvSources.keys()) {
    if (alias !== channel && alias !== channelId && alias !== stored.login && resolvedChannelIds.get(alias) !== channelId) continue;
    const failedAt = failedPolls.get(alias);
    if (failedAt === undefined) return;
    checkedAt = Math.min(checkedAt, failedAt);
  }
  await withChannelPoll(channelId, "expiry", () => expireChannelGrace(channelId, checkedAt));
}

async function withChannelPoll(channelId: string, kind: "poll" | "expiry", run: () => Promise<void>) {
  const active = activeChannelPolls.get(channelId);
  if (active && (active.kind === "poll" || kind === "expiry")) return active.done;
  // A fresh channel observation must still run after an in-flight expiry.
  const done = active ? active.done.catch(() => undefined).then(run) : run();
  activeChannelPolls.set(channelId, { kind, done });
  try {
    await done;
  } finally {
    if (activeChannelPolls.get(channelId)?.done === done) activeChannelPolls.delete(channelId);
  }
}

async function pollResolvedChannel(login: string, channelId: string, recentMessageIds: Map<string, string>, deadline: AbortSignal, startsAt?: Date): Promise<number | null> {
  const channel = (await fetchWtvChannel(channelId, deadline)).channel;
  if (deadline.aborted) return null;
  if (channel.channelId !== channelId) throw new Error("w.tv channel identity mismatch");
  const liveStream = channel.liveStream && channel.liveStream.state === "started" && channel.liveStream.playbackUrl ? channel.liveStream : null;

  if (!channel.live || !liveStream) {
    await prisma.streamer.updateMany({
      where: { platform: "wtv", twitchUserId: `wtv:${channelId}` },
      data: { lastStatus: "offline", lastCheckedAt: new Date() },
    });
    const streamer = { platform: "wtv" as const, twitchUserId: `wtv:${channelId}` };
    const sessionUpdate = await prisma.streamSession.updateMany({
      where: { streamer, status: "live", endedAt: null }, data: { endedAt: new Date() },
    });
    if (sessionUpdate.count > 0) console.log(`[wtv] offline login=${login} sessions=${sessionUpdate.count}`);
    const cutoff = new Date(Date.now() - offlineGraceMs);
    const pending = await pendingMessages({ session: { streamer, status: "live", endedAt: { gt: cutoff } } });
    await retryMessages(login, pending, deadline);
    return null;
  }

  const streamerLogin = startsAt ? login : channel.name.toLowerCase();
  const session = await upsertLiveStreamer(channel, liveStream, streamerLogin);
  const pending = await pendingMessages({ sessionId: session.id });
  return ingestRecentMessages(streamerLogin, channelId, session, recentMessageIds, pending, deadline, startsAt);
}

async function upsertLiveStreamer(channel: WtvChannel, stream: WtvStream, login: string) {
  const startedAt = parseDate(stream.startedAt);
  const wtvStreamId = `wtv:${stream.streamId}`;
  const streamer = await prisma.streamer.upsert({
    where: { platform_twitchUserId: { platform: "wtv", twitchUserId: `wtv:${channel.channelId}` } },
    create: {
      platform: "wtv",
      twitchUserId: `wtv:${channel.channelId}`,
      login,
      displayName: channel.name,
      lastStatus: "online",
      lastCheckedAt: new Date(),
    },
    update: {
      login,
      displayName: channel.name,
      lastStatus: "online",
      lastCheckedAt: new Date(),
    },
  });

  const active = await prisma.streamSession.findFirst({
    where: { streamerId: streamer.id, status: "live" },
    orderBy: { startedAt: "desc" },
  });

  if (active?.twitchStreamId && active.twitchStreamId !== wtvStreamId && !isWithinOfflineGrace(active.endedAt, startedAt)) {
    await prisma.streamSession.update({
      where: { id: active.id },
      data: { status: "ended", endedAt: startedAt },
    });
  }

  if (active && (!active.twitchStreamId || active.twitchStreamId === wtvStreamId || isWithinOfflineGrace(active.endedAt, startedAt))) {
    await prisma.streamSession.update({
      where: { id: active.id },
      data: {
        twitchStreamId: wtvStreamId,
        title: stream.title,
        startedAt: active.startedAt,
        endedAt: null,
      },
    });
    return { id: active.id, startedAt: active.startedAt };
  }

  const session = await prisma.streamSession.create({
    data: {
      streamerId: streamer.id,
      twitchStreamId: wtvStreamId,
      title: stream.title,
      startedAt,
      status: "live",
    },
    select: { id: true },
  });
  return { id: session.id, startedAt };
}

async function ingestRecentMessages(login: string, channelId: string, session: { id: string; startedAt: Date }, recentMessageIds: Map<string, string>, pending: WtvPendingMessage[], deadline: AbortSignal, startsAt?: Date): Promise<number> {
  let body: WtvMessagesResponse;
  try {
    body = await fetchWtvMessages(channelId, deadline);
  } catch (error) {
    await retryMessages(login, pending, deadline);
    throw error;
  }

  if (startsAt) body.messages = body.messages.filter(message => new Date(message.createdAt) >= startsAt);
  // The API can edit a message without changing its ID. Only identical page entries are cached.
  const scopedIds = await scopeWtvMessageIds(`wtv:${channelId}`, body.messages.map(message => message.messageId));
  const page = body.messages.map((message, index) => ({
    message, id: scopedIds[index]!,
    signature: JSON.stringify([session.id, message.type, message.content, message.sender?.nickname, message.sender?.userId, message.createdAt]),
  })).reverse().filter(entry => recentMessageIds.get(entry.id) !== entry.signature);
  const ids = [...new Set(page.map(entry => entry.id))];
  const privateIds = page.filter(({ message }) => hasSkipTelegramPublicTag(cleanWtvMessageText(message.content ?? ""))).map(entry => entry.id);
  if (privateIds.length) {
    // Apply privacy observations to their original broadcast before any URL work.
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM (SELECT DISTINCT unnest(${privateIds}::text[]) AS id ORDER BY id) AS ids,
        LATERAL pg_advisory_xact_lock(hashtextextended(ids.id, 0))`;
      await tx.wtvMessageOwner.updateMany({ where: { messageId: { in: privateIds }, skipTelegramPublic: false }, data: { skipTelegramPublic: true } });
      await tx.wtvPendingMessage.updateMany({ where: { messageId: { in: privateIds }, skipTelegramPublic: false }, data: { skipTelegramPublic: true } });
      await tx.chatPost.updateMany({ where: { rawTwitchMessageId: { in: privateIds }, skipTelegramPublic: false }, data: { skipTelegramPublic: true } });
    });
  }
  const posts = ids.length ? await prisma.chatPost.findMany({
    where: { rawTwitchMessageId: { in: ids } }, orderBy: [{ postedAt: "asc" }, { id: "asc" }],
    select: { rawTwitchMessageId: true, streamSessionId: true, authorTwitchId: true, authorName: true, postedAt: true, messageText: true, skipTelegramPublic: true },
  }) : [];
  const archived = new Map<string, typeof posts[number]>();
  for (const post of posts) {
    const id = post.rawTwitchMessageId;
    if (!id) continue;
    const previous = archived.get(id);
    if (!previous || (previous.streamSessionId !== session.id && post.streamSessionId === session.id)) archived.set(id, post);
  }
  const pendingById = new Map(pending.map(row => [row.messageId, row]));
  if (ids.length && pending.length === wtvRetryBatchSize) {
    const more = await prisma.wtvPendingMessage.findMany({ where: { sessionId: session.id, messageId: { in: ids } } });
    for (const row of more) pendingById.set(row.messageId, row);
  }
  const freshCandidates: PageMedia[] = [];
  const edits: PageMedia[] = [];
  for (const entry of page) {
    const { message, id, signature } = entry;
    const queued = pendingById.get(id);
    const post = archived.get(id);
    if (post && post.streamSessionId !== session.id) continue;
    const messageText = cleanWtvMessageText(message.content ?? "");
    const postedAt = new Date(message.createdAt);
    const edited = message.type === "MESSAGE" && message.sender?.nickname && Number.isFinite(+postedAt) && postedAt >= session.startedAt &&
      !isIgnoredChatAuthor(message.sender.nickname) && !isIgnoredChatCommand(messageText) ? {
        authorName: message.sender.nickname, authorTwitchId: message.sender.userId ? `wtv:${message.sender.userId}` : undefined,
        postedAt, messageText, skipTelegramPublic: hasSkipTelegramPublicTag(messageText),
      } : undefined;
    const urls = edited ? extractUrls(stripSkipTelegramPublicTag(messageText)).filter(isSupportedMediaCandidateUrl) : [];
    const original = post ?? queued ?? (urls.length ? edited : undefined);
    if (!original) {
      rememberMessage(recentMessageIds, id, signature);
      continue;
    }
    const payload = {
      authorName: original.authorName, authorTwitchId: original.authorTwitchId ?? undefined, postedAt: original.postedAt,
      messageText: original.messageText, skipTelegramPublic: hasSkipTelegramPublicTag(messageText) || original.skipTelegramPublic,
    };
    const media = { id, signature, payload, urls, archived: Boolean(post) };
    if (!queued) {
      freshCandidates.push(media);
    } else if (messageText !== queued.messageText || (payload.skipTelegramPublic && !queued.skipTelegramPublic)) {
      edits.push(media);
    }
  }

  // Filter a replayed page in one lookup, including IDs whose retry payloads have expired.
  const foreign = freshCandidates.length ? await prisma.wtvMessageOwner.findMany({
    where: { messageId: { in: freshCandidates.map(entry => entry.id) }, sessionId: { not: session.id } }, select: { messageId: true },
  }) : [];
  const retired = new Set(foreign.map(row => row.messageId));
  const fresh = freshCandidates.filter(({ id, signature }) => {
    if (!retired.has(id)) return true;
    rememberMessage(recentMessageIds, id, signature);
    return false;
  });

  // A failed retry or a deadline must not discard the page we just fetched.
  const staged = pending.length > 0 && fresh.length > 0;
  if (staged) await deferPageMessages(session.id, fresh);
  for (const { id, signature, payload, urls } of edits) {
    await prepareWtvMessage(session.id, id, payload, urls, true);
    rememberMessage(recentMessageIds, id, signature);
  }
  await retryMessages(login, pending, deadline);
  const deferred: PageMedia[] = [];
  for (const entry of fresh) {
    const { id, signature, payload, urls } = entry;
    if (recentMessageIds.get(id) === signature) continue;
    if (!deadline.aborted) {
      await ingestChatMessage({ platform: "wtv", streamerLogin: login, wtvSessionId: session.id, twitchMessageId: id,
        wtvCandidateUrls: urls, signal: deadline, ...payload });
    }
    if (deadline.aborted && !staged) {
      deferred.push(entry);
    } else {
      rememberMessage(recentMessageIds, id, signature);
    }
  }
  if (deferred.length) {
    await deferPageMessages(session.id, deferred);
    for (const { id, signature } of deferred) rememberMessage(recentMessageIds, id, signature);
  }
  return body.messages.length;
}

async function deferPageMessages(sessionId: string, entries: PageMedia[]) {
  // Save the unattempted page in one batch before yielding the polling slot.
  const fresh = entries.filter(entry => !entry.archived);
  const ids = fresh.map(entry => entry.id);
  const privateIds = fresh.filter(entry => entry.payload.skipTelegramPublic).map(entry => entry.id);
  const handled = new Set<string>();
  if (ids.length) {
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM (SELECT DISTINCT unnest(${ids}::text[]) AS id ORDER BY id) AS ids,
        LATERAL pg_advisory_xact_lock(hashtextextended(ids.id, 0))`;
      const owners = await claimWtvMessages(tx, sessionId, ids, privateIds);
      const byId = new Map(owners.map(owner => [owner.messageId, owner]));
      const data = fresh.flatMap(({ id, payload }) => {
        const owner = byId.get(id);
        if (owner) return [{ sessionId, messageId: id, sourceUrls: [], ...payload, skipTelegramPublic: owner.skipTelegramPublic }];
        handled.add(id);
        return [];
      });
      const inserted = await tx.wtvPendingMessage.createManyAndReturn({ data, skipDuplicates: true, select: { messageId: true } });
      for (const row of inserted) handled.add(row.messageId);
      if (privateIds.length) {
        await tx.wtvPendingMessage.updateMany({ where: { sessionId, messageId: { in: privateIds }, skipTelegramPublic: false },
          data: { skipTelegramPublic: true } });
        await tx.chatPost.updateMany({ where: { streamSessionId: sessionId, rawTwitchMessageId: { in: privateIds }, skipTelegramPublic: false },
          data: { skipTelegramPublic: true } });
      }
    });
  }
  for (const { id, payload, urls } of entries) {
    // A concurrent worker or an older archive row owns the original context.
    if (!handled.delete(id)) await prepareWtvMessage(sessionId, id, payload, urls, true);
  }
}

function rememberMessage(cache: Map<string, string>, id: string, signature: string) {
  if (!cache.has(id) && cache.size === wtvMessagePageSize) cache.delete(cache.keys().next().value!);
  cache.set(id, signature);
}

function pendingMessages(where: Prisma.WtvPendingMessageWhereInput) {
  return prisma.wtvPendingMessage.findMany({ where, orderBy: [{ lastAttemptAt: "asc" }, { messageId: "asc" }], take: wtvRetryBatchSize });
}

async function retryMessages(login: string, messages: WtvPendingMessage[], deadline: AbortSignal, acceptedContext?: Parameters<typeof ingestChatMessage>[1]) {
  for (const message of messages) {
    if (deadline.aborted) break;
    try {
      await ingestChatMessage({
        platform: "wtv", streamerLogin: login, wtvSessionId: message.sessionId, twitchMessageId: message.messageId,
        authorName: message.authorName, authorTwitchId: message.authorTwitchId ?? undefined, skipTelegramPublic: message.skipTelegramPublic,
        messageText: message.messageText, postedAt: message.postedAt, wtvCandidateUrls: message.sourceUrls, signal: deadline,
      }, acceptedContext);
    } catch (error) {
      logServiceAlert({ code: "wtv_retry_failed", title: "Не удалось обработать сообщение WTV", component: "wtv",
        context: `channel=${login} message=${message.messageId}`, error });
    }
  }
}

async function fetchWtvProfile(channel: string, deadline: AbortSignal): Promise<WtvProfileResponse> {
  if (isUuid(channel)) {
    const response = await fetchWtvChannel(channel, deadline);
    return { profile: { userId: response.channel.channelId, nickname: response.channel.name } };
  }
  return fetchWtvProfileByNickname(channel, deadline);
}

async function fetchWtvChannel(channelId: string, deadline: AbortSignal): Promise<WtvChannelResponse> {
  return fetchWtvJson<WtvChannelResponse>(`${searchApiUrl}/channels/${encodeURIComponent(channelId)}`, channelId, deadline);
}

async function fetchWtvMessages(channelId: string, deadline: AbortSignal): Promise<WtvMessagesResponse> {
  return fetchWtvJson<WtvMessagesResponse>(`${chatApiUrl}/chats/${encodeURIComponent(channelId)}/messages`, channelId, deadline, { limit: String(wtvMessagePageSize) });
}

async function expireChannelGrace(channelId: string, checkedAt: number): Promise<void> {
  const cutoff = new Date(checkedAt - offlineGraceMs);
  await prisma.streamSession.updateMany({
    where: { streamer: { platform: "wtv", twitchUserId: `wtv:${channelId}` }, status: "live", endedAt: { lt: cutoff } }, data: { status: "ended" },
  });
}

async function cleanupUnconfiguredSessions(): Promise<void> {
  const cutoff = new Date(Date.now() - offlineGraceMs);
  await prisma.streamSession.updateMany({
    where: { status: "live", endedAt: { lt: cutoff }, streamer: { platform: { in: ["twitch", "wtv"] }, NOT: { OR: [
      configuredWtvAccounts(),
      { platform: "twitch", login: { in: configuredTwitchChannels } },
    ] } } }, data: { status: "ended" },
  });
  // Keep the accepted messages and redirect rows for retired managed sessions until their retries drain.
  const retained = eventWtvWindows.length ? await prisma.wtvPendingMessage.findMany({
    where: { OR: eventWindowMessages() }, select: { sessionId: true, messageId: true },
  }) : [];
  const ended = { session: { status: "ended" as const }, NOT: { OR: [managedWtvMessages, ...retained] } };
  await prisma.wtvPendingMessage.deleteMany({ where: ended });
  await prisma.wtvRedirect.deleteMany({ where: ended });
}

function parseDate(value: string): Date {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function cleanWtvMessageText(messageText: string): string {
  let cleaned = messageText;
  for (const url of extractUrls(messageText)) {
    if (isIgnoredWtvStickerUrl(url)) cleaned = cleaned.replace(url, " ");
  }
  return cleaned
    .replace(/\bGSS-media\S*/gi, " ")
    .replace(/\bME-[a-z0-9_-]+\.(?:gif|png|webp|jpe?g)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isIgnoredWtvStickerUrl(rawUrl: string): boolean {
  try {
    const url = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
    return url.hostname.toLowerCase().startsWith("gss-");
  } catch {
    return /^gss-/i.test(rawUrl);
  }
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
