import type { StreamPlatform } from "@prisma/client";
import { twitchChannels, wtvChannels, kickChannels } from "../env.js";

// Collectors also include event sources; the original channels use only ENV.
export function isOriginalPublicSource(login: string, platform: StreamPlatform = "twitch"): boolean {
  const channels = platform === "kick" ? kickChannels : platform === "wtv" ? wtvChannels : twitchChannels;
  return channels.includes(login.toLowerCase());
}
