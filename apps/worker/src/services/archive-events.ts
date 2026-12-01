import { Prisma } from "@prisma/client";
import { prisma } from "../prisma.js";
import { verifyEventDestinations } from "./event-verification.js";
import { accountKey, archiveEventSchema, eventIdSchema, eventRosterSchema } from "./archive-event-config.js";

export async function getArchiveEvent(id: string) {
  const event = await prisma.archiveEvent.findUniqueOrThrow({ where: { id: eventIdSchema.parse(id) } });
  return { ...event, roster: eventRosterSchema.parse(event.roster) };
}

export async function configureArchiveEvent(input: unknown) {
  const config = archiveEventSchema.parse(input);
  await verifyEventDestinations(config);
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`archive-event:${config.id}`}))`;
    const previous = await tx.archiveEvent.findUnique({ where: { id: config.id } });
    const now = (await tx.$queryRaw<Array<{ now: Date }>>`SELECT CURRENT_TIMESTAMP AT TIME ZONE 'UTC' AS now`)[0]!.now;
    let roster = config.roster;
    if (previous?.startsAt) {
      if (previous.chatId !== config.chatId) throw new Error("An activated event's chatId is immutable");
      const oldRoster = eventRosterSchema.parse(previous.roster);
      const oldOwners = new Map(oldRoster.flatMap(person => person.accounts.map(account => [accountKey(account), person.id] as const)));
      roster = config.roster.map(person => {
        const old = oldRoster.find(item => item.id === person.id);
        if (old && old.messageThreadId !== person.messageThreadId) throw new Error("An activated participant's topic is immutable; retain its stable ID and destination");
        const accounts = person.accounts.map(account => {
          const owner = oldOwners.get(accountKey(account));
          if (owner && owner !== person.id) throw new Error("An activated account cannot change participant ownership");
          const saved = old?.accounts.find(item => accountKey(item) === accountKey(account));
          if (saved) {
            if ((account.validFrom && account.validFrom !== saved.validFrom) || (account.validUntil && account.validUntil !== saved.validUntil)) throw new Error("Saved account intervals are immutable; omit an account to retire it");
            return { ...saved, login: account.login };
          }
          if (account.validFrom && new Date(account.validFrom) < now) throw new Error("A new account cannot import historical messages");
          return { ...account, validFrom: account.validFrom ?? now.toISOString() };
        });
        for (const saved of old?.accounts ?? []) if (!accounts.some(account => accountKey(account) === accountKey(saved))) {
          accounts.push({ ...saved, validUntil: saved.validUntil ?? now.toISOString() });
        }
        return { ...person, accounts };
      });
      for (const old of oldRoster) if (!roster.some(person => person.id === old.id)) {
        roster.push({ ...old, accounts: old.accounts.map(account => ({ ...account, validUntil: account.validUntil ?? now.toISOString() })) });
      }
      roster = eventRosterSchema.parse(roster);
    }
    return tx.archiveEvent.upsert({ where: { id: config.id },
      create: { ...config, roster: roster as Prisma.InputJsonValue },
      update: { name: config.name, chatId: config.chatId, roster: roster as Prisma.InputJsonValue },
    });
  });
}

export async function startArchiveEvent(id: string) {
  eventIdSchema.parse(id);
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`archive-event:${id}`}))`;
    const event = await tx.archiveEvent.findUniqueOrThrow({ where: { id } });
    if (event.endsAt) throw new Error("A stopped event cannot be restarted; use a new event ID");
    if (!event.startsAt) await tx.$executeRaw`UPDATE archive_events SET "startsAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC', "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC' WHERE id = ${id}`;
    return tx.archiveEvent.findUniqueOrThrow({ where: { id } });
  });
}

export async function stopArchiveEvent(id: string) {
  eventIdSchema.parse(id);
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`archive-event:${id}`}))`;
    const event = await tx.archiveEvent.findUniqueOrThrow({ where: { id } });
    if (!event.startsAt) throw new Error("The event has not started");
    if (!event.endsAt) await tx.$executeRaw`UPDATE archive_events SET "endsAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC', "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC' WHERE id = ${id}`;
    return tx.archiveEvent.findUniqueOrThrow({ where: { id } });
  });
}

/** Explicit destination cutover; old receipts stay immutable and no historical posts are imported. */
export async function switchArchiveEventToChannel(id: string, chatId: string) {
  const previous = await getArchiveEvent(id);
  const nextId = eventIdSchema.parse(`${id}-channel`);
  const config = archiveEventSchema.parse({ id: nextId, name: previous.name, chatId,
    roster: previous.roster.map(person => ({ ...person, messageThreadId: 0 })) });
  await verifyEventDestinations(config);
  return prisma.$transaction(async tx => {
    for (const key of [id, nextId].sort()) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`archive-event:${key}`}))`;
    const old = await tx.archiveEvent.findUniqueOrThrow({ where: { id } });
    const existing = await tx.archiveEvent.findUnique({ where: { id: nextId } });
    if (existing) {
      if (!old.supersededAt || existing.chatId !== chatId) throw new Error("A different channel cutover already exists");
      return existing;
    }
    if (!old.startsAt || old.endsAt || old.supersededAt || old.chatId !== previous.chatId || JSON.stringify(eventRosterSchema.parse(old.roster)) !== JSON.stringify(previous.roster)) throw new Error("The active event changed; retry with its current configuration");
    const scope = { startsWith: `${id}:` };
    if (await tx.topicDelivery.count({ where: { scope, status: "sending" } })) throw new Error("Wait for active deliveries or stop the worker before switching destinations");
    const now = (await tx.$queryRaw<Array<{ now: Date }>>`SELECT CURRENT_TIMESTAMP AT TIME ZONE 'UTC' AS now`)[0]!.now;
    await tx.archiveEvent.update({ where: { id }, data: { endsAt: now, supersededAt: now } });
    await tx.topicDelivery.updateMany({ where: { scope }, data: { destinationRetired: true } });
    await tx.topicDelivery.updateMany({ where: { scope, status: { in: ["pending", "failed"] } },
      data: { status: "skipped", nextAttemptAt: null, lastError: "Destination replaced by a public channel" } });
    return tx.archiveEvent.create({ data: { ...config, roster: config.roster as Prisma.InputJsonValue, startsAt: now } });
  });
}
