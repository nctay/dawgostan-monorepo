import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";

const databaseUrl = process.env.KICK_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)("Kick REST/WebSocket capture on PostgreSQL", () => {
  const login = `kick_${randomUUID().replaceAll("-", "")}`;
  let db: typeof import("../prisma.js").prisma;
  let run: typeof import("./kick.js").runKickCollector;
  let processInbox: typeof import("./kick.js").processKickInbox;
  let server: WebSocketServer;
  let address: string;
  let live: unknown;
  let pages: { messages: unknown[]; cursor: string | null }[];
  let received: WebSocket[] = [];
  let requestedChannels: string[];
  let refreshes = 0;
  let pongs = 0;
  let connectAck: Record<string, unknown>;
  let ignoreFirstCommand: string | undefined;
  let historyHook: ((page: number) => Promise<Response>) | undefined;
  let timingOverride: Record<string, number>;
  let historyRequests: number[];
  let descriptorUrl: string;
  let requestHook: ((url: URL) => Response | undefined) | undefined;
  let controller: AbortController;
  let running: Promise<void>;
  let onSubscribe: (socket: WebSocket, channel: string) => void = () => {};
  const frame = (id: string, text: string, at = new Date(), sender = "viewer") => ({ id, content: text,
    sender: { username: sender, id: 123 }, created_at: at.toISOString() });
  const publish = (socket: WebSocket, message: unknown, asString = false, channel = "chatrooms.301.v2") => {
    const envelope = { event: "App\\Events\\ChatMessageEvent", data: asString ? JSON.stringify(message) : message };
    socket.send(JSON.stringify({ push: { channel, pub: { data: asString ? JSON.stringify(envelope) : envelope } } }));
  };
  const until = async (check: () => Promise<boolean> | boolean, timeout = 5000) => {
    const deadline = Date.now() + timeout;
    while (!await check()) {
      if (Date.now() > deadline) throw new Error("Kick fixture timed out");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const start = (roster?: import("./kick.js").KickRoster) => {
    controller = new AbortController();
    running = run(controller.signal, { channels: requestedChannels, roster,
      openSocket: (_url, options) => new WebSocket(address, options),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const intercepted = requestHook?.(url);
        if (intercepted) return intercepted;
        if (requestedChannels.some(channel => url.pathname === `/api/v2/channels/${channel}`)) {
          if (live instanceof Error) throw live;
          const index = requestedChannels.findIndex(channel => url.pathname.endsWith(`/${channel}`));
          return Response.json({ id: 101 + index, user_id: 201 + index, slug: requestedChannels[index], chatroom: { id: 301 + index }, livestream: live });
        }
        if (url.pathname.endsWith("/messages")) {
          const index = Number(url.searchParams.get("cursor") ?? 0);
          historyRequests.push(index);
          if (historyHook) return historyHook(index);
          const page = pages[index] ?? { messages: [], cursor: null };
          return Response.json({ data: page });
        }
        if (url.pathname.endsWith("/auth/connection")) return Response.json({ data: { token: "fixture-token" } });
        if (url.pathname.endsWith("/connection")) return Response.json({ data: { connections: [
          { provider: "centrifugo", credentials: { url: descriptorUrl } },
        ] } });
        throw new Error(`Unexpected API path ${url.pathname}`);
      },
      timing: { flushMs: 10, pollMs: 40, reconnectMs: 20, commandTimeoutMs: 1000, statusMaxAgeMs: 5000, ...timingOverride },
    });
  };
  const stop = async () => { controller?.abort(); await running; };
  beforeAll(async () => {
    vi.stubEnv("DATABASE_URL", databaseUrl!);
    vi.stubEnv("ALLOW_PRIVATE_MEDIA_HOSTS", "true");
    vi.stubEnv("TELEGRAM_PUBLIC_CHANNEL_ID", "-200");
    db = (await import("../prisma.js")).prisma;
    run = (await import("./kick.js")).runKickCollector;
    processInbox = (await import("./kick.js")).processKickInbox;
    server = new WebSocketServer({ port: 0 });
    await once(server, "listening");
    const bound = server.address();
    if (typeof bound === "string" || !bound) throw new Error("Missing fixture socket address");
    address = `ws://127.0.0.1:${bound.port}`;
    server.on("connection", socket => {
      received.push(socket);
      socket.on("message", raw => {
        const command = JSON.parse(String(raw));
        if (ignoreFirstCommand && command[ignoreFirstCommand]) { ignoreFirstCommand = undefined; return; }
        if (!Object.keys(command).length) pongs++;
        if (command.connect) socket.send(JSON.stringify({ id: command.id, connect: connectAck }));
        if (command.subscribe) {
          socket.send(JSON.stringify({ id: command.id, subscribe: {} }));
          onSubscribe(socket, command.subscribe.channel);
        }
        if (command.refresh) { refreshes++; socket.send(JSON.stringify({ id: command.id, refresh: { expires: true, ttl: 2700 } })); }
      });
    });
  });
  beforeEach(() => {
    received = []; refreshes = 0; pongs = 0; historyRequests = [];
    requestedChannels = [login]; timingOverride = {};
    descriptorUrl = "wss://realtime.fixture.platform.kick.com/connection/websocket"; requestHook = undefined;
    connectAck = { ping: 1, pong: true }; ignoreFirstCommand = undefined; historyHook = undefined;
    live = { id: 401, start_time: new Date(Date.now() - 60_000).toISOString(), session_title: "Kick fixture" };
    pages = [{ messages: [], cursor: null }]; onSubscribe = () => {};
  });
  afterEach(async () => {
    await stop();
    await db.kickCaptureChannel.deleteMany({ where: { channelId: { in: ["101", "102", "103", "104"] } } });
    await db.streamer.deleteMany({ where: { OR: [{ login: { startsWith: login } }, { platform: "kick", twitchUserId: "kick:101" }] } });
    await db.asset.deleteMany({ where: { normalizedUrl: { contains: login } } });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await stop();
    for (const socket of received) socket.terminate();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await db?.kickCaptureChannel.deleteMany({ where: { channelId: "101" } });
    await db?.streamer.deleteMany({ where: { login } });
    await db?.asset.deleteMany({ where: { normalizedUrl: { contains: login } } });
    await db?.$disconnect();
    vi.unstubAllEnvs();
  });

  it("captures URL media durably before resolving it, queues normal jobs and deduplicates replay/restart", async () => {
    live = { id: 401, start_time: new Date(Date.now() - 60_000).toISOString(), session_title: "Kick fixture" };
    pages = [{ messages: [], cursor: null }];
    onSubscribe = socket => {
      publish(socket, frame("opaque-z", `!skip_tg https://example.com/${login}.jpg`), true);
      publish(socket, frame("command", `!sr https://example.com/${login}-ignored.jpg`));
      publish(socket, frame("bot", `https://example.com/${login}-ignored.jpg`, new Date(), "Nightbot"));
      publish(socket, frame("plain", "hello"));
    };
    start();
    await until(async () => await db.downloadJob.count({ where: { chatPost: { streamSession: { streamer: { login, platform: "kick" } } } } }) === 1);
    await stop();
    const posts = await db.chatPost.findMany({ where: { streamSession: { streamer: { login, platform: "kick" } } } });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ rawTwitchMessageId: "kick:101:opaque-z", authorName: "viewer", authorTwitchId: "kick:123", skipTelegramPublic: true });
    expect((await db.kickCaptureChannel.findUniqueOrThrow({ where: { channelId: "101" } })).lastMessageId).toBe("plain");
    expect(await db.kickChatInbox.count({ where: { channelId: "101" } })).toBe(1);
    start();
    await until(() => received.length === 2);
    await until(async () => (await db.kickChatInbox.findFirst())?.processedAt !== null);
    await stop();
    expect(await db.chatPost.count({ where: { streamSession: { streamer: { login } } } })).toBe(1);
    expect(received).toHaveLength(2);
  });

  it("keeps reconnects in the same grace session and rejects media after grace", async () => {
    start();
    await until(async () => await db.streamSession.count({ where: { streamer: { login } } }) === 1);
    const original = await db.streamSession.findFirstOrThrow({ where: { streamer: { login } } });
    live = null;
    await until(async () => (await db.streamer.findFirst({ where: { login } }))?.lastStatus === "offline");
    publish(received.at(-1)!, frame("grace", `https://example.com/${login}-grace.jpg`));
    await until(async () => await db.chatPost.count({ where: { rawTwitchMessageId: "kick:101:grace" } }) === 1);
    live = { id: 402, start_time: new Date().toISOString(), session_title: "Reconnect" };
    await until(async () => (await db.streamer.findFirst({ where: { login } }))?.lastStatus === "online");
    expect(await db.streamSession.count({ where: { streamer: { login } } })).toBe(1);
    expect((await db.streamSession.findUniqueOrThrow({ where: { id: original.id } })).endedAt).toBeNull();
    live = null;
    await until(async () => (await db.streamer.findFirst({ where: { login } }))?.lastStatus === "offline");
    await db.streamSession.update({ where: { id: original.id }, data: { endedAt: new Date(Date.now() - 31 * 60_000) } });
    publish(received.at(-1)!, frame("after-grace", `https://example.com/${login}-late.jpg`));
    await until(async () => (await db.kickCaptureChannel.findUnique({ where: { channelId: "101" } }))?.lastMessageId === "after-grace");
    expect(await db.chatPost.count({ where: { rawTwitchMessageId: "kick:101:after-grace" } })).toBe(0);
    await until(async () => (await db.streamSession.findUniqueOrThrow({ where: { id: original.id } })).status === "ended");
  });

  it("continues the original session when a short reconnect changes the live ID between successful polls", async () => {
    start();
    await until(async () => await db.streamSession.count({ where: { streamer: { login } } }) === 1);
    const original = await db.streamSession.findFirstOrThrow({ where: { streamer: { login } } });
    live = { id: 402, start_time: new Date().toISOString(), session_title: "Reconnect between polls" };
    await until(async () => Boolean(await db.streamSession.findFirst({ where: { streamer: { login }, twitchStreamId: "kick:402" } })));
    await stop();
    expect(await db.streamSession.findMany({ where: { streamer: { login } } })).toEqual([
      expect.objectContaining({ id: original.id, startedAt: original.startedAt, endedAt: null, status: "live", twitchStreamId: "kick:402" }),
    ]);
  });

  it("starts another session when the prior successful live observation is beyond grace", async () => {
    const checkedAt = new Date(Date.now() - 31 * 60_000);
    const original = await db.streamSession.create({ data: {
      streamer: { create: { platform: "kick", twitchUserId: "kick:101", login, displayName: login,
        lastStatus: "online", lastCheckedAt: checkedAt } },
      twitchStreamId: "kick:401", startedAt: new Date(+checkedAt - 60_000),
    } });
    const startedAt = new Date();
    live = { id: 402, start_time: startedAt.toISOString(), session_title: "After long gap" };
    start();
    await until(async () => Boolean(await db.streamSession.findFirst({ where: { streamer: { login }, twitchStreamId: "kick:402" } })));
    await stop();
    expect(await db.streamSession.findMany({ where: { streamer: { login } }, orderBy: { startedAt: "asc" } })).toEqual([
      expect.objectContaining({ id: original.id, status: "ended", startedAt: original.startedAt, endedAt: expect.any(Date) }),
      expect.objectContaining({ status: "live", twitchStreamId: "kick:402", startedAt, endedAt: null }),
    ]);
  });

  it("treats a malformed HTTP200 and transport failure as unknown, bounds freshness and catches up after healing", async () => {
    timingOverride = { statusMaxAgeMs: 150 };
    const logs = vi.spyOn(console, "log");
    onSubscribe = socket => publish(socket, frame("baseline", "plain"));
    start();
    await until(async () => (await db.kickCaptureChannel.findUnique({ where: { channelId: "101" } }))?.lastMessageId === "baseline");
    live = undefined;
    await until(async () => (await db.streamer.findFirst({ where: { login } }))?.lastStatus === "unknown");
    const lastSuccess = (await db.streamer.findFirstOrThrow({ where: { login } })).lastCheckedAt!;
    live = new Error("must-not-log fixture-token playback_url=signed-secret");
    await until(async () => Boolean((await db.streamSession.findFirst({ where: { streamer: { login } } }))?.endedAt));
    const stale = frame("stale", `https://example.com/${login}-stale.jpg`);
    publish(received.at(-1)!, stale);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(await db.kickChatInbox.count({ where: { messageId: "stale" } })).toBe(0);
    expect((await db.streamer.findFirstOrThrow({ where: { login } })).lastCheckedAt).toEqual(lastSuccess);
    expect((await db.kickCaptureChannel.findUniqueOrThrow({ where: { channelId: "101" } })).lastMessageId).toBe("baseline");
    pages = [{ messages: [frame("baseline", "plain", new Date(Date.parse(stale.created_at) - 1000)), stale], cursor: null }];
    live = { id: 401, start_time: new Date(Date.now() - 60_000).toISOString() };
    await until(async () => await db.chatPost.count({ where: { rawTwitchMessageId: "kick:101:stale" } }) === 1);
    expect((await db.streamSession.findFirstOrThrow({ where: { streamer: { login } } })).endedAt).toBeNull();
    expect(logs.mock.calls.flat().join(" ")).not.toMatch(/fixture-token|signed-secret/);
  });

  it("subscribes before cursor catchup and preserves the pre-disconnect opaque watermark despite newer live writes", async () => {
    let oldAt = new Date();
    onSubscribe = socket => { oldAt = new Date(); publish(socket, frame("z-old", "plain", oldAt)); };
    start();
    await until(async () => (await db.kickCaptureChannel.findUnique({ where: { channelId: "101" } }))?.lastMessageId === "z-old");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fresh = frame("a-live", `https://example.com/${login}-live.jpg`, new Date(+oldAt + 2000));
    const missed = frame("m-gap", `https://example.com/${login}-gap.jpg`, new Date(+oldAt + 1000));
    onSubscribe = socket => publish(socket, fresh);
    historyHook = async index => {
      if (index === 0) { await gate; return Response.json({ data: { messages: [missed, fresh], cursor: "1" } }); }
      return Response.json({ data: { messages: [frame("z-old", "plain", oldAt)], cursor: null } });
    };
    received.at(-1)!.terminate();
    try {
      await until(async () => received.length >= 2 && await db.kickChatInbox.count({ where: { messageId: "a-live" } }) === 1);
      expect((await db.kickCaptureChannel.findUniqueOrThrow({ where: { channelId: "101" } })).lastMessageId).toBe("z-old");
    } finally { release(); }
    await until(async () => await db.chatPost.count({ where: { rawTwitchMessageId: "kick:101:m-gap" } }) === 1);
    await until(async () => (await db.kickCaptureChannel.findUniqueOrThrow({ where: { channelId: "101" } })).lastMessageId === "a-live");
    expect(historyRequests).toContain(1);
    expect((await db.kickCaptureChannel.findUniqueOrThrow({ where: { channelId: "101" } })).gapCount).toBe(0);
  });

  it("keeps already captured work after shutdown and session finalization without waiting for a stalled resolver", async () => {
    let resolverStarted = false;
    vi.stubGlobal("fetch", (_url: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
      resolverStarted = true;
      init.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    onSubscribe = socket => publish(socket, frame("durable", `https://bit.ly/${login}`));
    start();
    await until(() => resolverStarted);
    expect((await db.kickChatInbox.findUniqueOrThrow({ where: { channelId_messageId: { channelId: "101", messageId: "durable" } } })).processedAt).toBeNull();
    const started = Date.now();
    await stop();
    expect(Date.now() - started).toBeLessThan(1000);
    const session = await db.streamSession.findFirstOrThrow({ where: { streamer: { login } } });
    await db.streamSession.update({ where: { id: session.id }, data: { status: "ended", endedAt: new Date(Date.now() - 31 * 60_000) } });
    vi.stubGlobal("fetch", async (input: string | URL) => String(input).includes("bit.ly")
      ? new Response(null, { status: 302, headers: { location: `https://example.com/${login}-durable.jpg` } })
      : new Response(null, { headers: { "content-type": "image/jpeg" } }));
    live = null; onSubscribe = () => {};
    start();
    await until(async () => await db.chatPost.count({ where: { rawTwitchMessageId: "kick:101:durable" } }) === 1);
    expect((await db.chatPost.findFirstOrThrow({ where: { rawTwitchMessageId: "kick:101:durable" } })).streamSessionId).toBe(session.id);
  });

  it("rolls back the watermark on PostgreSQL capture failure and recovers the retained candidate", async () => {
    const logs = vi.spyOn(console, "log");
    onSubscribe = socket => publish(socket, frame("before-failure", "plain"));
    start();
    await until(async () => (await db.kickCaptureChannel.findUnique({ where: { channelId: "101" } }))?.lastMessageId === "before-failure");
    await db.$executeRawUnsafe(`CREATE FUNCTION kick_fixture_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture failure'; END; $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER kick_fixture_reject BEFORE INSERT ON kick_chat_inbox FOR EACH STATEMENT EXECUTE FUNCTION kick_fixture_reject()`);
    try {
      onSubscribe = () => {};
      publish(received.at(-1)!, frame("db-failure", `https://example.com/${login}-db.jpg`));
      await until(() => logs.mock.calls.flat().some(line => String(line).includes('"event":"capture_failed"')));
      expect((await db.kickCaptureChannel.findUniqueOrThrow({ where: { channelId: "101" } })).lastMessageId).toBe("before-failure");
      expect(await db.kickChatInbox.count({ where: { messageId: "db-failure" } })).toBe(0);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER kick_fixture_reject ON kick_chat_inbox`);
      await db.$executeRawUnsafe(`DROP FUNCTION kick_fixture_reject()`);
    }
    await until(async () => await db.chatPost.count({ where: { rawTwitchMessageId: "kick:101:db-failure" } }) === 1);
  });

  it("updates managed feeds on one socket and keeps collecting the remaining channel", async () => {
    const { KickRoster } = await import("./kick.js");
    const first = { login, externalId: "kick:101", startsAt: new Date() };
    const second = { login: `${login}_2`, externalId: "kick:102", startsAt: new Date() };
    requestedChannels = [first.login, second.login];
    const roster = new KickRoster([first]);
    connectAck = { ping: 0 };
    start(roster);
    await until(() => roster.isApplied(first));
    const before = frame("before-roster", `https://example.com/${login}-before.jpg`);
    publish(received.at(-1)!, before);
    await until(async () => await db.kickChatInbox.count({ where: { messageId: "before-roster" } }) === 1);
    const caughtUp = frame("between-rosters", `https://example.com/${login}-gap.jpg`);
    requestHook = url => url.pathname === "/api/v2/channels/101/messages"
      ? Response.json({ data: { messages: [before, caughtUp], cursor: null } }) : undefined;

    roster.update([first, second], []);
    await until(() => roster.isApplied(first) && roster.isApplied(second));
    expect(await db.kickChatInbox.count({ where: { messageId: "between-rosters" } })).toBe(1);
    expect(received.filter(socket => socket.readyState === WebSocket.OPEN)).toHaveLength(1);
    publish(received.at(-1)!, frame("second-active", `https://example.com/${login}-second.jpg`), false, "chatrooms.302.v2");
    await until(async () => await db.kickChatInbox.count({ where: { messageId: "second-active" } }) === 1);

    const oldSocket = received.at(-1)!;
    roster.update([first], ["kick:102"]);
    await until(() => received.at(-1) !== oldSocket && roster.isApplied(first) && !roster.isApplied(second));
    const socket = received.at(-1)!;
    publish(socket, frame("ignored-after-stop", `https://example.com/${login}-ignore.jpg`), false, "chatrooms.302.v2");
    publish(socket, frame("retained-after-stop", `https://example.com/${login}-after.jpg`));
    await until(async () => await db.kickChatInbox.count({ where: { messageId: "retained-after-stop" } }) === 1);
    expect(await db.kickChatInbox.count({ where: { messageId: "ignored-after-stop" } })).toBe(0);
    expect(await db.kickChatInbox.count({ where: { messageId: "second-active" } })).toBe(1);
    expect(received.filter(socket => socket.readyState === WebSocket.OPEN)).toHaveLength(1);
  });

  it("uses one socket for four feeds, renews tokens, answers negotiated pings and recovers silent/unsubscribed sockets", async () => {
    requestedChannels = [login, `${login}_2`, `${login}_3`, `${login}_4`];
    connectAck = { ping: 0.1, pong: true, expires: true, ttl: 0.2 };
    const feeds = new Set<string>();
    onSubscribe = (_socket, feed) => { feeds.add(feed); };
    start();
    const ping = setInterval(() => { for (const socket of received) if (socket.readyState === WebSocket.OPEN) socket.send("{}\n{}"); }, 40);
    try {
      await until(() => feeds.size === 4 && refreshes >= 1 && pongs >= 2);
      expect(received).toHaveLength(1);
    } finally { clearInterval(ping); }
    await until(() => received.length >= 2);
    const count = received.length;
    received.at(-1)!.send(JSON.stringify({ push: { channel: "chatrooms.301.v2", unsubscribe: { code: 2500 } } }));
    await until(() => received.length > count);
  });

  it.each(["connect", "subscribe"])("reconnects after a missing %s acknowledgement", async kind => {
    ignoreFirstCommand = kind;
    start();
    await until(() => received.length >= 2 && historyRequests.length > 0);
  });

  it("records a bounded catchup gap rather than claiming complete replay", async () => {
    const logs = vi.spyOn(console, "log");
    onSubscribe = socket => publish(socket, frame("missing-watermark", "plain"));
    start();
    await until(async () => (await db.kickCaptureChannel.findUnique({ where: { channelId: "101" } }))?.lastMessageId === "missing-watermark");
    onSubscribe = () => {};
    pages = Array.from({ length: 10 }, (_, i) => ({ messages: [frame(`page-${i}`, "plain", new Date(Date.now() + 10_000 - i * 500))], cursor: String(i + 1) }));
    historyRequests = [];
    received.at(-1)!.terminate();
    await until(async () => (await db.kickCaptureChannel.findUnique({ where: { channelId: "101" } }))?.gapCount === 1);
    expect(historyRequests).toHaveLength(8);
    expect(logs.mock.calls.flat().join(" ")).toContain('"event":"catchup_gap"');
  });

  it.each([
    { checkpoint: "fresh", reason: "page_limit", requests: 8 },
    { checkpoint: "clamped", reason: "page_limit", requests: 8 },
    { checkpoint: "fresh", reason: "repeated_cursor", requests: 2 },
  ])("reports an activation catchup gap for a $checkpoint checkpoint at $reason", async ({ checkpoint, reason, requests }) => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    if (checkpoint === "clamped") await db.kickCaptureChannel.create({ data: {
      channelId: "101", login, chatroomId: "301", lastMessageId: "pre-activation", lastMessageAt: new Date(Date.now() - 60_000),
    } });
    onSubscribe = () => {
      pages = Array.from({ length: 10 }, (_, i) => ({
        messages: [frame(`activation-${i}`, "plain", new Date(Date.now() + 10_000 - i * 500))], cursor: reason === "repeated_cursor" ? "1" : String(i + 1),
      }));
    };
    start();
    await until(() => logs.mock.calls.flat().some(line => /"event":"catchup_(?:complete|gap)"/.test(String(line))));
    await stop();
    expect(historyRequests).toHaveLength(requests);
    expect(await db.kickCaptureChannel.findUniqueOrThrow({ where: { channelId: "101" } })).toMatchObject({
      gapCount: 1, lastGapAt: expect.any(Date), lastMessageId: "activation-0",
    });
    expect(logs.mock.calls.flat().join(" ")).toContain('"event":"catchup_gap"');
    expect(await db.kickChatInbox.count({ where: { messageId: "pre-activation" } })).toBe(0);
    expect(logs.mock.calls.flat().join(" ")).toContain(`"reason":"${reason}"`);
  });

  it("does not start any network collector when no channels are configured", async () => {
    await run(new AbortController().signal, { channels: [], fetch: () => { throw new Error("Unexpected request"); },
      openSocket: () => { throw new Error("Unexpected socket"); } });
    expect(received).toHaveLength(0);
  });


  it("keeps identical message IDs and same-login Twitch/Kick accounts independent", async () => {
    requestedChannels = [login, `${login}_2`, `${login}_3`, `${login}_4`];
    const twitch = await import("./twitch.js");
    await db.streamer.create({ data: { platform: "twitch", login, twitchUserId: "101", displayName: "Twitch",
      sessions: { create: { startedAt: new Date(Date.now() - 60_000) } } } });
    const text = `https://example.com/${login}-collision.jpg`;
    await twitch.ingestChatMessage({ platform: "twitch", streamerLogin: login, twitchMessageId: "same-id", authorName: "twitch-viewer", messageText: text, postedAt: new Date() });
    onSubscribe = (socket, feed) => publish(socket, frame("same-id", text), false, feed);
    start();
    await until(async () => await db.chatPost.count({ where: { normalizedUrl: text } }) === 5);
    const posts = await db.chatPost.findMany({ where: { normalizedUrl: text }, include: { streamSession: { include: { streamer: true } } } });
    expect(new Set(posts.map(post => post.rawTwitchMessageId))).toEqual(new Set(["same-id", "kick:101:same-id", "kick:102:same-id", "kick:103:same-id", "kick:104:same-id"]));
    expect(posts.find(post => post.authorName === "twitch-viewer")?.streamSession.streamer.platform).toBe("twitch");
    expect(await db.downloadJob.count({ where: { url: text } })).toBe(1);
  });

  it("preserves nctay privacy when reusing stored media", async () => {
    requestedChannels = ["nctay"];
    const text = `https://example.com/${login}-private.jpg`;
    await db.asset.create({ data: { originalUrl: text, normalizedUrl: text, status: "stored", telegramChatId: "-100", telegramMessageId: 1 } });
    onSubscribe = socket => publish(socket, frame("private", text));
    start();
    await until(async () => await db.chatPost.count({ where: { rawTwitchMessageId: "kick:101:private" } }) === 1);
    expect((await db.chatPost.findFirstOrThrow({ where: { rawTwitchMessageId: "kick:101:private" } })).publicRetryAt).toBeNull();
    expect(await db.downloadJob.count({ where: { url: text } })).toBe(0);
  });

  it("recovers a burst beyond the bounded memory queue through REST without advancing past lost frames", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const text = `https://example.com/${login}-burst.jpg`;
    let sent = false;
    onSubscribe = socket => {
      if (sent) return;
      sent = true;
      const messages = Array.from({ length: 300 }, (_, i) => frame(`burst-${i}`, text));
      pages = [{ messages, cursor: null }];
      socket.send(messages.map(message => JSON.stringify({ push: { channel: "chatrooms.301.v2", pub: {
        data: { event: "App\\Events\\ChatMessageEvent", data: message },
      } } })).join("\n"));
    };
    start();
    await until(async () => await db.kickChatInbox.count({ where: { channelId: "101", processedAt: { not: null } } }) === 300, 15_000);
    expect(logs.mock.calls.flat().join(" ")).toContain('"event":"capture_backpressure"');
    expect(await db.chatPost.count({ where: { normalizedUrl: text } })).toBe(300);
    expect(await db.downloadJob.count({ where: { url: text } })).toBe(1);
    expect(received.length).toBeGreaterThan(1);
  }, 20_000);

  it("honours REST429 backoff before bootstrapping a live channel", async () => {
    let limited = false;
    requestHook = url => {
      if (url.pathname === `/api/v2/channels/${login}` && !limited) {
        limited = true;
        return new Response(null, { status: 429, headers: { "retry-after": "0" } });
      }
    };
    const began = Date.now();
    onSubscribe = socket => publish(socket, frame("after-limit", `https://example.com/${login}-limit.jpg`));
    start();
    await until(async () => await db.chatPost.count({ where: { rawTwitchMessageId: "kick:101:after-limit" } }) === 1);
    expect(Date.now() - began).toBeGreaterThanOrEqual(1000);
  });

  it("rejects a realtime descriptor outside the allowed WSS host before opening a socket", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    descriptorUrl = "wss://platform.kick.com.evil.invalid/connection/websocket?token=secret";
    start();
    await until(() => logs.mock.calls.flat().some(line => String(line).includes("unsafe_realtime_url")));
    expect(received).toHaveLength(0);
    expect(logs.mock.calls.flat().join(" ")).not.toContain("secret");
  });


  it("bounds an already stale persisted online status when REST is unavailable at startup", async () => {
    const checkedAt = new Date(Date.now() - 40 * 60_000);
    await db.streamer.create({ data: { platform: "kick", twitchUserId: "kick:101", login, displayName: login,
      lastStatus: "online", lastCheckedAt: checkedAt, sessions: { create: { startedAt: new Date(+checkedAt - 60_000) } } } });
    live = new Error("REST unavailable");
    start();
    await until(async () => (await db.streamSession.findFirst({ where: { streamer: { login } } }))?.status === "ended");
    const streamer = await db.streamer.findFirstOrThrow({ where: { login } });
    expect(streamer.lastStatus).toBe("unknown");
    expect(streamer.lastCheckedAt).toEqual(checkedAt);
    expect((await db.streamSession.findFirstOrThrow({ where: { streamer: { login } } })).endedAt).toEqual(new Date(+checkedAt + 5000));
    expect(received).toHaveLength(0);
  });

  it("keeps a quiet connection when the server disables negotiated heartbeats", async () => {
    timingOverride = { pollMs: 60_000, statusMaxAgeMs: 60_000 };
    connectAck = { ping: 0, pong: false };
    start();
    await until(() => historyRequests.length > 0);
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 35_000);
    await new Promise(resolve => setTimeout(resolve, 1200));
    expect(received).toHaveLength(1);
  });

  it("drains a second captured candidate after an in-flight persistence transaction during shutdown", async () => {
    start();
    await until(() => historyRequests.length > 0);
    let release!: () => void;
    let acquired!: () => void;
    const held = new Promise<void>(resolve => { acquired = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const blocker = db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('kick_capture'))`;
      acquired();
      await gate;
    });
    await held;
    try {
      publish(received.at(-1)!, frame("drain-first", `https://example.com/${login}-drain1.jpg`));
      await until(async () => (await db.$queryRaw<{ count: bigint }[]>`SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'`)[0]!.count > 0n);
      publish(received.at(-1)!, frame("drain-second", `https://example.com/${login}-drain2.jpg`));
      received.at(-1)!.send("{}");
      await until(() => pongs > 0);
      controller.abort();
    } finally { release(); await blocker; }
    await running;
    expect(await db.kickChatInbox.count({ where: { messageId: { in: ["drain-first", "drain-second"] } } })).toBe(2);
  });


  it("starts at this boot despite an old watermark and history, while already durable work still drains", async () => {
    const oldAt = new Date(Date.now() - 30_000);
    const streamer = await db.streamer.create({ data: { platform: "kick", twitchUserId: "kick:101", login, displayName: login,
      lastStatus: "online", lastCheckedAt: new Date(), sessions: { create: { twitchStreamId: "kick:401", startedAt: new Date(Date.now() - 60_000) } } }, include: { sessions: true } });
    await db.kickCaptureChannel.create({ data: { channelId: "101", login, chatroomId: "301", lastMessageId: "old-watermark", lastMessageAt: oldAt } });
    await db.kickChatInbox.create({ data: { channelId: "101", messageId: "already-durable", sessionId: streamer.sessions[0]!.id,
      authorName: "original-viewer", messageText: `https://example.com/${login}-durable-before-boot.jpg`, postedAt: new Date(+oldAt + 1000) } });
    onSubscribe = socket => {
      pages = [{ messages: [frame("pre-boot", `https://example.com/${login}-historical.jpg`, oldAt),
        frame("rest-race", `https://example.com/${login}-rest-race.jpg`)], cursor: "1" },
        { messages: [frame("old-watermark", "plain", oldAt)], cursor: null }];
      publish(socket, frame("old-ws", `https://example.com/${login}-historical.jpg`, oldAt));
      publish(socket, frame("new-live", `https://example.com/${login}-new-live.jpg`));
    };
    start();
    await until(async () => await db.chatPost.count({ where: { streamSession: { streamer: { login } } } }) >= 3);
    await stop();
    const posts = await db.chatPost.findMany({ where: { streamSession: { streamer: { login } } } });
    expect(new Set(posts.map(post => post.rawTwitchMessageId))).toEqual(new Set(["kick:101:already-durable", "kick:101:rest-race", "kick:101:new-live"]));
    expect(await db.kickChatInbox.count({ where: { messageId: "pre-boot" } })).toBe(0);
    expect(await db.downloadJob.count({ where: { url: `https://example.com/${login}-historical.jpg` } })).toBe(0);
    expect(historyRequests).toEqual([0]);
  });

  it("drains a captured inbox with no configured Kick roster and no socket", async () => {
    const streamer = await db.streamer.create({ data: { platform: "kick", twitchUserId: "kick:101", login, displayName: login,
      sessions: { create: { status: "ended", startedAt: new Date(Date.now() - 3_600_000), endedAt: new Date(Date.now() - 31 * 60_000) } } }, include: { sessions: true } });
    await db.kickCaptureChannel.create({ data: { channelId: "101", login, chatroomId: "301" } });
    await db.kickChatInbox.create({ data: { channelId: "101", messageId: "after-stop", sessionId: streamer.sessions[0]!.id,
      authorName: "original-viewer", messageText: `https://example.com/${login}-after-stop.jpg`, postedAt: new Date(Date.now() - 40 * 60_000) } });
    await run(new AbortController().signal, { channels: [], fetch: () => { throw new Error("Unexpected request"); },
      openSocket: () => { throw new Error("Unexpected socket"); } });
    await processInbox(new AbortController().signal);
    expect((await db.kickChatInbox.findUniqueOrThrow({ where: { channelId_messageId: { channelId: "101", messageId: "after-stop" } } })).processedAt).not.toBeNull();
    expect((await db.chatPost.findFirstOrThrow({ where: { rawTwitchMessageId: "kick:101:after-stop" } })).streamSessionId).toBe(streamer.sessions[0]!.id);
    expect(await db.downloadJob.count({ where: { url: `https://example.com/${login}-after-stop.jpg` } })).toBe(1);
    expect(received).toHaveLength(0);
  });

});
