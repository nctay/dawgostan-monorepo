import { readFile } from "node:fs/promises";
import { prisma } from "../prisma.js";
import { configureArchiveEvent, getArchiveEvent, startArchiveEvent, stopArchiveEvent, switchArchiveEventToChannel } from "../services/archive-events.js";

const [command, argument, ...extra] = process.argv.slice(2);
try {
  if (!argument || (command === "switch-channel" ? extra.length !== 1 : extra.length > 0)) throw new Error("Usage: configure-event.js configure <manifest.json> | start <id> | stop <id> | status <id> | switch-channel <id> <channel-id>");
  let event;
  if (command === "configure") event = await configureArchiveEvent(JSON.parse(await readFile(argument, "utf8")));
  else if (command === "start") event = await startArchiveEvent(argument);
  else if (command === "stop") event = await stopArchiveEvent(argument);
  else if (command === "switch-channel") event = await switchArchiveEventToChannel(argument, extra[0]!);
  else if (command === "status") event = await getArchiveEvent(argument);
  else throw new Error("Usage: configure-event.js configure <manifest.json> | start <id> | stop <id> | status <id> | switch-channel <id> <channel-id>");
  const deliveries = await prisma.topicDelivery.groupBy({ by: ["status"], where: { scope: { startsWith: `${event.id}:` } }, _count: true });
  console.log(JSON.stringify({ ...event, deliveries }, null, 2));
  if (command !== "status") console.log("Collector changes require a worker restart (also safe after a repeated command):\ncd /srv/chat-meme-scraper\ndocker compose -f docker-compose.prod.yml restart worker\nRouting uses the saved window immediately; permitted queued media continue to drain after stop.");
} catch (error) {
  console.error(error instanceof Error ? error.message : "Event command failed");
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
