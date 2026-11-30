# Platform account identity

`Streamer.platform` scopes both `login` and the existing `twitchUserId` external-ID field. Existing Twitch IDs stay unchanged; W.tv keeps `wtv:<channelId>`. New Kick adapters use `kick:<accountId>`. Upserts use platform plus external ID. A different account claiming an occupied login fails rather than taking ownership of its archive.

Migration `000023_stream_platform_identity` defaults existing rows to Twitch and marks existing `wtv:` IDs as W.tv. It changes no primary IDs, history, foreign keys, settings or media IDs. Old login upserts may already have overwritten account identity. The migration preserves those rows and does not infer a historical owner.

Run the read-only review before and after deployment, using the configured database environment:

```bash
node apps/worker/dist/scripts/report-platform-identity.js > platform-identity-review.json
```

The report works with both schemas. It lists configured Twitch/W.tv login overlaps, every historical account needing ownership review, and source evidence that disagrees with the account's current platform. Matching source evidence does not prove that an older account ID was never overwritten. Resolve historical ambiguity only from independent evidence; do not merge or reassign history by login.

Incoming chat should specify `platform` and may supply `streamerExternalId` to constrain the account lookup. Legacy callers with a `wtv:` message ID retain W.tv lookup compatibility. Twitch message IDs remain unchanged. New non-Twitch media IDs include the platform and external account ID. W.tv resolves old message IDs only against history belonging to the same account, so an old replay stays a duplicate while an identical ID on another account is independent.

Bots append `(W.tv)` or `(Kick)` to non-Twitch streamer names. Private exclusions continue to apply to the raw login on every platform; `nctay` is always included in the private set.

## Migration validation

Validated on isolated PostgreSQL 16, using synthetic data, not production data. Created a database at migration 22, seeded Twitch, W.tv and deliberately ambiguous history, dumped it with `pg_dump`, restored into a separate database, then applied migration 23. No tables, databases or volumes were deleted or recreated as a migration step.

Compared complete row JSON before and after, excluding only the new platform column. All rows and relationships matched: 3 streamers, 3 sessions, 2 ChatPosts, 1 Asset, 1 DownloadJob, and 1 row each in message owners, pending messages, redirects, chat buffer and deleted messages. Platform backfill was Twitch/W.tv/W.tv as expected. The read-only report worked before and after migration, reported all 3 historical accounts for review, identified the mixed-source fixture, and listed the configured login overlap. See [the synthetic report](validation/platform-identity-seeded-report.json).

The real PostgreSQL integration test uses incoming Twitch/W.tv status and chat, then checks the normal archive and queue. It covers shared logins, shared message IDs, platform-isolated status and cleanup, legacy replay deduplication, cross-account ID reuse, private `nctay`, and refusal to transfer history to a replacement account. Existing Twitch/W.tv recovery and delivery tests remain applicable.
