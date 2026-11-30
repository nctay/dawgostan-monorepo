-- CreateEnum
CREATE TYPE "TopicDeliveryStatus" AS ENUM ('pending', 'sending', 'delivered', 'failed', 'unknown', 'skipped');

-- CreateTable
CREATE TABLE "topic_deliveries" (
    "id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "messageThreadId" INTEGER NOT NULL,
    "assetId" TEXT NOT NULL,
    "chatPostId" TEXT NOT NULL,
    "status" "TopicDeliveryStatus" NOT NULL DEFAULT 'pending',
    "nextAttemptAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "nextFileOffset" INTEGER NOT NULL DEFAULT 0,
    "hadUncertainOutcome" BOOLEAN NOT NULL DEFAULT false,
    "messageIds" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "topic_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "topic_delivery_attempts" (
    "id" TEXT NOT NULL,
    "deliveryId" TEXT NOT NULL,
    "fileOffset" INTEGER NOT NULL,
    "itemCount" INTEGER NOT NULL,
    "status" "TopicDeliveryStatus" NOT NULL DEFAULT 'sending',
    "messageIds" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "lastError" TEXT,

    CONSTRAINT "topic_delivery_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "topic_delivery_groups" (
    "chatId" TEXT NOT NULL,
    "nextSendAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "topic_delivery_groups_pkey" PRIMARY KEY ("chatId")
);

-- CreateIndex
CREATE INDEX "topic_deliveries_status_nextAttemptAt_idx" ON "topic_deliveries"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "topic_deliveries_scope_chatId_messageThreadId_assetId_key" ON "topic_deliveries"("scope", "chatId", "messageThreadId", "assetId");

-- CreateIndex
CREATE INDEX "topic_delivery_attempts_deliveryId_startedAt_idx" ON "topic_delivery_attempts"("deliveryId", "startedAt");

-- CreateIndex
CREATE INDEX "topic_delivery_attempts_startedAt_idx" ON "topic_delivery_attempts"("startedAt");

-- AddForeignKey
ALTER TABLE "topic_deliveries" ADD CONSTRAINT "topic_deliveries_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "topic_deliveries" ADD CONSTRAINT "topic_deliveries_chatPostId_fkey" FOREIGN KEY ("chatPostId") REFERENCES "chat_posts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "topic_delivery_attempts" ADD CONSTRAINT "topic_delivery_attempts_deliveryId_fkey" FOREIGN KEY ("deliveryId") REFERENCES "topic_deliveries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

