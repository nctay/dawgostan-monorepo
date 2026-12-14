import { prisma } from "../prisma.js";
import { setTwitchChannels, twitchCollectionApplied } from "./twitch.js";

const applyTimeoutMs = 45_000;

export async function refreshTwitchCollection(baseline: string[], starting = false, eventAccounts: Array<{ login: string; externalId: string }> = []): Promise<string[]> {
  const settings = await prisma.twitchCollectionSetting.findMany({
    include: { streamer: { select: { login: true, twitchUserId: true } } },
  });
  const selected = new Set([...baseline, ...eventAccounts.map(account => account.login)]);
  const accounts = new Map(eventAccounts.map(account => [account.login, account.externalId]));
  const disabled = new Set<string>();
  for (const { enabled, streamer } of settings) {
    for (const account of eventAccounts) {
      if (account.externalId === streamer.twitchUserId) {
        selected.delete(account.login);
        accounts.delete(account.login);
      }
    }
    if (enabled) {
      selected.add(streamer.login);
      accounts.set(streamer.login, streamer.twitchUserId);
    } else {
      selected.delete(streamer.login);
      disabled.add(streamer.twitchUserId);
    }
  }
  const channels = [...selected];
  setTwitchChannels(channels, accounts, disabled);

  for (const setting of settings) {
    const { streamer, enabled, streamerId, revision, requestedAt, status: previous } = setting;
    const applied = !starting && twitchCollectionApplied(streamer.login, streamer.twitchUserId, enabled);
    if (!enabled && (starting || (applied && previous !== "applied"))) {
      await prisma.streamSession.updateMany({
        where: { streamerId, status: "live", endedAt: null, streamer: { twitchCollection: { revision, enabled: false } } },
        data: { endedAt: new Date() },
      });
    }
    const status = applied ? "applied" : !starting && Date.now() - requestedAt.getTime() >= applyTimeoutMs ? "error" : "pending";
    if (status !== previous) {
      await prisma.twitchCollectionSetting.updateMany({ where: { streamerId, revision }, data: { status } });
    }
  }
  return channels;
}
