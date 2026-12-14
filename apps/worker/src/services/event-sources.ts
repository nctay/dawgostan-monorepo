import { eventAccountWindow, eventRosterSchema } from "./archive-event-config.js";

type Sources = { twitch: string[]; wtv: string[]; kick: string[] };
type SourceEvent = { startsAt: Date | null; endsAt: Date | null; roster: unknown };

export function activeAccounts(events: SourceEvent[], now: Date) {
  return events.flatMap(event => {
    if (!event.startsAt || event.startsAt > now || (event.endsAt && event.endsAt <= now)) return [];
    return eventRosterSchema.parse(event.roster).flatMap(person => person.accounts.filter(account =>
      (!account.validFrom || new Date(account.validFrom) <= now) && (!account.validUntil || new Date(account.validUntil) > now)));
  });
}

export function twitchEventAccounts(events: SourceEvent[], now = new Date()) {
  return activeAccounts(events, now).filter(account => account.platform === "twitch");
}

export function planCollectorSources(events: SourceEvent[], baseline: Sources, now = new Date()): Sources {
  const sources = { twitch: new Set(baseline.twitch), wtv: new Set(baseline.wtv), kick: new Set(baseline.kick) };
  for (const account of activeAccounts(events, now)) sources[account.platform].add(account.login);
  if (sources.kick.size > 32) throw new Error("At most 32 Kick sources can be collected by one worker");
  return { twitch: [...sources.twitch], wtv: [...sources.wtv], kick: [...sources.kick] };
}

export function eventWtvWindows(events: SourceEvent[]) {
  return events.flatMap(event => event.startsAt ? eventRosterSchema.parse(event.roster).flatMap(person => person.accounts
    .filter(account => account.platform === "wtv")
    .map(account => ({ externalId: account.externalId, ...eventAccountWindow({ startsAt: event.startsAt!, endsAt: event.endsAt }, account) }))) : []);
}
