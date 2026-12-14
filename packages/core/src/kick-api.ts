import { z } from "zod";

const id = z.union([z.number().int().positive(), z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)]).transform(String);
const date = z.string().transform(value => new Date(/(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value : `${value.replace(" ", "T")}Z`))
  .refine(value => Number.isFinite(+value), "Invalid Kick timestamp");
const liveSchema = z.object({ id, start_time: date.optional(), created_at: date.optional(), session_title: z.string().max(4096).default(""), is_live: z.boolean().optional() })
  .refine(value => value.start_time || value.created_at, "Missing Kick start time");
const channelSchema = z.object({ id, user_id: id, slug: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  chatroom: z.object({ id }), livestream: liveSchema.nullable() });
export const kickMessageSchema = z.object({ id, content: z.string().max(16_384), created_at: date,
  sender: z.object({ id: id.optional(), username: z.string().min(1).max(128) }) });
export type KickMessage = z.infer<typeof kickMessageSchema>;
export type KickChannel = { id: string; userId: string; login: string; chatroomId: string;
  live: { id: string; startedAt: Date; title: string } | null };

export class KickError extends Error {
  constructor(readonly code: string) { super(code); }
}
export function kickLog(event: string, channel?: string, details: Record<string, string | number | boolean | null> = {}) {
  // Never include upstream bodies/errors: they can contain JWTs and signed playback URLs.
  console.log(JSON.stringify({ component: "kick", event, ...(channel ? { channel } : {}), ...details }));
}
export function kickDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export class KickApi {
  constructor(private readonly request: typeof fetch, private readonly signal: AbortSignal) {}
  private async json(url: string, body?: unknown): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.request(url, { method: body ? "POST" : "GET",
          headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "Dawgostan-archive/1.0" },
          ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.any([this.signal, AbortSignal.timeout(10_000)]) });
      } catch { throw new KickError("rest_unavailable"); }
      if ((response.status === 429 || response.status >= 500) && attempt < 2) {
        const seconds = Number(response.headers.get("retry-after"));
        await response.body?.cancel();
        await kickDelay(Math.min(30_000, Math.max(1000 * 2 ** attempt, Number.isFinite(seconds) ? seconds * 1000 : 0)), this.signal);
        if (this.signal.aborted) throw new KickError("aborted");
        continue;
      }
      if (!response.ok) { await response.body?.cancel(); throw new KickError(`rest_http_${response.status}`); }
      try { return await response.json(); } catch { throw new KickError("rest_invalid_json"); }
    }
  }
  async channel(login: string): Promise<KickChannel> {
    const parsed = channelSchema.safeParse(await this.json(`https://kick.com/api/v2/channels/${encodeURIComponent(login)}`));
    if (!parsed.success) throw new KickError("invalid_channel_status");
    const value = parsed.data;
    return { id: value.id, userId: value.user_id, login: value.slug.toLowerCase(), chatroomId: value.chatroom.id,
      live: value.livestream && value.livestream.is_live !== false ? { id: value.livestream.id,
        startedAt: (value.livestream.start_time ?? value.livestream.created_at)!, title: value.livestream.session_title } : null };
  }
  async messages(channelId: string, cursor?: string) {
    const url = new URL(`https://kick.com/api/v2/channels/${encodeURIComponent(channelId)}/messages`);
    if (cursor) url.searchParams.set("cursor", cursor);
    const parsed = z.object({ data: z.object({ messages: z.array(kickMessageSchema).max(500), cursor: z.string().max(4096).nullish() }) })
      .safeParse(await this.json(url.href));
    if (!parsed.success) throw new KickError("invalid_history");
    return parsed.data.data;
  }
  async descriptor(clientId: string): Promise<string> {
    const value = await this.json("https://web.kick.com/api/v1/realtime/connection", {
      client: { id: clientId, type: "web" }, capabilities: { accepted_providers: [{ provider: "centrifugo" }] },
    });
    const parsed = z.object({ data: z.object({ connections: z.array(z.object({ provider: z.string(), credentials: z.object({ url: z.string() }) })) }) }).safeParse(value);
    if (!parsed.success) throw new KickError("invalid_descriptor");
    const connection = parsed.data.data.connections.find(item => item.provider === "centrifugo");
    let url: URL;
    try { url = new URL(connection?.credentials.url ?? ""); } catch { throw new KickError("invalid_realtime_url"); }
    if (url.protocol !== "wss:" || !url.hostname.endsWith(".platform.kick.com") || url.port || url.username || url.password || url.search || url.hash) {
      throw new KickError("unsafe_realtime_url");
    }
    return url.href;
  }
  async token(clientId: string): Promise<{ token: string; ttl: number }> {
    const parsed = z.object({ data: z.object({ token: z.string().min(1).max(16_384) }) })
      .safeParse(await this.json("https://web.kick.com/api/v1/realtime/auth/connection", { client_id: clientId }));
    if (!parsed.success) throw new KickError("invalid_auth");
    const token = parsed.data.data.token;
    let ttl = 1800;
    try {
      const payload = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
      if (typeof payload.exp === "number") ttl = Math.max(1, payload.exp - Date.now() / 1000);
    } catch { /* The connect acknowledgement can also supply the TTL. */ }
    return { token, ttl };
  }
}
