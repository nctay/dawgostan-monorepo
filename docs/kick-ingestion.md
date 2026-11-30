# Kick chat capture

Kick is optional. `KICK_CHANNELS` defaults to an empty string, which starts no Kick collector. It accepts up to 32 comma-separated slugs. The production Compose file forwards the empty default; this change does not enable any channels.

To opt in after deployment and migration, set the desired slugs in the worker's environment, for example:

```dotenv
KICK_CHANNELS="vjlinktopgamer,ozon689games3,gladvalakaspwnz,maddyson"
```

No Kick application credentials or incoming HTTPS endpoint are required. The worker resolves each slug using the website REST API. Channel ID (`kick:<channel.id>` in the existing external-ID field), broadcaster user ID and chatroom ID have separate roles. IDs are resolved dynamically. One outgoing socket subscribes to all healthy chatrooms, using the Centrifugo WSS endpoint returned by Kick under `*.platform.kick.com`, with Origin `https://kick.com`. Guest JWTs and channel playback URLs stay out of logs and persisted capture state.

## Capture and archive flow

The socket callback parses newline JSON and object/string publication envelopes, validates message fields, and applies the shared author, command and supported-URL filters. It never waits for the URL resolver, downloads, ffmpeg or Telegram.

Only URL candidates enter the durable `kick_chat_inbox`. In-memory candidates are capped at 256 messages, with 16 KiB text per message; a frame is capped at 2 MiB. Every 100 ms, one transaction stores the candidate batch and per-channel watermark. Plain chat changes the batched watermark, without creating an individual chat row. An advisory lock serializes capture commits; the transaction has a 5-second deadline and a 4-second SQL statement limit.

The durable pending inbox is capped at 10,000 candidates. Database failure, a full inbox or memory overflow freezes checkpoint advancement, emits an event and reconnects with backoff. Captured memory stays available for retry; unread frames require bounded REST catchup. Persistent database outage plus a process crash can exceed REST history. This transport provides no end-to-end replay guarantee.

`processKickInbox(signal)` (exported from `services/kick.ts`) reads one global batch of four inbox rows independently of the active socket roster, with overlapping calls sharing the same batch. The worker can keep polling it after event stop and restart even when no Kick channels remain active. This consumer calls the shared ingestion path with the session pinned at trusted capture. A queue delay does not discard captured media after that session ends. The new-source cutoff below does not apply to already durable inbox rows. Resolvers receive a 15-second deadline and the worker abort signal. Failed/retry rows wait 30 seconds; completed payloads are removed after 24 hours. Normal ChatPost/Asset/DownloadJob logic owns URL deduplication and downloader processing. Both reused stored assets and newly finished downloads queue per-post public copies for the existing delivery worker. A permitted viewer joining a pending download can publish it even when the original viewer used `!skip_tg`; the permitted post supplies the caption. Inbox processing does not synchronously call Telegram. Platform/account-scoped message IDs, `!skip_tg`, private streamers (including `nctay`), shared ignored authors and commands apply.

Shutdown stops socket input, aborts REST/resolvers and waits for in-flight capture followed by a final bounded flush. It leaves unfinished durable inbox rows for restart. If the final DB write fails, `shutdown_capture_failed` reports the failure and the prior checkpoint remains the recovery boundary.

## Status and grace

Status is read at startup and every 30 seconds, with a 10-second HTTP deadline. HTTP429/5xx has at most two retries, exponential delay and bounded Retry-After (maximum 30 seconds). A valid response must explicitly supply channel/chatroom IDs and `livestream`; `livestream: null` means observed offline. Missing or malformed live data, HTTP failures and invalid JSON mean `unknown`, preserving the last successful observation timestamp.

The last successful status is usable for at most two minutes. After that, new socket/history capture and checkpoint advancement pause until a successful observation. An open session receives an **inferred** end at the last successful check plus two minutes, while the account remains `unknown`. A stale persisted online status is treated the same way after restart. A valid offline observation sets an end once; an old observation cannot grant a fresh grace period after restart.

Observed offline sessions admit messages until 30 minutes after their end. A reconnect within that grace continues the session. If the live ID changes between successful polls without a sampled offline status, the prior successful observation bounds the same 30-minute grace; the original session start remains unchanged. A longer observation gap starts a new session for the new live ID. Expired grace sessions become ended. Already durably captured candidates retain their original session and source timestamp.

## Reconnect and bounded catchup

Connect/subscribe/refresh commands require matching acknowledgements within 10 seconds. The client answers negotiated JSON ping/pong and reconnects on heartbeat silence, server disconnect/unsubscribe, command/refresh failures or socket errors. A missing/zero negotiated ping disables the heartbeat watchdog. Token refresh runs before the shorter of the guest JWT expiry and negotiated TTL. Reconnect backoff grows from one second to 30 seconds, with jitter.

Each collector activation records a capture-start timestamp. A cold start ignores all socket/REST messages with an older source timestamp, and clamps an old persisted watermark to this new boundary. It does not import history from a previous process or event gap. REST after subscription may fill only the startup race and bounded reconnect gaps inside this activation. Source timestamps are compared exactly; second-resolution timestamps before the exact cutoff are skipped during the first partial second.

Before opening a new socket, capture freezes checkpoint advancement and snapshots the durable watermark. It subscribes to every feed before starting REST history. Live URL candidates can be committed during catchup, but cannot move the checkpoint past that snapshot until catchup completes. Thus a newer live frame cannot conceal an unread disconnect gap.

History uses `/api/v2/channels/{channel.id}/messages` and its cursor, at most eight pages per feed. It stops at exact watermark ID equality, exhaustion/repeated cursor, the page bound, or a page older than the saved timestamp. UUID IDs are opaque and are never compared lexicographically. If a previous watermark is missing, or bootstrap hits the page limit/repeated cursor before reaching its activation boundary or exhausting history, `catchup_gap` increments `gapCount`/`lastGapAt`; the inspected window is committed and capture continues. Both complete and gap logs include the stop `reason` (`watermark`, `time_boundary`, `exhausted`, `repeated_cursor`, or `page_limit`). Bootstrap inspects only messages at or after this activation and reports `bootstrap: true` and `captureFrom`. Older persisted message IDs cannot move that boundary backwards. Historical recovery #16 is outside this launch and remains disabled by the owner's instruction.

The internal website API is unsupported and can change. Centrifugo acknowledgements observed from Kick supply no usable history offset/epoch, so WebSocket replay is not assumed. See [the protocol](https://centrifugal.dev/docs/transports/client_protocol) and [server recovery requirements](https://centrifugal.dev/docs/server/history_and_recovery).

## Verification and operations

Events distinguish `connected`, `subscribed`, `socket_health` (publication count, transport silence and acknowledged subscriptions), `status_failed`/`status_stale`, `token_refreshed`, `heartbeat_timeout`, `capture_committed`, `capture_backpressure`, `capture_failed`, `inbox_retry`, `catchup_complete`/`catchup_failed`/`catchup_gap`, reconnect and shutdown. Upstream bodies, error messages, tokens and signed URLs are not emitted by Kick transport logging. Monitor pending inbox count/oldest capture age and persistent gap counters alongside normal download/delivery queues.

Focused tests use a dedicated PostgreSQL database and controlled HTTP/WebSocket fixtures:

```bash
DATABASE_URL="$KICK_TEST_DATABASE_URL" pnpm db:migrate
pnpm db:generate
pnpm turbo run build --filter=worker^...
KICK_TEST_DATABASE_URL="postgresql://.../isolated_kick_test" \
  pnpm --filter worker exec vitest run src/services/kick.integration.test.ts src/worker-loop.test.ts
pnpm --filter worker typecheck
pnpm --filter worker build
```

Use a disposable test database, never production. The tests exercise durable inbox/jobs, cold-start cutoff versus old persisted watermarks/history, independent inbox draining with an empty source roster, restart and delayed processing, offline/grace/status failure, the pre-disconnect watermark race, database rollback, bounded burst recovery, account/message collisions, privacy, token renewal, pings/watchdog, command timeouts, unsafe descriptors and HTTP429.

The reproducible read-only VPS/parser measurement is documented in [Kick chat load](kick-chat-load.md). Parser/filter throughput excludes PostgreSQL, resolver, download, ffmpeg, NSFW and Telegram. It must not be used as archive throughput. Actual media saturation and long soak beyond the guest TTL remain deployment checks; no configured channels are enabled by the test suite.
