import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasSkipTelegramPublicTag, isIgnoredChatAuthor, isIgnoredChatCommand, stripSkipTelegramPublicTag } from "./chat-filter.js";
import { isWithinOfflineGrace } from "./stream-grace.js";

const envMock = vi.hoisted(() => ({
  DATABASE_URL: "postgresql://test/test",
  TWITCH_CLIENT_ID: "client",
  TWITCH_CLIENT_SECRET: "secret",
  TWITCH_EVENTSUB_USER_TOKEN: "user-token",
  TWITCH_EVENTSUB_USER_ID: "9001",
  TWITCH_BOT_USERNAME: "bot",
  TWITCH_BOT_OAUTH: "oauth:test",
  TWITCH_CHANNELS: "streamer",
  WTV_CHANNELS: "",
  TELEGRAM_BOT_TOKEN: "telegram-token",
  TELEGRAM_STORAGE_CHAT_ID: "-100storage",
  TELEGRAM_PUBLIC_CHANNEL_ID: undefined as string | undefined,
  TELEGRAM_DELETED_CHANNEL_ID: "-100deleted" as string | undefined,
  TELEGRAM_PRIVATE_STREAMER_LOGINS: "",
  TWITCH_CHAT_MESSAGE_RETENTION_MINUTES: 120,
  MAX_IMAGE_BYTES: 10,
  MAX_VIDEO_BYTES: 10,
  MAX_DAILY_DOWNLOAD_BYTES: 10,
  MAX_PARALLEL_DOWNLOADS: 1,
  ALLOW_PRIVATE_MEDIA_HOSTS: false,
  ENABLE_PLATFORM_DOWNLOADS: false,
  MAX_PLATFORM_VIDEO_SECONDS: 300,
  PLATFORM_DOWNLOAD_TIMEOUT_MS: 1000,
}));

const privateStreamerLoginsMock = vi.hoisted(() => new Set<string>());
const publishDeletedChatMessageMock = vi.hoisted(() => vi.fn());
const publishStoredTelegramMediaMock = vi.hoisted(() => vi.fn());
const chatClientMock = vi.hoisted(() => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
  terminate: vi.fn(),
  getChannels: vi.fn(),
  join: vi.fn(),
  part: vi.fn(),
  on: vi.fn(),
}));
const eventSubMock = vi.hoisted(() => ({ on: vi.fn(), terminate: vi.fn() }));
const saveChatMediaPostMock = vi.hoisted(() => vi.fn());
vi.mock("./chat-media-post.js", () => ({ saveChatMediaPost: saveChatMediaPostMock }));
const prismaMock = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  streamer: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
    updateMany: vi.fn(),
  },
  streamSession: {
    findFirst: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    create: vi.fn(),
  },
  deletedChatMessage: {
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  twitchChatMessage: {
    findUnique: vi.fn(),
    deleteMany: vi.fn(),
  },
  chatPost: {
    findMany: vi.fn(),
  },
}));

vi.mock("../env.js", () => ({
  env: envMock,
  twitchChannels: ["streamer"], wtvChannels: ["streamer"], kickChannels: [],
  privateStreamerLogins: privateStreamerLoginsMock,
}));

vi.mock("../prisma.js", () => ({
  prisma: prismaMock,
}));

vi.mock("./telegram-storage.js", () => ({
  publishDeletedChatMessage: publishDeletedChatMessageMock,
  publishStoredTelegramMedia: publishStoredTelegramMediaMock,
}));

vi.mock("tmi.js", () => ({
  default: {
    Client: class {
      connect() { return chatClientMock.connect(); }
      disconnect = chatClientMock.disconnect;
      ws = { terminate: chatClientMock.terminate };
      getChannels = chatClientMock.getChannels;
      join(channel: string) { return chatClientMock.join(channel); }
      part = chatClientMock.part;
      on = chatClientMock.on;
    },
  },
}));

vi.mock("ws", () => ({
  default: class { on = eventSubMock.on; terminate = eventSubMock.terminate; },
}));

describe("twitch stream session grace", () => {
  it("polls streams on every tick, retries failed profile sync and refreshes successful profiles hourly", async () => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    const requests: string[] = [];
    prismaMock.streamer.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.streamSession.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.streamer.upsert.mockClear();
    prismaMock.streamer.upsert.mockResolvedValue({ id: "streamer", login: "streamer" });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      const route = new URL(url).pathname;
      requests.push(route);
      if (route.endsWith("/token")) return Response.json({ access_token: "fixture", expires_in: 86400 });
      if (route.endsWith("/users")) return requests.filter(path => path === route).length === 1
        ? new Response(null, { status: 503 }) : Response.json({ data: [{ id: "id", login: "streamer", display_name: "Streamer" }] });
      return Response.json({ data: [] });
    });
    try {
      const { pollTwitchStreams } = await import("./twitch.js");
      for (const time of [0, 5_000, 10_000, 3_604_999, 3_605_000]) {
        vi.setSystemTime(time);
        await pollTwitchStreams();
      }
      expect(requests.filter(path => path.endsWith("/streams"))).toHaveLength(5);
      expect(requests.filter(path => path.endsWith("/users"))).toHaveLength(3);
      expect(prismaMock.streamer.upsert).toHaveBeenCalledTimes(2);
      const expired = prismaMock.streamSession.updateMany.mock.calls.filter(([args]) => args.data.status === "ended");
      expect(expired).toHaveLength(5);
      for (const [args] of expired) expect(args.where.streamer).toEqual({ platform: "twitch", login: { in: ["streamer"] } });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("keeps reconnects within thirty minutes in the same session", () => {
    expect(isWithinOfflineGrace(new Date("2026-05-24T10:00:00Z"), new Date("2026-05-24T10:30:00Z"))).toBe(true);
  });

  it("starts a new session after thirty minutes offline", () => {
    expect(isWithinOfflineGrace(new Date("2026-05-24T10:00:00Z"), new Date("2026-05-24T10:30:01Z"))).toBe(false);
  });

  it("does not treat never-ended sessions as grace reconnects", () => {
    expect(isWithinOfflineGrace(null, new Date("2026-05-24T10:00:00Z"))).toBe(false);
  });
});

describe("twitch chat command filtering", () => {
  it("ignores song request commands", () => {
    expect(isIgnoredChatCommand("!sr https://youtu.be/abc")).toBe(true);
    expect(isIgnoredChatCommand("  !SR")).toBe(true);
    expect(isIgnoredChatCommand("!song https://youtu.be/abc")).toBe(true);
    expect(isIgnoredChatCommand("  !SONG")).toBe(true);
    expect(isIgnoredChatCommand("!songrequest https://youtu.be/abc")).toBe(true);
    expect(isIgnoredChatCommand(" \t!SoNgReQuEsT\thttps://youtu.be/abc")).toBe(true);
    expect(isIgnoredChatCommand("!songrequest")).toBe(true);
  });

  it("ignores music queue confirmations", () => {
    expect(isIgnoredChatCommand("@gelszabolcs @gelszabolcs Added to queue: “Nirvana - The Man Who Sold The World (MTV Unplugged)”. Queue #3 - ~7m 47s.")).toBe(true);
    expect(isIgnoredChatCommand("@gelszabolcs @gelszabolcs Added to queue: “DJ Melon - Neck Hurts”. Position: now - starts shortly.")).toBe(true);
    expect(isIgnoredChatCommand("Added to queue: “A song”. https://youtu.be/abc")).toBe(true);
    expect(isIgnoredChatCommand("Look at this https://youtu.be/abc — someone wrote Added to queue: in the comments")).toBe(false);
  });

  it("does not ignore regular messages that merely mention the command", () => {
    expect(isIgnoredChatCommand("look at this https://example.com/a.jpg !sr")).toBe(false);
    expect(isIgnoredChatCommand("!sra https://example.com/a.jpg")).toBe(false);
    expect(isIgnoredChatCommand("look at this https://example.com/a.jpg !song")).toBe(false);
    expect(isIgnoredChatCommand("!songbird https://example.com/a.jpg")).toBe(false);
    expect(isIgnoredChatCommand("look https://example.com/a.jpg !songrequest")).toBe(false);
    expect(isIgnoredChatCommand("!songrequester https://example.com/a.jpg")).toBe(false);
  });

  it("ignores known bot messages", () => {
    expect(isIgnoredChatAuthor("Nightbot")).toBe(true);
    expect(isIgnoredChatAuthor(" nightbot ")).toBe(true);
    expect(isIgnoredChatAuthor("StreamElements")).toBe(true);
    expect(isIgnoredChatAuthor(" streamelements ")).toBe(true);
    expect(isIgnoredChatAuthor("RateCommunity")).toBe(true);
    expect(isIgnoredChatAuthor(" ratecommunity ")).toBe(true);
    expect(isIgnoredChatAuthor("RateCommunityViewer")).toBe(false);
    expect(isIgnoredChatAuthor("BOTDUCTOR")).toBe(true);
    expect(isIgnoredChatAuthor(" botductor ")).toBe(true);
    expect(isIgnoredChatAuthor("BOTDUCTORViewer")).toBe(false);
    expect(isIgnoredChatAuthor("ReYohoho")).toBe(true);
    expect(isIgnoredChatAuthor(" reyoHOHO ")).toBe(true);
    expect(isIgnoredChatAuthor("RealViewer")).toBe(false);
  });

  it("ignores standalone catAsk anywhere in a message", () => {
    for (const message of ["catAsk", "catAsk https://youtu.be/abc", "https://youtu.be/abc catAsk",
      "@ahmad153 catAsk https://youtu.be/JAlQx4H9c5M?si=ZbE2TXACmT7kEPQ6", "look\nCATASK\tplease"]) {
      expect(isIgnoredChatCommand(message)).toBe(true);
    }
    for (const message of ["catAsking https://youtu.be/abc", "mycatAsk https://youtu.be/abc",
      "https://example.com/catAsk", "https://example.com/?q=catAsk"]) {
      expect(isIgnoredChatCommand(message)).toBe(false);
    }
  });

  it("recognizes and removes the public Telegram skip tag", () => {
    expect(hasSkipTelegramPublicTag("look https://example.com/a.jpg !skip_tg now")).toBe(true);
    expect(hasSkipTelegramPublicTag("!skip_tghttps://example.com/a.jpg")).toBe(true);
    expect(hasSkipTelegramPublicTag("https://example.com/a.jpg!skip_tg")).toBe(true);
    expect(hasSkipTelegramPublicTag("!skip_tg_extra https://example.com/a.jpg")).toBe(false);
    expect(stripSkipTelegramPublicTag("look !skip_tg now")).toBe("look now");
    expect(stripSkipTelegramPublicTag("!skip_tghttps://example.com/a.jpg")).toBe("https://example.com/a.jpg");
    expect(stripSkipTelegramPublicTag("https://example.com/a.jpg!skip_tg")).toBe("https://example.com/a.jpg");
  });
});

describe("twitch chat membership", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-11T20:00:00Z"));
    envMock.TWITCH_CHANNELS = "streamer,ahmad153";
    chatClientMock.connect.mockResolvedValue(["irc-ws.chat.twitch.tv", 443]);
    chatClientMock.disconnect.mockResolvedValue(undefined);
    chatClientMock.getChannels.mockReturnValue(["#streamer"]);
    chatClientMock.join.mockResolvedValue(["#ahmad153"]);
  });

  afterEach(() => {
    vi.useRealTimers();
    envMock.TWITCH_CHANNELS = "streamer";
  });

  it("rejoins a configured channel missing from the active chat connection", async () => {
    const { ensureChatConnected } = await import("./twitch.js");
    await ensureChatConnected();

    await vi.advanceTimersByTimeAsync(10_000);
    await ensureChatConnected();
    expect(chatClientMock.join).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    await ensureChatConnected();
    expect(chatClientMock.join).toHaveBeenCalledWith("ahmad153");
  });

  it("applies a new list on the same connection and ignores messages from the removed chat", async () => {
    const { ensureChatConnected, setTwitchChannels } = await import("./twitch.js");
    setTwitchChannels(["streamer", "ahmad153"]);
    await ensureChatConnected();
    chatClientMock.getChannels.mockReturnValue(["#streamer", "#ahmad153"]);
    chatClientMock.part.mockResolvedValue(["#ahmad153"]);
    const [, message] = chatClientMock.on.mock.calls.find(([event]) => event === "message")!;

    setTwitchChannels(["streamer", "new_streamer"]);
    await ensureChatConnected();
    expect(chatClientMock.part).toHaveBeenCalledWith("ahmad153");
    expect(chatClientMock.join).toHaveBeenCalledWith("new_streamer");
    expect(chatClientMock.connect).toHaveBeenCalledOnce();
    const client = chatClientMock.on.mock.contexts[0] as { join(channel: string): Promise<unknown> };
    await client.join("#ahmad153");
    expect(chatClientMock.join).toHaveBeenCalledOnce();
    await message("#ahmad153", { id: "removed" }, "https://example.com/image.png", false);
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it("adds and removes EventSub subscriptions without recreating the neighbour's subscription", async () => {
    const { ensureEventSubConnected, handleEventSubMessage, setTwitchChannels } = await import("./twitch.js");
    const accounts = [{ login: "streamer", twitchUserId: "1" }, { login: "ahmad153", twitchUserId: "2" }, { login: "new_streamer", twitchUserId: "3" }];
    prismaMock.streamer.findMany.mockImplementation(async ({ where }) => accounts.filter(account => where.login.in.includes(account.login)));
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      if (init.method === "DELETE") {
        requests.push(`delete:${new URL(input).searchParams.get("id")}`);
        return new Response(null, { status: 204 });
      }
      const account = JSON.parse(String(init.body)).condition.broadcaster_user_id;
      requests.push(`add:${account}`);
      return Response.json({ data: [{ id: `sub-${account}` }] }, { status: 202 });
    });
    try {
      setTwitchChannels(["streamer", "ahmad153"]);
      ensureEventSubConnected();
      await handleEventSubMessage(JSON.stringify({ metadata: { message_type: "session_welcome" }, payload: { session: { id: "session" } } }));
      setTwitchChannels(["streamer", "new_streamer"]);
      await ensureEventSubConnected();
      await ensureEventSubConnected();
      expect(requests).toEqual(["add:1", "add:2", "delete:sub-2", "add:3"]);
      expect(eventSubMock.on.mock.calls.filter(([event]) => event === "close")).toHaveLength(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it("finds and removes a subscription created before the response was lost", async () => {
    const { handleEventSubMessage, ensureEventSubConnected, setTwitchChannels, twitchCollectionApplied } = await import("./twitch.js");
    prismaMock.streamer.findMany.mockImplementation(async ({ where }) => where.login.in.includes("streamer")
      ? [{ login: "streamer", twitchUserId: "1" }] : []);
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      requests.push(init.method ?? "GET");
      if (init.method === "POST") throw new Error("lost acknowledgement");
      if (init.method === "DELETE") {
        expect(new URL(input).searchParams.get("id")).toBe("stored-on-twitch");
        return new Response(null, { status: 204 });
      }
      return Response.json({ data: [{ id: "stored-on-twitch", type: "channel.chat.message_delete",
        condition: { broadcaster_user_id: "1", user_id: envMock.TWITCH_EVENTSUB_USER_ID },
        transport: { method: "websocket", session_id: "session" } }] });
    });
    try {
      setTwitchChannels(["streamer"]);
      ensureEventSubConnected();
      await expect(handleEventSubMessage(JSON.stringify({ metadata: { message_type: "session_welcome" },
        payload: { session: { id: "session" } } }))).rejects.toThrow("subscriptions failed");
      setTwitchChannels([]);
      expect(twitchCollectionApplied("streamer", "1", false)).toBe(false);
      await ensureEventSubConnected();
      expect(requests).toEqual(["POST", "GET", "DELETE"]);
      expect(twitchCollectionApplied("streamer", "1", false)).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(["native", "ws"])("stops an unanswered IRC handshake with the %s socket and excludes reconnects", async transport => {
    const { ensureChatConnected, ensureEventSubConnected, stopTwitchConnections } = await import("./twitch.js");
    chatClientMock.connect.mockImplementation(() => new Promise(() => {}));
    chatClientMock.disconnect.mockImplementation(() => new Promise(() => {}));
    ensureEventSubConnected();
    const connecting = ensureChatConnected();
    const client = chatClientMock.on.mock.contexts[0] as { ws: { terminate?: () => void } };
    if (transport === "native") delete client.ws.terminate;
    await Promise.all([stopTwitchConnections(), connecting]);
    expect(chatClientMock.disconnect).toHaveBeenCalledOnce();
    expect(chatClientMock.terminate).toHaveBeenCalledTimes(transport === "native" ? 0 : 1);
    expect(eventSubMock.terminate).toHaveBeenCalledOnce();
    const [, onClose] = eventSubMock.on.mock.calls.find(([event]) => event === "close")!;
    onClose();
    await vi.advanceTimersByTimeAsync(30_000);
    await ensureChatConnected();
    ensureEventSubConnected();
    expect(chatClientMock.connect).toHaveBeenCalledOnce();
    expect(eventSubMock.on.mock.calls.filter(([event]) => event === "close")).toHaveLength(1);
  });
});

const liveChatContext = { streamSessionId: "session-1", startedAt: new Date("2026-06-12T10:00:00Z"), youtubeDisabledUntil: null };

describe("Twitch IRC message lookups", () => {
  const url = "https://example.com/media.jpg";

  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    prismaMock.$queryRaw.mockResolvedValue([liveChatContext]);
    saveChatMediaPostMock.mockResolvedValue({ outcome: "queued", assetId: "asset-1", postId: "post-1" });
  });

  async function receive(text: string, id?: string) {
    const { ensureChatConnected } = await import("./twitch.js");
    await ensureChatConnected();
    const [, handler] = chatClientMock.on.mock.calls.find(([event]) => event === "message")!;
    await handler("#streamer", { id, username: "viewer" }, text, false);
  }

  it.each([
    { text: "plain text", id: "plain", lookups: 1, jobs: 0 },
    { text: url, id: "media", lookups: 1, jobs: 1 },
    { text: url, id: undefined, lookups: 1, jobs: 1 },
    { text: "plain text", id: undefined, lookups: 0, jobs: 0 },
    { text: `!sr ${url}`, id: "ignored", lookups: 0, jobs: 0 },
    { text: `!song ${url}`, id: "ignored-song", lookups: 0, jobs: 0 },
    { text: `!songrequest ${url}`, id: "songrequest", lookups: 0, jobs: 0 },
    { text: ` \t!SoNgReQuEsT\t${url}`, id: "songrequest-case", lookups: 0, jobs: 0 },
  ])("looks up the context $lookups time(s) for '$text' with ID $id", async ({ text, id, lookups, jobs }) => {
    await receive(text, id);
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(lookups);
    expect(saveChatMediaPostMock).toHaveBeenCalledTimes(jobs);
  });

  it("rechecks an offline session on the next message", async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ ...liveChatContext, streamSessionId: null, startedAt: null }]);
    await receive(url, "offline");
    expect(prismaMock.$queryRaw).toHaveBeenCalledOnce();
    expect(saveChatMediaPostMock).not.toHaveBeenCalled();

    await receive(url, "live");
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
    expect(saveChatMediaPostMock).toHaveBeenCalledOnce();
  });

  it("skips media for an unknown streamer without another lookup", async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([]);
    await receive(url, "media");
    expect(prismaMock.$queryRaw).toHaveBeenCalledOnce();
    expect(saveChatMediaPostMock).not.toHaveBeenCalled();
  });

  it("can still queue media after a buffer write fails", async () => {
    prismaMock.$queryRaw.mockRejectedValueOnce(new Error("buffer write failed"));
    await receive(url, "media");
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
    expect(saveChatMediaPostMock).toHaveBeenCalledOnce();
  });
});

describe("twitch media ingestion", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    prismaMock.$queryRaw.mockResolvedValue([liveChatContext]);
    envMock.ALLOW_PRIVATE_MEDIA_HOSTS = false;
  });

  it("continues past a duplicate post to queue the next URL", async () => {
    const { ingestChatMessage } = await import("./twitch.js");
    saveChatMediaPostMock
      .mockResolvedValueOnce({ outcome: "duplicate" })
      .mockResolvedValueOnce({ outcome: "queued", assetId: "asset-2", postId: "post-2" });

    await ingestChatMessage({
      streamerLogin: "streamer",
      twitchMessageId: "message-1",
      authorName: "Viewer",
      messageText: "https://youtu.be/abc123 https://example.com/next.jpg",
      postedAt: new Date("2026-06-12T10:04:00Z"),
    });

    expect(publishStoredTelegramMediaMock).not.toHaveBeenCalled();
    expect(saveChatMediaPostMock).toHaveBeenCalledTimes(2);
    expect(saveChatMediaPostMock).toHaveBeenLastCalledWith(expect.objectContaining({ originalUrl: "https://example.com/next.jpg" }));
  });

  it.each(["https://youtu.be/abc123", "https://www.instagram.com/reel/Chunk8-jurw/?igsh=shared"])("queues media with its public Telegram skip flag: %s", async (url) => {
    const { ingestChatMessage } = await import("./twitch.js");
    prismaMock.$queryRaw.mockResolvedValue([{ ...liveChatContext, youtubeDisabledUntil: new Date("2000-01-01T00:00:00Z") }]);
    saveChatMediaPostMock.mockResolvedValue({ outcome: "queued", assetId: "asset-1", postId: "post-1" });

    await ingestChatMessage({
      streamerLogin: "streamer",
      twitchMessageId: "message-1",
      authorName: "Viewer",
      messageText: `!skip_tg${url}`,
      postedAt: new Date("2026-06-12T10:04:00Z"),
    });

    expect(saveChatMediaPostMock).toHaveBeenCalledWith(expect.objectContaining({ originalUrl: url, skipTelegramPublic: true }));
  });

  it("skips YouTube while it is disabled for the streamer", async () => {
    const { ingestChatMessage } = await import("./twitch.js");
    prismaMock.$queryRaw.mockResolvedValue([{ ...liveChatContext, youtubeDisabledUntil: new Date("2099-01-01T00:00:00Z") }]);

    await ingestChatMessage({
      streamerLogin: "ankohu",
      twitchMessageId: "message-1",
      authorName: "Viewer",
      messageText: "https://youtu.be/abc123",
      postedAt: new Date("2026-06-12T10:04:00Z"),
    });

    expect(saveChatMediaPostMock).not.toHaveBeenCalled();
  });

  it.each(["clck.su", "bit.ly", "tinyurl.com", "clck.ru"])("resolves %s short links before queueing media", async (host) => {
    const { ingestChatMessage } = await import("./twitch.js");
    const resolvedUrl = "https://cdn.discordapp.com/attachments/1/2/image.png?ex=1&hm=2";
    envMock.ALLOW_PRIVATE_MEDIA_HOSTS = true;
    global.fetch = vi.fn(async (input) =>
      String(input).includes(host)
        ? new Response(null, { status: 302, headers: { location: resolvedUrl } })
        : new Response("image", { status: 200, headers: { "content-type": "image/png" } }),
    ) as typeof fetch;
    saveChatMediaPostMock.mockResolvedValue({ outcome: "queued", assetId: "asset-1", postId: "post-1" });

    await ingestChatMessage({
      streamerLogin: "streamer",
      twitchMessageId: "message-1",
      authorName: "Viewer",
      messageText: `look https://${host}/pvnpm`,
      postedAt: new Date("2026-06-12T10:04:00Z"),
    });

    expect(saveChatMediaPostMock).toHaveBeenCalledWith(
      expect.objectContaining({
        originalUrl: resolvedUrl,
        normalizedUrl: "https://cdn.discordapp.com/attachments/1/2/image.png",
      }),
    );
  });

  it("stops short-link redirect loops without error logging", async () => {
    const loopUrl = "https://bit.ly/bukva_invite";
    const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: loopUrl } }));
    const warnMock = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    envMock.ALLOW_PRIVATE_MEDIA_HOSTS = true;
    global.fetch = fetchMock as typeof fetch;
    const { resolveSupportedMediaUrl } = await import("./redirect-resolver.js");

    expect(await resolveSupportedMediaUrl(loopUrl)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warnMock).not.toHaveBeenCalled();
  });
});

describe("twitch EventSub subscriptions", () => {
  beforeEach(() => {
    vi.resetModules();
    envMock.TELEGRAM_DELETED_CHANNEL_ID = "-100deleted";
    envMock.TWITCH_EVENTSUB_USER_TOKEN = "user-token";
    envMock.TWITCH_EVENTSUB_USER_ID = "9001";
    privateStreamerLoginsMock.clear();
    vi.resetAllMocks();
  });

  it("adds channel.chat.message_delete only when deleted channel credentials are configured", async () => {
    const { eventSubSubscriptionSpecs } = await import("./twitch.js");
    expect(eventSubSubscriptionSpecs("1337").map((spec) => spec.type)).toEqual(["channel.chat.message_delete"]);
    expect(eventSubSubscriptionSpecs("1337").at(-1)?.condition).toEqual({ broadcaster_user_id: "1337", user_id: "9001" });

    envMock.TELEGRAM_DELETED_CHANNEL_ID = undefined;
    expect(eventSubSubscriptionSpecs("1337")).toEqual([]);
  });
});

describe("twitch EventSub deleted messages", () => {
  beforeEach(() => {
    vi.resetModules();
    envMock.TELEGRAM_DELETED_CHANNEL_ID = "-100deleted";
    envMock.TWITCH_EVENTSUB_USER_TOKEN = "user-token";
    envMock.TWITCH_EVENTSUB_USER_ID = "9001";
    privateStreamerLoginsMock.clear();
    vi.resetAllMocks();
  });

  it("posts deleted chat messages for active sessions and links stored media", async () => {
    const { handleEventSubMessage } = await import("./twitch.js");
    const streamer = { id: "streamer-1", login: "streamer", displayName: "Streamer" };
    const session = { id: "session-1", startedAt: new Date("2026-06-12T10:00:00Z") };
    const linkedPosts = [
      {
        normalizedUrl: "https://example.com/a.jpg",
        assetId: "asset-1",
        asset: { status: "stored", visibility: "public", telegramChatId: "-100storage", telegramMessageId: 10 },
      },
    ];
    prismaMock.streamer.findUnique.mockResolvedValue(streamer);
    prismaMock.streamSession.findFirst.mockResolvedValue(session);
    prismaMock.deletedChatMessage.findUnique.mockResolvedValue(null);
    prismaMock.deletedChatMessage.create.mockResolvedValue({});
    prismaMock.deletedChatMessage.update.mockResolvedValue({});
    prismaMock.twitchChatMessage.findUnique.mockResolvedValue({
      twitchMessageId: "msg-1",
      authorTwitchId: "42",
      authorLogin: "viewer",
      authorName: "Viewer",
      messageText: "bad link https://example.com/a.jpg",
    });
    prismaMock.chatPost.findMany.mockResolvedValue(linkedPosts);
    publishDeletedChatMessageMock.mockResolvedValue({ telegramChatId: "-100deleted", telegramMessageId: 20 });

    await handleEventSubMessage(chatMessageDeleteEvent());

    expect(prismaMock.deletedChatMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          streamerId: "streamer-1",
          streamSessionId: "session-1",
          twitchMessageId: "msg-1",
          messageText: "bad link https://example.com/a.jpg",
        }),
      }),
    );
    expect(prismaMock.chatPost.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          streamSessionId: "session-1",
          OR: [{ rawTwitchMessageId: "msg-1" }, { twitchMessageId: { startsWith: "msg-1:" } }],
        }),
      }),
    );
    expect(publishDeletedChatMessageMock).toHaveBeenCalledWith(expect.objectContaining({ linkedPosts }));
    expect(publishDeletedChatMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        authorName: "Viewer",
        authorLogin: "viewer",
        messageText: "bad link https://example.com/a.jpg",
      }),
    );
    expect(prismaMock.deletedChatMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ telegramMessageId: 20 }),
      }),
    );
  });

  it("ignores non-delete EventSub notifications", async () => {
    const { handleEventSubMessage } = await import("./twitch.js");
    await handleEventSubMessage(
      JSON.stringify({
        metadata: { message_type: "notification", subscription_type: "channel.chat.notification" },
        payload: { event: { broadcaster_user_id: "1337", broadcaster_user_login: "streamer", broadcaster_user_name: "Streamer" } },
      }),
    );
    expect(publishDeletedChatMessageMock).not.toHaveBeenCalled();
    expect(prismaMock.deletedChatMessage.create).not.toHaveBeenCalled();
  });

  it("does not repost duplicate deleted messages", async () => {
    const { handleEventSubMessage } = await import("./twitch.js");
    prismaMock.streamer.findUnique.mockResolvedValue({ id: "streamer-1", login: "streamer" });
    prismaMock.streamSession.findFirst.mockResolvedValue({ id: "session-1", startedAt: new Date("2026-06-12T10:00:00Z") });
    prismaMock.deletedChatMessage.findUnique.mockResolvedValue({ telegramMessageId: 20 });

    await handleEventSubMessage(chatMessageDeleteEvent());

    expect(publishDeletedChatMessageMock).not.toHaveBeenCalled();
    expect(prismaMock.deletedChatMessage.create).not.toHaveBeenCalled();
  });

  it("does not post private streamers or offline sessions", async () => {
    const { handleEventSubMessage } = await import("./twitch.js");
    privateStreamerLoginsMock.add("streamer");
    await handleEventSubMessage(chatMessageDeleteEvent());
    expect(publishDeletedChatMessageMock).not.toHaveBeenCalled();

    privateStreamerLoginsMock.clear();
    prismaMock.streamer.findUnique.mockResolvedValue({ id: "streamer-1", login: "streamer" });
    prismaMock.streamSession.findFirst.mockResolvedValue(null);
    await handleEventSubMessage(chatMessageDeleteEvent());
    expect(publishDeletedChatMessageMock).not.toHaveBeenCalled();
  });

  it("does not post messages tagged to skip Telegram to the deleted channel", async () => {
    const { handleEventSubMessage } = await import("./twitch.js");
    prismaMock.streamer.findUnique.mockResolvedValue({ id: "streamer-1", login: "streamer" });
    prismaMock.streamSession.findFirst.mockResolvedValue({ id: "session-1", startedAt: new Date("2026-06-12T10:00:00Z") });
    prismaMock.deletedChatMessage.findUnique.mockResolvedValue(null);
    prismaMock.deletedChatMessage.create.mockResolvedValue({});
    prismaMock.twitchChatMessage.findUnique.mockResolvedValue({
      twitchMessageId: "msg-1",
      authorName: "Viewer",
      messageText: "https://example.com/a.jpg !skip_tg",
    });
    prismaMock.chatPost.findMany.mockResolvedValue([]);

    await handleEventSubMessage(chatMessageDeleteEvent());

    expect(publishDeletedChatMessageMock).not.toHaveBeenCalled();
    expect(prismaMock.deletedChatMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ skipTelegramPublic: true }) }),
    );
  });

  it("does not post NSFW-hidden media to the deleted channel", async () => {
    const { handleEventSubMessage } = await import("./twitch.js");
    prismaMock.streamer.findUnique.mockResolvedValue({ id: "streamer-1", login: "streamer" });
    prismaMock.streamSession.findFirst.mockResolvedValue({ id: "session-1", startedAt: new Date("2026-06-12T10:00:00Z") });
    prismaMock.deletedChatMessage.findUnique.mockResolvedValue(null);
    prismaMock.deletedChatMessage.create.mockResolvedValue({});
    prismaMock.deletedChatMessage.update.mockResolvedValue({});
    prismaMock.twitchChatMessage.findUnique.mockResolvedValue({
      twitchMessageId: "msg-1",
      authorName: "Viewer",
      messageText: "https://example.com/a.jpg",
    });
    prismaMock.chatPost.findMany.mockResolvedValue([
      {
        skipTelegramPublic: false,
        asset: { status: "stored", visibility: "hidden", telegramChatId: "-100storage", telegramMessageId: 10 },
      },
    ]);

    await handleEventSubMessage(chatMessageDeleteEvent());

    expect(publishDeletedChatMessageMock).not.toHaveBeenCalled();
    expect(prismaMock.deletedChatMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ skipTelegramPublic: true }) }),
    );
  });

  it("cleans expired chat message buffer using retention minutes", async () => {
    const { cleanupExpiredChatMessages } = await import("./twitch.js");
    envMock.TWITCH_CHAT_MESSAGE_RETENTION_MINUTES = 120;
    prismaMock.twitchChatMessage.deleteMany.mockResolvedValue({ count: 3 });

    const count = await cleanupExpiredChatMessages(new Date("2026-06-12T12:00:00Z"));

    expect(count).toBe(3);
    expect(prismaMock.twitchChatMessage.deleteMany).toHaveBeenCalledWith({
      where: { postedAt: { lt: new Date("2026-06-12T10:00:00Z") } },
    });
  });
});

function chatMessageDeleteEvent() {
  return JSON.stringify({
    metadata: {
      message_type: "notification",
      subscription_type: "channel.chat.message_delete",
      message_timestamp: "2026-06-12T10:05:00Z",
    },
    payload: {
      event: {
        broadcaster_user_id: "1337",
        broadcaster_user_login: "streamer",
        broadcaster_user_name: "Streamer",
        target_user_id: "42",
        target_user_login: "viewer",
        target_user_name: "Viewer",
        message_id: "msg-1",
      },
    },
  });
}
