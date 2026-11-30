import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const databaseUrl = process.env.PLATFORM_IDENTITY_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("platform account identity on PostgreSQL", () => {
  const login = `identity_${randomUUID()}`;
  const url = `https://example.com/${login}.jpg`;
  const extraStreamerIds: string[] = [];
  let db: typeof import("../prisma.js").prisma;
  let twitch: typeof import("./twitch.js");
  let wtv: typeof import("./wtv.js");

  beforeAll(async () => {
    vi.stubEnv("DATABASE_URL", databaseUrl!);
    vi.stubEnv("TWITCH_CHANNELS", login);
    vi.stubEnv("WTV_CHANNELS", login);
    vi.stubEnv("ALLOW_PRIVATE_MEDIA_HOSTS", "true");
    vi.stubEnv("TELEGRAM_PUBLIC_CHANNEL_ID", "-200");
    db = (await import("../prisma.js")).prisma;
    twitch = await import("./twitch.js");
    wtv = await import("./wtv.js");
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const { pathname } = new URL(input);
      if (pathname.includes("/profiles/")) return Response.json({ profile: { userId: login, nickname: login } });
      if (pathname.includes("/channels/")) return Response.json({ channel: { channelId: login, name: login, live: true,
        liveStream: { streamId: login, title: "W.tv", state: "started", startedAt: new Date(Date.now() - 60_000).toISOString(), playbackUrl: "fixture" } } });
      if (pathname.endsWith("/messages")) return Response.json({ messages: [] });
      throw new Error(`Unexpected request: ${input}`);
    });
  });

  afterAll(async () => {
    await db?.streamer.deleteMany({ where: { id: { in: extraStreamerIds } } });
    await db?.streamer.deleteMany({ where: { login: { startsWith: login } } });
    await db?.asset.deleteMany({ where: { normalizedUrl: { startsWith: `https://example.com/${login}` } } });
    await db?.$disconnect();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("keeps same-login Twitch and W.tv status, history and message IDs separate", async () => {
    await twitch.handleEventSubMessage(JSON.stringify({ metadata: { message_type: "notification", subscription_type: "stream.online" },
      payload: { event: { broadcaster_user_id: login, broadcaster_user_login: login, broadcaster_user_name: "Twitch",
        id: login, started_at: new Date(Date.now() - 60_000).toISOString() } } }));
    await wtv.pollWtvStreams();
    const accounts = await db.streamer.findMany({ where: { login }, include: { sessions: true }, orderBy: { twitchUserId: "asc" } });
    expect(accounts).toHaveLength(2);
    for (const platform of ["twitch", "wtv"] as const) {
      const input = { platform, streamerLogin: login, twitchMessageId: "same-message", authorName: "viewer", messageText: url, postedAt: new Date() };
      await twitch.ingestChatMessage(input);
      await twitch.ingestChatMessage(input);
    }
    const posts = await db.chatPost.findMany({ where: { streamSession: { streamer: { login } } },
      include: { streamSession: { include: { streamer: true } } }, orderBy: { twitchMessageId: "asc" } });
    expect(posts).toHaveLength(2);
    expect(posts.map(post => post.streamSession.streamer.twitchUserId).sort()).toEqual([login, `wtv:${login}`].sort());
    expect(await db.downloadJob.count({ where: { chatPost: { streamSession: { streamer: { login } } } } })).toBe(1);
    await twitch.handleEventSubMessage(JSON.stringify({ metadata: { message_type: "notification", subscription_type: "stream.offline" },
      payload: { event: { broadcaster_user_id: login, broadcaster_user_login: login, broadcaster_user_name: login } } }));
    const wtvAccount = await db.streamer.findFirstOrThrow({ where: { twitchUserId: `wtv:${login}` }, include: { sessions: true } });
    expect(wtvAccount.lastStatus).toBe("online");
    expect(wtvAccount.sessions[0]!.endedAt).toBeNull();
  });
  it("keeps Kick accounts and their grace sessions separate from Twitch/W.tv cleanup", async () => {
    const kick = await db.streamer.create({ data: { platform: "kick", login: `${login}_kick`, twitchUserId: login, displayName: "Kick" } });
    const session = await db.streamSession.create({ data: { streamerId: kick.id, startedAt: new Date(Date.now() - 3_600_000),
      endedAt: new Date(Date.now() - 31 * 60_000) } });
    await wtv.pollWtvStreams();
    await twitch.pollTwitchStreams();
    expect((await db.streamSession.findUniqueOrThrow({ where: { id: session.id } })).status).toBe("live");
    await db.streamSession.update({ where: { id: session.id }, data: { endedAt: null } });
    const input = { platform: "kick" as const, streamerLogin: kick.login, streamerExternalId: login,
      twitchMessageId: "same-message", authorName: "viewer", messageText: `${url}?kick`, postedAt: new Date() };
    await twitch.ingestChatMessage(input);
    expect(await db.chatPost.count({ where: { streamSessionId: session.id } })).toBe(1);
    expect((await db.chatPost.findFirstOrThrow({ where: { streamSessionId: session.id } })).rawTwitchMessageId)
      .toBe(`kick:${login}:same-message`);
  });

  it("deduplicates a legacy W.tv replay without suppressing the same ID from another account", async () => {
    const accounts = await Promise.all(["legacy", "other"].map(suffix => db.streamer.create({ data: {
      platform: "wtv", login: `${login}_${suffix}`, twitchUserId: `wtv:${login}_${suffix}`, displayName: suffix,
      sessions: { create: { startedAt: new Date(Date.now() - 60_000) } },
    }, include: { sessions: true } })));
    const legacyId = `wtv:${login}_old-message`;
    await db.chatPost.create({ data: { streamSessionId: accounts[0]!.sessions[0]!.id, twitchMessageId: `${legacyId}:${url}`,
      rawTwitchMessageId: legacyId, authorName: "original", messageText: url, originalUrl: url, normalizedUrl: url, postedAt: new Date() } });
    for (const account of accounts) await twitch.ingestChatMessage({ platform: "wtv", streamerLogin: account.login,
      streamerExternalId: account.twitchUserId, twitchMessageId: legacyId, authorName: "replay", messageText: url, postedAt: new Date() });
    const posts = await db.chatPost.findMany({ where: { streamSession: { streamerId: { in: accounts.map(account => account.id) } } },
      orderBy: { authorName: "asc" }, select: { rawTwitchMessageId: true, authorName: true } });
    expect(posts).toEqual([
      { rawTwitchMessageId: legacyId, authorName: "original" },
      { rawTwitchMessageId: `wtv:${login}_other:${login}_old-message`, authorName: "replay" },
    ]);
  });

  it("keeps nctay private for public destinations with the default login settings", async () => {
    const account = await db.streamer.create({ data: { platform: "wtv", login: "nctay", twitchUserId: `wtv:${login}_private`,
      displayName: "Private", sessions: { create: { startedAt: new Date(Date.now() - 60_000) } } }, include: { sessions: true } });
    extraStreamerIds.push(account.id);
    const privateUrl = `${url}?private`;
    await db.asset.create({ data: { originalUrl: privateUrl, normalizedUrl: privateUrl, status: "stored", telegramChatId: "-100", telegramMessageId: 1 } });
    await twitch.ingestChatMessage({ platform: "wtv", streamerLogin: "nctay", twitchMessageId: "private-message",
      authorName: "viewer", messageText: privateUrl, postedAt: new Date() });
    expect((await db.chatPost.findFirstOrThrow({ where: { streamSessionId: account.sessions[0]!.id } })).publicRetryAt).toBeNull();
  });

  it("rejects a replacement account claiming an existing platform login without reassigning history", async () => {
    const protectedLogin = `${login}_protected`;
    await twitch.handleEventSubMessage(JSON.stringify({ metadata: { message_type: "notification", subscription_type: "stream.online" },
      payload: { event: { broadcaster_user_id: protectedLogin, broadcaster_user_login: protectedLogin, broadcaster_user_name: "Original",
        id: "original-stream", started_at: new Date().toISOString() } } }));
    const original = await db.streamer.findUniqueOrThrow({ where: { platform_login: { platform: "twitch", login: protectedLogin } }, include: { sessions: true } });
    await expect(twitch.handleEventSubMessage(JSON.stringify({ metadata: { message_type: "notification", subscription_type: "stream.online" },
      payload: { event: { broadcaster_user_id: `${login}_replacement`, broadcaster_user_login: protectedLogin, broadcaster_user_name: "Replacement",
        id: "replacement-stream", started_at: new Date().toISOString() } } }))).rejects.toMatchObject({ code: "P2002" });
    expect(await db.streamer.findUniqueOrThrow({ where: { id: original.id }, include: { sessions: true } })).toEqual(original);
  });

});
