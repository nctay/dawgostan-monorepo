BEGIN;

UPDATE archive_events
SET "endsAt" = COALESCE("endsAt", CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
    "supersededAt" = COALESCE("supersededAt", CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
    "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
WHERE (id, "chatId") IN (('nasral', '-1005785858786'), ('nasral-channel', '-1006000391871'))
  AND ("endsAt" IS NULL OR "supersededAt" IS NULL);

UPDATE topic_deliveries
SET "destinationRetired" = true,
    status = CASE WHEN status IN ('pending', 'failed') THEN 'skipped'::"TopicDeliveryStatus" ELSE status END,
    "nextAttemptAt" = CASE WHEN status IN ('pending', 'failed') THEN NULL ELSE "nextAttemptAt" END,
    "lastError" = CASE WHEN status IN ('pending', 'failed') THEN 'NASRAL destination retired' ELSE "lastError" END,
    "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
WHERE (("chatId" = '-1005785858786' AND scope LIKE 'nasral:%')
    OR ("chatId" = '-1006000391871' AND scope = 'nasral-channel:channel'))
  AND (NOT "destinationRetired" OR status IN ('pending', 'failed'));

COMMIT;
