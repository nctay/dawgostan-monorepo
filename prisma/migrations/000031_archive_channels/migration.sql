CREATE TYPE "ArchiveChannelStatus" AS ENUM ('idle', 'active', 'finished', 'disabled');

CREATE TABLE "archive_channels" (
    "chatId" TEXT PRIMARY KEY,
    "title" TEXT NOT NULL,
    "username" TEXT,
    "status" "ArchiveChannelStatus" NOT NULL DEFAULT 'idle',
    "revision" INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE "archive_channel_sources" (
    "id" TEXT PRIMARY KEY,
    "chatId" TEXT NOT NULL REFERENCES "archive_channels"("chatId") ON DELETE CASCADE ON UPDATE CASCADE,
    "streamerId" TEXT NOT NULL REFERENCES "streamers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3),
    "retiredAt" TIMESTAMP(3)
);

CREATE INDEX "archive_channel_sources_chatId_streamerId_startsAt_idx"
    ON "archive_channel_sources" ("chatId", "streamerId", "startsAt");
CREATE UNIQUE INDEX "archive_channel_sources_open_key"
    ON "archive_channel_sources" ("chatId", "streamerId")
    WHERE "endsAt" IS NULL;
