import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({ sendPhoto: vi.fn(), sendVideo: vi.fn(), sendAnimation: vi.fn(), sendMediaGroup: vi.fn(), copyMessage: vi.fn() }));
const inputFileMock = vi.hoisted(() => vi.fn());
const prismaMock = vi.hoisted(() => ({
  asset: { updateMany: vi.fn(), update: vi.fn() },
  archiveChannel: { findFirst: vi.fn() },
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
}));

vi.mock("grammy", () => ({
  Bot: class {
    api = apiMock;
  },
  InputFile: class {
    constructor(readonly source: unknown, ...args: unknown[]) {
      inputFileMock(source, ...args);
    }
  },
}));

vi.mock("../env.js", () => ({
  env: { TWITCH_CHANNELS: "streamer,dawgonosik", WTV_CHANNELS: "", KICK_CHANNELS: "", TELEGRAM_BOT_TOKEN: "token", TELEGRAM_STORAGE_CHAT_ID: "-100storage", TELEGRAM_PUBLIC_CHANNEL_ID: "-100public", TELEGRAM_DELETED_CHANNEL_ID: "-100deleted" },
  twitchChannels: ["streamer", "dawgonosik"], wtvChannels: [], kickChannels: [],
  privateStreamerLogins: new Set<string>(),
}));

vi.mock("../prisma.js", () => ({ prisma: prismaMock }));

vi.mock("./rate-limit.js", () => ({
  SerialRateLimiter: class {
    schedule<T>(task: () => Promise<T>): Promise<T> {
      return task();
    }
  },
  withTelegramRetry: vi.fn(),
}));

describe("Telegram media spoilers", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    prismaMock.$transaction.mockImplementation(async transaction => transaction(prismaMock));
    prismaMock.asset.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.asset.update.mockResolvedValue({});
    apiMock.sendPhoto.mockResolvedValue({
      chat: { id: -100 },
      message_id: 1,
      photo: [{ file_id: "file", file_unique_id: "unique" }],
    });
  });

  it("stores archive media without a Telegram spoiler", async () => {
    const { storeTelegramMedia } = await import("./telegram-storage.js");

    await storeTelegramMedia("/dev/null", "image/jpeg", "image", {
      originalUrl: "https://example.com/image.jpg",
      normalizedUrl: "https://example.com/image.jpg",
      sha256: "hash",
      streamerLogin: "streamer",
      streamerDisplayName: "Streamer",
      streamStartedAt: new Date("2026-09-07T18:00:00Z"),
      streamSessionId: "session",
      assetId: "asset",
      authorName: "Viewer",
      messageText: "https://example.com/image.jpg",
      skipTelegramPublic: false,
    });

    expect(apiMock.sendPhoto.mock.calls[0]?.[2]).not.toHaveProperty("has_spoiler");
  });

  it.each([
    [
      "signed Discord URL",
      "https://media.discordapp.net/attachments/1233136858679083018/1579154604703350935/image.png?ex=6b16cdd5&is=6b157c55&hm=b2f7664f5a89008aaacb3fefdd7e01c3c9e870cf91a0e5dd0742684fb465da06&format=webp&quality=lossless",
      "https://media.discordapp.net/attachments/1233136858679083018/1579154604703350935/image.png?format=webp&quality=lossless",
      "#DE5E9E35ADDFAC17",
    ],
    ["leading-zero hash", "https://example.com/19.png", "https://example.com/19.png", "#0DEAD815DA9A9083"],
    [
      "UTF-8 URL",
      "https://example.com/картинка.png?text=привет",
      new URL("https://example.com/картинка.png?text=привет").href,
      "#43E2648212756F58",
    ],
  ])("tags archive photos using xxHash64 of the original %s", async (_name, originalUrl, normalizedUrl, tag) => {
    const { storeTelegramMedia } = await import("./telegram-storage.js");

    await storeTelegramMedia("/dev/null", "image/jpeg", "image", {
      originalUrl,
      normalizedUrl,
      sha256: "hash",
      streamerLogin: "streamer",
      streamerDisplayName: "Streamer",
      streamStartedAt: new Date("2026-09-07T18:00:00Z"),
      streamSessionId: "session",
      assetId: "asset",
      authorName: "Viewer",
      messageText: originalUrl,
      skipTelegramPublic: false,
    });

    const caption = apiMock.sendPhoto.mock.calls[0]?.[2]?.caption;
    expect(apiMock.sendPhoto.mock.calls[0]?.[0]).toBe("-100storage");
    expect(caption).toContain(`\n${originalUrl}\n${tag}`);
  });

  it("keeps the URL hashtag when a long archive caption must be truncated", async () => {
    const { storeTelegramMedia } = await import("./telegram-storage.js");
    const url = `https://example.com/image.jpg?${"x".repeat(2000)}`;

    await storeTelegramMedia("/dev/null", "image/jpeg", "image", {
      originalUrl: url,
      normalizedUrl: url,
      sha256: "hash",
      streamerLogin: "streamer",
      streamerDisplayName: "Streamer",
      streamStartedAt: new Date("2026-09-07T18:00:00Z"),
      streamSessionId: "session",
      assetId: "asset",
      authorName: "Viewer",
      messageText: url,
      skipTelegramPublic: false,
    });

    const caption = apiMock.sendPhoto.mock.calls[0]?.[2]?.caption;
    expect(caption).toHaveLength(1024);
    expect(caption).toContain("...\n#3A62C69C535B638E");
  });

  it("lets grammY open the media file when the request is sent", async () => {
    const { storeTelegramMedia } = await import("./telegram-storage.js");

    await storeTelegramMedia("/dev/null", "image/jpeg", "image", {
      originalUrl: "https://example.com/image.jpg",
      normalizedUrl: "https://example.com/image.jpg",
      sha256: "hash",
      streamerLogin: "streamer",
      streamerDisplayName: "Streamer",
      streamStartedAt: new Date("2026-09-07T18:00:00Z"),
      streamSessionId: "session",
      assetId: "asset",
      authorName: "Viewer",
      messageText: "https://example.com/image.jpg",
      skipTelegramPublic: false,
    });

    expect(inputFileMock).toHaveBeenCalledWith("/dev/null", "null.jpeg");
  });

  it("accepts a GIF that Telegram stored as a document", async () => {
    apiMock.sendAnimation.mockResolvedValue({
      chat: { id: -100 },
      message_id: 2,
      document: { file_id: "document-file", file_unique_id: "document-unique" },
    });
    const { storeTelegramMedia } = await import("./telegram-storage.js");

    const stored = await storeTelegramMedia("/dev/null", "image/gif", "image", {
      originalUrl: "https://example.com/image.gif",
      normalizedUrl: "https://example.com/image.gif",
      sha256: "hash",
      streamerLogin: "streamer",
      streamerDisplayName: "Streamer",
      streamStartedAt: new Date("2026-09-07T18:00:00Z"),
      streamSessionId: "session",
      assetId: "asset",
      authorName: "Viewer",
      messageText: "https://example.com/image.gif",
      skipTelegramPublic: false,
    });

    expect(stored.telegramFileId).toBe("document-file");
    expect(apiMock.sendAnimation.mock.calls[0]?.[2]?.caption).toContain("\n#6B996FA130BC6451");
  });

  it("stores an image album as one Telegram media group", async () => {
    apiMock.sendMediaGroup.mockResolvedValue([
      { chat: { id: -100 }, message_id: 10, photo: [{ file_id: "file-1", file_unique_id: "unique-1" }] },
      { chat: { id: -100 }, message_id: 11, photo: [{ file_id: "file-2", file_unique_id: "unique-2" }] },
    ]);
    const { storeTelegramMediaGroup } = await import("./telegram-storage.js");

    const stored = await storeTelegramMediaGroup(
      [
        { filePath: "/dev/null", mimeType: "image/webp", mediaType: "image" },
        { filePath: "/dev/null", mimeType: "image/webp", mediaType: "image" },
      ],
      {
        originalUrl: "https://eblo.id/ATTkHNV",
        normalizedUrl: "https://eblo.id/ATTkHNV",
        sha256: "hash",
        streamerLogin: "streamer",
        streamerDisplayName: "Streamer",
        streamStartedAt: new Date("2026-09-07T18:00:00Z"),
        streamSessionId: "session",
        assetId: "asset",
        authorName: "Viewer",
        messageText: "https://eblo.id/ATTkHNV",
        skipTelegramPublic: false,
      },
    );

    expect(apiMock.sendMediaGroup).toHaveBeenCalledOnce();
    expect(apiMock.sendMediaGroup.mock.calls[0]?.[1]).toHaveLength(2);
    expect(apiMock.sendMediaGroup.mock.calls[0]?.[1][0].caption).toContain("\n#3F71F17CC100D05A");
    expect(apiMock.sendMediaGroup.mock.calls[0]?.[1][1]).not.toHaveProperty("caption");
    expect(stored.telegramMessageIds).toEqual([10, 11]);
    expect(stored.telegramFileIds).toEqual(["file-1", "file-2"]);
  });

  it("stores a photo and video as one album with their media types", async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "dawgostan-album-test-"));
    const videoPath = path.join(tempDir, "clip.mp4");
    const ffmpeg = spawnSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=16x16:r=1", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", videoPath]);
    expect(ffmpeg.status).toBe(0);
    const { readVideoCodec } = await import("./telegram-storage.js");
    expect(await readVideoCodec(videoPath)).toBe("h264");
    apiMock.sendMediaGroup.mockResolvedValue([
      { chat: { id: -100 }, message_id: 10, photo: [{ file_id: "photo-1", file_unique_id: "unique-1" }] },
      { chat: { id: -100 }, message_id: 11, video: { file_id: "video-2", file_unique_id: "unique-2" } },
    ]);
    const { storeTelegramMediaGroup } = await import("./telegram-storage.js");
    try {
      const stored = await storeTelegramMediaGroup([
        { filePath: "/dev/null", mimeType: "image/jpeg", mediaType: "image" },
        { filePath: videoPath, mimeType: "video/mp4", mediaType: "video" },
      ], {
        originalUrl: "https://imgur.com/a/example", normalizedUrl: "https://imgur.com/a/example", sha256: "hash",
        streamerLogin: "streamer", streamerDisplayName: "Streamer", streamStartedAt: new Date("2026-09-07T18:00:00Z"),
        streamSessionId: "session", assetId: "asset", authorName: "Viewer", messageText: "https://imgur.com/a/example", skipTelegramPublic: false,
      });

      expect(apiMock.sendMediaGroup.mock.calls[0]?.[1]).toEqual([
        expect.objectContaining({ type: "photo" }),
        expect.objectContaining({ type: "video", width: 16, height: 16, duration: 1, supports_streaming: true, cover: expect.anything(), thumbnail: expect.anything() }),
      ]);
      expect(stored.telegramFileIds).toEqual(["photo-1", "video-2"]);
      expect(stored.telegramMediaTypes).toEqual(["photo", "video"]);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps metadata when ffprobe takes longer than the optional cover timeout", async () => {
    const { readVideoMetadata } = await import("./telegram-storage.js");
    const bin = await fs.promises.mkdtemp(path.join(os.tmpdir(), "archive-slow-probe-"));
    try {
      const script = `#!/usr/bin/env node
setTimeout(() => console.log('{"streams":[{"width":64,"height":32}],"format":{"duration":"4"}}'), 10_100);
`;
      await fs.promises.writeFile(path.join(bin, "ffprobe"), script, { mode: 0o755 });
      vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
      expect(await readVideoMetadata("slow.mp4", false)).toEqual({ width: 64, height: 32, duration: 4 });
    } finally {
      vi.unstubAllEnvs();
      await fs.promises.rm(bin, { recursive: true, force: true });
    }
  }, 20_000);

  it("bounds video preparation across two simultaneous albums and keeps every file when a cover fails", async () => {
    const { storeTelegramMediaGroup } = await import("./telegram-storage.js");
    const bin = await fs.promises.mkdtemp(path.join(os.tmpdir(), "archive-cover-test-"));
    const log = path.join(bin, "calls");
    const metadata = {
      originalUrl: "https://example.com/album", normalizedUrl: "https://example.com/album", sha256: "hash",
      streamerLogin: "streamer", streamerDisplayName: "Streamer", streamStartedAt: new Date(0),
      streamSessionId: "session", assetId: "asset", authorName: "viewer", messageText: "", skipTelegramPublic: false,
    };
    const albums = ["left", "right"].map(name => Array.from({ length: 10 }, (_, i) => ({
      filePath: `${name}-${i}.mp4`, mimeType: "video/mp4", mediaType: "video" as const,
      ...(name === "left" ? { videoMetadata: { width: 48, height: 32, duration: 4 } } : {}),
    })));
    try {
      // Each process records its lifetime. The shared log spans both storage calls.
      const script = `#!/bin/sh
tool=\${0##*/}
prev=
for arg in "$@"; do
  if [ "$tool" = ffprobe ] || [ "$prev" = -i ]; then file=$arg; fi
  prev=$arg
done
printf '+ %s %s\\n' "$tool" "$file" >> "$COVER_PROCESS_LOG"
sleep 0.04
printf '%s %s %s\\n' '-' "$tool" "$file" >> "$COVER_PROCESS_LOG"
if [ "$tool" = ffprobe ]; then echo '{"streams":[{"width":64,"height":32}],"format":{"duration":"4"}}'
elif [ "$file" = left-3.mp4 ]; then exit 1
else printf jpeg; fi
`;
      for (const tool of ["ffmpeg", "ffprobe"]) await fs.promises.writeFile(path.join(bin, tool), script, { mode: 0o755 });
      vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
      vi.stubEnv("COVER_PROCESS_LOG", log);
      apiMock.sendMediaGroup.mockImplementation(async (_chatId, media: Array<{ media: { source: string } }>) =>
        media.map((item, i) => ({ chat: { id: -100 }, message_id: i + 1, video: { file_id: item.media.source, file_unique_id: item.media.source } })));
      const stored = await Promise.all(albums.map(files => storeTelegramMediaGroup(files, metadata)));
      expect(stored.map(album => album.telegramFileIds)).toEqual(albums.map(files => files.map(file => file.filePath)));
      const calls = (await fs.promises.readFile(log, "utf8")).trim().split("\n");
      let active = 0;
      let peak = 0;
      for (const call of calls) {
        active += call.startsWith("+") ? 1 : -1;
        peak = Math.max(peak, active);
      }
      expect(peak).toBeLessThanOrEqual(2);
      expect(active).toBe(0);
      expect(calls.filter(call => call.startsWith("+ ffprobe ")).sort()).toEqual(albums[1]!.map(f => `+ ffprobe ${f.filePath}`).sort());
      expect(calls.filter(call => call.startsWith("+ ffmpeg "))).toHaveLength(20);
      for (const [, media] of apiMock.sendMediaGroup.mock.calls) {
        for (const [i, item] of media.entries()) {
          const file = item.media.source as string;
          expect(item.width).toBe(file.startsWith("left-") ? 48 : 64);
          expect(Boolean(item.cover && item.thumbnail)).toBe(file !== "left-3.mp4");
          expect(Boolean(item.caption)).toBe(i === 0);
        }
      }
    } finally {
      vi.unstubAllEnvs();
      await fs.promises.rm(bin, { recursive: true, force: true });
    }
  });

  it("stores 18 photos in two Telegram groups", async () => {
    const { storeTelegramMediaGroup } = await import("./telegram-storage.js");
    const files = Array.from({ length: 18 }, () => ({ filePath: "/dev/null", mimeType: "image/webp", mediaType: "image" as const }));
    let nextId = 1;
    apiMock.sendMediaGroup.mockImplementation(async (_chatId, media: unknown[]) => media.map(() => ({
      chat: { id: -100 }, message_id: nextId++, photo: [{ file_id: `file-${nextId}`, file_unique_id: `unique-${nextId}` }],
    })));

    const stored = await storeTelegramMediaGroup(files, {
        originalUrl: "https://eblo.id/album",
        normalizedUrl: "https://eblo.id/album",
        sha256: "hash",
        streamerLogin: "streamer",
        streamerDisplayName: "Streamer",
        streamStartedAt: new Date("2026-09-07T18:00:00Z"),
        streamSessionId: "session",
        assetId: "asset",
        authorName: "Viewer",
        messageText: "https://eblo.id/album",
        skipTelegramPublic: false,
      });
    expect(apiMock.sendMediaGroup).toHaveBeenCalledTimes(2);
    expect(apiMock.sendMediaGroup.mock.calls.map((call) => call[1].length)).toEqual([10, 8]);
    expect(stored.telegramMessageIds).toHaveLength(18);
    expect(stored.telegramFileIds).toHaveLength(18);
  });

  it("does not publish hidden assets", async () => {
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");

    await publishStoredTelegramMedia(
      {
        id: "asset",
        visibility: "hidden",
        telegramChatId: "-100storage",
        telegramMessageId: 1,
        telegramFileId: "file",
        telegramIsAnimation: false,
        publicHasSpoiler: false,
        mimeType: "image/jpeg",
        mediaType: "image",
        publicTelegramChatId: null,
        publicTelegramMessageId: null,
      },
      {
        streamerLogin: "streamer",
        streamStartedAt: new Date("2026-09-07T18:00:00Z"),
        authorName: "Viewer",
        messageText: "https://example.com/image.jpg",
        skipTelegramPublic: false,
      },
    );

    expect(apiMock.copyMessage).not.toHaveBeenCalled();
  });

  it("does not claim a public post for a private streamer", async () => {
    const { privateStreamerLogins } = await import("../env.js");
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");
    privateStreamerLogins.add("nctay");
    try {
      await publishStoredTelegramMedia(
        {
          id: "asset",
          visibility: "public",
          telegramChatId: "-100storage",
          telegramMessageId: 1,
          telegramFileId: "file",
          telegramIsAnimation: false,
          publicHasSpoiler: false,
          mimeType: "image/jpeg",
          mediaType: "image",
          publicTelegramChatId: null,
          publicTelegramMessageId: null,
        },
        {
          streamerLogin: "nctay",
          streamStartedAt: new Date("2026-10-15T11:00:00Z"),
          authorName: "Viewer",
          messageText: "https://example.com/image.jpg",
          skipTelegramPublic: false,
        },
      );
    } finally {
      privateStreamerLogins.delete("nctay");
    }

    expect(prismaMock.asset.updateMany).not.toHaveBeenCalled();
    expect(apiMock.copyMessage).not.toHaveBeenCalled();
  });

  it("resends a public photo by file_id with a spoiler", async () => {
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");

    await publishStoredTelegramMedia(
      {
        id: "asset",
        visibility: "public",
        telegramChatId: "-100storage",
        telegramMessageId: 1,
        telegramFileId: "file",
        telegramIsAnimation: false,
        publicHasSpoiler: true,
        mimeType: "image/png",
        mediaType: "image",
        publicTelegramChatId: null,
        publicTelegramMessageId: null,
      },
      {
        streamerLogin: "streamer",
        streamStartedAt: new Date("2026-09-07T18:00:00Z"),
        authorName: "Viewer",
        messageText: "https://example.com/image.png",
        skipTelegramPublic: false,
      },
    );

    expect(apiMock.sendPhoto).toHaveBeenCalledWith(
      "-100public",
      "file",
      expect.objectContaining({ has_spoiler: true }),
    );
    expect(apiMock.copyMessage).not.toHaveBeenCalled();
  });

  it("publishes an album as one media group", async () => {
    apiMock.sendMediaGroup.mockResolvedValue([{ message_id: 20 }, { message_id: 21 }]);
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");

    await publishStoredTelegramMedia(
      {
        id: "asset",
        visibility: "public",
        telegramChatId: "-100storage",
        telegramMessageId: 10,
        telegramMessageIds: [10, 11],
        telegramFileId: "file-1",
        telegramFileIds: ["file-1", "file-2"],
        telegramIsAnimation: false,
        publicHasSpoiler: true,
        mimeType: "image/webp",
        mediaType: "image",
        publicTelegramChatId: null,
        publicTelegramMessageId: null,
      },
      {
        streamerLogin: "streamer",
        streamStartedAt: new Date("2026-09-07T18:00:00Z"),
        authorName: "Viewer",
        messageText: "https://eblo.id/ATTkHNV",
        skipTelegramPublic: false,
      },
    );

    expect(apiMock.sendMediaGroup).toHaveBeenCalledWith(
      "-100public",
      [
        expect.objectContaining({ media: "file-1", has_spoiler: true, caption: expect.stringContaining("#streamer_stream") }),
        expect.objectContaining({ media: "file-2", has_spoiler: true }),
      ],
    );
    expect(apiMock.copyMessage).not.toHaveBeenCalled();
  });

  it("publishes a mixed album using each stored file type", async () => {
    apiMock.sendMediaGroup.mockResolvedValue([{ message_id: 20 }, { message_id: 21 }]);
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");
    await publishStoredTelegramMedia({
      id: "asset", visibility: "public", telegramChatId: "-100storage", telegramMessageId: 10,
      telegramFileId: "photo-1", telegramFileIds: ["photo-1", "video-2"], telegramMediaTypes: ["photo", "video"],
      telegramIsAnimation: false, publicHasSpoiler: true, mimeType: "image/jpeg", mediaType: "image",
      publicTelegramChatId: null, publicTelegramMessageId: null,
    }, {
      streamerLogin: "streamer", streamStartedAt: new Date("2026-09-07T18:00:00Z"), authorName: "Viewer",
      messageText: "https://imgur.com/a/example", skipTelegramPublic: false,
    });

    expect(apiMock.sendMediaGroup.mock.calls[0]?.[1]).toEqual([
      expect.objectContaining({ type: "photo", media: "photo-1", caption: expect.stringContaining("#streamer_stream"), has_spoiler: true }),
      expect.objectContaining({ type: "video", media: "video-2", has_spoiler: true }),
    ]);
  });

  it("publishes all 18 stored photos in two groups", async () => {
    apiMock.sendMediaGroup.mockImplementation(async (_chatId, media: unknown[]) => media.map((_, index) => ({ message_id: 20 + index })));
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");

    await publishStoredTelegramMedia(
      {
        id: "asset", visibility: "public", telegramChatId: "-100storage", telegramMessageId: 1,
        telegramFileId: "file-1", telegramFileIds: Array.from({ length: 18 }, (_, index) => `file-${index + 1}`),
        telegramIsAnimation: false, publicHasSpoiler: false, mimeType: "image/jpeg", mediaType: "image",
        publicTelegramChatId: null, publicTelegramMessageId: null,
      },
      {
        streamerLogin: "streamer", streamStartedAt: new Date("2026-09-07T18:00:00Z"),
        authorName: "Viewer", messageText: "https://vt.tiktok.com/example/", skipTelegramPublic: false,
      },
    );

    expect(apiMock.sendMediaGroup.mock.calls.map((call) => call[1].length)).toEqual([10, 8]);
    expect(apiMock.sendMediaGroup.mock.calls[0]?.[1][0]).toHaveProperty("caption", expect.stringContaining("#streamer_stream"));
    expect(apiMock.sendMediaGroup.mock.calls[1]?.[1][0]).toHaveProperty("caption", expect.stringContaining("#streamer_stream"));
    expect(apiMock.sendMediaGroup.mock.calls[1]?.[1][1]).not.toHaveProperty("caption");
  });

  it("includes a caption when the last batch contains one photo", async () => {
    apiMock.sendMediaGroup.mockResolvedValue([{ message_id: 20 }]);
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");

    await publishStoredTelegramMedia(
      {
        id: "asset", visibility: "public", telegramChatId: "-100storage", telegramMessageId: 1,
        telegramFileId: "file-1", telegramFileIds: Array.from({ length: 11 }, (_, index) => `file-${index + 1}`),
        telegramIsAnimation: false, publicHasSpoiler: false, mimeType: "image/jpeg", mediaType: "image",
        publicTelegramChatId: null, publicTelegramMessageId: null,
      },
      {
        streamerLogin: "streamer", streamStartedAt: new Date("2026-09-07T18:00:00Z"),
        authorName: "Viewer", messageText: "https://vt.tiktok.com/example/", skipTelegramPublic: false,
      },
    );

    expect(apiMock.sendPhoto).toHaveBeenCalledWith("-100public", "file-11", expect.objectContaining({ caption: expect.stringContaining("#streamer_stream") }));
  });

  it("sends a final single video with the album caption", async () => {
    apiMock.sendMediaGroup.mockResolvedValue(Array.from({ length: 10 }, (_, index) => ({ message_id: 20 + index })));
    apiMock.sendVideo.mockResolvedValue({ message_id: 30 });
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");
    await publishStoredTelegramMedia({
      id: "asset", visibility: "public", telegramChatId: "-100storage", telegramMessageId: 1,
      telegramFileId: "file-1", telegramFileIds: Array.from({ length: 11 }, (_, index) => `file-${index + 1}`),
      telegramMediaTypes: [...Array(10).fill("photo"), "video"], telegramIsAnimation: false,
      publicHasSpoiler: false, mimeType: "image/jpeg", mediaType: "image",
      publicTelegramChatId: null, publicTelegramMessageId: null,
    }, {
      streamerLogin: "streamer", streamStartedAt: new Date("2026-09-07T18:00:00Z"), authorName: "Viewer",
      messageText: "https://imgur.com/a/example", skipTelegramPublic: false,
    });

    expect(apiMock.sendVideo).toHaveBeenCalledWith("-100public", "file-11", expect.objectContaining({
      caption: expect.stringContaining("#streamer_stream"), supports_streaming: true,
    }));
  });

  it.each([
    ["twitch", "melharucos"], ["kick", "streamer"], ["wtv", "streamer"],
  ] as const)("does not publish a non-ENV %s source to the original public channel", async (sourcePlatform, streamerLogin) => {
    apiMock.copyMessage.mockResolvedValue({ message_id: 2 });
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");
    await publishStoredTelegramMedia({
      id: "event-only", visibility: "public", telegramChatId: "-100storage", telegramMessageId: 1,
      telegramFileId: "file-1", telegramFileIds: [], telegramIsAnimation: false,
      publicHasSpoiler: false, mimeType: "image/jpeg", mediaType: "image",
      publicTelegramChatId: null, publicTelegramMessageId: null,
    }, {
      streamerLogin, sourcePlatform, streamStartedAt: new Date(), authorName: "viewer", messageText: "https://example.com/image.jpg", skipTelegramPublic: false,
    });
    expect(apiMock.copyMessage).not.toHaveBeenCalled();
    expect(prismaMock.asset.updateMany).not.toHaveBeenCalled();
  });

  it("does not publish event-only deleted chat messages to the original deleted-message channel", async () => {
    const { publishDeletedChatMessage } = await import("./telegram-storage.js");
    expect(await publishDeletedChatMessage({ streamerLogin: "melharucos", streamStartedAt: new Date(),
      authorName: "viewer", messageText: "deleted text", twitchMessageId: "deleted", linkedPosts: [],
    })).toBeNull();
    expect(apiMock.copyMessage).not.toHaveBeenCalled();
  });

  it("does not publish an already stored asset attributed to an ignored author", async () => {
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");
    await publishStoredTelegramMedia({ id: "ignored", visibility: "public", telegramChatId: "-100storage", telegramMessageId: 1,
      telegramFileId: "photo", telegramFileIds: [], publicTelegramChatId: null, publicTelegramMessageId: null,
      telegramIsAnimation: false, publicHasSpoiler: false, mimeType: "image/jpeg", mediaType: "image",
    }, { streamerLogin: "streamer", authorName: "ReYohoho", messageText: "https://example.com/a.jpg", streamStartedAt: new Date(), skipTelegramPublic: false });
    expect(apiMock.copyMessage).not.toHaveBeenCalled();
    expect(prismaMock.asset.updateMany).not.toHaveBeenCalled();
  });

  it("keeps Unicode letters in the public sender hashtag", async () => {
    apiMock.copyMessage.mockResolvedValue({ message_id: 2 });
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");

    await publishStoredTelegramMedia(
      {
        id: "asset",
        visibility: "public",
        telegramChatId: "-100storage",
        telegramMessageId: 1,
        telegramFileId: "file",
        telegramIsAnimation: false,
        publicHasSpoiler: false,
        mimeType: "image/jpeg",
        mediaType: "image",
        publicTelegramChatId: null,
        publicTelegramMessageId: null,
      },
      {
        streamerLogin: "streamer",
        streamStartedAt: new Date("2026-09-07T18:00:00Z"),
        authorName: "乃仨尸工丂",
        messageText: "https://example.com/image.jpg",
        skipTelegramPublic: false,
      },
    );

    expect(apiMock.copyMessage).toHaveBeenCalledWith(
      "-100public",
      "-100storage",
      1,
      expect.objectContaining({ caption: expect.stringContaining("#user_乃仨尸工丂") }),
    );
  });

  it("publishes an old repeat but suppresses another publication within 48 hours", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-15T12:00:00Z"));
    try {
      const { publishStoredTelegramMedia } = await import("./telegram-storage.js");
      const asset = {
        id: "asset",
        visibility: "public" as const,
        telegramChatId: "-100storage",
        telegramMessageId: 1,
        telegramFileId: "file",
        telegramIsAnimation: false,
        publicHasSpoiler: false,
        mimeType: "image/jpeg",
        mediaType: "image",
        publicTelegramChatId: "-100public",
        publicTelegramMessageId: 42,
      };
      const metadata = {
        streamerLogin: "streamer",
        streamStartedAt: new Date("2026-10-15T11:00:00Z"),
        authorName: "Viewer",
        messageText: "https://example.com/image.jpg",
        skipTelegramPublic: false,
      };
      apiMock.copyMessage.mockResolvedValue({ message_id: 43 });
      prismaMock.asset.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

      await publishStoredTelegramMedia(asset, metadata);
      await publishStoredTelegramMedia(asset, metadata);

      expect(prismaMock.asset.updateMany).toHaveBeenCalledWith({
        where: {
          id: "asset",
          visibility: "public",
          OR: [
            { publicTelegramPublishedAt: null },
            { publicTelegramPublishedAt: { lte: new Date("2026-10-13T12:00:00Z") } },
          ],
        },
        data: { publicTelegramPublishedAt: new Date("2026-10-15T12:00:00Z") },
      });
      expect(apiMock.copyMessage).toHaveBeenCalledTimes(1);
      expect(prismaMock.asset.update).toHaveBeenCalledWith({
        where: { id: "asset" },
        data: {
          publicTelegramChatId: "-100public",
          publicTelegramMessageId: 43,
          publicTelegramPublishedAt: new Date("2026-10-15T12:00:00Z"),
          publicTelegramConfirmedAt: new Date("2026-10-15T12:00:00Z"),
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits only the streamer tag for a personal channel caption", async () => {
    const { publicChannelCaption } = await import("./telegram-storage.js");
    const metadata = { streamerLogin: "melharucos", streamStartedAt: new Date("2026-12-12T10:00:00Z"),
      authorName: "Viewer", messageText: "https://example.com/image.jpg hello", skipTelegramPublic: false };
    expect(publicChannelCaption(metadata, { omitStreamerTag: true })).toBe("#date_2026_12_12 #user_Viewer: hello");
    expect(publicChannelCaption(metadata)).toBe("#melharucos_stream #date_2026_12_12 #user_Viewer: hello");
  });

  it("releases the publication claim when Telegram rejects the send", async () => {
    apiMock.copyMessage.mockRejectedValue(new Error("Telegram unavailable"));
    const { publishStoredTelegramMedia } = await import("./telegram-storage.js");
    const asset = {
      id: "asset",
      visibility: "public" as const,
      telegramChatId: "-100storage",
      telegramMessageId: 1,
      telegramFileId: "file",
      telegramIsAnimation: false,
      publicHasSpoiler: false,
      mimeType: "image/jpeg",
      mediaType: "image",
      publicTelegramChatId: null,
      publicTelegramMessageId: null,
    };

    await expect(publishStoredTelegramMedia(asset, {
      streamerLogin: "streamer",
      streamStartedAt: new Date("2026-10-15T11:00:00Z"),
      authorName: "Viewer",
      messageText: "https://example.com/image.jpg",
      skipTelegramPublic: false,
    })).rejects.toThrow("Telegram unavailable");

    expect(prismaMock.asset.updateMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.asset.updateMany.mock.calls[1]?.[0]).toEqual({
      where: { id: "asset", publicTelegramPublishedAt: expect.any(Date) },
      data: { publicTelegramPublishedAt: null },
    });
    expect(prismaMock.asset.update).not.toHaveBeenCalled();
  });
});
