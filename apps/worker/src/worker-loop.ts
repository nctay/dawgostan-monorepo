import { cleanupExpiredChatMessages, ensureChatConnected, ensureEventSubConnected, pollTwitchStreams, stopTwitchConnections } from "./services/twitch.js";
import { KickRoster, runKickCollector, processKickInbox } from "./services/kick.js";
import { logServiceAlert } from "./alert-log.js";
import { pollWtvStreams, configureWtvSources, processRetiredWtvMessages, updateTwitchSourcesForSessionCleanup, updateWtvSources, wtvCollectionApplied } from "./services/wtv.js";
import { processDownloadQueue, recoverInterruptedDownloadJobs, waitForDownloadQueue } from "./services/downloader.js";
import { prisma } from "./prisma.js";
import { runPolls } from "./polling.js";
import { processPublicReposts } from "./services/public-reposts.js";
import { processArchiveBackfills, processArchiveChannelRouting, processEventRouting } from "./services/event-routing.js";
import { processTopicDeliveries } from "./services/topic-delivery.js";
import { activeAccounts, eventWtvWindows, twitchEventAccounts } from "./services/event-sources.js";
import { platformCollectionPlan } from "./services/platform-collection.js";
import { refreshTwitchCollection } from "./services/twitch-collection.js";
import { twitchChannels, wtvChannels, kickChannels } from "./env.js";

const tasks = [
  { run: processRetiredWtvMessages, intervalMs: 1000, code: "wtv_retired_queue_failed", title: "Не удалось обработать сохранённые ссылки WTV", component: "wtv" },
  { run: processEventRouting, intervalMs: 1000, code: "event_routing_failed", title: "Маршрутизация ивента остановилась", component: "telegram" },
  { run: processArchiveBackfills, intervalMs: 5000, code: "archive_backfill_routing_failed", title: "Не удалось подготовить публикацию истории", component: "telegram" },
  { run: processArchiveChannelRouting, intervalMs: 5000, code: "archive_channel_routing_failed", title: "Не удалось подготовить публикации в каналы", component: "telegram" },
  { run: processTopicDeliveries, intervalMs: 1000, code: "topic_delivery_failed", title: "Доставка в темы остановилась", component: "telegram" },
  { run: (signal?: AbortSignal) => processKickInbox(signal ?? new AbortController().signal), intervalMs: 1000, code: "kick_inbox_failed", title: "Не удалось обработать сохранённый Kick-чат", component: "kick" },
  { run: processPublicReposts, code: "public_repost_failed", title: "Не удалось обработать повторную публикацию", component: "telegram" },
  { run: processDownloadQueue, code: "download_queue_failed", title: "Очередь загрузок остановилась", component: "downloader" },
  { run: ensureEventSubConnected, code: "twitch_eventsub_socket_failed", title: "Соединение Twitch EventSub прервано", component: "twitch-eventsub" },
  { run: ensureChatConnected, code: "twitch_chat_connect_failed", title: "Twitch-чат недоступен", component: "twitch-chat" },
  { run: pollTwitchStreams, code: "twitch_poll_failed", title: "Не удалось проверить Twitch-стримы", component: "twitch" },
  { run: () => cleanupExpiredChatMessages(), code: "chat_cleanup_failed", title: "Не удалось очистить старые сообщения", component: "database" },
];

export async function runWorker(signal: AbortSignal): Promise<void> {
  const events = await prisma.archiveEvent.findMany();
  const baseline = { kick: kickChannels, wtv: wtvChannels };
  const activeEvents = events.filter(event => !event.supersededAt);
  const { sources, disabled } = await platformCollectionPlan(baseline, activeAccounts(activeEvents, new Date()));
  const kick = new KickRoster(sources.kick, disabled.kick);
  const twitch = await refreshTwitchCollection(twitchChannels, true, twitchEventAccounts(activeEvents));
  configureWtvSources({ wtv: sources.wtv, twitch }, eventWtvWindows(events));
  updateWtvSources(sources.wtv, disabled.wtv);
  console.log(JSON.stringify({ component: "worker", event: "collector_sources",
    kick: sources.kick.map(source => source.login), wtv: sources.wtv.map(source => source.login), twitch }));
  await recoverInterruptedDownloadJobs();
  let stopped = Promise.resolve();
  const stop = () => { stopped = stopTwitchConnections(); };
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  const workerTasks = [...tasks, { run: async () => {
    const now = new Date();
    const events = await prisma.archiveEvent.findMany({
      where: { startsAt: { lte: now }, supersededAt: null, OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
      select: { startsAt: true, endsAt: true, roster: true },
    });
    const plan = await platformCollectionPlan(baseline, activeAccounts(events, now));
    kick.update(plan.sources.kick, plan.disabled.kick);
    updateWtvSources(plan.sources.wtv, plan.disabled.wtv);
    await plan.markApplied({ kick: kick.isApplied, wtv: wtvCollectionApplied });
  }, code: "platform_collection_apply_failed", title: "Не удалось применить настройки сбора Kick и w.tv", component: "worker" }, { run: async () => {
    const now = new Date();
    const activeEvents = await prisma.archiveEvent.findMany({
      where: { startsAt: { lte: now }, supersededAt: null, OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
      select: { startsAt: true, endsAt: true, roster: true },
    });
    updateTwitchSourcesForSessionCleanup(await refreshTwitchCollection(twitchChannels, false, twitchEventAccounts(activeEvents, now)));
  }, code: "twitch_collection_apply_failed", title: "Не удалось применить настройки сбора Twitch", component: "twitch" }];
  await Promise.all([runPolls(workerTasks, workerTasks.length, signal), pollWtvStreams(signal),
    runKickCollector(signal, { channels: sources.kick.map(source => source.login), roster: kick }).catch(error => {
      if (!signal.aborted) logServiceAlert({ code: "kick_collector_failed", title: "Сбор Kick остановился", component: "kick", error });
    }),
  ]);
  await stopped;
  await waitForDownloadQueue();
  await prisma.$disconnect();
}
