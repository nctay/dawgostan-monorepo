import { prisma } from "../prisma.js";
import { enqueueTopicDelivery, getTopicDelivery, processTopicDeliveries, resolveUnknownTopicDelivery, retryTopicDelivery } from "../services/topic-delivery.js";

const [command, ...args] = process.argv.slice(2);
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());

try {
  let result: unknown;
  if (command === "enqueue" && args.length === 5) {
    const [scope, chatId, threadId, chatPostId, assetId] = args as [string, string, string, string, string];
    result = await enqueueTopicDelivery({ scope, destination: { chatId, messageThreadId: Number(threadId) }, chatPostId, assetId });
  } else if (command === "process" && args.length === 0) {
    await processTopicDeliveries(controller.signal);
    result = { processed: true };
  } else if (command === "status" && args.length === 1) {
    result = await getTopicDelivery(args[0]!);
  } else if (command === "retry" && args.length === 1) {
    result = { retried: await retryTopicDelivery(args[0]!) };
  } else if (command === "resolve-sent" && args.length === 2) {
    result = { resolved: await resolveUnknownTopicDelivery(args[0]!, { outcome: "sent", messageIds: args[1]!.split(",").map(Number) }) };
  } else if (command === "resolve-not-sent" && args.length === 1) {
    result = { resolved: await resolveUnknownTopicDelivery(args[0]!, { outcome: "not_sent" }) };
  } else {
    throw new Error("Usage: deliver-topic.js enqueue <scope> <chatId> <threadId> <chatPostId> <assetId> | process | status <id> | retry <id> | resolve-sent <id> <messageIdsCSV> | resolve-not-sent <id>");
  }
  console.log(JSON.stringify(result, null, 2));
} finally {
  await prisma.$disconnect();
}
