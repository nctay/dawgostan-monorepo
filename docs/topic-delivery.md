# Explicit Telegram topic delivery

A caller supplies an allowed `ChatPost`, its stored `Asset`, a deduplication scope, and an explicit `{ chatId, messageThreadId }`. No event roster or historical recovery is implicit. Use `${eventId}:${participantId}` as the scope: the same asset can appear for different participants and destinations, once per tuple `(scope, chatId, messageThreadId, assetId)`.

`apps/worker/src/services/topic-delivery.ts` exports:

- `enqueueTopicDelivery({ scope, destination, chatPostId, assetId })`: returns the durable delivery, or `null` for an ineligible source. Enqueuing sends nothing.
- `processTopicDeliveries(signal?)`: processes currently due work and returns when the remaining work is deferred. Run it in an independent worker loop, about once per second; do not await it from ingestion/downloading or the existing public-channel queue.
- `getTopicDelivery(id)`: returns delivery state, confirmed message IDs, and each outgoing batch's offset, item count, state, and acknowledgements.
- `retryTopicDelivery(id)`: requeues only a known `failed` refusal, keeping confirmed progress. Returns whether it requeued the row.
- `resolveUnknownTopicDelivery(id, { outcome: "sent", messageIds })`: after checking the actual topic, record **all** IDs of the uncertain batch and resume subsequent batches.
- `resolveUnknownTopicDelivery(id, { outcome: "not_sent" })`: after confirming that the request sent nothing, allow that batch to retry. This is refused if the batch already has partial confirmations.

Source permission is checked on enqueue and before every batch, from the explicit post's account and current media state: stored post/asset, matching asset, Telegram storage, no skip-public flag, private streamer, hidden/deleted media, or blocked URL/hash (including every album hash). Another post referencing the same asset does not grant this post permission. Metadata and captions come from the selected post/account. Media use canonical Telegram storage message/file IDs; no download or file upload occurs.

`skipped` means the pinned source became ineligible. A permitted post can reuse that delivery only when `nextFileOffset = 0`, `messageIds` is empty, `hadUncertainOutcome = false`, and there is no sending/delivered/unknown attempt. Enqueue then pins the newly supplied post and changes the same row back to `pending`. Routing anti-joins must allow those reusable skipped rows. Confirmed or uncertain deliveries remain pinned, even after manual reconciliation.

Every request includes the explicit topic ID, including albums, single-item album tails, GIFs, videos and spoilers. There is no fallback to General or another topic. Existing public-channel claims/confirmations are independent.

Each group has a durable shared budget: at most 20 reserved message items in any rolling minute, albums charged by item count, with at least 1.1 seconds between requests. Known refusals also consume that reservation conservatively. Telegram `429/retry_after` pauses the entire group and survives restarts; other groups and the old public channel can continue. Queued work holds no sleep or download slot.

A successful batch stores every returned message ID before progressing. Telegram 4xx responses are known refusals (`429` retries automatically; other refusals await explicit retry). Transport loss, 5xx, incomplete acknowledgements, aborts after dispatch and deadline expiry become `unknown` and require reconciliation. A 30-second request deadline and shutdown signal abort the actual HTTP request. A worker killed before recording an outcome leaves a `sending` reservation; after 120 seconds another processor marks it unknown. Confirmed previous batches remain intact; no uncertain batch or whole album is replayed automatically. There is no exactly-once guarantee.

## Operator command

Run with the worker's existing database/publisher-bot configuration, after migrations/build:

```bash
node apps/worker/dist/scripts/deliver-topic.js enqueue 'event-id:participant-id' '-1001234567890' 42 CHAT_POST_ID ASSET_ID
node apps/worker/dist/scripts/deliver-topic.js process
node apps/worker/dist/scripts/deliver-topic.js status DELIVERY_ID
node apps/worker/dist/scripts/deliver-topic.js retry DELIVERY_ID
node apps/worker/dist/scripts/deliver-topic.js resolve-sent DELIVERY_ID 101,102,103
node apps/worker/dist/scripts/deliver-topic.js resolve-not-sent DELIVERY_ID
```

`process` drains due requests once; deferred work needs another pass or the independent routing worker loop. Check the real topic before either resolve command. Operational alerts use `topic_delivery_unknown`, `topic_delivery_refused`, and `topic_delivery_rate_limited`; IDs/offsets are available through `status` for reconciliation.

## Integration check

Use an isolated PostgreSQL test database; Telegram is a controlled local HTTP server:

```bash
TOPIC_DELIVERY_TEST_DATABASE_URL='postgresql://test-user:test-password@127.0.0.1:5432/topic_delivery_test' \
  pnpm --filter worker exec vitest run src/services/topic-delivery.integration.test.ts
```

Tests apply migrations in a temporary schema, remove that schema afterward, and never send to Telegram. They cover one asset in the old channel and two topics, scoped duplicates, mixed/spoiled albums, GIFs/videos, restart progress, rolling group budget, 429, closed topics, privacy changes, concurrent processors, partial/unknown results, operator reconciliation and HTTP abort/deadline behavior.

Telegram references: [copyMessage topic parameter](https://core.telegram.org/bots/api#copymessage), [group sending limits](https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this).
