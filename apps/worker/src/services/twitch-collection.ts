import { prisma } from "../prisma.js";
import { setTwitchChannels, twitchCollectionApplied, twitchLiveStatusWritePending } from "./twitch.js";

const applyTimeoutMs = 45_000;
let closedForRoster: string | undefined;
let previousChannels: string[] = [];
const retiredLogins = new Set<string>();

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
  for (const login of previousChannels) if (!selected.has(login)) retiredLogins.add(login);
  for (const login of channels) retiredLogins.delete(login);
  previousChannels = channels;
  setTwitchChannels(channels, accounts, disabled);

  const rosterKey = JSON.stringify([[...selected].sort(), [...accounts.values()].sort(), [...disabled].sort()]);
  const canCloseRetired = !twitchLiveStatusWritePending();
  if (canCloseRetired && (starting || closedForRoster !== rosterKey || retiredLogins.size)) {
    if (disabled.size || retiredLogins.size) {
      await prisma.streamSession.updateMany({
        where: { status: "live", endedAt: null, streamer: { platform: "twitch", OR: [
          { twitchUserId: { in: [...disabled] } },
          { login: { in: [...retiredLogins] }, twitchUserId: { notIn: [...accounts.values()] } },
        ] } },
        data: { endedAt: new Date() },
      });
    }
    retiredLogins.clear();
    closedForRoster = rosterKey;
  }

  for (const setting of settings) {
    const { streamer, enabled, streamerId, revision, requestedAt, status: previous } = setting;
    const applied = !starting && (enabled || closedForRoster === rosterKey) && twitchCollectionApplied(streamer.login, streamer.twitchUserId, enabled);
    const status = applied ? "applied" : !starting && Date.now() - requestedAt.getTime() >= applyTimeoutMs ? "error" : "pending";
    if (status !== previous) {
      await prisma.twitchCollectionSetting.updateMany({ where: { streamerId, revision }, data: { status } });
    }
  }
  return channels;
}
