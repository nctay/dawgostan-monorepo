import { prisma } from "../prisma.js";
import type { EventAccount } from "./archive-event-config.js";

export type CollectionSource = { login: string; externalId?: string; startsAt?: Date };
type Platforms = { kick: CollectionSource[]; wtv: CollectionSource[] };
type Applied = (source: CollectionSource) => boolean;
const applyTimeoutMs = 90_000;
const kickLimit = 32;

function assemble(platform: keyof Platforms, baseline: string[], events: EventAccount[],
  settings: Awaited<ReturnType<typeof readSettings>>): CollectionSource[] {
  const sources = new Map<string, CollectionSource>(baseline.map(login => [login, { login }]));
  for (const account of events) if (account.platform === platform) sources.set(account.login, account);
  for (const setting of settings) {
    const { streamer, enabled, requestedAt } = setting;
    if (streamer.platform !== platform) continue;
    for (const [login, source] of sources) {
      if (login === streamer.login || login === streamer.twitchUserId.split(":")[1] || source.externalId === streamer.twitchUserId) sources.delete(login);
    }
    if (enabled) sources.set(streamer.login, { login: streamer.login, externalId: streamer.twitchUserId, startsAt: requestedAt });
  }
  return [...sources.values()];
}

async function readSettings() {
  return prisma.platformCollectionSetting.findMany({
    include: { streamer: { select: { platform: true, login: true, twitchUserId: true } } },
    orderBy: [{ requestedAt: "asc" }, { streamerId: "asc" }],
  });
}

export async function platformCollectionPlan(baseline: Record<keyof Platforms, string[]>, events: EventAccount[]) {
  const settings = await readSettings();
  const sources: Platforms = {
    kick: assemble("kick", baseline.kick, events, settings).slice(0, kickLimit),
    wtv: assemble("wtv", baseline.wtv, events, settings),
  };
  return {
    sources,
    disabled: {
      kick: settings.filter(setting => !setting.enabled && setting.streamer.platform === "kick").map(setting => setting.streamer.twitchUserId),
      wtv: settings.filter(setting => !setting.enabled && setting.streamer.platform === "wtv").map(setting => setting.streamer.twitchUserId),
    },
    async markApplied(applied: Record<keyof Platforms, Applied>) {
      const now = new Date();
      const stopped = settings.filter(setting => !setting.enabled);
      if (stopped.length) await prisma.streamSession.updateMany({
        where: { status: "live", endedAt: null, streamer: { OR: stopped.map(setting => ({
          id: setting.streamerId, platformCollection: { revision: setting.revision, enabled: false },
        })) } },
        data: { endedAt: now, status: "ended" },
      });
      for (const setting of settings) {
        const { streamer, enabled, revision, streamerId, requestedAt } = setting;
        if (streamer.platform !== "kick" && streamer.platform !== "wtv") continue;
        const isApplied = !enabled || applied[streamer.platform]({
          login: streamer.login, externalId: streamer.twitchUserId, startsAt: requestedAt,
        });
        const status = isApplied ? "applied" : +now - +requestedAt >= applyTimeoutMs ? "error" : "pending";
        if (setting.status !== status) await prisma.platformCollectionSetting.updateMany({ where: { streamerId, revision }, data: { status } });
      }
    },
  };
}

export function unchangedSource(a: CollectionSource, b: CollectionSource) {
  return a.login === b.login && a.externalId === b.externalId && a.startsAt?.getTime() === b.startsAt?.getTime();
}
