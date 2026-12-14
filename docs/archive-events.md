# Archive events

An archive event sends permitted stored chat media to existing participant topics or a broadcast channel. The worker image includes the melharucos personal channel manifest at `/app/apps/worker/config/melharucos-channel.json`.

Configure validates IDs, platforms, normalized logins, participant/topic uniqueness, UTC account intervals and the exact platform API identity. Twitch uses its numeric user ID; Kick uses `kick:<channel.id>`; W.tv uses `wtv:<profile.userId>`. It also reads the forum and the publisher bot's membership, requiring topic administration. It creates no Telegram topics and sends no messages. Telegram has no read-only API to enumerate/check existing topic IDs: use the already verified manifest; a missing/closed topic produces an explicit delivery failure, with no fallback to General.

`start` records the database's current UTC time once. Repeating configure or start keeps the first start, participant IDs, destination bindings and delivered claims. No historical import is performed. The caption matches the current archive, with Kick authors written as `#user_k_<name>`.

Stop records the first database cutoff once; repeat stop preserves it, and the same event ID cannot reopen. Routing reads the saved window each poll, so messages at or after stop are excluded immediately. Already accepted media whose original message time is within the window may finish downloading and publishing afterward. Closed event windows remain drainable; there is no recovery command.

The worker refreshes Twitch sources during operation. W.tv and Kick collector changes require a restart. The worker combines active-event accounts with the `TWITCH_CHANNELS`, `WTV_CHANNELS` and `KICK_CHANNELS` baseline, separately for each platform. A shared baseline source remains after stop. Event-only Twitch sources leave at the next configuration refresh. Event-only W.tv and Kick sources leave after a restart. The worker logs the resulting `collector_sources` snapshot. Neither global `Streamer.enabled` nor ENV is rewritten. The original public and deleted-message channels publish only sources in these platform-specific ENV lists; event-only sources go to their event topics. A source in both lists publishes independently to both destinations. All destinations share the same canonical storage. Kick's durable inbox continues draining even when the new socket roster is empty. Accepted pending W.tv links inside the saved event/account window survive cleanup even for baseline sources; after their collector or original session retires, they drain independently without collecting new pages.

For an edit, export/modify a copy of the manifest and configure it with the same event ID. Active participant topic IDs and the group are immutable. Accounts cannot change participants after activation. New accounts default to the edit time; explicit `validFrom` must not import past messages. Omitted accounts/participants are retained with a `validUntil` retirement timestamp. Old binding intervals remain available for late downloads. An account's saved interval cannot be rewritten or reopened; use a new event ID for a new run. Display names and verified login renames may change. Restart the worker after an edit that changes the W.tv or Kick collectors.

Routing uses each post's exact platform/external ID and original `postedAt` in `[max(start, validFrom), min(stop, validUntil))`. Session start/status does not determine event membership; existing ingestion still enforces live/offline grace and chat filters. A bounded database reconciliation query finds every eligible stored reference, including shared downloads and URL/hash reuse. Privacy, skip-public, hidden/deleted and blocked-media filters run before selecting a post/caption. `nctay` remains private. The old channel's 48-hour claims are independent.

The delivery scope is `<event ID>:<participant ID>`; one Asset appears once in that participant's topic per event, while another participant can publish the same Asset. An unsent privacy cancellation can select a later permitted source; confirmed/uncertain deliveries remain pinned. Routing, topic delivery and Kick inbox processing run independently about once per second, so Telegram throttling does not hold ingestion/downloading. See [topic delivery](topic-delivery.md) for rate limits, retries, unknown results and manual reconciliation. `status` prints the saved configuration, boundaries and delivery counts by state.

Integration check (isolated PostgreSQL schemas; controlled media/Telegram endpoints):

```bash
EVENT_ROUTING_TEST_DATABASE_URL='postgresql://test-user:test-password@127.0.0.1:5432/event_test' \
  pnpm --filter worker exec vitest run src/services/archive-event.integration.test.ts src/services/event-routing.integration.test.ts
pnpm --filter worker exec vitest run src/services/event-sources.test.ts src/worker-loop.test.ts
```


## Public channel feed

An event can target a public broadcast channel: set every participant's `messageThreadId` to `0`. This is a database key for the root feed, never a Telegram thread ID; outgoing Telegram requests omit `message_thread_id`. Mixed root/topic manifests are rejected. The publisher must have `can_post_messages` in the channel. Root feeds deduplicate Assets across all participants using one `<event ID>:channel` scope. The original ENV public channel remains independent.

The global ignored-author list also blocks `ReYohoho` case-insensitively at ingestion and before queued public/event/deleted-chat publication. A shared file can still be published when a permitted author independently submitted it.

## Personal channel

Set `personalChannel: true` on the sole participant in a root feed, as in `apps/worker/config/melharucos-channel.json`. Its captions omit the streamer hashtag and retain the date, sender and message text. Pending deliveries follow the selected ChatPost's `postedAt`, with stable ID tie breaks. Scheduled older posts and unfinished albums hold later queued posts; failed or uncertain deliveries hold the personal feed until reconciled. Other destinations keep their independent ordering and captions. This orders known delivery intents; a media download that finishes after newer posts were already delivered cannot reorder Telegram history.

Historical copies can use the same delivery scope and canonical Telegram media, with future `nextAttemptAt` values to pace the backlog. The saved per-channel rate budget still applies. History transfer does not require downloading or transcoding the media again.

## Migrating the existing public destinations

Run the following inside the production checkout. The check verifies the current source IDs and the publisher's rights in both channels.

```bash
docker compose -f docker-compose.prod.yml exec -T worker node apps/worker/dist/scripts/migrate-publication.js check
docker compose -f docker-compose.prod.yml exec -T worker node apps/worker/dist/scripts/migrate-publication.js apply <fingerprint>
```

Dawgostan retains its existing public queue. The personal channel retains its delivery IDs, captions and order. The rollback command returns both channels to their legacy configuration.

```bash
docker compose -f docker-compose.prod.yml exec -T worker node apps/worker/dist/scripts/migrate-publication.js rollback
```

## Publishing saved media

In the admin bot, use `/history @channel YYYY-MM-DD YYYY-MM-DD` with inclusive Moscow dates. Optionally add account selectors such as `twitch:melharucos`. The preview shows the destination, selected accounts and number of unique media items. Confirm to queue that selection. Use `/history` to see progress, pause or resume a job.
