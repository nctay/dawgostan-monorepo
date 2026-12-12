import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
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
const databaseUrl = process.env.EVENT_ROUTING_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)("archive event configuration on PostgreSQL", () => {
  const schema = `archive_event_${randomUUID().replaceAll("-", "")}`;
  const fixture = new URL(databaseUrl ?? "postgresql://localhost/test");
  fixture.searchParams.set("schema", schema);
  let channelMode = false, canPost = true;
  const server = createServer((req, res) => {
    const method = req.url!.split("/").pop();
    const result = method === "getChat" ? { id: -100300, type: channelMode ? "channel" : "supergroup", is_forum: !channelMode }
      : method === "getMe" ? { id: 1, is_bot: true, first_name: "fixture" }
      : { status: "administrator", can_manage_topics: true, can_post_messages: canPost };
    res.end(JSON.stringify({ ok: true, result }));
  });
  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP port");
    transport.apiRoot = `http://127.0.0.1:${address.port}`;
    vi.stubEnv("DATABASE_URL", fixture.href);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "1:fixture");
    vi.stubEnv("TWITCH_CLIENT_ID", "fixture");
    vi.stubEnv("TWITCH_CLIENT_SECRET", "fixture");
    await promisify(execFile)("pnpm", ["-w", "db:migrate"]);
  }, 30_000);
  afterEach(async () => {
    const { prisma } = await import("../prisma.js");
    await prisma.archiveEvent.deleteMany();
    vi.unstubAllGlobals();
    channelMode = false; canPost = true;
  });
  afterAll(async () => {
    const { prisma } = await import("../prisma.js");
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await prisma.$disconnect();
    server.closeAllConnections();
    server.close();
    vi.unstubAllEnvs();
  });
  const manifest = { id: "nasral", name: "NASRAL", chatId: "-100300", roster: [
    { id: "alice", name: "Alice", messageThreadId: 11, accounts: [{ platform: "twitch", externalId: "123", login: "alice" }] },
  ] };
  function platformApi() {
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes("oauth2/token")) return Response.json({ access_token: "fixture" });
      if (target.includes("helix/users")) return Response.json({ data: [{ id: "123", login: "alice" }, { id: "456", login: "bob" }] });
      if (target.includes("getChatMember")) return Response.json({ ok: true, result: { status: "administrator", can_manage_topics: true, can_post_messages: canPost } });
      if (target.includes("getChat")) return Response.json({ ok: true, result: { id: -100300, type: channelMode ? "channel" : "supergroup", is_forum: !channelMode } });
      if (target.includes("getMe")) return Response.json({ ok: true, result: { id: 1, is_bot: true, first_name: "fixture" } });
      throw new Error(`Unexpected external request: ${target}`);
    }));
  }
  it("configures repeatedly, activates now once, and preserves the first owner stop", async () => {
    platformApi();
    const events = await import("./archive-events.js");
    const configured = await events.configureArchiveEvent(manifest);
    expect(configured).toMatchObject({ startsAt: null, endsAt: null });
    const active = await events.startArchiveEvent("nasral");
    expect(active.startsAt).toBeInstanceOf(Date);
    expect(active.endsAt).toBeNull();
    expect((await events.configureArchiveEvent(manifest)).startsAt).toEqual(active.startsAt);
    expect((await events.startArchiveEvent("nasral")).startsAt).toEqual(active.startsAt);
    const stopped = await events.stopArchiveEvent("nasral");
    expect(stopped.endsAt).toBeInstanceOf(Date);
    expect((await events.stopArchiveEvent("nasral")).endsAt).toEqual(stopped.endsAt);
    await expect(events.startArchiveEvent("nasral")).rejects.toThrow(/stopped/i);
    expect(await events.getArchiveEvent("nasral")).toMatchObject({ startsAt: active.startsAt, endsAt: stopped.endsAt });
  });
  it("keeps stable active destinations and retires old bindings without erasing their windows", async () => {
    platformApi();
    const events = await import("./archive-events.js");
    await events.configureArchiveEvent(manifest);
    const active = await events.startArchiveEvent("nasral");
    const expanded = { ...manifest, roster: [{ ...manifest.roster[0]!, accounts: [
      ...manifest.roster[0]!.accounts, { platform: "twitch", externalId: "456", login: "bob" },
    ] }] };
    await events.configureArchiveEvent(expanded);
    const added = (await events.getArchiveEvent("nasral")).roster[0]!.accounts[1]!;
    expect(new Date(added.validFrom!).getTime()).toBeGreaterThanOrEqual(active.startsAt!.getTime());
    await events.configureArchiveEvent(manifest);
    const retired = (await events.getArchiveEvent("nasral")).roster[0]!.accounts[1]!;
    expect(retired).toMatchObject({ ...added, validUntil: expect.any(String) });
    await events.configureArchiveEvent(manifest);
    expect((await events.getArchiveEvent("nasral")).roster[0]!.accounts[1]).toEqual(retired);
    await expect(events.configureArchiveEvent({ ...manifest, roster: [{ ...manifest.roster[0]!, messageThreadId: 99 }] })).rejects.toThrow(/immutable/);
    await expect(events.configureArchiveEvent({ ...manifest, chatId: "-100999" })).rejects.toThrow(/immutable/);
    expect((await events.getArchiveEvent("nasral")).startsAt).toEqual(active.startsAt);
  });

  it("switches an active forum to a new channel once, with one timestamp and no historical import", async () => {
    platformApi();
    const events = await import("./archive-events.js");
    await events.configureArchiveEvent(manifest); const active = await events.startArchiveEvent("nasral");
    channelMode = true;
    const next = await events.switchArchiveEventToChannel("nasral", "-100300");
    const old = await events.getArchiveEvent("nasral");
    expect(next).toMatchObject({ id: "nasral-channel", endsAt: null, supersededAt: null });
    expect(next.startsAt).toEqual(old.endsAt);
    expect(old.supersededAt).toEqual(old.endsAt);
    expect(old.startsAt).toEqual(active.startsAt);
    expect((await events.getArchiveEvent(next.id)).roster[0]!.messageThreadId).toBe(0);
    expect((await events.switchArchiveEventToChannel("nasral", "-100300")).startsAt).toEqual(next.startsAt);
    await expect(events.switchArchiveEventToChannel("nasral", "-100999")).rejects.toThrow(/different/);
  });

  it("requires channel posting permission and rejects mixed channel/topic destinations", async () => {
    platformApi(); channelMode = true; canPost = false;
    const events = await import("./archive-events.js");
    await expect(events.configureArchiveEvent({ ...manifest, roster: manifest.roster.map(p => ({ ...p, messageThreadId: 0 })) })).rejects.toThrow(/verification failed/);
    canPost = true;
    await expect(events.configureArchiveEvent({ ...manifest, roster: [
      { ...manifest.roster[0]!, messageThreadId: 0 },
      { id: "bob", name: "Bob", messageThreadId: 22, accounts: [{ platform: "twitch", externalId: "456", login: "bob" }] },
    ] })).rejects.toThrow(/one channel/);
  });

  it("allows personal channel mode only for a single participant in a root feed", async () => {
    const { archiveEventSchema } = await import("./archive-event-config.js");
    const person = { id: "alice", name: "Alice", messageThreadId: 0, personalChannel: true,
      accounts: [{ platform: "twitch", externalId: "1", login: "alice" }] };
    const config = { id: "personal", name: "Personal", chatId: "-100300", roster: [person] };
    expect(archiveEventSchema.parse(config).roster[0]!.personalChannel).toBe(true);
    expect(() => archiveEventSchema.parse({ ...config, roster: [{ ...person, messageThreadId: 11 }] })).toThrow(/personal channel/);
    expect(() => archiveEventSchema.parse({ ...config, roster: [person, { ...person, id: "bob", accounts: [{ platform: "twitch", externalId: "2", login: "bob" }] }] })).toThrow(/personal channel/);
  });

  it("rejects duplicate topics, ambiguous identities and historical account additions", async () => {
    platformApi();
    const events = await import("./archive-events.js");
    await expect(events.configureArchiveEvent({ ...manifest, roster: [...manifest.roster, { ...manifest.roster[0]!, id: "second" }] })).rejects.toThrow(/unique/);
    await expect(events.configureArchiveEvent({ ...manifest, roster: [{ ...manifest.roster[0]!, accounts: [{ platform: "twitch", externalId: "999", login: "alice" }] }] })).rejects.toThrow(/identity mismatch/);
    await events.configureArchiveEvent(manifest); await events.startArchiveEvent("nasral");
    await expect(events.configureArchiveEvent({ ...manifest, roster: [{ ...manifest.roster[0]!, accounts: [
      ...manifest.roster[0]!.accounts, { platform: "twitch", externalId: "456", login: "bob", validFrom: "2026-01-01T00:00:00Z" },
    ] }] })).rejects.toThrow(/historical/);
  });

});
