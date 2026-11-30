// Read-only NASRAL Kick chat probe. Run from the repository root with built core + worker dependencies.
// Does not write messages, tokens, playback URLs, database rows or Telegram posts.
// The short synthetic test measures parsing/filtering only; it does not benchmark ingestion.
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { setImmediate as yieldLoop } from "node:timers/promises";
const { extractUrls } = await import(`file://${process.cwd()}/packages/core/dist/index.js`);
const cpuStart = process.cpuUsage();
const clockStart = performance.now();
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
const memoryStart = process.memoryUsage();

const require = createRequire(`${process.cwd()}/apps/worker/package.json`);
const WebSocket = require("ws");
const channels = [
  { slug: "vjlinktopgamer", chatroomId: 124060473 },
  { slug: "ozon689games3", chatroomId: 37922750 },
  { slug: "gladvalakaspwnz", chatroomId: 52466244 },
  { slug: "maddyson", chatroomId: 16715312 },
];
const result = {
  observedAtUtc: new Date().toISOString(), durationSeconds: 60, payloadBytes: 0, urlMessages: 0, pings: 0, refreshAcknowledged: false,
  connectionCount: 1, http: [], channels: [], errors: [],
};
const headers = {
  "Content-Type": "application/json", Accept: "application/json",
  "User-Agent": "NASRAL-chat-research/1.0",
};

async function request(url, body) {
  const response = await fetch(url, {
    headers, method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  result.http.push({ path: new URL(url).pathname, status: response.status });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

try {
  const recent = await request("https://kick.com/api/v2/channels/16957782/messages");
  result.recentMessageCount = recent.data?.messages?.length ?? 0;
} catch (error) {
  result.errors.push({ type: "recent", message: error.message });
}

try {
  const clientId = randomUUID();
  const descriptor = await request("https://web.kick.com/api/v1/realtime/connection", {
    client: { id: clientId, type: "web" },
    capabilities: { accepted_providers: [{ provider: "centrifugo" }, { provider: "pusher" }] },
  });
  const connection = descriptor.data.connections.find(c => c.provider === "centrifugo");
  if (!connection) throw new Error("No Centrifugo descriptor");
  const url = new URL(connection.credentials.url);
  if (url.protocol !== "wss:" || !url.hostname.endsWith(".platform.kick.com")) {
    throw new Error("Unexpected realtime host");
  }
  result.provider = connection.provider;
  result.websocketHost = url.hostname;
  const auth = await request("https://web.kick.com/api/v1/realtime/auth/connection", { client_id: clientId });
  const entries = new Map(channels.map(c => [
    `chatrooms.${c.chatroomId}.v2`, { slug: c.slug, subscribed: false, messages: 0 },
  ]));

  await new Promise(resolve => {
    const socket = new WebSocket(url.href, {
      origin: "https://kick.com", handshakeTimeout: 10000, maxPayload: 2 * 1024 * 1024,
    });
    const timer = setTimeout(() => { socket.close(); setTimeout(() => socket.terminate(), 2000).unref(); }, 60000);
    const refreshTimer = setTimeout(async () => {
      try {
        const renewed = await request("https://web.kick.com/api/v1/realtime/auth/connection", { client_id: clientId });
        socket.send(JSON.stringify({ id: 100, refresh: { token: renewed.data.token } }));
      } catch (error) { result.errors.push({ type: "refresh", message: error.message }); }
    }, 10000);
    socket.on("open", () => socket.send(JSON.stringify({ id: 1, connect: { token: auth.data.token, name: "js" } })));
    socket.on("message", raw => {
      result.payloadBytes += raw.length;
      for (const line of raw.toString().split(String.fromCharCode(10))) {
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        if (!Object.keys(frame).length) { result.pings++; socket.send("{}"); continue; }
        if (frame.error) { result.errors.push({ id: frame.id, code: frame.error.code }); continue; }
        if (frame.id === 1 && frame.connect) {
          result.connected = true;
          let id = 2;
          for (const channel of entries.keys()) socket.send(JSON.stringify({ id: id++, subscribe: { channel } }));
        }
        if (frame.id === 100 && frame.refresh) result.refreshAcknowledged = true;
        if (frame.id >= 2 && frame.subscribe) {
          const entry = [...entries.values()][frame.id - 2];
          if (entry) entry.subscribed = true;
        }
        if (frame.push?.pub) {
          const entry = entries.get(frame.push.channel);
          let envelope = frame.push.pub.data;
          if (typeof envelope === "string") {
            try { envelope = JSON.parse(envelope); } catch { continue; }
          }
          if (entry && String(envelope?.event ?? "").includes("ChatMessage")) {
            entry.messages++;
            let payload = envelope.data;
            if (typeof payload === "string") { try { payload = JSON.parse(payload); } catch { continue; } }
            if (extractUrls(payload?.content ?? "").length) result.urlMessages++;
          }
        }
      }
    });
    socket.on("error", error => result.errors.push({ type: "socket", code: error.code ?? error.name }));
    socket.on("close", () => { clearTimeout(timer); clearTimeout(refreshTimer); resolve(); });
  });
  result.channels = [...entries.values()];
  result.allFourSubscribed = result.channels.length === 4 && result.channels.every(c => c.subscribed);
} catch (error) {
  result.errors.push({ type: "setup", message: error.message });
}

loopDelay.disable();
const cpu = process.cpuUsage(cpuStart);
const elapsedMs = performance.now() - clockStart;
result.load = { elapsedMs: Math.round(elapsedMs), cpuMs: (cpu.user + cpu.system) / 1000, cpuPercentOneCore: (cpu.user + cpu.system) / (elapsedMs * 10), rssMiBStart: memoryStart.rss / 1048576, rssMiBEnd: process.memoryUsage().rss / 1048576, heapMiBEnd: process.memoryUsage().heapUsed / 1048576, eventLoopDelayP99Ms: loopDelay.percentile(99) / 1e6, eventLoopDelayMaxMs: loopDelay.max / 1e6 };
// Bounded synthetic parser/filter check only: no network sends, database writes or media jobs.
const frames = Array.from({ length: 100 }, (_, i) => JSON.stringify({ push: { channel: `chatrooms.${channels[i % 4].chatroomId}.v2`, pub: { data: { event: "App\\Events\\ChatMessageEvent", data: { id: String(i), content: i % 10 === 0 ? "look https://i.ibb.co/example.jpg" : "Обычное сообщение чата без ссылки ".repeat(4), sender: { username: "viewer", id: 123 }, created_at: "2026-11-30T19:00:00Z" } } } } }));
const syntheticCpuStart = process.cpuUsage();
const syntheticStart = performance.now();
let candidates = 0;
for (let batch = 0; batch < 1000; batch++) {
  for (const wire of frames) {
    const f = JSON.parse(wire);
    const p = f.push.pub.data.data;
    if (!/^(?:!sr(?:\s|$))/i.test(p.content) && !["nightbot", "streamelements"].includes(p.sender.username.toLowerCase()) && extractUrls(p.content).length) candidates++;
  }
  await yieldLoop();
}
const syntheticCpu = process.cpuUsage(syntheticCpuStart);
result.syntheticParserOnly = { messages: 100000, candidateMessages: candidates, elapsedMs: Math.round(performance.now() - syntheticStart), cpuMs: (syntheticCpu.user + syntheticCpu.system) / 1000, payloadBytesPerMessage: Math.round(Buffer.byteLength(frames.join("")) / frames.length) };
console.log(`NASRAL_KICK_WS_LOAD=${JSON.stringify(result)}`);
if (!result.allFourSubscribed) process.exitCode = 1;
