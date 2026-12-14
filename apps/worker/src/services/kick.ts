import { randomUUID } from "node:crypto";
import WebSocket, { type ClientOptions } from "ws";
import { prisma } from "../prisma.js";
import { kickChannels } from "../env.js";
import { KickApi, KickError, kickDelay, kickLog, kickMessageSchema } from "@dawgostan/core/kick-api";
import { KickCapture } from "./kick-capture.js";
import type { CollectionSource } from "./platform-collection.js";
import { processKickInbox } from "./kick-inbox.js";
export { processKickInbox } from "./kick-inbox.js";

type Timing = { flushMs: number; pollMs: number; reconnectMs: number; commandTimeoutMs: number; statusMaxAgeMs: number };
type CollectorOptions = { channels?: string[]; fetch?: typeof fetch; roster?: KickRoster;
  openSocket?: (url: string, options: ClientOptions) => WebSocket; timing?: Partial<Timing> };
const defaults: Timing = { flushMs: 100, pollMs: 30_000, reconnectMs: 1000, commandTimeoutMs: 10_000, statusMaxAgeMs: 120_000 };

export class KickRoster {
  constructor(public sources: CollectionSource[], public disabled: string[] = []) {}
  onChange?: () => void;
  isApplied: (source: CollectionSource) => boolean = () => false;

  update(sources: CollectionSource[], disabled: string[]) {
    this.sources = sources;
    this.disabled = disabled;
    this.onChange?.();
  }
}

// One collector owns one multiplexed socket. Its callback only validates, filters and enqueues.
export async function runKickCollector(signal: AbortSignal, options: CollectorOptions = {}): Promise<void> {
  const captureStartedAt = new Date();
  const { roster } = options;
  const channels = roster?.sources ?? [...new Set(options.channels ?? kickChannels)].map(login => ({ login }));
  if ((!channels.length && !roster) || signal.aborted) return;
  const timing = { ...defaults, ...options.timing };
  const api = new KickApi(options.fetch ?? fetch, signal);
  let socket: WebSocket | undefined;
  const interrupt = () => { socket?.terminate(); };
  let rosterChange = new AbortController();
  let topologyChange = new AbortController();
  const capture = new KickCapture(channels, api, timing.statusMaxAgeMs, () => {
    freeze();
    interrupt();
    topologyChange.abort();
    topologyChange = new AbortController();
  }, captureStartedAt);
  if (roster) {
    capture.setSources(roster.sources, roster.disabled);
    roster.isApplied = source => capture.applied(source);
    roster.onChange = () => {
      if (!capture.setSources(roster.sources, roster.disabled)) return;
      rosterChange.abort();
      rosterChange = new AbortController();
    };
  }
  kickLog("capture_started", undefined, { captureFrom: captureStartedAt.toISOString() });
  const freeze = () => { for (const state of capture.states.values()) state.catchingUp = true; };
  const stop = () => { freeze(); interrupt(); };
  signal.addEventListener("abort", stop, { once: true });

  async function repeat(task: () => Promise<void>, interval: number, event: string) {
    while (!signal.aborted) {
      const wake = event === "status_database_failed" ? AbortSignal.any([signal, rosterChange.signal]) : signal;
      try { await task(); } catch { if (!signal.aborted) kickLog(event); }
      await kickDelay(interval, wake);
    }
  }
  async function connectionLoop() {
    let failures = 0;
    while (!signal.aborted) {
      const startedAt = Date.now();
      const generation = topologyChange.signal;
      try {
        freeze();
        await capture.flush();
        const states = [...capture.states.values()].filter(state => Date.now() - state.checkedAt <= timing.statusMaxAgeMs);
        if (!states.length) {
          await kickDelay(roster && !roster.sources.length ? timing.pollMs : timing.reconnectMs, AbortSignal.any([signal, generation]));
          continue;
        }
        // Snapshot BEFORE opening subscriptions/live writes; live frames must never hide an unread gap.
        const rows = await prisma.kickCaptureChannel.findMany({ where: { channelId: { in: states.map(state => state.channel.id) } } });
        const watermarks = new Map(rows.map(row => [row.channelId, row]));
        const connection = new AbortController();
        const connectedSignal = AbortSignal.any([signal, connection.signal]);
        const clientId = randomUUID();
        const url = await api.descriptor(clientId);
        const auth = await api.token(clientId);
        if (signal.aborted) break;
        if (generation.aborted) continue;
        socket = (options.openSocket ?? ((url, opts) => new WebSocket(url, opts)))(url,
          { origin: "https://kick.com", handshakeTimeout: timing.commandTimeoutMs, maxPayload: 2 * 1024 * 1024 });
        const currentSocket = socket;
        let accepting = true;
        let sequence = 0;
        let lastFrameAt = Date.now();
        let publications = 0;
        let subscriptionCount = 0;
        let heartbeatMs = 30_000;
        let pong = true;
        let refreshTimer: ReturnType<typeof setTimeout> | undefined;
        let refreshWork: Promise<void> | undefined;
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        const pending = new Map<number, { kind: string; resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
        const byFeed = new Map(states.map(state => [`chatrooms.${state.channel.chatroomId}.v2`, state]));
        const fail = (code: string) => {
          if (!accepting) return;
          accepting = false;
          freeze();
          kickLog(code);
          currentSocket.terminate();
        };
        const closed = new Promise<void>(resolve => currentSocket.once("close", () => {
          accepting = false;
          freeze();
          connection.abort();
          for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new KickError("socket_closed")); }
          pending.clear();
          resolve();
        }));
        const command = (kind: string, value: unknown): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
          if (!accepting || currentSocket.readyState !== WebSocket.OPEN) return reject(new KickError("socket_closed"));
          const id = ++sequence;
          const timer = setTimeout(() => { pending.delete(id); reject(new KickError(`${kind}_timeout`)); }, timing.commandTimeoutMs);
          pending.set(id, { kind, resolve, reject, timer });
          currentSocket.send(JSON.stringify({ id, [kind]: value }));
        });
        currentSocket.on("error", () => fail("socket_error"));
        currentSocket.on("message", raw => {
          if (!accepting || signal.aborted) return;
          lastFrameAt = Date.now();
          try {
            for (const line of String(raw).trim().split("\n")) {
              if (!accepting) break;
              const frame = JSON.parse(line);
              if (!frame || typeof frame !== "object" || Array.isArray(frame)) throw new KickError("invalid_frame");
              if (!Object.keys(frame).length) { if (pong) currentSocket.send("{}"); continue; }
              if (frame.id) {
                const entry = pending.get(frame.id);
                if (!entry) continue;
                clearTimeout(entry.timer);
                pending.delete(frame.id);
                if (frame.error) entry.reject(new KickError("command_rejected"));
                else if (frame[entry.kind] && typeof frame[entry.kind] === "object") entry.resolve(frame[entry.kind]);
                else entry.reject(new KickError("invalid_ack"));
              }
              if (frame.push?.disconnect || frame.push?.unsubscribe) { fail("server_disconnect_or_unsubscribe"); break; }
              if (!frame.push?.pub) continue;
              const state = byFeed.get(frame.push.channel);
              if (!state) continue;
              const envelope = typeof frame.push.pub.data === "string" ? JSON.parse(frame.push.pub.data) : frame.push.pub.data;
              if (envelope?.event !== "App\\Events\\ChatMessageEvent") continue;
              const payload = typeof envelope.data === "string" ? JSON.parse(envelope.data) : envelope.data;
              const parsed = kickMessageSchema.safeParse(payload);
              if (!parsed.success) throw new KickError("invalid_publication");
              publications++;
              if (!capture.enqueue(state, parsed.data)) fail("capture_backpressure_reconnect");
            }
          } catch { fail("invalid_frame_reconnect"); }
        });
        const watchdog = setInterval(() => {
          if (Date.now() - lastFrameAt > heartbeatMs + timing.commandTimeoutMs) fail("heartbeat_timeout");
        }, Math.min(1000, timing.commandTimeoutMs));
        const health = setInterval(() => kickLog("socket_health", undefined,
          { publications, silenceMs: Date.now() - lastFrameAt, subscriptions: subscriptionCount }), 60_000);
        const scheduleRefresh = (ack: Record<string, unknown>, fallbackTtl: number) => {
          const ttl = typeof ack.ttl === "number" && ack.ttl > 0 ? Math.min(ack.ttl, fallbackTtl) : fallbackTtl;
          refreshTimer = setTimeout(() => {
            refreshWork = (async () => {
              const renewed = await new KickApi(options.fetch ?? fetch, connectedSignal).token(clientId);
              if (connectedSignal.aborted) return;
              const result = await command("refresh", { token: renewed.token });
              kickLog("token_refreshed");
              scheduleRefresh(result, renewed.ttl);
            })().catch(() => { if (!connectedSignal.aborted) fail("token_refresh_failed"); });
          }, Math.max(100, ttl * 800));
        };
        try {
          await new Promise<void>((resolve, reject) => {
            currentSocket.once("open", resolve);
            currentSocket.once("close", () => reject(new KickError("socket_closed")));
          });
          const ack = await command("connect", { token: auth.token, name: "dawgostan-archive" });
          heartbeatMs = typeof ack.ping === "number" && ack.ping > 0 ? ack.ping * 1000 : Infinity;
          pong = ack.pong === true;
          scheduleRefresh(ack, auth.ttl);
          kickLog("connected", undefined, { feeds: states.length });
          // Every feed is subscribed before any REST catchup begins.
          const subscribed = [];
          for (const [feed, state] of byFeed) {
            try {
              await command("subscribe", { channel: feed });
              subscribed.push(state);
              subscriptionCount++;
              kickLog("subscribed", state.channel.login);
            } catch {
              kickLog("subscription_failed", state.channel.login);
              retryTimer ??= setTimeout(() => fail("subscription_retry"), timing.pollMs);
            }
          }
          for (const state of subscribed) {
            if (connectedSignal.aborted) break;
            try {
              // A separate abort scope stops history HTTP on disconnect, while durable capture is drained independently.
              await capture.catchup(state, watermarks.get(state.channel.id) ?? { lastMessageId: null, lastMessageAt: null },
                connectedSignal, new KickApi(options.fetch ?? fetch, connectedSignal));
            } catch {
              if (!connectedSignal.aborted) {
                kickLog("catchup_failed", state.channel.login);
                retryTimer ??= setTimeout(() => fail("catchup_retry"), timing.pollMs);
              }
            }
          }
          await closed;
        } finally {
          accepting = false;
          freeze();
          connection.abort();
          clearInterval(watchdog);
          clearInterval(health);
          clearTimeout(refreshTimer);
          clearTimeout(retryTimer);
          currentSocket.terminate();
          await closed;
          await refreshWork;
          if (socket === currentSocket) socket = undefined;
        }
      } catch (error) {
        if (!signal.aborted) kickLog("connection_failed", undefined, { code: error instanceof KickError ? error.code : "capture_database_failed" });
      }
      if (signal.aborted) break;
      if (generation.aborted) { failures = 0; continue; }
      if (Date.now() - startedAt > 60_000) failures = 0;
      const delay = Math.min(30_000, timing.reconnectMs * 2 ** Math.min(failures++, 5));
      kickLog("reconnecting", undefined, { delayMs: delay });
      await kickDelay(delay + Math.floor(Math.random() * delay * 0.2), AbortSignal.any([signal, generation]));
    }
  }
  try {
    try { await capture.poll(signal); } catch { if (!signal.aborted) kickLog("status_database_failed"); }
    await Promise.all([
      connectionLoop(),
      repeat(() => capture.poll(signal), timing.pollMs, "status_database_failed"),
      repeat(async () => { try { await capture.flush(); } catch { freeze(); interrupt(); await kickDelay(timing.reconnectMs, signal); throw new KickError("capture_failed"); } }, timing.flushMs, "capture_failed"),
      ...(roster ? [] : [repeat(() => processKickInbox(signal), timing.flushMs, "inbox_failed")]),
    ]);
  } finally {
    if (roster) {
      roster.onChange = undefined;
      roster.isApplied = () => false;
    }
    signal.removeEventListener("abort", stop);
    stop();
    try { await capture.flush(); } catch { kickLog("shutdown_capture_failed"); }
    kickLog("stopped");
  }
}
