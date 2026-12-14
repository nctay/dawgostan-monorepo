import { execFile } from "node:child_process";
import { createServer, type RequestListener } from "node:http";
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

const databaseUrl = process.env.TOPIC_DELIVERY_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)("explicit topic delivery on PostgreSQL", () => {
  const serve = vi.fn<RequestListener>();
  const server = createServer(serve);
  const schema = `topic_delivery_${randomUUID().replaceAll("-", "")}`;
  const fixture = new URL(databaseUrl ?? "postgresql://localhost/test");
  fixture.searchParams.set("schema", schema);
  const requests: Array<{ method: string; body: Record<string, unknown> }> = [];
  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a local TCP port");
    transport.apiRoot = `http://127.0.0.1:${address.port}`;
    vi.stubEnv("DATABASE_URL", fixture.href);
    vi.stubEnv("TWITCH_CHANNELS", "original");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "1:fixture");
    vi.stubEnv("TELEGRAM_PUBLIC_CHANNEL_ID", "-200");
    vi.stubEnv("TELEGRAM_PRIVATE_STREAMER_LOGINS", "nctay");
    await promisify(execFile)("pnpm", ["-w", "db:migrate"]);
  }, 30_000);
  afterEach(async () => {
    vi.useRealTimers();
    const { prisma } = await import("../prisma.js");
    await prisma.topicDelivery.deleteMany();
    await prisma.topicDeliveryGroup.deleteMany();
    await prisma.archiveEvent.deleteMany();
    await prisma.archiveChannel.deleteMany();
    await prisma.blockedMedia.deleteMany();
    await prisma.streamer.deleteMany();
    await prisma.asset.deleteMany();
    requests.length = 0;
    serve.mockReset();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    const { prisma } = await import("../prisma.js");
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await prisma.$disconnect();
    server.closeAllConnections();
    server.close();
    vi.unstubAllEnvs();
  });

  function accept() {
    serve.mockImplementation(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const method = req.url!.split("/").pop()!;
      requests.push({ method, body: parsed });
      const count = Array.isArray(parsed.media) ? parsed.media.length : 1;
      const messages = Array.from({ length: count }, (_, i) => ({ message_id: requests.length * 100 + i,
        chat: { id: Number(parsed.chat_id), type: "supergroup" }, date: 0 }));
      res.end(JSON.stringify({ ok: true, result: method === "sendMediaGroup" ? messages : messages[0] }));
    });
  }
  async function storedPost(options: { login?: string; skip?: boolean; parts?: number; text?: string } = {}) {
    const { prisma } = await import("../prisma.js");
    const id = randomUUID();
    const url = `https://media.example/${id}.jpg`;
    return prisma.chatPost.create({ data: {
      streamSession: { create: { startedAt: new Date("2026-11-30T00:00:00Z"), streamer: { create: {
        login: options.login ?? `streamer_${id.replaceAll("-", "")}`, displayName: "streamer", twitchUserId: id,
      } } } },
      authorName: "viewer", messageText: options.text ?? url, originalUrl: url, normalizedUrl: url,
      postedAt: new Date(), status: "stored", skipTelegramPublic: options.skip ?? false,
      asset: { create: { originalUrl: url, normalizedUrl: url, status: "stored", mediaType: "image",
        telegramChatId: "-100", telegramMessageId: 42, telegramFileId: "stored-photo",
        telegramFileIds: Array.from({ length: options.parts ?? 0 }, (_, i) => `stored-${i}`),
        telegramMediaTypes: Array.from({ length: options.parts ?? 0 }, () => "image"),
      } },
    }, include: { asset: true, streamSession: { include: { streamer: true } } } });
  }
  function advance(ms = 1101) { vi.setSystemTime(Date.now() + ms); }

  it("records an in-flight batch but does not send the rest of its album after a managed channel stops", async () => {
    const { prisma } = await import("../prisma.js");
    const post = await storedPost({ parts: 12 });
    const chatId = "-100701";
    await prisma.archiveChannel.create({ data: { chatId, title: "Test channel", status: "active",
      sources: { create: { streamerId: post.streamSession.streamerId, startsAt: post.postedAt } } } });
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery } = await import("./topic-delivery.js");
    const delivery = await enqueueTopicDelivery({ scope: "archive-channel", destination: { chatId, messageThreadId: 0 },
      chatPostId: post.id, assetId: post.assetId! });
    accept();
    const accepted = serve.getMockImplementation()!;
    let startResponse!: () => void, releaseResponse!: () => void;
    const started = new Promise<void>(resolve => { startResponse = resolve; });
    const release = new Promise<void>(resolve => { releaseResponse = resolve; });
    serve.mockImplementationOnce(async (req, res) => {
      startResponse();
      await release;
      await accepted(req, res);
    });
    const worker = processTopicDeliveries();
    try {
      await started;
      await prisma.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${chatId}))`;
        await tx.topicDelivery.update({ where: { id: delivery!.id }, data: { destinationRetired: true } });
      });
    } finally { releaseResponse(); await worker; }
    expect(await getTopicDelivery(delivery!.id)).toMatchObject({
      status: "skipped", nextFileOffset: 10, messageIds: Array.from({ length: 10 }, (_, i) => 100 + i),
      attempts: [{ status: "delivered" }],
    });
    await processTopicDeliveries();
    expect(requests.map(request => request.method)).toEqual(["sendMediaGroup"]);
  });

  it("reuses one stored asset in the old channel and two topics, once per scope and destination", async () => {
    accept();
    const post = await storedPost();
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");
    await publishStoredTelegramMedia(post.asset!, { ...post, streamerLogin: "original", streamStartedAt: post.streamSession.startedAt });
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery } = await import("./topic-delivery.js");
    const first = await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    const second = await enqueueTopicDelivery({ scope: "event:bob", destination: { chatId: "-100300", messageThreadId: 22 }, chatPostId: post.id, assetId: post.assetId! });
    const duplicate = await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    expect(duplicate?.id).toBe(first?.id);
    vi.useFakeTimers({ toFake: ["Date"] });
    await processTopicDeliveries();
    advance();
    await processTopicDeliveries();
    await processTopicDeliveries();
    expect(requests.map(({ body }) => [body.chat_id, body.message_thread_id])).toEqual([["-200", undefined], ["-100300", 11], ["-100300", 22]]);
    expect(requests.every(({ method }) => method === "copyMessage")).toBe(true);
    expect(requests[1]!.body.caption).toBe(`#${post.streamSession.streamer.login}_stream #date_2026_11_30 #user_viewer`);
    expect(await getTopicDelivery(first!.id)).toMatchObject({ status: "delivered", messageIds: [200] });
    expect(await getTopicDelivery(second!.id)).toMatchObject({ status: "delivered", messageIds: [300] });
  });

  it("drains a personal channel chronologically before live posts, including complete albums across restart", async () => {
    accept();
    const { prisma } = await import("../prisma.js");
    const old = await storedPost({ parts: 12, text: "https://media.example/old old" });
    const live = await storedPost({ text: "https://media.example/live live" });
    await prisma.chatPost.update({ where: { id: old.id }, data: { postedAt: new Date("2026-11-30T00:00:00Z") } });
    await prisma.archiveEvent.create({ data: { id: "personal", name: "Personal", chatId: "-100300", startsAt: new Date(), roster: [
      { id: "viewer", name: "Viewer", messageThreadId: 0, personalChannel: true, accounts: [{ platform: "twitch", externalId: "1", login: "viewer" }] },
    ] } });
    const { enqueueTopicDelivery, processTopicDeliveries } = await import("./topic-delivery.js");
    const input = { scope: "personal:channel", destination: { chatId: "-100300", messageThreadId: 0 } };
    await enqueueTopicDelivery({ ...input, chatPostId: live.id, assetId: live.assetId! });
    const history = await enqueueTopicDelivery({ ...input, chatPostId: old.id, assetId: old.assetId! });
    vi.useFakeTimers({ toFake: ["Date"] });
    await prisma.topicDelivery.update({ where: { id: history!.id }, data: { nextAttemptAt: new Date(Date.now() + 5000) } });
    await processTopicDeliveries();
    expect(requests).toEqual([]);
    advance(5001);
    await processTopicDeliveries();
    await prisma.$disconnect();
    vi.resetModules();
    const restarted = await import("./topic-delivery.js");
    advance();
    await restarted.processTopicDeliveries();
    advance();
    await restarted.processTopicDeliveries();
    expect(requests.map(({ method }) => method)).toEqual(["sendMediaGroup", "sendMediaGroup", "copyMessage"]);
    expect((requests[0]!.body.media as Array<{ caption: string }>)[0]!.caption).toBe("#date_2026_11_30 #user_viewer: old");
    expect(requests[2]!.body.caption).toBe("#date_2026_11_30 #user_viewer: live");
  });

  it.each(["failed", "unknown"] as const)("holds later personal posts behind a %s head without holding another channel", async status => {
    accept();
    const { prisma } = await import("../prisma.js");
    const old = await storedPost();
    const live = await storedPost();
    await prisma.chatPost.update({ where: { id: old.id }, data: { postedAt: new Date("2026-11-30T00:00:00Z") } });
    await prisma.archiveEvent.create({ data: { id: "personal", name: "Personal", chatId: "-100300", startsAt: new Date(), roster: [
      { id: "viewer", name: "Viewer", messageThreadId: 0, personalChannel: true, accounts: [{ platform: "twitch", externalId: "1", login: "viewer" }] },
    ] } });
    const { enqueueTopicDelivery, processTopicDeliveries } = await import("./topic-delivery.js");
    const input = { scope: "personal:channel", destination: { chatId: "-100300", messageThreadId: 0 } };
    const head = await enqueueTopicDelivery({ ...input, chatPostId: old.id, assetId: old.assetId! });
    await prisma.topicDelivery.update({ where: { id: head!.id }, data: { status, nextAttemptAt: null } });
    await enqueueTopicDelivery({ ...input, chatPostId: live.id, assetId: live.assetId! });
    await enqueueTopicDelivery({ scope: "other:channel", destination: { chatId: "-100400", messageThreadId: 0 }, chatPostId: live.id, assetId: live.assetId! });
    await processTopicDeliveries();
    expect(requests.map(({ body }) => body.chat_id)).toEqual(["-100400"]);
    expect(requests[0]!.body.caption).toContain("_stream #date_");
  });

  it("finishes a started personal album before a newly queued older post", async () => {
    accept();
    const { prisma } = await import("../prisma.js");
    const album = await storedPost({ parts: 12, text: "https://media.example/album album" });
    const older = await storedPost({ text: "https://media.example/older older" });
    await prisma.chatPost.update({ where: { id: older.id }, data: { postedAt: new Date("2026-11-29T00:00:00Z") } });
    await prisma.archiveEvent.create({ data: { id: "personal", name: "Personal", chatId: "-100300", startsAt: new Date(), roster: [
      { id: "viewer", name: "Viewer", messageThreadId: 0, personalChannel: true, accounts: [{ platform: "twitch", externalId: "1", login: "viewer" }] },
    ] } });
    const { enqueueTopicDelivery, processTopicDeliveries } = await import("./topic-delivery.js");
    const input = { scope: "personal:channel", destination: { chatId: "-100300", messageThreadId: 0 } };
    await enqueueTopicDelivery({ ...input, chatPostId: album.id, assetId: album.assetId! });
    vi.useFakeTimers({ toFake: ["Date"] });
    await processTopicDeliveries();
    await enqueueTopicDelivery({ ...input, chatPostId: older.id, assetId: older.assetId! });
    advance(); await processTopicDeliveries();
    advance(); await processTopicDeliveries();
    expect(requests.map(({ method }) => method)).toEqual(["sendMediaGroup", "sendMediaGroup", "copyMessage"]);
  });

  it("holds a concurrent personal processor while the first album request is in flight", async () => {
    accept();
    const { prisma } = await import("../prisma.js");
    const album = await storedPost({ parts: 12 });
    const older = await storedPost();
    await prisma.chatPost.update({ where: { id: older.id }, data: { postedAt: new Date("2026-11-29T00:00:00Z") } });
    await prisma.archiveEvent.create({ data: { id: "personal", name: "Personal", chatId: "-100300", startsAt: new Date(), roster: [
      { id: "viewer", name: "Viewer", messageThreadId: 0, personalChannel: true, accounts: [{ platform: "twitch", externalId: "1", login: "viewer" }] },
    ] } });
    let startResponse!: () => void, releaseResponse!: () => void;
    const started = new Promise<void>(resolve => { startResponse = resolve; });
    const release = new Promise<void>(resolve => { releaseResponse = resolve; });
    serve.mockImplementationOnce(async (req, res) => {
      let body = ""; for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body) as Record<string, unknown>;
      requests.push({ method: req.url!.split("/").pop()!, body: parsed });
      startResponse(); await release;
      res.end(JSON.stringify({ ok: true, result: Array.from({ length: 10 }, (_, i) => ({ message_id: 100 + i })) }));
    });
    const { enqueueTopicDelivery, processTopicDeliveries } = await import("./topic-delivery.js");
    const input = { scope: "personal:channel", destination: { chatId: "-100300", messageThreadId: 0 } };
    await enqueueTopicDelivery({ ...input, chatPostId: album.id, assetId: album.assetId! });
    vi.useFakeTimers({ toFake: ["Date"] });
    const first = processTopicDeliveries();
    try {
      await started;
      await enqueueTopicDelivery({ ...input, chatPostId: older.id, assetId: older.assetId! });
      advance(); await processTopicDeliveries();
      expect(requests.map(({ method }) => method)).toEqual(["sendMediaGroup"]);
    } finally { releaseResponse(); await first; }
    advance(30_001); await processTopicDeliveries();
    advance(); await processTopicDeliveries();
    expect(requests.map(({ method }) => method)).toEqual(["sendMediaGroup", "sendMediaGroup", "copyMessage"]);
  });

  it.each(["private", "skip", "hidden", "blocked", "wrong_asset"])("does not authorize an asset from a %s source", async kind => {
    accept();
    const { prisma } = await import("../prisma.js");
    const post = await storedPost({ login: kind === "private" ? "nctay" : undefined, skip: kind === "skip" });
    if (kind === "hidden") await prisma.asset.update({ where: { id: post.assetId! }, data: { visibility: "hidden" } });
    if (kind === "blocked") await prisma.blockedMedia.create({ data: { sha256: "blocked-hash", normalizedUrl: post.normalizedUrl, reason: "operator" } });
    const assetId = kind === "wrong_asset" ? (await storedPost()).assetId! : post.assetId!;
    const { enqueueTopicDelivery, processTopicDeliveries } = await import("./topic-delivery.js");
    expect(await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId })).toBeNull();
    await processTopicDeliveries();
    expect(requests).toEqual([]);
    await prisma.blockedMedia.deleteMany();
  });


  it("resumes a mixed spoiled album after restart and records every confirmed message", async () => {
    accept();
    const { prisma } = await import("../prisma.js");
    const post = await storedPost({ parts: 12, text: "https://media.example/album nice album" });
    await prisma.asset.update({ where: { id: post.assetId! }, data: { publicHasSpoiler: true,
      telegramMediaTypes: ["video", ...Array.from({ length: 10 }, () => "image"), "video"] } });
    const { enqueueTopicDelivery, processTopicDeliveries } = await import("./topic-delivery.js");
    const delivery = await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    vi.useFakeTimers({ toFake: ["Date"] });
    await processTopicDeliveries();
    await prisma.$disconnect();
    vi.resetModules();
    advance();
    const restarted = await import("./topic-delivery.js");
    await restarted.processTopicDeliveries();
    expect(requests.map(({ method, body }) => [method, body.message_thread_id, (body.media as unknown[]).length])).toEqual([["sendMediaGroup", 11, 10], ["sendMediaGroup", 11, 2]]);
    expect(requests.flatMap(({ body }) => body.media as Array<{ has_spoiler: boolean }>).every(item => item.has_spoiler)).toBe(true);
    expect((requests[0]!.body.media as Array<{ type: string }>)[0]!.type).toBe("video");
    expect((requests[1]!.body.media as Array<{ type: string }>)[1]!.type).toBe("video");
    expect((requests[0]!.body.media as Array<{ caption: string }>)[0]!.caption).toMatch(/#user_viewer: nice album$/);
    expect(await restarted.getTopicDelivery(delivery!.id)).toMatchObject({ status: "delivered", nextFileOffset: 12,
      messageIds: [100,101,102,103,104,105,106,107,108,109,200,201],
      attempts: [{ status: "delivered", messageIds: [100,101,102,103,104,105,106,107,108,109] }, { status: "delivered", messageIds: [200,201] }],
    });
  });


  it("shares a durable 20-message rolling budget across all topics and does not hold another group", async () => {
    accept();
    const post = await storedPost({ parts: 10 });
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery } = await import("./topic-delivery.js");
    const queued = [];
    for (const messageThreadId of [11, 22, 33]) queued.push(await enqueueTopicDelivery({ scope: `event:${messageThreadId}`,
      destination: { chatId: "-100300", messageThreadId }, chatPostId: post.id, assetId: post.assetId! }));
    await enqueueTopicDelivery({ scope: "other:alice", destination: { chatId: "-100400", messageThreadId: 44 }, chatPostId: post.id, assetId: post.assetId! });
    vi.useFakeTimers({ toFake: ["Date"] });
    await processTopicDeliveries();
    advance();
    await processTopicDeliveries();
    advance();
    await processTopicDeliveries();
    expect(requests.map(({ body }) => [body.chat_id, body.message_thread_id])).toEqual([["-100300", 11], ["-100400", 44], ["-100300", 22]]);
    expect(await getTopicDelivery(queued[2]!.id)).toMatchObject({ status: "pending", nextFileOffset: 0 });
    vi.resetModules();
    advance(60_001);
    const restarted = await import("./topic-delivery.js");
    await restarted.processTopicDeliveries();
    expect(await restarted.getTopicDelivery(queued[2]!.id)).toMatchObject({ status: "delivered" });
    expect(requests.at(-1)!.body.message_thread_id).toBe(33);
  });


  it("quarantines an unacknowledged album batch across restart without replaying confirmed parts", async () => {
    accept();
    const post = await storedPost({ parts: 25 });
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery } = await import("./topic-delivery.js");
    const delivery = await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    vi.useFakeTimers({ toFake: ["Date"] });
    await processTopicDeliveries();
    serve.mockImplementationOnce(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ method: req.url!.split("/").pop()!, body: JSON.parse(body) });
      res.destroy();
    });
    advance();
    await expect(processTopicDeliveries()).resolves.toBeUndefined();
    expect(await getTopicDelivery(delivery!.id)).toMatchObject({ status: "unknown", nextFileOffset: 10,
      messageIds: [100,101,102,103,104,105,106,107,108,109],
      attempts: [{ status: "delivered" }, { status: "unknown", fileOffset: 10, itemCount: 10, messageIds: [] }],
    });
    vi.resetModules();
    advance(180_001);
    const restarted = await import("./topic-delivery.js");
    await restarted.processTopicDeliveries();
    expect(requests).toHaveLength(2);
    expect(await restarted.getTopicDelivery(delivery!.id)).toMatchObject({ status: "unknown", nextFileOffset: 10 });
    expect(await restarted.retryTopicDelivery(delivery!.id)).toBe(false);
    expect(await restarted.resolveUnknownTopicDelivery(delivery!.id, { outcome: "sent", messageIds: [200,201,202,203,204,205,206,207,208,209] })).toBe(true);
    advance(60_001);
    await restarted.processTopicDeliveries();
    expect(requests).toHaveLength(3);
    expect((requests[2]!.body.media as Array<{ media: string }>)[0]!.media).toBe("stored-20");
    expect(await restarted.getTopicDelivery(delivery!.id)).toMatchObject({ status: "delivered", nextFileOffset: 25 });
  });


  it("persists retry_after for the whole group across restart and retries only the refused batch", async () => {
    accept();
    const post = await storedPost();
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery } = await import("./topic-delivery.js");
    const first = await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    await enqueueTopicDelivery({ scope: "event:bob", destination: { chatId: "-100300", messageThreadId: 22 }, chatPostId: post.id, assetId: post.assetId! });
    serve.mockImplementationOnce(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ method: req.url!.split("/").pop()!, body: JSON.parse(body) });
      res.writeHead(429, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: false, error_code: 429, description: "slow down", parameters: { retry_after: 7 } }));
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    await processTopicDeliveries();
    expect(await getTopicDelivery(first!.id)).toMatchObject({ status: "pending", nextFileOffset: 0, attempts: [{ status: "failed" }] });
    vi.resetModules();
    advance(6000);
    const restarted = await import("./topic-delivery.js");
    await restarted.processTopicDeliveries();
    expect(requests).toHaveLength(1);
    advance();
    await restarted.processTopicDeliveries();
    advance();
    await restarted.processTopicDeliveries();
    expect(requests.map(({ body }) => body.message_thread_id)).toEqual([11, 11, 22]);
    expect(await restarted.getTopicDelivery(first!.id)).toMatchObject({ status: "delivered", messageIds: [200] });
  });


  it("keeps a closed-topic refusal in that topic and permits an explicit retry", async () => {
    accept();
    const post = await storedPost();
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery, retryTopicDelivery } = await import("./topic-delivery.js");
    const delivery = await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    serve.mockImplementationOnce(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ method: req.url!.split("/").pop()!, body: JSON.parse(body) });
      res.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: TOPIC_CLOSED" }));
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    await processTopicDeliveries();
    await processTopicDeliveries();
    expect(await getTopicDelivery(delivery!.id)).toMatchObject({ status: "failed", nextFileOffset: 0 });
    expect(await retryTopicDelivery(delivery!.id)).toBe(true);
    advance();
    await processTopicDeliveries();
    expect(requests.map(({ body }) => body.message_thread_id)).toEqual([11, 11]);
    expect(await getTopicDelivery(delivery!.id)).toMatchObject({ status: "delivered", messageIds: [200] });
  });


  it("recovers an abandoned sending lease as unknown and aborts the live HTTP request on shutdown", async () => {
    const post = await storedPost({ parts: 2 });
    const { enqueueTopicDelivery, processTopicDeliveries } = await import("./topic-delivery.js");
    const delivery = await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    let entered!: () => void;
    const received = new Promise<void>(resolve => { entered = resolve; });
    let disconnected!: () => void;
    const closed = new Promise<void>(resolve => { disconnected = resolve; });
    serve.mockImplementation(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ method: req.url!.split("/").pop()!, body: JSON.parse(body) });
      res.once("close", disconnected);
      entered();
    });
    const controller = new AbortController();
    vi.useFakeTimers({ toFake: ["Date"] });
    const inFlight = processTopicDeliveries(controller.signal);
    try {
      await received;
      vi.resetModules();
      advance(120_001);
      const restarted = await import("./topic-delivery.js");
      await restarted.processTopicDeliveries();
      expect(await restarted.getTopicDelivery(delivery!.id)).toMatchObject({ status: "unknown", nextFileOffset: 0,
        attempts: [{ status: "unknown", itemCount: 2 }] });
      expect(requests).toHaveLength(1);
    } finally {
      controller.abort();
      await inFlight;
      await closed;
    }
  });


  it("aborts a stalled Telegram HTTP response at the request deadline and quarantines it", async () => {
    const post = await storedPost();
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery } = await import("./topic-delivery.js");
    const delivery = await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    let disconnected!: () => void;
    const closed = new Promise<void>(resolve => { disconnected = resolve; });
    serve.mockImplementation(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ method: req.url!.split("/").pop()!, body: JSON.parse(body) });
      res.once("close", disconnected);
    });
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(100));
    await processTopicDeliveries();
    await closed;
    expect(deadline).toHaveBeenCalledWith(30_000);
    expect(await getTopicDelivery(delivery!.id)).toMatchObject({ status: "unknown", nextFileOffset: 0 });
    expect(requests).toHaveLength(1);
  });

  it.each(["photo", "video", "animation"])("keeps a spoiled %s in the explicit topic using canonical stored media", async kind => {
    accept();
    const post = await storedPost();
    const { prisma } = await import("../prisma.js");
    await prisma.asset.update({ where: { id: post.assetId! }, data: { publicHasSpoiler: true,
      mediaType: kind === "photo" ? "image" : "video", telegramIsAnimation: kind === "animation", mimeType: kind === "animation" ? "image/gif" : null } });
    const { enqueueTopicDelivery, processTopicDeliveries } = await import("./topic-delivery.js");
    await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    await processTopicDeliveries();
    expect(requests).toEqual([{ method: kind === "photo" ? "sendPhoto" : kind === "video" ? "sendVideo" : "sendAnimation", body: expect.objectContaining({
      chat_id: "-100300", message_thread_id: 11, has_spoiler: true, [kind]: "stored-photo",
    }) }]);
  });

  it.each(["skip", "hidden", "blocked"])("rechecks %s authorization before sending the rest of an album", async kind => {
    accept();
    const post = await storedPost({ parts: 12 });
    const { prisma } = await import("../prisma.js");
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery } = await import("./topic-delivery.js");
    const delivery = await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    vi.useFakeTimers({ toFake: ["Date"] });
    await processTopicDeliveries();
    if (kind === "skip") await prisma.chatPost.update({ where: { id: post.id }, data: { skipTelegramPublic: true } });
    if (kind === "hidden") await prisma.asset.update({ where: { id: post.assetId! }, data: { visibility: "hidden" } });
    if (kind === "blocked") {
      await prisma.asset.update({ where: { id: post.assetId! }, data: { sha256s: ["first", "last"] } });
      await prisma.blockedMedia.create({ data: { sha256: "last", reason: "operator" } });
    }
    advance();
    await processTopicDeliveries();
    expect(requests).toHaveLength(1);
    expect(await getTopicDelivery(delivery!.id)).toMatchObject({ status: "skipped", nextFileOffset: 10 });
  });

  it("keeps partial acknowledgements for reconciliation instead of assuming the missing album items were refused", async () => {
    accept();
    const post = await storedPost({ parts: 2 });
    serve.mockImplementationOnce(async (req, res) => {
      for await (const _chunk of req) { /* consume the request */ }
      res.end(JSON.stringify({ ok: true, result: [{ message_id: 81 }] }));
    });
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery, resolveUnknownTopicDelivery } = await import("./topic-delivery.js");
    const delivery = await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    await processTopicDeliveries();
    expect(await getTopicDelivery(delivery!.id)).toMatchObject({ status: "unknown", nextFileOffset: 0, attempts: [{ status: "unknown", messageIds: [81] }] });
    await expect(resolveUnknownTopicDelivery(delivery!.id, { outcome: "not_sent" })).rejects.toThrow("confirmed messages");
    await expect(resolveUnknownTopicDelivery(delivery!.id, { outcome: "sent", messageIds: [91,92] })).rejects.toThrow("previously confirmed");
    expect(await resolveUnknownTopicDelivery(delivery!.id, { outcome: "sent", messageIds: [81,82] })).toBe(true);
    expect(await getTopicDelivery(delivery!.id)).toMatchObject({ status: "delivered", messageIds: [81,82] });
  });


  it("retries an uncertain request only after the operator confirms it was not sent", async () => {
    accept();
    const post = await storedPost();
    serve.mockImplementationOnce(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ method: req.url!.split("/").pop()!, body: JSON.parse(body) });
      res.destroy();
    });
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery, resolveUnknownTopicDelivery } = await import("./topic-delivery.js");
    const delivery = await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    vi.useFakeTimers({ toFake: ["Date"] });
    await processTopicDeliveries();
    expect(await resolveUnknownTopicDelivery(delivery!.id, { outcome: "not_sent" })).toBe(true);
    advance();
    await processTopicDeliveries();
    expect(await getTopicDelivery(delivery!.id)).toMatchObject({ status: "delivered", messageIds: [200] });
    expect(requests.map(({ body }) => body.message_thread_id)).toEqual([11, 11]);
  });

  it.each(["not_sent", "sent"] as const)("keeps a retired destination closed after operator reconciliation: %s", async outcome => {
    const { prisma } = await import("../prisma.js");
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery, resolveUnknownTopicDelivery } = await import("./topic-delivery.js");
    const post = await storedPost({ parts: 12 });
    const delivery = await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    const now = new Date();
    await prisma.topicDelivery.update({ where: { id: delivery!.id }, data: { status: "unknown", hadUncertainOutcome: true, destinationRetired: true,
      attempts: { create: { fileOffset: 0, itemCount: 10, status: "unknown", startedAt: now, finishedAt: now } } } });
    await resolveUnknownTopicDelivery(delivery!.id, outcome === "sent" ? { outcome, messageIds: Array.from({ length: 10 }, (_, i) => 500 + i) } : { outcome });
    accept(); await processTopicDeliveries();
    await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    await processTopicDeliveries();
    expect(requests).toEqual([]);
    expect(await getTopicDelivery(delivery!.id)).toMatchObject({ destinationRetired: true, status: "skipped", messageIds: outcome === "sent" ? Array.from({ length: 10 }, (_, i) => 500 + i) : [] });
  });

  it("requires an explicit valid destination before issuing any Telegram request", async () => {
    accept();
    const post = await storedPost();
    const { enqueueTopicDelivery } = await import("./topic-delivery.js");
    for (const messageThreadId of [-1, 1.5, 2_147_483_648, Number.NaN]) {
      await expect(enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId }, chatPostId: post.id, assetId: post.assetId! })).rejects.toThrow("nonnegative thread key");
    }
    expect(requests).toEqual([]);
  });

  it("lets concurrent delivery workers reserve a stored batch only once", async () => {
    accept();
    const post = await storedPost({ parts: 2 });
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery } = await import("./topic-delivery.js");
    const input = { scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! };
    const deliveries = await Promise.all([enqueueTopicDelivery(input), enqueueTopicDelivery(input), enqueueTopicDelivery(input)]);
    await Promise.all([processTopicDeliveries(), processTopicDeliveries(), processTopicDeliveries()]);
    expect(new Set(deliveries.map(delivery => delivery!.id)).size).toBe(1);
    expect(requests).toHaveLength(1);
    expect(await getTopicDelivery(deliveries[0]!.id)).toMatchObject({ status: "delivered", messageIds: [100, 101] });
  });


  it("reuses an unsent authorization cancellation with a different permitted ChatPost", async () => {
    accept();
    const { prisma } = await import("../prisma.js");
    const original = await storedPost();
    const allowed = await storedPost();
    await prisma.chatPost.update({ where: { id: allowed.id }, data: { assetId: original.assetId, authorName: "public_viewer" } });
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery } = await import("./topic-delivery.js");
    const input = { scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, assetId: original.assetId! };
    const delivery = await enqueueTopicDelivery({ ...input, chatPostId: original.id });
    await prisma.chatPost.update({ where: { id: original.id }, data: { skipTelegramPublic: true } });
    await processTopicDeliveries();
    expect(await getTopicDelivery(delivery!.id)).toMatchObject({ status: "skipped", nextFileOffset: 0 });
    expect(await enqueueTopicDelivery({ ...input, chatPostId: allowed.id })).toMatchObject({ id: delivery!.id, chatPostId: allowed.id, status: "pending" });
    await processTopicDeliveries();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body.caption).toContain("#user_public_viewer");
  });


  it("formats a Kick author's hashtag from the selected source account", async () => {
    accept();
    const post = await storedPost();
    const { prisma } = await import("../prisma.js");
    await prisma.streamer.update({ where: { id: post.streamSession.streamer.id }, data: { platform: "kick" } });
    const { enqueueTopicDelivery, processTopicDeliveries } = await import("./topic-delivery.js");
    await enqueueTopicDelivery({ scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, chatPostId: post.id, assetId: post.assetId! });
    await processTopicDeliveries();
    expect(requests[0]!.body.caption).toBe(`#${post.streamSession.streamer.login}_stream #date_2026_11_30 #user_k_viewer`);
  });

  it("keeps a previously uncertain source pinned even after an operator confirms a 5xx request sent nothing", async () => {
    accept();
    const { prisma } = await import("../prisma.js");
    const post = await storedPost();
    const alternate = await storedPost();
    await prisma.chatPost.update({ where: { id: alternate.id }, data: { assetId: post.assetId } });
    serve.mockImplementationOnce(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ method: req.url!.split("/").pop()!, body: JSON.parse(body) });
      res.writeHead(503, { "Content-Type": "text/plain" }).end("unavailable");
    });
    const { enqueueTopicDelivery, processTopicDeliveries, getTopicDelivery, resolveUnknownTopicDelivery } = await import("./topic-delivery.js");
    const input = { scope: "event:alice", destination: { chatId: "-100300", messageThreadId: 11 }, assetId: post.assetId! };
    const delivery = await enqueueTopicDelivery({ ...input, chatPostId: post.id });
    await processTopicDeliveries();
    expect(await getTopicDelivery(delivery!.id)).toMatchObject({ status: "unknown", hadUncertainOutcome: true });
    await resolveUnknownTopicDelivery(delivery!.id, { outcome: "not_sent" });
    await prisma.chatPost.update({ where: { id: post.id }, data: { skipTelegramPublic: true } });
    await processTopicDeliveries();
    expect(await enqueueTopicDelivery({ ...input, chatPostId: alternate.id })).toMatchObject({ status: "skipped", chatPostId: post.id, hadUncertainOutcome: true });
    expect(requests).toHaveLength(1);
  });

});
