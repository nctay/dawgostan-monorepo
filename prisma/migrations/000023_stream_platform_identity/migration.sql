BEGIN;

CREATE TYPE "StreamPlatform" AS ENUM ('twitch', 'wtv', 'kick');
ALTER TABLE "streamers" ADD COLUMN "platform" "StreamPlatform" NOT NULL DEFAULT 'twitch';
-- This is the existing external-ID namespace, not a guess based on a login.
UPDATE "streamers" SET "platform" = 'wtv' WHERE "twitchUserId" LIKE 'wtv:%';
DROP INDEX "streamers_login_key";
DROP INDEX "streamers_twitchUserId_key";
CREATE UNIQUE INDEX "streamers_platform_login_key" ON "streamers"("platform", "login");
CREATE UNIQUE INDEX "streamers_platform_twitchUserId_key" ON "streamers"("platform", "twitchUserId");

COMMIT;
