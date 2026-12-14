import { extractUrls } from "@dawgostan/core";
import { KickApi, KickError, kickLog, type KickChannel, type KickMessage } from "@dawgostan/core/kick-api";
import { prisma } from "../prisma.js";
import { isIgnoredChatAuthor, isIgnoredChatCommand, stripSkipTelegramPublicTag } from "./chat-filter.js";
import { isSupportedMediaCandidateUrl } from "./redirect-resolver.js";
import { offlineGraceMs } from "./stream-grace.js";
import { unchangedSource, type CollectionSource } from "./platform-collection.js";

type ChannelState = { source: CollectionSource; channel: KickChannel; checkedAt: number; catchingUp: boolean; startsAt: Date };
type Candidate = { channelId: string; message: KickMessage };
const maxMemoryCandidates = 256;
const maxPendingCandidates = 10_000;
const maxCatchupPages = 8;

export class KickCapture {
  readonly states = new Map<string, ChannelState>();
  private readonly candidates = new Map<string, Candidate>();
  private readonly latest = new Map<string, KickMessage>();
  private flushing?: Promise<void>;
  private sources = new Map<string, CollectionSource>();
  private disabledIds = new Set<string>();
  private needsRebind = false;

  constructor(channels: CollectionSource[], private readonly api: KickApi, private readonly statusMaxAgeMs: number,
    private readonly recover: () => void, private readonly captureStartedAt: Date) {
    this.setSources(channels);
  }

  setSources(channels: CollectionSource[], disabledIds: Iterable<string> = []): boolean {
    const next = new Map(channels.map(source => [source.login, source]));
    const disabled = new Set(disabledIds);
    const changed = next.size !== this.sources.size || [...next.values()].some(source => {
      const previous = this.sources.get(source.login);
      return !previous || !unchangedSource(source, previous);
    }) || disabled.size !== this.disabledIds.size || [...disabled].some(id => !this.disabledIds.has(id));
    if (!changed) return false;
    for (const [login, source] of next) {
      const previous = this.sources.get(login);
      if (previous && unchangedSource(source, previous)) next.set(login, previous);
    }
    for (const [login, state] of this.states) {
      if (next.get(login) === state.source && !disabled.has(`kick:${state.channel.id}`)) continue;
      this.states.delete(login);
      this.needsRebind = true;
      this.latest.delete(state.channel.id);
    }
    this.sources = next;
    this.disabledIds = disabled;
    return true;
  }

  applied(source: CollectionSource): boolean {
    const state = this.states.get(source.login);
    return !!state && unchangedSource(state.source, source) && !state.catchingUp && Date.now() - state.checkedAt <= this.statusMaxAgeMs;
  }

  async poll(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await Promise.all([...this.sources.values()].map(async source => {
      const { login } = source;
      const previous = this.states.get(login);
      try {
        const channel = await this.api.channel(login);
        if (signal.aborted || this.sources.get(login) !== source || this.disabledIds.has(`kick:${channel.id}`)) return;
        if (source.externalId && source.externalId !== `kick:${channel.id}`) throw new KickError("channel_identity_mismatch");
        const observedAt = new Date();
        await this.syncStatus(channel, observedAt, source.externalId ? source.login : channel.login);
        if (signal.aborted || this.sources.get(login) !== source || this.disabledIds.has(`kick:${channel.id}`)) return;
        const changed = !previous || previous.channel.chatroomId !== channel.chatroomId || previous.channel.id !== channel.id;
        const wasStale = previous && Date.now() - previous.checkedAt > this.statusMaxAgeMs;
        const startsAt = source.startsAt && source.startsAt > this.captureStartedAt ? source.startsAt : this.captureStartedAt;
        const next = { source, channel, startsAt, checkedAt: +observedAt, catchingUp: changed || Boolean(wasStale) || (previous?.catchingUp ?? false) };
        this.states.set(login, previous && !changed ? Object.assign(previous, next) : next);
        if (changed || wasStale) this.needsRebind = true;
      } catch (error) {
        if (signal.aborted || this.sources.get(login) !== source) return;
        kickLog("status_failed", login, { code: error instanceof KickError ? error.code : "status_database_failed" });
        await prisma.streamer.updateMany({ where: { platform: "kick", ...(previous ? { twitchUserId: `kick:${previous.channel.id}` } : { login }) },
          data: { lastStatus: "unknown" } });
        const stored = previous ? null : await prisma.streamer.findFirst({ where: { platform: "kick", login }, select: { twitchUserId: true, lastCheckedAt: true } });
        const checkedAt = previous?.checkedAt ?? stored?.lastCheckedAt?.getTime();
        const externalId = previous ? `kick:${previous.channel.id}` : stored?.twitchUserId;
        if (externalId && checkedAt !== undefined && Date.now() - checkedAt > this.statusMaxAgeMs) {
          if (previous) previous.catchingUp = true;
          const inferredEnd = new Date(checkedAt + this.statusMaxAgeMs);
          const expired = await prisma.streamSession.updateMany({ where: { streamer: { platform: "kick", twitchUserId: externalId }, status: "live", endedAt: null },
            data: { endedAt: inferredEnd } });
          if (expired.count) kickLog("status_stale", login, { cutoff: inferredEnd.toISOString() });
        }
      }
    }).map(task => task.catch(() => kickLog("status_database_failed"))));
    if (this.needsRebind) {
      this.needsRebind = false;
      this.recover();
    }
    if (!this.sources.size || signal.aborted) return;
    await prisma.streamSession.updateMany({ where: { streamer: { platform: "kick", login: { in: [...this.sources.keys()] } }, status: "live",
      endedAt: { lte: new Date(Date.now() - offlineGraceMs) } }, data: { status: "ended" } });
  }

  private async syncStatus(channel: KickChannel, now: Date, login: string): Promise<void> {
    await prisma.$transaction(async tx => {
      const old = await tx.streamer.findUnique({ where: { platform_twitchUserId: { platform: "kick", twitchUserId: `kick:${channel.id}` } } });
      const streamer = await tx.streamer.upsert({ where: { platform_twitchUserId: { platform: "kick", twitchUserId: `kick:${channel.id}` } },
        create: { platform: "kick", twitchUserId: `kick:${channel.id}`, login, displayName: channel.login,
          lastStatus: channel.live ? "online" : "offline", lastCheckedAt: now },
        update: { login, displayName: channel.login, lastStatus: channel.live ? "online" : "offline", lastCheckedAt: now } });
      await tx.kickCaptureChannel.upsert({ where: { channelId: channel.id }, create: { channelId: channel.id, login, chatroomId: channel.chatroomId },
        update: { login, chatroomId: channel.chatroomId } });
      const active = await tx.streamSession.findFirst({ where: { streamerId: streamer.id, status: "live" }, orderBy: { startedAt: "desc" } });
      if (!channel.live) {
        // On restart an old online observation cannot grant a fresh 30-minute grace.
        const inferredEnd = new Date(Math.min(+now, old?.lastCheckedAt ? +old.lastCheckedAt + this.statusMaxAgeMs : +now));
        if (active && !active.endedAt) await tx.streamSession.update({ where: { id: active.id }, data: { endedAt: inferredEnd } });
        return;
      }
      const streamId = `kick:${channel.live.id}`;
      // A reconnect can change live IDs between polls without a sampled offline status.
      const graceFrom = active?.endedAt ?? old?.lastCheckedAt;
      const inGrace = graceFrom && +channel.live.startedAt <= +graceFrom + offlineGraceMs && +now <= +graceFrom + offlineGraceMs;
      if (active && (!active.endedAt && active.twitchStreamId === streamId || inGrace)) {
        await tx.streamSession.update({ where: { id: active.id }, data: { endedAt: null, twitchStreamId: streamId, title: channel.live.title } });
      } else {
        if (active) await tx.streamSession.update({ where: { id: active.id }, data: { status: "ended", endedAt: active.endedAt ?? channel.live.startedAt } });
        await tx.streamSession.create({ data: { streamerId: streamer.id, twitchStreamId: streamId, startedAt: channel.live.startedAt, title: channel.live.title } });
      }
    }, { timeout: 5000 });
  }

  enqueue(state: ChannelState, message: KickMessage, history = false): boolean {
    if (this.states.get(state.source.login) !== state || +message.created_at < +state.startsAt) return true;
    if (Date.now() - state.checkedAt > this.statusMaxAgeMs) return true;
    if (+message.created_at > Date.now() + 60_000) throw new KickError("future_message");
    const candidate = !isIgnoredChatAuthor(message.sender.username) && !isIgnoredChatCommand(message.content) &&
      extractUrls(stripSkipTelegramPublicTag(message.content)).some(isSupportedMediaCandidateUrl);
    const key = `${state.channel.id}:${message.id}`;
    if (candidate) {
      if (!this.candidates.has(key) && this.candidates.size >= maxMemoryCandidates) {
        kickLog("capture_backpressure", state.channel.login, { pending: this.candidates.size });
        return false;
      }
      this.candidates.set(key, { channelId: state.channel.id, message });
    }
    const previous = this.latest.get(state.channel.id);
    // UUIDs are opaque. Live arrival order breaks timestamp ties; history never replaces an equal-time live watermark.
    if (!previous || +message.created_at > +previous.created_at || !history && +message.created_at === +previous.created_at) {
      this.latest.set(state.channel.id, message);
    }
    return true;
  }

  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.persist().finally(() => { this.flushing = undefined; });
    return this.flushing;
  }
  private async persist(): Promise<void> {
    const candidates = [...this.candidates.entries()];
    const checkpoints = [...this.latest].filter(([id]) => [...this.states.values()].some(state =>
      state.channel.id === id && !state.catchingUp && Date.now() - state.checkedAt <= this.statusMaxAgeMs));
    if (!candidates.length && !checkpoints.length) return;
    await prisma.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '4s'");
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('kick_capture'))`;
      const data = [];
      for (const channelId of new Set(candidates.map(([, entry]) => entry.channelId))) {
        const batch = candidates.filter(([, entry]) => entry.channelId === channelId);
        if (!batch.length) continue;
        const sessions = await tx.streamSession.findMany({ where: { streamer: { platform: "kick", twitchUserId: `kick:${channelId}` } },
          orderBy: { startedAt: "desc" }, take: 100 });
        for (const [, { message }] of batch) {
          const session = sessions.find(session => +session.startedAt <= +message.created_at &&
            (!session.endedAt || +message.created_at < +session.endedAt + offlineGraceMs));
          if (session) data.push({ channelId, messageId: message.id, sessionId: session.id, authorName: message.sender.username,
            authorId: message.sender.id ? `kick:${message.sender.id}` : null, messageText: message.content, postedAt: message.created_at });
        }
      }
      if (data.length && await tx.kickChatInbox.count({ where: { processedAt: null } }) + data.length > maxPendingCandidates) throw new KickError("inbox_full");
      if (data.length) await tx.kickChatInbox.createMany({ data, skipDuplicates: true });
      for (const [channelId, message] of checkpoints) await tx.kickCaptureChannel.update({ where: { channelId },
        data: { lastMessageId: message.id, lastMessageAt: message.created_at } });
    }, { timeout: 5000, maxWait: 2000 });
    for (const [key, value] of candidates) if (this.candidates.get(key) === value) this.candidates.delete(key);
    for (const [key, value] of checkpoints) if (this.latest.get(key) === value) this.latest.delete(key);
    kickLog("capture_committed", undefined, { candidates: candidates.length, checkpoints: checkpoints.length });
  }

  async catchup(state: ChannelState, watermark: { lastMessageId: string | null; lastMessageAt: Date | null }, signal: AbortSignal, historyApi = this.api): Promise<void> {
    // A previous process watermark must not opt a cold start into historical recovery.
    if (!watermark.lastMessageAt || +watermark.lastMessageAt < +state.startsAt) {
      watermark = { lastMessageId: null, lastMessageAt: state.startsAt };
    }
    let cursor: string | undefined;
    let reached = false;
    let count = 0;
    let reason = "page_limit";
    const cursors = new Set<string>();
    for (let page = 0; page < maxCatchupPages && !signal.aborted; page++) {
      const body = await historyApi.messages(state.channel.id, cursor);
      count++;
      // A page is chronological on the observed API; ordering is still based on timestamps, never ID comparison.
      for (const message of [...body.messages].sort((a, b) => +a.created_at - +b.created_at)) {
        if (message.id === watermark.lastMessageId) reached = true;
        if (!this.enqueue(state, message, true)) { await this.flush(); if (!this.enqueue(state, message, true)) throw new KickError("capture_backpressure"); }
      }
      await this.flush();
      if (reached) { reason = "watermark"; break; }
      // If the saved ID disappeared, stop only after crossing its time and report the gap.
      if (watermark.lastMessageAt && body.messages.some(message => watermark.lastMessageId
        ? +message.created_at < +watermark.lastMessageAt! : +message.created_at <= +watermark.lastMessageAt!)) {
        reason = "time_boundary"; break;
      }
      if (!body.cursor || !body.messages.length) { reason = "exhausted"; break; }
      if (cursors.has(body.cursor)) { reason = "repeated_cursor"; break; }
      cursors.add(body.cursor);
      cursor = body.cursor;
    }
    if (signal.aborted) throw new KickError("aborted");
    const gap = watermark.lastMessageId ? !reached : reason !== "time_boundary" && reason !== "exhausted";
    const details = { pages: count, watermarkReached: reached, bootstrap: !watermark.lastMessageId, captureFrom: state.startsAt.toISOString(), reason };
    if (gap) {
      await prisma.kickCaptureChannel.update({ where: { channelId: state.channel.id }, data: { gapCount: { increment: 1 }, lastGapAt: new Date() } });
      kickLog("catchup_gap", state.channel.login, details);
    } else kickLog("catchup_complete", state.channel.login, details);
    state.catchingUp = false;
    await this.flush();
  }
}
