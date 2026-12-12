import { z } from "zod";

export const eventIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const timestamp = z.string().datetime();
const accountSchema = z.object({
  platform: z.enum(["twitch", "wtv", "kick"]), externalId: z.string().min(1).max(160),
  login: z.string().regex(/^[a-z0-9_-]{1,128}$/), validFrom: timestamp.optional(), validUntil: timestamp.optional(),
}).strict().superRefine((account, ctx) => {
  const validId = account.platform === "twitch" ? /^\d+$/.test(account.externalId)
    : account.platform === "kick" ? /^kick:[a-zA-Z0-9_-]{1,128}$/.test(account.externalId)
    : /^wtv:[a-zA-Z0-9_-]{1,128}$/.test(account.externalId);
  if (!validId) ctx.addIssue({ code: "custom", message: "externalId must use the platform's canonical ID" });
  if (account.validFrom && account.validUntil && +new Date(account.validUntil) <= +new Date(account.validFrom)) {
    ctx.addIssue({ code: "custom", message: "validUntil must follow validFrom" });
  }
});
export const eventRosterSchema = z.array(z.object({
  id: eventIdSchema, name: z.string().trim().min(1).max(128), messageThreadId: z.number().int().nonnegative().max(2_147_483_647),
  personalChannel: z.literal(true).optional(),
  accounts: z.array(accountSchema).min(1).max(32),
}).strict()).min(1).max(100).superRefine((roster, ctx) => {
  if (roster.some(p => p.personalChannel) && (roster.length !== 1 || roster[0]!.messageThreadId !== 0)) ctx.addIssue({ code: "custom", message: "A personal channel requires one participant in a root feed" });
  if (roster.some(p => p.messageThreadId === 0) && roster.some(p => p.messageThreadId > 0)) ctx.addIssue({ code: "custom", message: "Choose one channel feed or separate forum topics" });
  const ids = new Set<string>(), topics = new Set<number>(), accounts = new Set<string>(), logins = new Set<string>();
  for (const participant of roster) {
    if (ids.has(participant.id) || (participant.messageThreadId > 0 && topics.has(participant.messageThreadId))) ctx.addIssue({ code: "custom", message: "Participant IDs and topic IDs must be unique" });
    ids.add(participant.id); topics.add(participant.messageThreadId);
    for (const account of participant.accounts) {
      const key = accountKey(account), loginKey = `${account.platform}:${account.login}`;
      if (accounts.has(key) || logins.has(loginKey)) ctx.addIssue({ code: "custom", message: "An account can belong to only one participant" });
      accounts.add(key); logins.add(loginKey);
    }
  }
});
export const archiveEventSchema = z.object({ id: eventIdSchema, name: z.string().trim().min(1).max(128),
  chatId: z.string().regex(/^-100\d+$/), roster: eventRosterSchema }).strict();
export type EventRoster = z.infer<typeof eventRosterSchema>;
export type EventAccount = EventRoster[number]["accounts"][number];
export type ArchiveEventConfig = z.infer<typeof archiveEventSchema>;
export function accountKey(account: EventAccount) { return `${account.platform}:${account.externalId}`; }


export function eventAccountWindow(event: { startsAt: Date; endsAt: Date | null }, account: EventAccount) {
  const startsAt = new Date(Math.max(+event.startsAt, account.validFrom ? +new Date(account.validFrom) : -Infinity));
  const end = Math.min(event.endsAt ? +event.endsAt : Infinity, account.validUntil ? +new Date(account.validUntil) : Infinity);
  return { startsAt, endsAt: Number.isFinite(end) ? new Date(end) : null };
}
