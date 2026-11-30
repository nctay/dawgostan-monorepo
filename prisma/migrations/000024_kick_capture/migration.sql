BEGIN;

CREATE TABLE "kick_capture_channels" (
  "channelId" TEXT NOT NULL PRIMARY KEY,
  "login" TEXT NOT NULL,
  "chatroomId" TEXT NOT NULL,
  "lastMessageId" TEXT,
  "lastMessageAt" TIMESTAMP(3),
  "gapCount" INTEGER NOT NULL DEFAULT 0,
  "lastGapAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "kick_chat_inbox" (
  "channelId" TEXT NOT NULL REFERENCES "kick_capture_channels"("channelId") ON DELETE CASCADE ON UPDATE CASCADE,
  "messageId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL REFERENCES "stream_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "authorName" TEXT NOT NULL,
  "authorId" TEXT,
  "messageText" TEXT NOT NULL,
  "postedAt" TIMESTAMP(3) NOT NULL,
  "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processedAt" TIMESTAMP(3),
  PRIMARY KEY ("channelId", "messageId")
);
CREATE INDEX "kick_chat_inbox_processedAt_nextAttemptAt_idx" ON "kick_chat_inbox"("processedAt", "nextAttemptAt");
CREATE INDEX "kick_chat_inbox_sessionId_idx" ON "kick_chat_inbox"("sessionId");

COMMIT;
