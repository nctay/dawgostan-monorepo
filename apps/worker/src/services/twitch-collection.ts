import { prisma } from "../prisma.js";
import { setTwitchChannels, twitchCollectionApplied } from "./twitch.js";

const applyTimeoutMs = 45_000;

export async function refreshTwitchCollection(baseline: string[], starting = false): Promise<string[]> {
  const settings = await prisma.twitchCollectionSetting.findMany({
    include: { streamer: { select: { login: true, twitchUserId: true } } },
  });
  const selected = new Set(baseline);
  const accounts = new Map<string, string>();
  for (const { enabled, streamer } of settings) {
    if (enabled) {
      selected.add(streamer.login);
      accounts.set(streamer.login, streamer.twitchUserId);
    } else {
      selected.delete(streamer.login);
    }
  }
  const channels = [...selected];
  setTwitchChannels(channels, accounts);

  for (const setting of settings) {
    const { streamer, enabled, streamerId, revision, requestedAt, status: previous } = setting;
    if (!enabled && (starting || previous === "pending")) {
      await prisma.streamSession.updateMany({
        where: { streamerId, status: "live", endedAt: null, streamer: { twitchCollection: { revision, enabled: false } } },
        data: { endedAt: new Date() },
      });
    }
    const applied = !starting && twitchCollectionApplied(streamer.login, streamer.twitchUserId, enabled);
    const status = applied ? "applied" : !starting && Date.now() - requestedAt.getTime() >= applyTimeoutMs ? "error" : "pending";
    if (status !== previous) {
      await prisma.twitchCollectionSetting.updateMany({ where: { streamerId, revision }, data: { status } });
    }
  }
  return channels;
}
