export * from "./media.js";
export * from "./security.js";
export const archiveChannelDeliveryScope = "archive-channel";
export const ignoredChatAuthors = new Set(["nightbot", "streamelements", "reyohoho", "ratecommunity", "botductor"]);

export function archivePublicationScope(channel: { legacyEventId: string | null }) {
  return channel.legacyEventId ? `${channel.legacyEventId}:channel` : archiveChannelDeliveryScope;
}

export function parseWtvChannel(channel: string): string {
  const trimmed = channel.trim();
  if (!trimmed) return "";

  try {
    const url = new URL(trimmed);
    if (url.hostname.toLowerCase() === "w.tv") {
      return url.pathname.split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
    }
  } catch {
    // Not a URL; treat it as a nickname/id below.
  }

  return trimmed
    .replace(/^@/, "")
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
}
