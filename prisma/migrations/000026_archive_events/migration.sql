CREATE TABLE "archive_events" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "roster" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "archive_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "archive_events_window_check" CHECK ("endsAt" IS NULL OR ("startsAt" IS NOT NULL AND "endsAt" >= "startsAt"))
);
