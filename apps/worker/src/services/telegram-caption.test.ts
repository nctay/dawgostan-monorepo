import { describe, expect, it, vi } from "vitest";

vi.mock("../env.js", () => ({ env: {}, privateStreamerLogins: new Set<string>() }));
vi.mock("../prisma.js", () => ({ prisma: {} }));

import { publicChannelCaption } from "./telegram-storage.js";

const metadata = {
  streamerLogin: "maddyson", streamStartedAt: new Date("2026-11-30T18:00:00Z"),
  authorName: "viewer", messageText: "https://example.com/image.jpg", skipTelegramPublic: false,
};

describe("public author hashtags", () => {
  it("distinguishes Kick authors and preserves the existing caption format", () => {
    expect(publicChannelCaption({ ...metadata, sourcePlatform: "kick" })).toBe("#maddyson_stream #date_2026_11_30 #user_k_viewer");
    expect(publicChannelCaption({ ...metadata, sourcePlatform: "twitch" })).toBe("#maddyson_stream #date_2026_11_30 #user_viewer");
    expect(publicChannelCaption(metadata)).toBe("#maddyson_stream #date_2026_11_30 #user_viewer");
  });

  it("retains message text and sanitizes Kick author names", () => {
    expect(publicChannelCaption({ ...metadata, sourcePlatform: "kick", authorName: "кто-то", messageText: "!skip_tg https://example.com/a.jpg смотри" }))
      .toBe("#maddyson_stream #date_2026_11_30 #user_k_кто_то: смотри");
  });
});
