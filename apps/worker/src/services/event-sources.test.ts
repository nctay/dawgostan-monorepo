import { expect, it } from "vitest";
import { planCollectorSources } from "./event-sources.js";

it("unions active event accounts with each platform baseline and removes only event sources at stop", () => {
  const baseline = { twitch: ["baseline", "shared"], wtv: ["constant"], kick: ["always"] };
  const event = { startsAt: new Date("2026-11-30T12:00:00Z"), endsAt: null, roster: [
    { id: "alice", name: "Alice", messageThreadId: 11, accounts: [
      { platform: "twitch", externalId: "123", login: "shared" },
      { platform: "twitch", externalId: "124", login: "eventonly" },
      { platform: "wtv", externalId: "wtv:456", login: "eventwtv" },
      { platform: "kick", externalId: "kick:789", login: "eventkick" },
      { platform: "twitch", externalId: "125", login: "retired", validUntil: "2026-11-30T12:30:00Z" },
    ] },
  ] };
  expect(planCollectorSources([event], baseline, new Date("2026-11-30T12:45:00Z"))).toEqual({
    twitch: ["baseline", "shared", "eventonly"], wtv: ["constant", "eventwtv"], kick: ["always", "eventkick"],
  });
  expect(planCollectorSources([{ ...event, endsAt: new Date("2026-11-30T13:00:00Z") }], baseline, new Date("2026-11-30T13:00:00Z"))).toEqual(baseline);
  expect(planCollectorSources([event], baseline, new Date("2026-11-30T11:00:00Z"))).toEqual(baseline);
  expect(baseline).toEqual({ twitch: ["baseline", "shared"], wtv: ["constant"], kick: ["always"] });
});
