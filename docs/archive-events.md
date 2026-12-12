# Archive events and NASRAL

An archive event sends permitted stored chat media to existing participant topics. NASRAL's public manifest is included in the worker image at `/app/apps/worker/config/nasral.json`: 10 Twitch accounts, four Kick accounts, and the 14 existing topics in `-1005785858786`. It contains no credentials.

Run from `/srv/chat-meme-scraper`, using the worker's existing database, Twitch API and publisher-bot environment. Back up PostgreSQL and apply the additive migration before configuring:

```bash
docker compose -f docker-compose.prod.yml run --rm worker pnpm db:migrate
docker compose -f docker-compose.prod.yml run --rm worker node apps/worker/dist/scripts/configure-event.js configure apps/worker/config/nasral.json
docker compose -f docker-compose.prod.yml run --rm worker node apps/worker/dist/scripts/configure-event.js start nasral
docker compose -f docker-compose.prod.yml restart worker
docker compose -f docker-compose.prod.yml run --rm worker node apps/worker/dist/scripts/configure-event.js status nasral
docker compose -f docker-compose.prod.yml logs --tail=100 worker
```

Configure validates IDs, platforms, normalized logins, participant/topic uniqueness, UTC account intervals and the exact platform API identity. Twitch uses its numeric user ID; Kick uses `kick:<channel.id>`; W.tv uses `wtv:<profile.userId>`. It also reads the forum and the publisher bot's membership, requiring topic administration. It creates no Telegram topics and sends no messages. Telegram has no read-only API to enumerate/check existing topic IDs: use the already verified manifest; a missing/closed topic produces an explicit delivery failure, with no fallback to General.

`start` records the database's current UTC time once. NASRAL has no automatic end. Repeating configure or start keeps the first start, participant IDs, destination bindings and delivered claims. No historical import is performed. The caption matches the current archive, with Kick authors written as `#user_k_<name>`.

Only after the owner asks to end NASRAL:

```bash
docker compose -f docker-compose.prod.yml run --rm worker node apps/worker/dist/scripts/configure-event.js stop nasral
docker compose -f docker-compose.prod.yml restart worker
```

Stop records the first database cutoff once; repeat stop preserves it, and the same event ID cannot reopen. Routing reads the saved window each poll, so messages at or after stop are excluded immediately. Already accepted media whose original message time is within the window may finish downloading and publishing afterward. Closed event windows remain drainable; there is no recovery command.

Collector changes require a worker restart. At startup the worker unions active-event logins with the unchanged `TWITCH_CHANNELS`, `WTV_CHANNELS` and `KICK_CHANNELS` baseline, separately for each platform. A shared baseline source remains after stop; event-only sources disappear on restart. The worker logs the resulting `collector_sources` snapshot. Neither global `Streamer.enabled` nor ENV is rewritten. The original public and deleted-message channels publish only sources in these platform-specific ENV lists; event-only sources go to their event topics. A source in both lists publishes independently to both destinations. Private canonical storage is shared. Kick's durable inbox continues draining even when the new socket roster is empty. Accepted pending W.tv links inside the saved event/account window survive cleanup even for baseline sources; after their collector or original session retires, they drain independently without collecting new pages.

For an edit, export/modify a copy of the manifest and configure it with the same event ID. Active participant topic IDs and the group are immutable. Accounts cannot change participants after activation. New accounts default to the edit time; explicit `validFrom` must not import past messages. Omitted accounts/participants are retained with a `validUntil` retirement timestamp. Old binding intervals remain available for late downloads. An account's saved interval cannot be rewritten or reopened; use a new event ID for a new run. Display names and verified login renames may change. Restart the worker after the edit.

Routing uses each post's exact platform/external ID and original `postedAt` in `[max(start, validFrom), min(stop, validUntil))`. Session start/status does not determine event membership; existing ingestion still enforces live/offline grace and chat filters. A bounded database reconciliation query finds every eligible stored reference, including shared downloads and URL/hash reuse. Privacy, skip-public, hidden/deleted and blocked-media filters run before selecting a post/caption. `nctay` remains private. The old channel's 48-hour claims are independent.

The delivery scope is `<event ID>:<participant ID>`; one Asset appears once in that participant's topic per event, while another participant can publish the same Asset. An unsent privacy cancellation can select a later permitted source; confirmed/uncertain deliveries remain pinned. Routing, topic delivery and Kick inbox processing run independently about once per second, so Telegram throttling does not hold ingestion/downloading. See [topic delivery](topic-delivery.md) for rate limits, retries, unknown results and manual reconciliation. `status` prints the saved configuration, boundaries and delivery counts by state.

Integration check (isolated PostgreSQL schemas; controlled media/Telegram endpoints):

```bash
EVENT_ROUTING_TEST_DATABASE_URL='postgresql://test-user:test-password@127.0.0.1:5432/event_test' \
  pnpm --filter worker exec vitest run src/services/archive-event.integration.test.ts src/services/event-routing.integration.test.ts
pnpm --filter worker exec vitest run src/services/event-sources.test.ts src/worker-loop.test.ts
```


## Public channel feed

NASRAL now targets [the public channel](https://t.me/nasral_chat_meme), configured in `apps/worker/config/nasral-channel.json`. Its active event ID is `nasral-channel`. An event can target a public broadcast channel: set every participant's `messageThreadId` to `0`. This is a database key for the root feed, never a Telegram thread ID; outgoing Telegram requests omit `message_thread_id`. Mixed root/topic manifests are rejected. The publisher must have `can_post_messages` in the channel. Root feeds deduplicate Assets across all participants using one `<event ID>:channel` scope. The original ENV public channel remains independent.

To replace the active NASRAL forum with a fresh channel, add the existing publisher bot as a channel administrator with posting permission, then stop the worker and run:

```bash
docker compose -f docker-compose.prod.yml stop worker
docker compose -f docker-compose.prod.yml run --rm worker node apps/worker/dist/scripts/configure-event.js switch-channel nasral NEW_CHANNEL_ID
docker compose -f docker-compose.prod.yml up -d worker
```

This explicit cutover creates `nasral-channel`, starts it at the same database timestamp that ends and supersedes `nasral`, copies the verified account roster and uses one feed. Old delivered/unknown receipts remain unchanged; all old delivery destinations are marked retired and old pending/failed topic intents are cancelled. Operator reconciliation can record an old uncertain receipt but cannot resume sending to its retired destination. Superseded destinations no longer reconcile. Repeating the same command preserves the first cutover; another destination is rejected. No pre-cutover history is imported. The channel event remains open until the owner stops it with `stop nasral-channel`. Delete the old Telegram group only after verifying delivery to the new channel.

The global ignored-author list also blocks `ReYohoho` case-insensitively at ingestion and before queued public/event/deleted-chat publication. A shared file can still be published when a permitted author independently submitted it.

## Personal channel

Set `personalChannel: true` on the sole participant in a root feed, as in `apps/worker/config/melharucos-channel.json`. Its captions omit the streamer hashtag and retain the date, sender and message text. Pending deliveries follow the selected ChatPost's `postedAt`, with stable ID tie breaks. Scheduled older posts and unfinished albums hold later queued posts; failed or uncertain deliveries hold the personal feed until reconciled. Other destinations keep their independent ordering and captions. This orders known delivery intents; a media download that finishes after newer posts were already delivered cannot reorder Telegram history.

Historical copies can use the same delivery scope and canonical Telegram media, with future `nextAttemptAt` values to pace the backlog. The saved per-channel rate budget still applies. History transfer does not require downloading or transcoding the media again.
