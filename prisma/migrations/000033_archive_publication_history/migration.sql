CREATE TYPE "ArchiveChannelLegacy" AS ENUM ('original', 'personal');
ALTER TABLE archive_channels
    ADD COLUMN "legacy" "ArchiveChannelLegacy",
    ADD COLUMN "legacyActive" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "legacyEventId" TEXT;
CREATE UNIQUE INDEX archive_channels_legacyEventId_key ON archive_channels ("legacyEventId");

CREATE TYPE "ArchiveBackfillStatus" AS ENUM ('active', 'paused', 'completed', 'cancelled');
CREATE TABLE archive_backfills (
    id TEXT PRIMARY KEY,
    "chatId" TEXT NOT NULL REFERENCES archive_channels ("chatId") ON UPDATE CASCADE ON DELETE RESTRICT,
    "streamerIds" TEXT[] NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    planned INTEGER NOT NULL,
    status "ArchiveBackfillStatus" NOT NULL DEFAULT 'active',
    enqueuing BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "archive_backfills_chatId_status_idx" ON archive_backfills ("chatId", status);
CREATE TABLE archive_backfill_items (
    "backfillId" TEXT NOT NULL REFERENCES archive_backfills (id) ON UPDATE CASCADE ON DELETE CASCADE,
    "assetId" TEXT NOT NULL,
    PRIMARY KEY ("backfillId", "assetId")
);
ALTER TABLE topic_deliveries ADD COLUMN "backfillId" TEXT REFERENCES archive_backfills (id) ON UPDATE CASCADE ON DELETE SET NULL;
CREATE INDEX "topic_deliveries_backfillId_status_idx" ON topic_deliveries ("backfillId", status);

CREATE VIEW archive_publishable_posts AS
SELECT p.id, p."assetId", p."postedAt", p."authorName", s.id AS "streamerId", s.login, s.platform,
    s."twitchUserId" AS "externalId", a."publicTelegramChatId", a."publicTelegramMessageId"
FROM chat_posts p JOIN stream_sessions session ON session.id = p."streamSessionId"
JOIN streamers s ON s.id = session."streamerId" JOIN assets a ON a.id = p."assetId"
WHERE p.status = 'stored' AND NOT p."skipTelegramPublic"
    AND a.status = 'stored' AND a.visibility = 'public' AND a."deletedAt" IS NULL
    AND a."storageProvider" = 'telegram' AND a."telegramChatId" IS NOT NULL AND a."telegramChatId" <> '' AND a."telegramMessageId" > 0
    AND NOT EXISTS (SELECT FROM blocked_media b WHERE b."sourceAssetId" = a.id
        OR b."normalizedUrl" IN (p."normalizedUrl", a."normalizedUrl") OR b.sha256 = a.sha256 OR b.sha256 = ANY(a.sha256s));

CREATE FUNCTION archive_routable_posts(destination TEXT, route TEXT, thread INTEGER, historical BOOLEAN)
RETURNS SETOF archive_publishable_posts LANGUAGE SQL STABLE AS $$
    SELECT p.* FROM archive_publishable_posts p
    WHERE (NOT historical OR p."publicTelegramChatId" IS DISTINCT FROM destination
        OR coalesce(p."publicTelegramMessageId", 0) <= 0)
        AND NOT EXISTS (SELECT FROM topic_deliveries d WHERE (d.scope = route OR historical) AND d."chatId" = destination
            AND d."messageThreadId" = thread AND d."assetId" = p."assetId"
            AND NOT (d.status = 'skipped' AND (NOT d."destinationRetired" OR d.scope = 'archive-channel'
                OR EXISTS (SELECT FROM archive_channels ch WHERE ch."chatId" = destination AND ch."legacyActive"
                    AND route = ch."legacyEventId" || ':channel'))
              AND d."nextFileOffset" = 0 AND cardinality(d."messageIds") = 0 AND NOT d."hadUncertainOutcome"
              AND NOT EXISTS (SELECT FROM topic_delivery_attempts attempt WHERE attempt."deliveryId" = d.id
                  AND attempt.status IN ('sending', 'delivered', 'unknown'))));
$$;
