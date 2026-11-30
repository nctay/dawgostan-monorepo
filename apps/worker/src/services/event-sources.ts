import { eventAccountWindow, eventRosterSchema } from "./archive-event-config.js";

type Sources = { twitch: string[]; wtv: string[]; kick: string[] };
type SourceEvent = { startsAt: Date | null; endsAt: Date | null; roster: unknown };

/** Snapshot once at startup; operator ENV remains the baseline after an event stops. */
export function planCollectorSources(events: SourceEvent[], baseline: Sources, now = new Date()): Sources {
  const sources = { twitch: new Set(baseline.twitch), wtv: new Set(baseline.wtv), kick: new Set(baseline.kick) };
  for (const event of events) {
    if (!event.startsAt || event.startsAt > now || (event.endsAt && event.endsAt <= now)) continue;
    for (const person of eventRosterSchema.parse(event.roster)) for (const account of person.accounts) {
      if ((account.validFrom && new Date(account.validFrom) > now) || (account.validUntil && new Date(account.validUntil) <= now)) continue;
      sources[account.platform].add(account.login);
    }
  }
  if (sources.kick.size > 32) throw new Error("At most 32 Kick sources can be collected by one worker");
  return { twitch: [...sources.twitch], wtv: [...sources.wtv], kick: [...sources.kick] };
}

export function eventWtvWindows(events: SourceEvent[]) {
  return events.flatMap(event => event.startsAt ? eventRosterSchema.parse(event.roster).flatMap(person => person.accounts
    .filter(account => account.platform === "wtv")
    .map(account => ({ externalId: account.externalId, ...eventAccountWindow({ startsAt: event.startsAt!, endsAt: event.endsAt }, account) }))) : []);
}
