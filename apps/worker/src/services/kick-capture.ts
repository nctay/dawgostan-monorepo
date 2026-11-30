import { extractUrls } from "@dawgostan/core";
import { prisma } from "../prisma.js";
import { ingestChatMessage } from "./twitch.js";
import { isIgnoredChatAuthor, isIgnoredChatCommand, stripSkipTelegramPublicTag } from "./chat-filter.js";
import { isSupportedMediaCandidateUrl } from "./redirect-resolver.js";
import { offlineGraceMs } from "./stream-grace.js";
import { KickApi, KickError, kickLog, type KickChannel, type KickMessage } from "./kick-api.js";

type ChannelState = { channel: KickChannel; checkedAt: number; catchingUp: boolean };
type Candidate = { channelId: string; message: KickMessage };
const maxMemoryCandidates = 256;
const maxPendingCandidates = 10_000;
const maxCatchupPages = 8;

export class KickCapture {
  readonly states = new Map<string, ChannelState>();
  private readonly candidates = new Map<string, Candidate>();
  private readonly latest = new Map<string, KickMessage>();
  private flushing?: Promise<void>;
  private lastCleanupAt = 0;
  constructor(private readonly channels: string[], private readonly api: KickApi, private readonly statusMaxAgeMs: number,
    private readonly recover: () => void) {}

  async poll(signal: AbortSignal): Promise<void> {
    await Promise.all(this.channels.map(async login => {
      const previous = this.states.get(login);
      try {
        const channel = await this.api.channel(login);
        if (signal.aborted) return;
        const observedAt = new Date();
        await this.syncStatus(channel, observedAt);
        const changed = !previous || previous.channel.chatroomId !== channel.chatroomId || previous.channel.id !== channel.id;
        const wasStale = previous && Date.now() - previous.checkedAt > this.statusMaxAgeMs;
        const next = { channel, checkedAt: +observedAt, catchingUp: changed || Boolean(wasStale) || (previous?.catchingUp ?? false) };
        this.states.set(login, previous && !changed ? Object.assign(previous, next) : next);
        if (changed || wasStale) this.recover();
      } catch (error) {
        if (signal.aborted) return;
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
    await prisma.streamSession.updateMany({ where: { streamer: { platform: "kick", login: { in: this.channels } }, status: "live",
      endedAt: { lte: new Date(Date.now() - offlineGraceMs) } }, data: { status: "ended" } });
  }

  private async syncStatus(channel: KickChannel, now: Date): Promise<void> {
    await prisma.$transaction(async tx => {
      const old = await tx.streamer.findUnique({ where: { platform_twitchUserId: { platform: "kick", twitchUserId: `kick:${channel.id}` } } });
      const streamer = await tx.streamer.upsert({ where: { platform_twitchUserId: { platform: "kick", twitchUserId: `kick:${channel.id}` } },
        create: { platform: "kick", twitchUserId: `kick:${channel.id}`, login: channel.login, displayName: channel.login,
          lastStatus: channel.live ? "online" : "offline", lastCheckedAt: now },
        update: { login: channel.login, displayName: channel.login, lastStatus: channel.live ? "online" : "offline", lastCheckedAt: now } });
      await tx.kickCaptureChannel.upsert({ where: { channelId: channel.id }, create: { channelId: channel.id, login: channel.login, chatroomId: channel.chatroomId },
        update: { login: channel.login, chatroomId: channel.chatroomId } });
      const active = await tx.streamSession.findFirst({ where: { streamerId: streamer.id, status: "live" }, orderBy: { startedAt: "desc" } });
      if (!channel.live) {
        // On restart an old online observation cannot grant a fresh 30-minute grace.
        const inferredEnd = new Date(Math.min(+now, old?.lastCheckedAt ? +old.lastCheckedAt + this.statusMaxAgeMs : +now));
        if (active && !active.endedAt) await tx.streamSession.update({ where: { id: active.id }, data: { endedAt: inferredEnd } });
        return;
      }
      const streamId = `kick:${channel.live.id}`;
      const inGrace = active?.endedAt && +channel.live.startedAt <= +active.endedAt + offlineGraceMs && +now <= +active.endedAt + offlineGraceMs;
      if (active && (!active.endedAt && active.twitchStreamId === streamId || inGrace)) {
        await tx.streamSession.update({ where: { id: active.id }, data: { endedAt: null, twitchStreamId: streamId, title: channel.live.title } });
      } else {
        if (active) await tx.streamSession.update({ where: { id: active.id }, data: { status: "ended", endedAt: active.endedAt ?? channel.live.startedAt } });
        await tx.streamSession.create({ data: { streamerId: streamer.id, twitchStreamId: streamId, startedAt: channel.live.startedAt, title: channel.live.title } });
      }
    }, { timeout: 5000 });
  }

  enqueue(state: ChannelState, message: KickMessage, history = false): boolean {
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
    let cursor: string | undefined;
    let reached = false;
    let count = 0;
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
      if (reached || !body.cursor || !body.messages.length) break;
      // If the saved ID disappeared, stop only after crossing its time and report the gap.
      if (watermark.lastMessageAt && body.messages.some(message => +message.created_at < +watermark.lastMessageAt!)) break;
      if (cursors.has(body.cursor)) break;
      cursors.add(body.cursor);
      cursor = body.cursor;
    }
    if (signal.aborted) throw new KickError("aborted");
    if (watermark.lastMessageId && !reached) {
      await prisma.kickCaptureChannel.update({ where: { channelId: state.channel.id }, data: { gapCount: { increment: 1 }, lastGapAt: new Date() } });
      kickLog("catchup_gap", state.channel.login, { pages: count, watermarkReached: false });
    } else kickLog("catchup_complete", state.channel.login, { pages: count, watermarkReached: reached, bootstrap: !watermark.lastMessageId });
    state.catchingUp = false;
    await this.flush();
  }

  async consume(signal: AbortSignal): Promise<void> {
    const batch = await prisma.kickChatInbox.findMany({ where: { processedAt: null, nextAttemptAt: { lte: new Date() }, channel: { login: { in: this.channels } } },
      orderBy: { capturedAt: "asc" }, take: 4, include: { session: { include: { streamer: true } } } });
    for (const row of batch) {
      if (signal.aborted) return;
      try {
        const result = await ingestChatMessage({ platform: "kick", streamerLogin: row.session.streamer.login,
          streamerExternalId: row.session.streamer.twitchUserId, twitchMessageId: row.messageId,
          authorName: row.authorName, authorTwitchId: row.authorId ?? undefined, messageText: row.messageText, postedAt: row.postedAt,
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }, {
          streamerId: row.session.streamerId, streamerExternalId: row.session.streamer.twitchUserId, streamSessionId: row.sessionId,
          startedAt: row.session.startedAt, youtubeDisabledUntil: row.session.streamer.youtubeDisabledUntil,
        });
        if (signal.aborted) return;
        await prisma.kickChatInbox.update({ where: { channelId_messageId: { channelId: row.channelId, messageId: row.messageId } },
          data: result === "retry" ? { nextAttemptAt: new Date(Date.now() + 30_000) } : { processedAt: new Date() } });
      } catch {
        if (signal.aborted) return;
        kickLog("inbox_retry", row.session.streamer.login);
        await prisma.kickChatInbox.update({ where: { channelId_messageId: { channelId: row.channelId, messageId: row.messageId } },
          data: { nextAttemptAt: new Date(Date.now() + 30_000) } });
      }
    }
    if (Date.now() - this.lastCleanupAt > 3_600_000) {
      await prisma.kickChatInbox.deleteMany({ where: { processedAt: { lt: new Date(Date.now() - 24 * 3_600_000) } } });
      this.lastCleanupAt = Date.now();
    }
  }
}
