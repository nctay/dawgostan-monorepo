import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { BotConfig, Context } from "grammy";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({ apiRoot: "" }));
vi.mock("grammy", async importOriginal => {
  const original = await importOriginal<typeof import("grammy")>();
  return { ...original, Bot: class extends original.Bot {
    constructor(token: string, options?: BotConfig<Context>) {
      super(token, { ...options, client: { ...options?.client, apiRoot: transport.apiRoot } });
    }
  } };
});
// Match the existing downloader integration seam; ImageMagick itself is checked by media-processing tests.
vi.mock("@dawgostan/media-processing", async importOriginal => ({
  ...await importOriginal<typeof import("@dawgostan/media-processing")>(),
  normalizePhotoForTelegram: async (filePath: string, mimeType: string) => ({ filePath, mimeType }),
}));
const databaseUrl = process.env.EVENT_ROUTING_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)("event media routing on PostgreSQL", () => {
  const schema = `event_routing_${randomUUID().replaceAll("-", "")}`;
  const fixture = new URL(databaseUrl ?? "postgresql://localhost/test");
  fixture.searchParams.set("schema", schema);
  const requests: Record<string, unknown>[] = [];
  let uploads = 0;
  let onUpload: (() => Promise<void>) | undefined;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url!.endsWith("/sendPhoto")) {
      uploads++;
      await onUpload?.();
      res.end(JSON.stringify({ ok: true, result: { message_id: 42, date: 0, chat: { id: -100, type: "channel", title: "storage" },
        photo: [{ file_id: "photo", file_unique_id: "unique", width: 1, height: 1 }] } }));
      return;
    }
    requests.push(JSON.parse(body));
    res.end(JSON.stringify({ ok: true, result: { message_id: requests.length * 100 } }));
  });
  const startsAt = new Date("2026-11-30T12:00:00Z"), endsAt = new Date("2026-11-30T13:00:00Z");
  const roster = [
    { id: "alice", name: "Alice", messageThreadId: 11, accounts: [
      { platform: "twitch", externalId: "123", login: "alice" },
      { platform: "kick", externalId: "kick:456", login: "alice" },
    ] },
    { id: "bob", name: "Bob", messageThreadId: 22, accounts: [{ platform: "wtv", externalId: "wtv:789", login: "bob" }] },
  ];
  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP port");
    transport.apiRoot = `http://127.0.0.1:${address.port}`;
    vi.stubEnv("DATABASE_URL", fixture.href);
    vi.stubEnv("TWITCH_CHANNELS", "baseline");
    vi.stubEnv("WTV_CHANNELS", "baseline");
    vi.stubEnv("KICK_CHANNELS", "baseline");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "1:fixture");
    vi.stubEnv("TELEGRAM_STORAGE_CHAT_ID", "-100");
    vi.stubEnv("ALLOW_PRIVATE_MEDIA_HOSTS", "true");
    vi.stubEnv("MAX_PARALLEL_DOWNLOADS", "1");
    vi.stubEnv("TELEGRAM_PRIVATE_STREAMER_LOGINS", "private_custom");
    await promisify(execFile)("pnpm", ["-w", "db:migrate"]);
  }, 30_000);
  afterEach(async () => {
    vi.useRealTimers();
    const { prisma } = await import("../prisma.js");
    await prisma.topicDelivery.deleteMany();
    await prisma.topicDeliveryGroup.deleteMany();
    await prisma.archiveEvent.deleteMany();
    await prisma.archiveBackfill.deleteMany();
    await prisma.archiveChannel.deleteMany();
    await prisma.blockedMedia.deleteMany();
    await prisma.streamer.deleteMany();
    await prisma.asset.deleteMany();
    requests.length = 0; uploads = 0; onUpload = undefined;
    vi.unstubAllGlobals();
  });
  afterAll(async () => {
    const { prisma } = await import("../prisma.js");
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await prisma.$disconnect();
    server.closeAllConnections(); server.close(); vi.unstubAllEnvs();
  });
  async function event(override: { roster?: unknown; endsAt?: Date | null } = {}) {
    const { prisma } = await import("../prisma.js");
    return prisma.archiveEvent.create({ data: { id: "nasral", name: "NASRAL", chatId: "-100300", startsAt, endsAt,
      roster: override.roster ?? roster, ...override } as Parameters<typeof prisma.archiveEvent.create>[0]["data"] });
  }
  async function post(options: { platform?: "twitch" | "wtv" | "kick"; externalId?: string; login?: string; assetId?: string; at?: Date; skip?: boolean; pending?: boolean } = {}) {
    const { prisma } = await import("../prisma.js");
    const id = randomUUID(), url = `https://media.example/${id}.jpg`;
    const platform = options.platform ?? "twitch", externalId = options.externalId ?? "123", login = options.login ?? "alice";
    const streamer = await prisma.streamer.upsert({ where: { platform_twitchUserId: { platform, twitchUserId: externalId } },
      create: { platform, twitchUserId: externalId, login, displayName: login }, update: {} });
    const session = await prisma.streamSession.create({ data: { streamerId: streamer.id, startedAt: new Date("2026-11-30T10:00:00Z"), status: "ended", endedAt: endsAt } });
    return prisma.chatPost.create({ data: { streamSession: { connect: { id: session.id } }, authorName: "viewer", messageText: `${url} hello`, originalUrl: url, normalizedUrl: url,
      postedAt: options.at ?? new Date("2026-11-30T12:30:00Z"), status: options.pending ? "pending" : "stored", skipTelegramPublic: options.skip ?? false,
      ...(options.assetId ? { asset: { connect: { id: options.assetId } } } : { asset: { create: { originalUrl: url, normalizedUrl: url,
        status: "stored" as const, mediaType: "image" as const, telegramChatId: "-100", telegramMessageId: 42, telegramFileId: "photo",
        publicTelegramConfirmedAt: new Date(),
      } } }),
    } });
  }
  async function deliver() {
    const { processTopicDeliveries } = await import("./topic-delivery.js");
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < 10; i++) { await processTopicDeliveries(); vi.setSystemTime(Date.now() + 1101); }
  }
  it("routes new posts once per managed channel and drains only posts within a finished window", async () => {
    const before = await post({ at: new Date(+startsAt - 1) });
    const media = await post({ at: startsAt });
    await post({ at: new Date(+startsAt + 1), assetId: media.assetId! });
    await post({ login: "nctay", externalId: "999" });
    const { prisma } = await import("../prisma.js");
    const account = await prisma.streamer.findFirstOrThrow({ where: { login: "alice" } });
    for (const chatId of ["-100701", "-100702"]) {
      await prisma.archiveChannel.create({ data: { chatId, title: chatId, status: "active",
        sources: { create: { streamerId: account.id, startsAt } } } });
    }
    const { processArchiveChannelRouting } = await import("./event-routing.js");
    await processArchiveChannelRouting(); await deliver();
    expect(requests.map(request => request.chat_id)).toEqual(["-100701", "-100702"]);
    expect(await prisma.topicDelivery.findMany({ select: { chatPostId: true, messageThreadId: true } }))
      .toEqual(Array(2).fill({ chatPostId: media.id, messageThreadId: 0 }));
    expect(await prisma.topicDelivery.count({ where: { assetId: before.assetId! } })).toBe(0);

    await prisma.archiveChannelSource.updateMany({ where: { chatId: "-100701" }, data: { endsAt } });
    const lateCompletion = await post({ at: new Date(+endsAt - 1) });
    const afterFinish = await post({ at: endsAt });
    await processArchiveChannelRouting(); await deliver();
    expect((await prisma.topicDelivery.findMany({ where: { assetId: lateCompletion.assetId! } })).map(row => row.chatId).sort())
      .toEqual(["-100701", "-100702"]);
    expect((await prisma.topicDelivery.findMany({ where: { assetId: afterFinish.assetId! } })).map(row => row.chatId)).toEqual(["-100702"]);
    const requestCount = requests.length;
    await processArchiveChannelRouting(); await deliver();
    expect(requests).toHaveLength(requestCount);
  });
  it("routes two platforms into one participant topic and the same stored asset into another topic once across restart", async () => {
    await event();
    const alice = await post();
    await post({ platform: "kick", externalId: "kick:456", assetId: alice.assetId! });
    await post({ platform: "wtv", externalId: "wtv:789", login: "bob", assetId: alice.assetId! });
    const { processEventRouting } = await import("./event-routing.js");
    await processEventRouting(); await deliver();
    expect(requests.map(request => request.message_thread_id)).toEqual([11, 22]);
    expect(requests[0]!.caption).toMatch(/#alice_stream.*#user_viewer: hello$/);
    const { prisma } = await import("../prisma.js");
    await prisma.$disconnect(); vi.resetModules();
    await (await import("./event-routing.js")).processEventRouting(); await deliver();
    expect(requests).toHaveLength(2);
  });
  it("enqueues a stored personal backlog chronologically across the 50-post routing limit", async () => {
    const { prisma } = await import("../prisma.js");
    await event({ roster: [{ ...roster[0]!, messageThreadId: 0, personalChannel: true }] });
    for (let index = 0; index < 55; index++) {
      const url = `https://media.example/ordered-${index}.jpg`;
      const asset = await prisma.asset.create({ data: { id: `ordered-${String(index).padStart(3, "0")}`, originalUrl: url, normalizedUrl: url,
        status: "stored", telegramChatId: "-100", telegramMessageId: 55 - index } });
      await post({ assetId: asset.id, at: new Date(startsAt.getTime() + (55 - index) * 1000) });
    }
    const { processEventRouting } = await import("./event-routing.js");
    const { processTopicDeliveries } = await import("./topic-delivery.js");
    vi.useFakeTimers({ toFake: ["Date"] });
    await processEventRouting();
    vi.setSystemTime(Date.now() + 1000);
    await processTopicDeliveries();
    expect(requests.map(request => request.message_id)).toEqual([1]);
    await processEventRouting();
    for (let index = 0; index < 55; index++) { vi.setSystemTime(Date.now() + 3101); await processTopicDeliveries(); }
    expect(requests.map(request => request.message_id)).toEqual(Array.from({ length: 55 }, (_, i) => i + 1));
  }, 30_000);

  it.each(["twitch", "wtv", "kick"] as const)("keeps event-only %s media out of the original channel and preserves dual publishing for ENV sources", async platform => {
    const { prisma } = await import("../prisma.js");
    const { env } = await import("../env.js");
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");
    const { processPublicReposts } = await import("./public-reposts.js");
    const { processEventRouting } = await import("./event-routing.js");
    const previous = env.TELEGRAM_PUBLIC_CHANNEL_ID;
    env.TELEGRAM_PUBLIC_CHANNEL_ID = "-200";
    try {
      const externalId = platform === "twitch" ? "123" : `${platform}:123`;
      await event({ roster: ["melharucos", "baseline"].map((login, i) => ({ id: login, name: login, messageThreadId: 11 + i,
        accounts: [{ platform, login, externalId: i ? (platform === "twitch" ? "124" : `${platform}:124`) : externalId }] })) });
      for (const [i, login] of ["melharucos", "baseline"].entries()) {
        const source = await post({ platform, login, externalId: i ? (platform === "twitch" ? "124" : `${platform}:124`) : externalId });
        const asset = await prisma.asset.update({ where: { id: source.assetId! }, data: { publicTelegramConfirmedAt: null } });
        // Include old queued intents to prove that deployment also cancels retries.
        await prisma.chatPost.update({ where: { id: source.id }, data: { publicRetryAt: new Date() } });
        if (platform === "twitch") await publishStoredTelegramMedia(asset, { ...source, sourcePlatform: platform, streamerLogin: login, streamStartedAt: startsAt });
        await processPublicReposts();
      }
      await processEventRouting(); await deliver();
      expect(requests.map(request => [String(request.chat_id), request.message_thread_id])).toEqual([
        ["-200", undefined], ["-100300", 11], ["-100300", 12],
      ]);
      expect(requests[0]!.caption).toContain("#baseline_stream");
      expect(requests[1]!.caption).toContain("#melharucos_stream");
      expect(await prisma.chatPost.count({ where: { publicRetryAt: { not: null } } })).toBe(0);
    } finally { env.TELEGRAM_PUBLIC_CHANNEL_ID = previous; }
  });

  it("preserves a baseline Twitch reference joining an event-only download without leaking the event caption", async () => {
    const { prisma } = await import("../prisma.js");
    const { env } = await import("../env.js");
    const previous = env.TELEGRAM_PUBLIC_CHANNEL_ID;
    env.TELEGRAM_PUBLIC_CHANNEL_ID = "-200";
    try {
      await event({ roster: [
        { id: "alice", name: "Alice", messageThreadId: 11, accounts: [{ platform: "twitch", externalId: "123", login: "alice" }] },
        { id: "baseline", name: "Baseline", messageThreadId: 12, accounts: [{ platform: "twitch", externalId: "124", login: "baseline" }] },
      ] });
      for (const login of ["alice", "baseline"]) {
        const seed = await post({ login, externalId: login === "alice" ? "123" : "124" });
        await prisma.streamSession.update({ where: { id: seed.streamSessionId }, data: { status: "live", endedAt: null } });
        await prisma.chatPost.delete({ where: { id: seed.id } });
      }
      vi.stubGlobal("fetch", async () => new Response("one-photo", { headers: { "content-type": "image/jpeg" } }));
      const { ingestChatMessage } = await import("./twitch.js");
      const url = "https://media.example/event-shared.jpg";
      const ingest = (login: string) => ingestChatMessage({ platform: "twitch", streamerLogin: login, twitchMessageId: login,
        authorName: login, messageText: `${url} ${login}`, postedAt: new Date("2026-11-30T12:30:00Z") });
      await ingest("alice");
      onUpload = async () => { await ingest("baseline"); };
      const { processDownloadQueue, waitForDownloadQueue } = await import("./downloader.js");
      processDownloadQueue(); await waitForDownloadQueue();
      const { processPublicReposts } = await import("./public-reposts.js");
      await processPublicReposts();
      const { processEventRouting } = await import("./event-routing.js");
      await processEventRouting(); await deliver();
      expect(uploads).toBe(1);
      expect(requests.map(request => [String(request.chat_id), request.message_thread_id])).toEqual([
        ["-200", undefined], ["-100300", 11], ["-100300", 12],
      ]);
      expect(requests[0]!.caption).toContain("#baseline_stream");
      expect(requests[0]!.caption).not.toContain("#alice_stream");
    } finally { env.TELEGRAM_PUBLIC_CHANNEL_ID = previous; }
  }, 15_000);

  it("stops reconciling a superseded forum and routes only new channel-window posts", async () => {
    const { prisma } = await import("../prisma.js");
    const cutover = new Date("2026-11-30T12:45:00Z");
    await event({ endsAt: cutover });
    await prisma.archiveEvent.update({ where: { id: "nasral" }, data: { supersededAt: cutover } });
    await prisma.archiveEvent.create({ data: { id: "nasral-channel", name: "NASRAL", chatId: "-100400", startsAt: cutover,
      roster: roster.map(person => ({ ...person, messageThreadId: 0 })) } });
    await post({ at: new Date(+cutover - 1) });
    const accepted = await post({ at: cutover });
    const { processEventRouting } = await import("./event-routing.js");
    await processEventRouting(); await deliver();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ chat_id: "-100400" });
    expect(requests[0]).not.toHaveProperty("message_thread_id");
    expect(await prisma.topicDelivery.findMany()).toMatchObject([{ scope: "nasral-channel:channel", chatPostId: accepted.id, status: "delivered" }]);
  });

  it("publishes a shared asset once into a channel without any thread ID and excludes ignored authors", async () => {
    await event({ roster: roster.map(person => ({ ...person, messageThreadId: 0 })) });
    const { prisma } = await import("../prisma.js");
    const ignored = await post();
    await prisma.chatPost.update({ where: { id: ignored.id }, data: { authorName: "ReYohoho", publicRetryAt: new Date() } });
    const allowed = await post({ platform: "wtv", externalId: "wtv:789", login: "bob", assetId: ignored.assetId! });
    const secondIgnored = await post();
    await prisma.chatPost.update({ where: { id: secondIgnored.id }, data: { authorName: "reYOhoho" } });
    const { processEventRouting } = await import("./event-routing.js");
    await processEventRouting(); await deliver();
    await processEventRouting(); await deliver();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ chat_id: "-100300", caption: expect.stringContaining("#bob_stream") });
    expect(requests[0]).not.toHaveProperty("message_thread_id");
    expect(await prisma.topicDelivery.findMany()).toMatchObject([{ scope: "nasral:channel", messageThreadId: 0, chatPostId: allowed.id, status: "delivered" }]);
  });

  it("cancels a queued ignored author before sending while a permitted sibling can take the same claim", async () => {
    const { prisma } = await import("../prisma.js");
    const { enqueueTopicDelivery, processTopicDeliveries } = await import("./topic-delivery.js");
    const source = await post();
    await enqueueTopicDelivery({ scope: "nasral:channel", destination: { chatId: "-100300", messageThreadId: 0 }, assetId: source.assetId!, chatPostId: source.id });
    await prisma.chatPost.update({ where: { id: source.id }, data: { authorName: "ReYohoho" } });
    await processTopicDeliveries();
    expect(requests).toHaveLength(0);
    const permitted = await post({ assetId: source.assetId! });
    await enqueueTopicDelivery({ scope: "nasral:channel", destination: { chatId: "-100300", messageThreadId: 0 }, assetId: source.assetId!, chatPostId: permitted.id });
    await processTopicDeliveries();
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toHaveProperty("message_thread_id");
  });

  it("routes every public reference joining a private source's single download, stored URL and hash reuse", async () => {
    await event();
    const { prisma } = await import("../prisma.js");
    for (const options of [{ login: "nctay", externalId: "999" }, {}, { platform: "wtv" as const, externalId: "wtv:789", login: "bob" }]) {
      const seed = await post(options);
      await prisma.streamSession.update({ where: { id: seed.streamSessionId }, data: { status: "live", endedAt: null } });
      await prisma.chatPost.delete({ where: { id: seed.id } });
    }
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQAAAAA3bvkkAAAACklEQVQI12NoAAAAggCB3UNq9AAAAABJRU5ErkJggg==", "base64");
    vi.stubGlobal("fetch", async () => new Response(png, { headers: { "content-type": "image/png" } }));
    const { ingestChatMessage } = await import("./twitch.js");
    const ingest = (login: string, platform: "twitch" | "wtv", id: string, url: string) => ingestChatMessage({ platform,
      streamerLogin: login, twitchMessageId: id, authorName: id, messageText: `${url} ${id}`, postedAt: new Date("2026-11-30T12:30:00Z") });
    const url = "https://media.example/shared.png";
    await ingest("nctay", "twitch", "private", url);
    onUpload = async () => {
      await ingest("alice", "twitch", "alice-viewer", url);
      await ingest("bob", "wtv", "bob-viewer", url);
    };
    const { processDownloadQueue, waitForDownloadQueue } = await import("./downloader.js");
    processDownloadQueue(); await waitForDownloadQueue();
    const { processEventRouting } = await import("./event-routing.js");
    await processEventRouting(); await deliver();
    expect(uploads).toBe(1);
    expect(requests.map(request => request.message_thread_id)).toEqual([11, 22]);
    expect(requests.map(request => request.caption)).toEqual([
      expect.stringContaining("#user_alice_viewer: alice-viewer"), expect.stringContaining("#user_bob_viewer: bob-viewer"),
    ]);
    await ingest("alice", "twitch", "already-stored", url);
    await ingest("bob", "wtv", "hash-alias", "https://media.example/alias.png");
    processDownloadQueue(); await waitForDownloadQueue();
    await processEventRouting(); await deliver();
    expect(uploads).toBe(1);
    expect(requests).toHaveLength(2);
    const accepted = await prisma.chatPost.findMany({ where: { normalizedUrl: { in: [url, "https://media.example/alias.png"] } } });
    expect(new Set(accepted.map(item => item.assetId)).size).toBe(1);
    expect(accepted.every(item => item.status === "stored")).toBe(true);
  }, 15_000);

  it("uses original postedAt with inclusive start, exclusive stop and drains a late completion after stop", async () => {
    await event();
    const before = await post({ at: new Date(+startsAt - 1) });
    const included = await post({ at: startsAt });
    const last = await post({ at: new Date(+endsAt - 1), pending: true });
    const after = await post({ at: endsAt });
    await post({ platform: "twitch", login: "impostor", externalId: "321" });
    const { processEventRouting } = await import("./event-routing.js");
    await processEventRouting(); await deliver();
    expect(requests).toHaveLength(1);
    const { prisma } = await import("../prisma.js");
    await prisma.chatPost.update({ where: { id: last.id }, data: { status: "stored" } });
    await processEventRouting(); await deliver();
    expect(requests).toHaveLength(2);
    expect((await prisma.topicDelivery.findMany()).map(item => item.chatPostId).sort()).toEqual([included.id, last.id].sort());
    expect([before.assetId, after.assetId]).not.toContain((await prisma.topicDelivery.findFirst())!.assetId);
  });

  it("filters private and opted-out references before choosing a caption and reassigns only a never-sent cancellation", async () => {
    await event({ roster: [{ id: "alice", name: "Alice", messageThreadId: 11, accounts: [
      { platform: "twitch", externalId: "123", login: "alice" }, { platform: "kick", externalId: "kick:456", login: "alice" },
      { platform: "twitch", externalId: "999", login: "nctay" }, { platform: "twitch", externalId: "998", login: "private_custom" },
    ] }] });
    const original = await post({ skip: true, at: startsAt });
    await post({ login: "nctay", externalId: "999", assetId: original.assetId!, at: startsAt });
    await post({ login: "private_custom", externalId: "998", assetId: original.assetId!, at: startsAt });
    const allowed = await post({ platform: "kick", externalId: "kick:456", assetId: original.assetId! });
    const { processEventRouting } = await import("./event-routing.js");
    const { processTopicDeliveries } = await import("./topic-delivery.js");
    const { prisma } = await import("../prisma.js");
    await processEventRouting();
    await prisma.chatPost.update({ where: { id: allowed.id }, data: { skipTelegramPublic: true } });
    await processTopicDeliveries();
    expect(requests).toHaveLength(0);
    const replacement = await post({ assetId: original.assetId! });
    await processEventRouting(); await deliver();
    expect(requests).toHaveLength(1);
    expect((await prisma.topicDelivery.findFirstOrThrow()).chatPostId).toBe(replacement.id);
  });

  it.each(["hidden", "deleted", "blocked-url", "blocked-hash"])("does not route %s media", async kind => {
    await event();
    const source = await post();
    const { prisma } = await import("../prisma.js");
    if (kind === "hidden") await prisma.asset.update({ where: { id: source.assetId! }, data: { visibility: "hidden" } });
    if (kind === "deleted") await prisma.asset.update({ where: { id: source.assetId! }, data: { deletedAt: new Date() } });
    if (kind === "blocked-url") await prisma.blockedMedia.create({ data: { normalizedUrl: source.normalizedUrl, reason: "operator" } });
    if (kind === "blocked-hash") {
      await prisma.asset.update({ where: { id: source.assetId! }, data: { sha256s: ["album-part"] } });
      await prisma.blockedMedia.create({ data: { sha256: "album-part", reason: "operator" } });
    }
    await (await import("./event-routing.js")).processEventRouting(); await deliver();
    expect(requests).toEqual([]);
  });

  it.each(["event-only", "baseline"])("drains accepted W.tv work after the %s source's session has ended", async collector => {
    await event();
    const source = await post({ platform: "wtv", externalId: "wtv:789", login: "bob" });
    const { prisma } = await import("../prisma.js");
    for (const [messageId, postedAt] of [["wtv:789:accepted", new Date("2026-11-30T12:30:00Z")],
      ["wtv:789:before", new Date(+startsAt - 1)], ["wtv:789:after", endsAt]] as const) {
      await prisma.wtvPendingMessage.create({ data: { sessionId: source.streamSessionId, messageId,
        sourceUrls: [source.normalizedUrl], authorName: "pending-viewer", messageText: `${source.normalizedUrl} accepted`, postedAt } });
      await prisma.wtvRedirect.create({ data: { sessionId: source.streamSessionId, messageId, sourceUrl: "https://bit.ly/accepted", targetUrl: source.normalizedUrl } });
    }
    await prisma.chatPost.delete({ where: { id: source.id } });
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/profiles/by-nickname/bob")) return Response.json({ profile: { userId: "789", nickname: "bob" } });
      if (url.includes("/channels/789")) return Response.json({ channel: { channelId: "789", name: "bob", live: false } });
      throw new Error(`Unexpected W.tv request: ${url}`);
    });
    const wtv = await import("./wtv.js");
    wtv.configureWtvSources({ twitch: ["baseline"], wtv: collector === "baseline" ? ["bob"] : [] }, [{ externalId: "wtv:789", startsAt, endsAt }]);
    await wtv.pollWtvStreams();
    expect(await prisma.wtvPendingMessage.count()).toBe(1);
    expect(await prisma.wtvRedirect.count()).toBe(1);
    await wtv.processRetiredWtvMessages();
    await (await import("./event-routing.js")).processEventRouting(); await deliver();
    expect(requests.map(request => request.message_thread_id)).toEqual([22]);
    expect(requests[0]!.caption).toMatch(/#user_pending_viewer: accepted$/);
    expect(await prisma.wtvPendingMessage.count()).toBe(0);
  });

  it("drains accepted w.tv media after an admin disables its source and the worker reloads", async () => {
    const source = await post({ platform: "wtv", externalId: "wtv:789", login: "bob" });
    const { prisma } = await import("../prisma.js");
    const account = await prisma.streamer.findFirstOrThrow({ where: { platform: "wtv", login: "bob" } });
    await prisma.streamSession.update({ where: { id: source.streamSessionId }, data: { status: "live", endedAt: null } });
    await prisma.wtvPendingMessage.create({ data: { sessionId: source.streamSessionId, messageId: "wtv:789:managed",
      sourceUrls: [source.normalizedUrl], authorName: "viewer", messageText: source.normalizedUrl, postedAt: source.postedAt } });
    await prisma.chatPost.delete({ where: { id: source.id } });
    const requestedAt = new Date();
    await prisma.platformCollectionSetting.create({ data: { streamerId: account.id, enabled: false, requestedAt } });
    const { platformCollectionPlan } = await import("./platform-collection.js");
    const plan = await platformCollectionPlan({ kick: [], wtv: ["bob"] }, []);
    expect(plan.sources.wtv).toEqual([]);
    expect(plan.disabled.wtv).toEqual(["wtv:789"]);
    await plan.markApplied({ kick: () => false, wtv: () => false });
    expect(await prisma.platformCollectionSetting.findUnique({ where: { streamerId: account.id } })).toMatchObject({ status: "applied" });
    expect(await prisma.streamSession.findUnique({ where: { id: source.streamSessionId } })).toMatchObject({ status: "ended" });

    const restored = await platformCollectionPlan({ kick: [], wtv: ["bob"] }, []);
    const wtv = await import("./wtv.js");
    wtv.configureWtvSources({ twitch: [], wtv: restored.sources.wtv });
    await wtv.pollWtvStreams();
    expect(await prisma.wtvPendingMessage.count()).toBe(1);
    await wtv.processRetiredWtvMessages();
    expect(await prisma.chatPost.count({ where: { streamSessionId: source.streamSessionId, rawTwitchMessageId: "wtv:789:managed" } })).toBe(1);
    expect(await prisma.wtvPendingMessage.count()).toBe(0);
  });

  it("stages history before newer personal deliveries and safely pauses and resumes", async () => {
    const { prisma } = await import("../prisma.js");
    const { processArchiveBackfills, processArchiveChannelRouting } = await import("./event-routing.js");
    const { processTopicDeliveries } = await import("./topic-delivery.js");
    const older = await post({ login: "melharucos", externalId: "26819117", at: new Date(+startsAt - 1000) });
    const recent = await post({ login: "melharucos", externalId: "26819117" });
    const account = await prisma.streamer.findFirstOrThrow({ where: { login: "melharucos" } });
    const chatId = "-100701";
    const channel = await prisma.archiveChannel.create({ data: {
      chatId, title: "Personal", legacy: "personal", legacyActive: true, legacyEventId: "melharucos-channel", status: "active",
      sources: { create: { streamerId: account.id, startsAt } },
    } });
    await prisma.archiveEvent.create({ data: { id: channel.legacyEventId!, name: "old route", chatId, startsAt, roster: [
      { id: "melharucos", name: "melharucos", messageThreadId: 0, personalChannel: true,
        accounts: [{ platform: "twitch", externalId: "26819117", login: "melharucos" }] },
    ] } });
    await processArchiveChannelRouting();
    const job = await prisma.archiveBackfill.create({ data: { chatId, streamerIds: [account.id],
      startsAt: new Date(+startsAt - 5000), endsAt: startsAt, planned: 1, items: { create: { assetId: older.assetId! } } } });

    vi.useFakeTimers({ toFake: ["Date"] });
    await processTopicDeliveries();
    expect(requests).toHaveLength(0);
    await processArchiveBackfills();
    await prisma.archiveBackfill.update({ where: { id: job.id }, data: { status: "paused" } });
    vi.setSystemTime(Date.now() + 10_000);
    await processTopicDeliveries();
    expect(requests).toHaveLength(0);
    await prisma.archiveBackfill.update({ where: { id: job.id }, data: { status: "active" } });
    await processArchiveBackfills(); await deliver(); await processArchiveBackfills();
    const delivered = await prisma.topicDelivery.findMany({ where: { chatId }, orderBy: { updatedAt: "asc" } });
    expect(delivered.map(row => row.chatPostId)).toEqual([older.id, recent.id]);
    expect(delivered.map(row => row.status)).toEqual(["delivered", "delivered"]);
    expect(requests.every(row => !String(row.caption).includes("melharucos_stream"))).toBe(true);
    expect(await prisma.archiveBackfill.findUnique({ where: { id: job.id } })).toMatchObject({ status: "completed" });
    await processArchiveBackfills(); await processArchiveChannelRouting(); await deliver();
    expect(requests).toHaveLength(2);
  });

  it("migrates the two legacy destinations idempotently and restores their routing on rollback", async () => {
    vi.stubEnv("TELEGRAM_PUBLIC_CHANNEL_ID", "-100901");
    vi.resetModules();
    const { prisma } = await import("../prisma.js");
    const original = await post({ platform: "twitch", login: "baseline", externalId: "893" });
    await post({ platform: "wtv", login: "baseline", externalId: "wtv:894" });
    await post({ platform: "kick", login: "baseline", externalId: "kick:895" });
    const personal = await post({ login: "melharucos", externalId: "26819117" });
    const personalChat = "-100902";
    const scope = "melharucos-channel:channel";
    await prisma.archiveEvent.create({ data: { id: "melharucos-channel", name: "existing", chatId: personalChat, startsAt, roster: [
      { id: "melharucos", name: "melharucos", messageThreadId: 0, personalChannel: true,
        accounts: [{ platform: "twitch", externalId: "26819117", login: "melharucos" }] },
    ] } });
    const { enqueueTopicDelivery } = await import("./topic-delivery.js");
    const queued = await enqueueTopicDelivery({ scope, destination: { chatId: personalChat, messageThreadId: 0 }, chatPostId: personal.id, assetId: personal.assetId! });
    const { migratePublication } = await import("./archive-publication-migration.js");
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (input.endsWith("/getMe")) return Response.json({ ok: true, result: { id: 1 } });
      if (input.endsWith("/getChatMember")) return Response.json({ ok: true, result: { status: "administrator", can_post_messages: true } });
      if (input.endsWith("/getChat")) {
        const { chat_id } = JSON.parse(String(init?.body)) as { chat_id: string };
        return Response.json({ ok: true, result: { id: +chat_id, type: "channel", title: chat_id } });
      }
      throw new Error("Unexpected verification call");
    });
    const plan = await migratePublication();
    expect(plan).toMatchObject({ counts: { original: 3, personal: 1 } });
    if (!("fingerprint" in plan)) throw new Error("Missing migration fingerprint");
    await expect(migratePublication("apply", "wrong")).rejects.toThrow("checked fingerprint");
    expect(await prisma.archiveChannel.count()).toBe(0);
    expect(await migratePublication("apply", plan.fingerprint)).toMatchObject({ result: ["activated", "activated"] });
    expect(await migratePublication("apply", plan.fingerprint)).toMatchObject({ result: ["already_active", "already_active"] });
    vi.unstubAllGlobals();

    const { processArchiveChannelRouting, processEventRouting } = await import("./event-routing.js");
    await processEventRouting(); await processArchiveChannelRouting(); await deliver();
    expect(await prisma.topicDelivery.findMany({ select: { id: true, status: true } })).toEqual([{ id: queued?.id, status: "delivered" }]);
    expect(requests).toHaveLength(1);
    const { mayPublishOriginal } = await import("./public-source.js");
    const metadata = { streamerLogin: "baseline", postedAt: original.postedAt };
    expect(await mayPublishOriginal(metadata)).toBe(true);
    await prisma.archiveChannelSource.updateMany({ where: { chatId: "-100901" }, data: { endsAt: startsAt } });
    expect(await mayPublishOriginal(metadata)).toBe(false);
    expect(await migratePublication("rollback")).toEqual({ rollback: 2 });
    expect(await mayPublishOriginal(metadata)).toBe(true);
    await processEventRouting(); await processArchiveChannelRouting(); await deliver();
    expect(requests).toHaveLength(1);
  });

});
