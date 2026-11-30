import { prisma } from "../prisma.js";
import { twitchChannels, wtvChannels } from "../env.js";

// Read-only, and compatible with the schema before and after the platform migration.
try {
  const accounts = await prisma.$queryRaw<Array<{
    streamerId: string; login: string; externalId: string; platform: string; sessionCount: number; evidencePlatforms: string[];
  }>>`
    WITH evidence AS (
      SELECT session."streamerId", CASE
        WHEN session."twitchStreamId" LIKE 'wtv:%' THEN 'wtv'
        WHEN session."twitchStreamId" LIKE 'kick:%' THEN 'kick'
        ELSE 'twitch' END AS platform
      FROM stream_sessions session WHERE session."twitchStreamId" IS NOT NULL
      UNION ALL
      SELECT session."streamerId", CASE
        WHEN COALESCE(post."rawTwitchMessageId", post."twitchMessageId") LIKE 'wtv:%' THEN 'wtv'
        WHEN COALESCE(post."rawTwitchMessageId", post."twitchMessageId") LIKE 'kick:%' THEN 'kick'
        ELSE 'twitch' END
      FROM chat_posts post JOIN stream_sessions session ON session.id = post."streamSessionId"
      WHERE COALESCE(post."rawTwitchMessageId", post."twitchMessageId") IS NOT NULL
    )
    SELECT s.id AS "streamerId", s.login, s."twitchUserId" AS "externalId",
      COALESCE(to_jsonb(s)->>'platform', CASE WHEN s."twitchUserId" LIKE 'wtv:%' THEN 'wtv' ELSE 'twitch' END) AS platform,
      (SELECT count(*)::int FROM stream_sessions WHERE "streamerId" = s.id) AS "sessionCount",
      ARRAY(SELECT DISTINCT platform FROM evidence WHERE "streamerId" = s.id ORDER BY platform) AS "evidencePlatforms"
    FROM streamers s
    WHERE s."createdAt" <= COALESCE((SELECT finished_at FROM _prisma_migrations
      WHERE migration_name = '000023_stream_platform_identity' AND finished_at IS NOT NULL AND rolled_back_at IS NULL
      ORDER BY finished_at LIMIT 1), 'infinity'::timestamptz)
    ORDER BY s.login, s.id
  `;
  const legacyOwnershipReview = accounts.filter(account => account.sessionCount > 0).map(account => ({
    ...account,
    reasons: ["past-login-upserts-cannot-prove-historical-account-owner",
      ...(account.evidencePlatforms.some(platform => platform !== account.platform) ? ["history-source-disagrees-with-current-account"] : [])],
  }));
  console.log(JSON.stringify({
    generatedAt: new Date().toISOString(),
    readOnly: true,
    note: "Evidence can flag mixed sources; it cannot reconstruct account IDs overwritten by old login upserts. No history is reassigned.",
    configuredLoginOverlaps: [...new Set(twitchChannels.filter(login => wtvChannels.includes(login)))],
    legacyOwnershipReview,
  }, null, 2));
} finally {
  await prisma.$disconnect();
}
