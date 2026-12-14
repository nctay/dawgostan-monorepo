CREATE TABLE "platform_collection_settings" (
    "streamerId" TEXT PRIMARY KEY REFERENCES "streamers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "enabled" BOOLEAN NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "status" "TwitchCollectionStatus" NOT NULL DEFAULT 'pending',
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
