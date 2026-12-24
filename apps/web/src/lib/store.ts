import {
  BabyMemberSchema,
  BabySchema,
  localDayBounds,
  toLocalDateKey,
  TrackingEventSchema,
  type Baby,
  type BabyMember,
  type BottleFeedEvent,
  type BottlePartialEntry,
  type BreastFeedEvent,
  type BreastFeedSegment,
  type BreastSide,
  type CreateBabyInput,
  type DiaperAmount,
  type DiaperEvent,
  type DiaperKind,
  type MilkType,
  type PumpingEvent,
  type PumpingSide,
  type ReadingEvent,
  type RelatedFeedType,
  type SleepCategory,
  type SleepEvent,
  type SleepLocation,
  type SpitUpEvent,
  type SpitUpSeverity,
  type TrackingEvent,
  type TummyTimeEvent,
  type TummyTimeMood,
  type UpdateBabyInput,
  type VitaminEvent,
} from '@baby-tracker/shared';
import { getDb, nowIso, uuidv4, type OutboxItem } from './db.js';

type StoreListener = () => void;
const storeListeners = new Set<StoreListener>();

export function subscribeStore(listener: StoreListener): () => void {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

export function notifyStoreChange(): void {
  for (const listener of storeListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors so other listeners still receive updates
    }
  }
}

function makeOutboxItem(
  entityType: 'baby' | 'event',
  entityId: string,
  op: 'upsert' | 'delete',
  data: Record<string, unknown>,
  clientUpdatedAt: string,
): OutboxItem {
  return {
    mutationId: uuidv4(),
    entityType,
    entityId,
    op,
    data,
    clientUpdatedAt,
    createdAt: clientUpdatedAt,
    attempts: 0,
    lastError: null,
  };
}

// ============================================================================
// Babies (Atomic IDB + Outbox)
// ============================================================================

export async function createBaby(
  input: CreateBabyInput & {
    createdByUserId: string;
    createdByDisplayName?: string | null;
  },
): Promise<Baby> {
  const now = nowIso();
  const baby = BabySchema.parse({
    id: input.id ?? uuidv4(),
    name: input.name,
    dob: input.dob,
    birthWeightGrams: input.birthWeightGrams ?? null,
    avatarColor: input.avatarColor ?? '#0f766e',
    notes: input.notes ?? null,
    isArchived: false,
    createdByUserId: input.createdByUserId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
  });

  const optimisticMember = BabyMemberSchema.parse({
    id: uuidv4(),
    babyId: baby.id,
    userId: input.createdByUserId,
    displayName: input.createdByDisplayName ?? null,
    role: 'parent',
    joinedAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
  });

  const outboxItem = makeOutboxItem(
    'baby',
    baby.id,
    'upsert',
    baby as unknown as Record<string, unknown>,
    now,
  );

  const db = await getDb();
  const tx = db.transaction(['babies', 'baby_members', 'outbox'], 'readwrite');
  await Promise.all([
    tx.objectStore('babies').put(baby),
    tx.objectStore('baby_members').put(optimisticMember),
    tx.objectStore('outbox').put(outboxItem),
    tx.done,
  ]);

  notifyStoreChange();
  return baby;
}

export async function updateBaby(
  babyId: string,
  patch: UpdateBabyInput,
): Promise<Baby> {
  const db = await getDb();
  const tx = db.transaction(['babies', 'outbox'], 'readwrite');
  const existing = await tx.objectStore('babies').get(babyId);
  if (!existing || existing.deletedAt) {
    throw new Error(`Baby not found: ${babyId}`);
  }

  const now = nowIso();
  const updated = BabySchema.parse({
    ...existing,
    ...patch,
    id: existing.id,
    createdByUserId: existing.createdByUserId,
    createdAt: existing.createdAt,
    updatedAt: now,
  });

  const outboxItem = makeOutboxItem(
    'baby',
    updated.id,
    'upsert',
    updated as unknown as Record<string, unknown>,
    now,
  );

  await Promise.all([
    tx.objectStore('babies').put(updated),
    tx.objectStore('outbox').put(outboxItem),
    tx.done,
  ]);

  notifyStoreChange();
  return updated;
}

export async function deleteBaby(babyId: string): Promise<Baby> {
  const db = await getDb();
  const tx = db.transaction(['babies', 'outbox'], 'readwrite');
  const existing = await tx.objectStore('babies').get(babyId);
  if (!existing) {
    throw new Error(`Baby not found: ${babyId}`);
  }

  const now = nowIso();
  const deleted = BabySchema.parse({
    ...existing,
    deletedAt: existing.deletedAt ?? now,
    updatedAt: now,
  });

  const outboxItem = makeOutboxItem(
    'baby',
    deleted.id,
    'delete',
    deleted as unknown as Record<string, unknown>,
    now,
  );

  await Promise.all([
    tx.objectStore('babies').put(deleted),
    tx.objectStore('outbox').put(outboxItem),
    tx.done,
  ]);

  notifyStoreChange();
  return deleted;
}

// ============================================================================
// Events (Atomic IDB + Outbox)
// ============================================================================

const AUTO_END_SLEEP_TYPES = new Set<TrackingEvent['type']>([
  'breast_feed',
  'bottle_feed',
  'diaper',
  'tummy_time',
]);

function buildAutoEndSleepEvents(
  babyEvents: readonly TrackingEvent[],
  cutoffIso: string,
  updatedAt: string,
  updatedByUserId: string,
): SleepEvent[] {
  const cutoffMs = Date.parse(cutoffIso);
  const endedSleeps: SleepEvent[] = [];
  for (const existing of babyEvents) {
    if (
      existing.type === 'sleep' &&
      !existing.deletedAt &&
      existing.endedAt === null &&
      Date.parse(existing.startedAt) <= cutoffMs
    ) {
      endedSleeps.push(
        TrackingEventSchema.parse({
          ...existing,
          endedAt: cutoffIso,
          updatedAt,
          updatedByUserId,
        }) as SleepEvent,
      );
    }
  }
  return endedSleeps;
}

async function putEventAtomic(
  event: TrackingEvent,
  op: 'upsert' | 'delete' = 'upsert',
): Promise<TrackingEvent> {
  const validated = TrackingEventSchema.parse(event);
  const outboxItem = makeOutboxItem(
    'event',
    validated.id,
    op,
    validated as unknown as Record<string, unknown>,
    validated.updatedAt,
  );

  const db = await getDb();
  const tx = db.transaction(['events', 'outbox'], 'readwrite');
  const writes: Promise<unknown>[] = [
    tx.objectStore('events').put(validated),
    tx.objectStore('outbox').put(outboxItem),
  ];

  if (op === 'upsert' && AUTO_END_SLEEP_TYPES.has(validated.type)) {
    const babyEvents = await tx
      .objectStore('events')
      .index('by-babyId')
      .getAll(validated.babyId);
    const endedSleeps = buildAutoEndSleepEvents(
      babyEvents,
      validated.startedAt,
      validated.updatedAt,
      validated.updatedByUserId,
    );
    for (const endedSleep of endedSleeps) {
      const sleepOutbox = makeOutboxItem(
        'event',
        endedSleep.id,
        'upsert',
        endedSleep as unknown as Record<string, unknown>,
        endedSleep.updatedAt,
      );
      writes.push(
        tx.objectStore('events').put(endedSleep),
        tx.objectStore('outbox').put(sleepOutbox),
      );
    }
  }

  writes.push(tx.done);
  await Promise.all(writes);

  notifyStoreChange();
  return validated;
}

export async function createEvent(event: TrackingEvent): Promise<TrackingEvent> {
  return putEventAtomic(event, 'upsert');
}

export async function updateEvent(
  eventId: string,
  updater: (existing: TrackingEvent) => TrackingEvent,
): Promise<TrackingEvent> {
  const db = await getDb();
  const tx = db.transaction(['events', 'outbox'], 'readwrite');
  const existing = await tx.objectStore('events').get(eventId);
  if (!existing || existing.deletedAt) {
    throw new Error(`Event not found: ${eventId}`);
  }

  const now = nowIso();
  const nextRaw = updater(existing);
  const validated = TrackingEventSchema.parse({
    ...nextRaw,
    id: existing.id,
    babyId: existing.babyId,
    createdAt: existing.createdAt,
    updatedAt: now,
  });

  const outboxItem = makeOutboxItem(
    'event',
    validated.id,
    'upsert',
    validated as unknown as Record<string, unknown>,
    now,
  );

  await Promise.all([
    tx.objectStore('events').put(validated),
    tx.objectStore('outbox').put(outboxItem),
    tx.done,
  ]);

  notifyStoreChange();
  return validated;
}

export async function deleteEvent(
  eventId: string,
  userId?: string,
): Promise<TrackingEvent> {
  const db = await getDb();
  const tx = db.transaction(['events', 'outbox'], 'readwrite');
  const existing = await tx.objectStore('events').get(eventId);
  if (!existing) {
    throw new Error(`Event not found: ${eventId}`);
  }

  const now = nowIso();
  const deleted = TrackingEventSchema.parse({
    ...existing,
    deletedAt: existing.deletedAt ?? now,
    updatedAt: now,
    updatedByUserId: userId ?? existing.updatedByUserId,
  });

  const outboxItem = makeOutboxItem(
    'event',
    deleted.id,
    'delete',
    deleted as unknown as Record<string, unknown>,
    now,
  );

  await Promise.all([
    tx.objectStore('events').put(deleted),
    tx.objectStore('outbox').put(outboxItem),
    tx.done,
  ]);

  notifyStoreChange();
  return deleted;
}

// ============================================================================
// Queries
// ============================================================================

export async function listBabies(
  options: { includeArchived?: boolean } = {},
): Promise<Baby[]> {
  const db = await getDb();
  const all = await db.getAll('babies');
  return all
    .filter((b) => !b.deletedAt && (options.includeArchived || !b.isArchived))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function getBaby(babyId: string): Promise<Baby | null> {
  const db = await getDb();
  const baby = await db.get('babies', babyId);
  if (!baby || baby.deletedAt) {
    return null;
  }
  return baby;
}

export async function listBabyMembers(babyId: string): Promise<BabyMember[]> {
  const db = await getDb();
  const rows = await db.getAllFromIndex('baby_members', 'by-babyId', babyId);
  return rows
    .filter((m) => !m.deletedAt)
    .sort((a, b) => a.joinedAt.localeCompare(b.joinedAt));
}

export async function listEventsForBaby(
  babyId: string,
  options: { includeDeleted?: boolean } = {},
): Promise<TrackingEvent[]> {
  const db = await getDb();
  const rows = await db.getAllFromIndex('events', 'by-babyId', babyId);
  return rows
    .filter((e) => options.includeDeleted || !e.deletedAt)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export interface ActiveTimersForBaby {
  breastFeed: BreastFeedEvent | null;
  bottleFeed: BottleFeedEvent | null;
  sleep: SleepEvent | null;
  pumping: PumpingEvent | null;
  tummyTime: TummyTimeEvent | null;
  reading: ReadingEvent | null;
}

export async function getActiveTimersForBaby(
  babyId: string,
): Promise<ActiveTimersForBaby> {
  const events = await listEventsForBaby(babyId);
  let breastFeed: BreastFeedEvent | null = null;
  let bottleFeed: BottleFeedEvent | null = null;
  let sleep: SleepEvent | null = null;
  let pumping: PumpingEvent | null = null;
  let tummyTime: TummyTimeEvent | null = null;
  let reading: ReadingEvent | null = null;

  for (const event of events) {
    if (event.endedAt !== null) continue;
    if (event.type === 'breast_feed' && !breastFeed) {
      breastFeed = event;
    } else if (event.type === 'bottle_feed' && !bottleFeed) {
      bottleFeed = event;
    } else if (event.type === 'sleep' && !sleep) {
      sleep = event;
    } else if (event.type === 'pumping' && !pumping) {
      pumping = event;
    } else if (event.type === 'tummy_time' && !tummyTime) {
      tummyTime = event;
    } else if (event.type === 'reading' && !reading) {
      reading = event;
    }
  }

  return { breastFeed, bottleFeed, sleep, pumping, tummyTime, reading };
}

// ============================================================================
// Breastfeeding Timer Helpers
// ============================================================================

function clampAtIso(minIso: string, candidateIso?: string): string {
  const iso = candidateIso ?? nowIso();
  const minMs = Date.parse(minIso);
  const candMs = Date.parse(iso);
  if (candMs < minMs) {
    return new Date(minMs).toISOString();
  }
  return iso;
}

function sumClosedSegments(segments: BreastFeedSegment[]): {
  totalLeftSeconds: number;
  totalRightSeconds: number;
} {
  let leftMs = 0;
  let rightMs = 0;
  for (const seg of segments) {
    if (seg.endedAt !== null) {
      const dur = Math.max(0, Date.parse(seg.endedAt) - Date.parse(seg.startedAt));
      if (seg.side === 'left') {
        leftMs += dur;
      } else {
        rightMs += dur;
      }
    }
  }
  return {
    totalLeftSeconds: leftMs / 1000,
    totalRightSeconds: rightMs / 1000,
  };
}

// ============================================================================
// Active Timer Start-Time Adjustment & Quick-Resume Helpers
// ============================================================================

export const RESUME_WINDOW_MS = 3 * 60 * 1000;

export const TIMER_EVENT_TYPES = new Set<TrackingEvent['type']>([
  'breast_feed',
  'bottle_feed',
  'sleep',
  'pumping',
  'tummy_time',
  'reading',
]);

export function getActiveTimerMaxStartMs(
  event: TrackingEvent,
  nowMs: number = Date.now(),
): number {
  if (event.type === 'breast_feed') {
    const firstSeg = event.payload.segments[0];
    if (firstSeg?.endedAt != null) {
      return Date.parse(firstSeg.endedAt);
    }
    if (event.payload.pausedAt !== null) {
      return Date.parse(event.payload.pausedAt);
    }
  }
  return nowMs;
}

export function canAdjustActiveTimerStart(
  event: TrackingEvent,
  deltaMinutes: number,
  nowMs: number = Date.now(),
): boolean {
  if (
    !TIMER_EVENT_TYPES.has(event.type) ||
    event.endedAt !== null ||
    event.deletedAt ||
    !Number.isFinite(deltaMinutes) ||
    deltaMinutes === 0
  ) {
    return false;
  }
  const startMs = Date.parse(event.startedAt);
  const targetMs = startMs + deltaMinutes * 60_000;
  if (deltaMinutes > 0) {
    return targetMs <= getActiveTimerMaxStartMs(event, nowMs);
  }
  return targetMs >= 0;
}

export async function adjustActiveTimerStartTime(input: {
  eventId: string;
  deltaMinutes: number;
  userId: string;
  nowMs?: number;
}): Promise<TrackingEvent> {
  if (!Number.isFinite(input.deltaMinutes) || input.deltaMinutes === 0) {
    throw new Error('deltaMinutes must be a non-zero finite number');
  }
  const deltaMs = Math.round(input.deltaMinutes * 60_000);
  const refNowMs = input.nowMs ?? Date.now();

  return updateEvent(input.eventId, (existing) => {
    if (!TIMER_EVENT_TYPES.has(existing.type)) {
      throw new Error(`Event type ${existing.type} does not have a timer`);
    }
    if (existing.endedAt !== null) {
      throw new Error('Cannot adjust start time of a finished timer');
    }

    const oldStartMs = Date.parse(existing.startedAt);
    const maxStartMs = getActiveTimerMaxStartMs(existing, refNowMs);
    const rawNextMs = oldStartMs + deltaMs;
    const clampedNextMs =
      deltaMs > 0
        ? Math.max(oldStartMs, Math.min(rawNextMs, maxStartMs))
        : Math.max(0, rawNextMs);
    const nextStartedAt = new Date(clampedNextMs).toISOString();

    if (existing.type === 'breast_feed') {
      const segments = existing.payload.segments.map((s, idx) =>
        idx === 0 ? { ...s, startedAt: nextStartedAt } : { ...s },
      );
      const totals = sumClosedSegments(segments);
      return {
        ...existing,
        startedAt: nextStartedAt,
        updatedByUserId: input.userId,
        payload: {
          ...existing.payload,
          segments,
          totalLeftSeconds: totals.totalLeftSeconds,
          totalRightSeconds: totals.totalRightSeconds,
        },
      };
    }

    return {
      ...existing,
      startedAt: nextStartedAt,
      updatedByUserId: input.userId,
    };
  });
}

export interface ResumableSessionsForBaby {
  breastFeed: BreastFeedEvent | null;
  bottleFeed: BottleFeedEvent | null;
  sleep: SleepEvent | null;
}

function pickMoreRecentCompleted<T extends TrackingEvent>(
  current: T | null,
  candidate: T,
): T {
  if (!current || current.endedAt === null) {
    return candidate;
  }
  const candEnd = Date.parse(candidate.endedAt!);
  const currEnd = Date.parse(current.endedAt);
  if (candEnd > currEnd) {
    return candidate;
  }
  if (candEnd === currEnd) {
    return Date.parse(candidate.startedAt) >= Date.parse(current.startedAt)
      ? candidate
      : current;
  }
  return current;
}

export function findResumableSessions(
  events: readonly TrackingEvent[],
  nowMs: number = Date.now(),
  windowMs: number = RESUME_WINDOW_MS,
): ResumableSessionsForBaby {
  let hasActiveBreast = false;
  let hasActiveBottle = false;
  let hasActiveSleep = false;
  let latestBreast: BreastFeedEvent | null = null;
  let latestBottle: BottleFeedEvent | null = null;
  let latestSleep: SleepEvent | null = null;

  for (const event of events) {
    if (event.deletedAt != null) continue;
    if (event.type === 'breast_feed') {
      if (event.endedAt === null) {
        hasActiveBreast = true;
      } else {
        latestBreast = pickMoreRecentCompleted(latestBreast, event);
      }
    } else if (event.type === 'bottle_feed') {
      if (event.endedAt === null) {
        hasActiveBottle = true;
      } else {
        latestBottle = pickMoreRecentCompleted(latestBottle, event);
      }
    } else if (event.type === 'sleep') {
      if (event.endedAt === null) {
        hasActiveSleep = true;
      } else {
        latestSleep = pickMoreRecentCompleted(latestSleep, event);
      }
    }
  }

  const withinWindow = <T extends TrackingEvent>(
    hasActive: boolean,
    candidate: T | null,
  ): T | null => {
    if (hasActive || !candidate || candidate.endedAt === null) {
      return null;
    }
    const elapsedSinceEndMs = nowMs - Date.parse(candidate.endedAt);
    if (elapsedSinceEndMs >= 0 && elapsedSinceEndMs < windowMs) {
      return candidate;
    }
    return null;
  };

  return {
    breastFeed: withinWindow(hasActiveBreast, latestBreast),
    bottleFeed: withinWindow(hasActiveBottle, latestBottle),
    sleep: withinWindow(hasActiveSleep, latestSleep),
  };
}

export async function resumeCompletedSleep(input: {
  eventId: string;
  userId: string;
}): Promise<SleepEvent> {
  const db = await getDb();
  const tx = db.transaction(['events', 'outbox'], 'readwrite');
  const eventsStore = tx.objectStore('events');
  const outboxStore = tx.objectStore('outbox');

  const existing = await eventsStore.get(input.eventId);
  if (!existing || existing.deletedAt) {
    throw new Error(`Event not found: ${input.eventId}`);
  }
  if (existing.type !== 'sleep') {
    throw new Error('Expected sleep event');
  }
  if (existing.endedAt === null) {
    throw new Error('Sleep session is already active');
  }

  const babyEvents = await eventsStore.index('by-babyId').getAll(existing.babyId);
  if (
    babyEvents.some(
      (e) => e.type === 'sleep' && !e.deletedAt && e.endedAt === null,
    )
  ) {
    throw new Error('An active sleep session is already running for this baby');
  }

  const now = nowIso();
  const resumed = TrackingEventSchema.parse({
    ...existing,
    endedAt: null,
    updatedAt: now,
    updatedByUserId: input.userId,
  }) as SleepEvent;

  const outboxItem = makeOutboxItem(
    'event',
    resumed.id,
    'upsert',
    resumed as unknown as Record<string, unknown>,
    now,
  );

  await Promise.all([
    eventsStore.put(resumed),
    outboxStore.put(outboxItem),
    tx.done,
  ]);

  notifyStoreChange();
  return resumed;
}

export async function resumeCompletedBottleFeed(input: {
  eventId: string;
  userId: string;
  at?: string;
}): Promise<BottleFeedEvent> {
  const db = await getDb();
  const tx = db.transaction(['events', 'outbox'], 'readwrite');
  const eventsStore = tx.objectStore('events');
  const outboxStore = tx.objectStore('outbox');

  const existing = await eventsStore.get(input.eventId);
  if (!existing || existing.deletedAt) {
    throw new Error(`Event not found: ${input.eventId}`);
  }
  if (existing.type !== 'bottle_feed') {
    throw new Error('Expected bottle_feed event');
  }
  if (existing.endedAt === null) {
    throw new Error('Bottle feed is already active');
  }

  const babyEvents = await eventsStore.index('by-babyId').getAll(existing.babyId);
  if (
    babyEvents.some(
      (e) => e.type === 'bottle_feed' && !e.deletedAt && e.endedAt === null,
    )
  ) {
    throw new Error('An active bottle feed is already running for this baby');
  }

  const atIso = clampAtIso(existing.endedAt, input.at);
  const now = nowIso();
  const resumed = TrackingEventSchema.parse({
    ...existing,
    endedAt: null,
    updatedAt: now,
    updatedByUserId: input.userId,
  }) as BottleFeedEvent;

  const outboxItem = makeOutboxItem(
    'event',
    resumed.id,
    'upsert',
    resumed as unknown as Record<string, unknown>,
    now,
  );

  const writes: Promise<unknown>[] = [
    eventsStore.put(resumed),
    outboxStore.put(outboxItem),
  ];

  const endedSleeps = buildAutoEndSleepEvents(
    babyEvents,
    atIso,
    now,
    input.userId,
  );
  for (const endedSleep of endedSleeps) {
    const sleepOutbox = makeOutboxItem(
      'event',
      endedSleep.id,
      'upsert',
      endedSleep as unknown as Record<string, unknown>,
      endedSleep.updatedAt,
    );
    writes.push(eventsStore.put(endedSleep), outboxStore.put(sleepOutbox));
  }

  writes.push(tx.done);
  await Promise.all(writes);

  notifyStoreChange();
  return resumed;
}

export async function resumeCompletedBreastFeed(input: {
  eventId: string;
  side: BreastSide;
  userId: string;
  at?: string;
}): Promise<BreastFeedEvent> {
  const db = await getDb();
  const tx = db.transaction(['events', 'outbox'], 'readwrite');
  const eventsStore = tx.objectStore('events');
  const outboxStore = tx.objectStore('outbox');

  const existing = await eventsStore.get(input.eventId);
  if (!existing || existing.deletedAt) {
    throw new Error(`Event not found: ${input.eventId}`);
  }
  if (existing.type !== 'breast_feed') {
    throw new Error('Expected breast_feed event');
  }
  if (existing.endedAt === null) {
    throw new Error('Breast feed is already active');
  }

  const babyEvents = await eventsStore.index('by-babyId').getAll(existing.babyId);
  if (
    babyEvents.some(
      (e) => e.type === 'breast_feed' && !e.deletedAt && e.endedAt === null,
    )
  ) {
    throw new Error('An active breast feed is already running for this baby');
  }

  const atIso = clampAtIso(existing.endedAt, input.at);
  const now = nowIso();

  let segments: BreastFeedSegment[];
  if (existing.payload.segments.length > 0) {
    const prevEndedAt = existing.endedAt;
    segments = existing.payload.segments.map((s) =>
      s.endedAt === null
        ? { ...s, endedAt: clampAtIso(s.startedAt, prevEndedAt) }
        : { ...s },
    );
  } else {
    segments = [];
    let cursorMs = Date.parse(existing.startedAt);
    if (existing.payload.totalLeftSeconds > 0) {
      const endMs =
        cursorMs + Math.round(existing.payload.totalLeftSeconds * 1000);
      segments.push({
        side: 'left',
        startedAt: new Date(cursorMs).toISOString(),
        endedAt: new Date(endMs).toISOString(),
      });
      cursorMs = endMs;
    }
    if (existing.payload.totalRightSeconds > 0) {
      const endMs =
        cursorMs + Math.round(existing.payload.totalRightSeconds * 1000);
      segments.push({
        side: 'right',
        startedAt: new Date(cursorMs).toISOString(),
        endedAt: new Date(endMs).toISOString(),
      });
    }
  }

  segments.push({
    side: input.side,
    startedAt: atIso,
    endedAt: null,
  });

  const totals = sumClosedSegments(segments);
  const resumed = TrackingEventSchema.parse({
    ...existing,
    endedAt: null,
    updatedAt: now,
    updatedByUserId: input.userId,
    payload: {
      segments,
      pausedAt: null,
      totalLeftSeconds: totals.totalLeftSeconds,
      totalRightSeconds: totals.totalRightSeconds,
    },
  }) as BreastFeedEvent;

  const outboxItem = makeOutboxItem(
    'event',
    resumed.id,
    'upsert',
    resumed as unknown as Record<string, unknown>,
    now,
  );

  const writes: Promise<unknown>[] = [
    eventsStore.put(resumed),
    outboxStore.put(outboxItem),
  ];

  const endedSleeps = buildAutoEndSleepEvents(
    babyEvents,
    atIso,
    now,
    input.userId,
  );
  for (const endedSleep of endedSleeps) {
    const sleepOutbox = makeOutboxItem(
      'event',
      endedSleep.id,
      'upsert',
      endedSleep as unknown as Record<string, unknown>,
      endedSleep.updatedAt,
    );
    writes.push(eventsStore.put(endedSleep), outboxStore.put(sleepOutbox));
  }

  writes.push(tx.done);
  await Promise.all(writes);

  notifyStoreChange();
  return resumed;
}

export function computeBreastFeedElapsed(
  event: BreastFeedEvent,
  nowMs: number = Date.now(),
): {
  leftSeconds: number;
  rightSeconds: number;
  totalSeconds: number;
  activeSide: BreastSide | null;
  isPaused: boolean;
} {
  let leftMs = 0;
  let rightMs = 0;
  let activeSide: BreastSide | null = null;

  for (const seg of event.payload.segments) {
    const startMs = Date.parse(seg.startedAt);
    if (seg.endedAt !== null) {
      const endMs = Math.max(startMs, Date.parse(seg.endedAt));
      if (seg.side === 'left') leftMs += endMs - startMs;
      else rightMs += endMs - startMs;
    } else {
      activeSide = seg.side;
      const endMs = Math.max(startMs, nowMs);
      if (seg.side === 'left') leftMs += endMs - startMs;
      else rightMs += endMs - startMs;
    }
  }

  const leftSeconds = leftMs / 1000;
  const rightSeconds = rightMs / 1000;
  return {
    leftSeconds,
    rightSeconds,
    totalSeconds: leftSeconds + rightSeconds,
    activeSide,
    isPaused: event.payload.pausedAt !== null,
  };
}

export async function startBreastFeed(input: {
  babyId: string;
  side: BreastSide;
  userId: string;
  userName?: string | null;
  startedAt?: string;
  notes?: string | null;
}): Promise<BreastFeedEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (active.breastFeed) {
    throw new Error('An active breast feed is already running for this baby');
  }

  const startedAt = input.startedAt ?? nowIso();
  const now = nowIso();
  const event: BreastFeedEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'breast_feed',
    startedAt,
    endedAt: null,
    notes: input.notes ?? null,
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      segments: [
        {
          side: input.side,
          startedAt,
          endedAt: null,
        },
      ],
      pausedAt: null,
      totalLeftSeconds: 0,
      totalRightSeconds: 0,
    },
  };

  return (await putEventAtomic(event, 'upsert')) as BreastFeedEvent;
}

export async function switchBreastSide(input: {
  babyId: string;
  nextSide?: BreastSide;
  userId: string;
  at?: string;
}): Promise<BreastFeedEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (!active.breastFeed) {
    throw new Error('No active breast feed found for this baby');
  }

  return (await updateEvent(active.breastFeed.id, (existing) => {
    if (existing.type !== 'breast_feed') {
      throw new Error('Expected breast_feed event');
    }
    const atIso = clampAtIso(existing.startedAt, input.at);
    const segments = existing.payload.segments.map((s) => ({ ...s }));
    const lastSeg = segments[segments.length - 1];
    let targetSide: BreastSide;

    if (input.nextSide) {
      targetSide = input.nextSide;
    } else if (lastSeg) {
      targetSide = lastSeg.side === 'left' ? 'right' : 'left';
    } else {
      targetSide = 'left';
    }

    for (const seg of segments) {
      if (seg.endedAt === null) {
        seg.endedAt = clampAtIso(seg.startedAt, atIso);
      }
    }

    segments.push({
      side: targetSide,
      startedAt: atIso,
      endedAt: null,
    });

    const totals = sumClosedSegments(segments);
    return {
      ...existing,
      updatedByUserId: input.userId,
      payload: {
        segments,
        pausedAt: null,
        totalLeftSeconds: totals.totalLeftSeconds,
        totalRightSeconds: totals.totalRightSeconds,
      },
    };
  })) as BreastFeedEvent;
}

export async function pauseBreastFeed(input: {
  babyId: string;
  userId: string;
  at?: string;
}): Promise<BreastFeedEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (!active.breastFeed) {
    throw new Error('No active breast feed found for this baby');
  }
  if (active.breastFeed.payload.pausedAt !== null) {
    return active.breastFeed;
  }

  return (await updateEvent(active.breastFeed.id, (existing) => {
    if (existing.type !== 'breast_feed') {
      throw new Error('Expected breast_feed event');
    }
    const atIso = clampAtIso(existing.startedAt, input.at);
    const segments = existing.payload.segments.map((s) =>
      s.endedAt === null
        ? { ...s, endedAt: clampAtIso(s.startedAt, atIso) }
        : { ...s },
    );
    const totals = sumClosedSegments(segments);
    return {
      ...existing,
      updatedByUserId: input.userId,
      payload: {
        segments,
        pausedAt: atIso,
        totalLeftSeconds: totals.totalLeftSeconds,
        totalRightSeconds: totals.totalRightSeconds,
      },
    };
  })) as BreastFeedEvent;
}

export async function resumeBreastFeed(input: {
  babyId: string;
  side?: BreastSide;
  userId: string;
  at?: string;
}): Promise<BreastFeedEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (!active.breastFeed) {
    throw new Error('No active breast feed found for this baby');
  }
  if (active.breastFeed.payload.pausedAt === null) {
    return active.breastFeed;
  }

  return (await updateEvent(active.breastFeed.id, (existing) => {
    if (existing.type !== 'breast_feed') {
      throw new Error('Expected breast_feed event');
    }
    const atIso = clampAtIso(
      existing.payload.pausedAt ?? existing.startedAt,
      input.at,
    );
    const segments = existing.payload.segments.map((s) => ({ ...s }));
    const lastSeg = segments[segments.length - 1];
    const side = input.side ?? lastSeg?.side ?? 'left';

    segments.push({
      side,
      startedAt: atIso,
      endedAt: null,
    });

    const totals = sumClosedSegments(segments);
    return {
      ...existing,
      updatedByUserId: input.userId,
      payload: {
        segments,
        pausedAt: null,
        totalLeftSeconds: totals.totalLeftSeconds,
        totalRightSeconds: totals.totalRightSeconds,
      },
    };
  })) as BreastFeedEvent;
}

export async function finishBreastFeed(input: {
  babyId: string;
  userId: string;
  at?: string;
  notes?: string | null;
}): Promise<BreastFeedEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (!active.breastFeed) {
    throw new Error('No active breast feed found for this baby');
  }

  return (await updateEvent(active.breastFeed.id, (existing) => {
    if (existing.type !== 'breast_feed') {
      throw new Error('Expected breast_feed event');
    }
    const atIso = clampAtIso(existing.startedAt, input.at);
    let maxEndMs = Date.parse(atIso);
    const segments = existing.payload.segments.map((s) => {
      if (s.endedAt === null) {
        const segEnd = clampAtIso(s.startedAt, atIso);
        maxEndMs = Math.max(maxEndMs, Date.parse(segEnd));
        return { ...s, endedAt: segEnd };
      }
      maxEndMs = Math.max(maxEndMs, Date.parse(s.endedAt));
      return { ...s };
    });

    const totals = sumClosedSegments(segments);
    const finalEndedAt = new Date(
      Math.max(Date.parse(existing.startedAt), maxEndMs),
    ).toISOString();

    return {
      ...existing,
      endedAt: finalEndedAt,
      notes: input.notes !== undefined ? input.notes : existing.notes,
      updatedByUserId: input.userId,
      payload: {
        segments,
        pausedAt: null,
        totalLeftSeconds: totals.totalLeftSeconds,
        totalRightSeconds: totals.totalRightSeconds,
      },
    };
  })) as BreastFeedEvent;
}

// ============================================================================
// Bottle Feed Helpers
// ============================================================================

export async function startBottleFeed(input: {
  babyId: string;
  userId: string;
  userName?: string | null;
  volumeMl?: number | null;
  milkType?: MilkType;
  startedAt?: string;
  notes?: string | null;
}): Promise<BottleFeedEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (active.bottleFeed) {
    throw new Error('An active bottle feed is already running for this baby');
  }

  const startedAt = input.startedAt ?? nowIso();
  const now = nowIso();
  const event: BottleFeedEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'bottle_feed',
    startedAt,
    endedAt: null,
    notes: input.notes ?? null,
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      volumeMl: input.volumeMl ?? null,
      ...(input.milkType !== undefined ? { milkType: input.milkType } : {}),
    },
  };

  return (await putEventAtomic(event, 'upsert')) as BottleFeedEvent;
}

export async function finishBottleFeed(input: {
  babyId: string;
  userId: string;
  volumeMl?: number | null;
  milkType?: MilkType;
  partials?: BottlePartialEntry[] | null;
  at?: string;
  notes?: string | null;
}): Promise<BottleFeedEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (!active.bottleFeed) {
    throw new Error('No active bottle feed found for this baby');
  }

  return (await updateEvent(active.bottleFeed.id, (existing) => {
    if (existing.type !== 'bottle_feed') {
      throw new Error('Expected bottle_feed event');
    }
    const endedAt = clampAtIso(existing.startedAt, input.at);
    const nextVolumeMl =
      input.volumeMl !== undefined
        ? input.volumeMl
        : existing.payload.volumeMl;
    const nextPartials =
      input.partials === null
        ? undefined
        : input.partials !== undefined
          ? input.partials.length > 0
            ? input.partials
            : undefined
          : existing.payload.partials &&
              existing.payload.partials.length > 0 &&
              nextVolumeMl === existing.payload.volumeMl
            ? existing.payload.partials
            : undefined;
    return {
      ...existing,
      endedAt,
      notes: input.notes !== undefined ? input.notes : existing.notes,
      updatedByUserId: input.userId,
      payload: {
        volumeMl: nextVolumeMl,
        ...(input.milkType !== undefined
          ? { milkType: input.milkType }
          : existing.payload.milkType !== undefined
            ? { milkType: existing.payload.milkType }
            : {}),
        ...(nextPartials !== undefined ? { partials: nextPartials } : {}),
      },
    };
  })) as BottleFeedEvent;
}

export async function addBottlePartial(input: {
  babyId: string;
  userId: string;
  userName?: string | null;
  volumeMl: number;
  milkType?: MilkType;
  at?: string;
  notes?: string | null;
}): Promise<BottleFeedEvent> {
  if (
    !Number.isFinite(input.volumeMl) ||
    input.volumeMl <= 0 ||
    input.volumeMl > 2000
  ) {
    throw new Error('Partial bottle volume must be greater than 0 and at most 2000 ml');
  }

  const addedMl = Math.round(input.volumeMl * 10) / 10;
  const atIso = input.at ?? nowIso();
  const active = await getActiveTimersForBaby(input.babyId);

  if (active.bottleFeed) {
    return (await updateEvent(active.bottleFeed.id, (existing) => {
      if (existing.type !== 'bottle_feed') {
        throw new Error('Expected bottle_feed event');
      }
      const baseMl = existing.payload.volumeMl ?? 0;
      const nextVolumeMl = Math.round((baseMl + addedMl) * 10) / 10;
      if (nextVolumeMl > 2000) {
        throw new Error('Total bottle volume cannot exceed 2000 ml');
      }
      const priorPartials: BottlePartialEntry[] =
        existing.payload.partials && existing.payload.partials.length > 0
          ? existing.payload.partials
          : existing.payload.volumeMl !== null && existing.payload.volumeMl > 0
            ? [{ volumeMl: existing.payload.volumeMl, loggedAt: existing.updatedAt }]
            : [];
      const nextPartials: BottlePartialEntry[] = [
        ...priorPartials,
        { volumeMl: addedMl, loggedAt: atIso },
      ];
      if (nextPartials.length > 50) {
        throw new Error('Too many partial bottle entries');
      }
      const nextMilkType =
        input.milkType !== undefined
          ? input.milkType
          : existing.payload.milkType;
      return {
        ...existing,
        endedAt: null,
        notes: input.notes !== undefined ? input.notes : existing.notes,
        updatedByUserId: input.userId,
        payload: {
          volumeMl: nextVolumeMl,
          ...(nextMilkType !== undefined ? { milkType: nextMilkType } : {}),
          partials: nextPartials,
        },
      };
    })) as BottleFeedEvent;
  }

  const now = nowIso();
  const event: BottleFeedEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'bottle_feed',
    startedAt: atIso,
    endedAt: null,
    notes: input.notes ?? null,
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      volumeMl: addedMl,
      milkType: input.milkType ?? 'breastmilk',
      partials: [{ volumeMl: addedMl, loggedAt: atIso }],
    },
  };

  return (await putEventAtomic(event, 'upsert')) as BottleFeedEvent;
}

export async function removeBottlePartial(input: {
  eventId: string;
  index: number;
  userId: string;
}): Promise<BottleFeedEvent> {
  return (await updateEvent(input.eventId, (existing) => {
    if (existing.type !== 'bottle_feed') {
      throw new Error('Expected bottle_feed event');
    }
    const partials = existing.payload.partials;
    if (!partials || input.index < 0 || input.index >= partials.length) {
      throw new Error('Partial bottle entry not found');
    }
    const remaining = partials.filter((_, i) => i !== input.index);
    if (remaining.length > 0) {
      const nextVolumeMl =
        Math.round(remaining.reduce((sum, p) => sum + p.volumeMl, 0) * 10) / 10;
      return {
        ...existing,
        updatedByUserId: input.userId,
        payload: {
          volumeMl: nextVolumeMl,
          ...(existing.payload.milkType !== undefined
            ? { milkType: existing.payload.milkType }
            : {}),
          partials: remaining,
        },
      };
    }
    return {
      ...existing,
      updatedByUserId: input.userId,
      payload: {
        volumeMl: null,
        ...(existing.payload.milkType !== undefined
          ? { milkType: existing.payload.milkType }
          : {}),
      },
    };
  })) as BottleFeedEvent;
}

export async function logBottleFeed(input: {
  babyId: string;
  userId: string;
  userName?: string | null;
  startedAt?: string;
  endedAt?: string;
  volumeMl: number | null;
  milkType?: MilkType;
  notes?: string | null;
}): Promise<BottleFeedEvent> {
  const startedAt = input.startedAt ?? nowIso();
  const endedAt = clampAtIso(startedAt, input.endedAt ?? startedAt);
  const now = nowIso();

  const event: BottleFeedEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'bottle_feed',
    startedAt,
    endedAt,
    notes: input.notes ?? null,
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      volumeMl: input.volumeMl,
      ...(input.milkType !== undefined ? { milkType: input.milkType } : {}),
    },
  };

  return (await putEventAtomic(event, 'upsert')) as BottleFeedEvent;
}

// ============================================================================
// Sleep Helpers
// ============================================================================

export async function startSleep(input: {
  babyId: string;
  category: SleepCategory;
  location?: SleepLocation;
  userId: string;
  userName?: string | null;
  startedAt?: string;
  notes?: string | null;
}): Promise<SleepEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (active.sleep) {
    throw new Error('An active sleep session is already running for this baby');
  }

  const startedAt = input.startedAt ?? nowIso();
  const now = nowIso();
  const event: SleepEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'sleep',
    startedAt,
    endedAt: null,
    notes: input.notes ?? null,
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      category: input.category,
      ...(input.location !== undefined ? { location: input.location } : {}),
    },
  };

  return (await putEventAtomic(event, 'upsert')) as SleepEvent;
}

export async function finishSleep(input: {
  babyId: string;
  userId: string;
  at?: string;
  category?: SleepCategory;
  location?: SleepLocation;
  notes?: string | null;
}): Promise<SleepEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (!active.sleep) {
    throw new Error('No active sleep session found for this baby');
  }

  return (await updateEvent(active.sleep.id, (existing) => {
    if (existing.type !== 'sleep') {
      throw new Error('Expected sleep event');
    }
    const endedAt = clampAtIso(existing.startedAt, input.at);
    return {
      ...existing,
      endedAt,
      notes: input.notes !== undefined ? input.notes : existing.notes,
      updatedByUserId: input.userId,
      payload: {
        category: input.category ?? existing.payload.category,
        ...(input.location !== undefined
          ? { location: input.location }
          : existing.payload.location !== undefined
            ? { location: existing.payload.location }
            : {}),
      },
    };
  })) as SleepEvent;
}

export async function logSleep(input: {
  babyId: string;
  category: SleepCategory;
  location?: SleepLocation;
  userId: string;
  userName?: string | null;
  startedAt: string;
  endedAt: string;
  notes?: string | null;
}): Promise<SleepEvent> {
  const endedAt = clampAtIso(input.startedAt, input.endedAt);
  const now = nowIso();

  const event: SleepEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'sleep',
    startedAt: input.startedAt,
    endedAt,
    notes: input.notes ?? null,
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      category: input.category,
      ...(input.location !== undefined ? { location: input.location } : {}),
    },
  };

  return (await putEventAtomic(event, 'upsert')) as SleepEvent;
}

// ============================================================================
// Diaper & Spit-Up Quick-Log Helpers
// ============================================================================

export async function logDiaper(input: {
  babyId: string;
  kind: DiaperKind;
  userId: string;
  userName?: string | null;
  startedAt?: string;
  amount?: DiaperAmount;
  stoolColor?: string;
  stoolConsistency?: string;
  hasRash?: boolean;
  notes?: string | null;
}): Promise<DiaperEvent> {
  const startedAt = input.startedAt ?? nowIso();
  const now = nowIso();

  const event: DiaperEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'diaper',
    startedAt,
    endedAt: startedAt,
    notes: input.notes ?? null,
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      kind: input.kind,
      ...(input.amount !== undefined ? { amount: input.amount } : {}),
      ...(input.stoolColor !== undefined
        ? { stoolColor: input.stoolColor }
        : {}),
      ...(input.stoolConsistency !== undefined
        ? { stoolConsistency: input.stoolConsistency }
        : {}),
      ...(input.hasRash !== undefined ? { hasRash: input.hasRash } : {}),
    },
  };

  return (await putEventAtomic(event, 'upsert')) as DiaperEvent;
}

export async function logSpitUp(input: {
  babyId: string;
  userId: string;
  userName?: string | null;
  startedAt?: string;
  severity?: SpitUpSeverity;
  relatedFeedId?: string | null;
  relatedFeedType?: RelatedFeedType | null;
  notes?: string | null;
}): Promise<SpitUpEvent> {
  const startedAt = input.startedAt ?? nowIso();
  const now = nowIso();

  const event: SpitUpEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'spit_up',
    startedAt,
    endedAt: startedAt,
    notes: input.notes ?? null,
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      ...(input.severity !== undefined ? { severity: input.severity } : {}),
      ...(input.relatedFeedId !== undefined
        ? { relatedFeedId: input.relatedFeedId }
        : {}),
      ...(input.relatedFeedType !== undefined
        ? { relatedFeedType: input.relatedFeedType }
        : {}),
    },
  };

  return (await putEventAtomic(event, 'upsert')) as SpitUpEvent;
}

export async function logVitamin(input: {
  babyId: string;
  userId: string;
  userName?: string | null;
  startedAt?: string;
  notes?: string | null;
}): Promise<VitaminEvent> {
  const startedAt = input.startedAt ?? nowIso();
  const now = nowIso();

  const event: VitaminEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'vitamin',
    startedAt,
    endedAt: startedAt,
    notes: input.notes ?? null,
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {},
  };

  return (await putEventAtomic(event, 'upsert')) as VitaminEvent;
}

export async function toggleVitaminForLocalDay(input: {
  babyId: string;
  dateKey: string;
  timeZone: string;
  given: boolean;
  userId: string;
  userName?: string | null;
  nowMs?: number;
}): Promise<void> {
  const events = await listEventsForBaby(input.babyId);
  const matching = events.filter(
    (e) =>
      e.type === 'vitamin' &&
      e.deletedAt == null &&
      toLocalDateKey(Date.parse(e.startedAt), input.timeZone) === input.dateKey,
  );

  if (input.given) {
    if (matching.length > 0) return;
    const todayKey = toLocalDateKey(input.nowMs ?? Date.now(), input.timeZone);
    const startedAt =
      input.dateKey === todayKey
        ? nowIso()
        : new Date(
            localDayBounds(input.dateKey, input.timeZone).startMs +
              12 * 3600 * 1000,
          ).toISOString();
    await logVitamin({
      babyId: input.babyId,
      userId: input.userId,
      userName: input.userName,
      startedAt,
    });
  } else {
    for (const ev of matching) {
      await deleteEvent(ev.id, input.userId);
    }
  }
}

// ============================================================================
// Pumping Helpers
// ============================================================================

function normalizeNotes(notes: string | null | undefined): string | null {
  if (notes == null) return null;
  const trimmed = notes.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function startPumping(input: {
  babyId: string;
  userId: string;
  userName?: string | null;
  side?: PumpingSide;
  volumeMl?: number | null;
  leftVolumeMl?: number | null;
  rightVolumeMl?: number | null;
  startedAt?: string;
  notes?: string | null;
}): Promise<PumpingEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (active.pumping) {
    throw new Error('An active pumping session is already running for this baby');
  }

  const startedAt = input.startedAt ?? nowIso();
  const now = nowIso();
  const event: PumpingEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'pumping',
    startedAt,
    endedAt: null,
    notes: normalizeNotes(input.notes),
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      side: input.side ?? 'both',
      volumeMl: input.volumeMl ?? null,
      ...(input.leftVolumeMl !== undefined
        ? { leftVolumeMl: input.leftVolumeMl }
        : {}),
      ...(input.rightVolumeMl !== undefined
        ? { rightVolumeMl: input.rightVolumeMl }
        : {}),
    },
  };

  return (await putEventAtomic(event, 'upsert')) as PumpingEvent;
}

export async function finishPumping(input: {
  babyId: string;
  userId: string;
  side?: PumpingSide;
  volumeMl?: number | null;
  leftVolumeMl?: number | null;
  rightVolumeMl?: number | null;
  at?: string;
  notes?: string | null;
}): Promise<PumpingEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (!active.pumping) {
    throw new Error('No active pumping session found for this baby');
  }

  return (await updateEvent(active.pumping.id, (existing) => {
    if (existing.type !== 'pumping') {
      throw new Error('Expected pumping event');
    }
    const endedAt = clampAtIso(existing.startedAt, input.at);
    const nextSide =
      input.side !== undefined ? input.side : existing.payload.side;
    const nextLeft =
      input.leftVolumeMl !== undefined
        ? input.leftVolumeMl
        : existing.payload.leftVolumeMl;
    const nextRight =
      input.rightVolumeMl !== undefined
        ? input.rightVolumeMl
        : existing.payload.rightVolumeMl;

    return {
      ...existing,
      endedAt,
      notes:
        input.notes !== undefined
          ? normalizeNotes(input.notes)
          : existing.notes,
      updatedByUserId: input.userId,
      payload: {
        ...(nextSide !== undefined ? { side: nextSide } : {}),
        volumeMl:
          input.volumeMl !== undefined
            ? input.volumeMl
            : existing.payload.volumeMl,
        ...(nextLeft !== undefined ? { leftVolumeMl: nextLeft } : {}),
        ...(nextRight !== undefined ? { rightVolumeMl: nextRight } : {}),
      },
    };
  })) as PumpingEvent;
}

export async function logPumping(input: {
  babyId: string;
  userId: string;
  userName?: string | null;
  startedAt?: string;
  endedAt?: string;
  side?: PumpingSide;
  volumeMl: number | null;
  leftVolumeMl?: number | null;
  rightVolumeMl?: number | null;
  notes?: string | null;
}): Promise<PumpingEvent> {
  const startedAt = input.startedAt ?? nowIso();
  const endedAt = clampAtIso(startedAt, input.endedAt ?? startedAt);
  const now = nowIso();

  const event: PumpingEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'pumping',
    startedAt,
    endedAt,
    notes: normalizeNotes(input.notes),
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      ...(input.side !== undefined ? { side: input.side } : {}),
      volumeMl: input.volumeMl,
      ...(input.leftVolumeMl !== undefined
        ? { leftVolumeMl: input.leftVolumeMl }
        : {}),
      ...(input.rightVolumeMl !== undefined
        ? { rightVolumeMl: input.rightVolumeMl }
        : {}),
    },
  };

  return (await putEventAtomic(event, 'upsert')) as PumpingEvent;
}

// ============================================================================
// Tummy Time Helpers
// ============================================================================

export async function startTummyTime(input: {
  babyId: string;
  userId: string;
  userName?: string | null;
  mood?: TummyTimeMood;
  startedAt?: string;
  notes?: string | null;
}): Promise<TummyTimeEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (active.tummyTime) {
    throw new Error(
      'An active tummy time session is already running for this baby',
    );
  }

  const startedAt = input.startedAt ?? nowIso();
  const now = nowIso();
  const event: TummyTimeEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'tummy_time',
    startedAt,
    endedAt: null,
    notes: normalizeNotes(input.notes),
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      ...(input.mood !== undefined ? { mood: input.mood } : {}),
    },
  };

  return (await putEventAtomic(event, 'upsert')) as TummyTimeEvent;
}

export async function finishTummyTime(input: {
  babyId: string;
  userId: string;
  mood?: TummyTimeMood;
  at?: string;
  notes?: string | null;
}): Promise<TummyTimeEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (!active.tummyTime) {
    throw new Error('No active tummy time session found for this baby');
  }

  return (await updateEvent(active.tummyTime.id, (existing) => {
    if (existing.type !== 'tummy_time') {
      throw new Error('Expected tummy_time event');
    }
    const endedAt = clampAtIso(existing.startedAt, input.at);
    const nextMood =
      input.mood !== undefined ? input.mood : existing.payload.mood;

    return {
      ...existing,
      endedAt,
      notes:
        input.notes !== undefined
          ? normalizeNotes(input.notes)
          : existing.notes,
      updatedByUserId: input.userId,
      payload: {
        ...(nextMood !== undefined ? { mood: nextMood } : {}),
      },
    };
  })) as TummyTimeEvent;
}

export async function logTummyTime(input: {
  babyId: string;
  userId: string;
  userName?: string | null;
  startedAt: string;
  endedAt: string;
  mood?: TummyTimeMood;
  notes?: string | null;
}): Promise<TummyTimeEvent> {
  const endedAt = clampAtIso(input.startedAt, input.endedAt);
  const now = nowIso();

  const event: TummyTimeEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'tummy_time',
    startedAt: input.startedAt,
    endedAt,
    notes: normalizeNotes(input.notes),
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      ...(input.mood !== undefined ? { mood: input.mood } : {}),
    },
  };

  return (await putEventAtomic(event, 'upsert')) as TummyTimeEvent;
}

// ============================================================================
// Reading Aloud Helpers
// ============================================================================

function normalizeOptionalText(val?: string | null): string | undefined {
  if (val == null) return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function startReading(input: {
  babyId: string;
  userId: string;
  userName?: string | null;
  bookTitle?: string | null;
  startedAt?: string;
  notes?: string | null;
}): Promise<ReadingEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (active.reading) {
    throw new Error('An active reading session is already running for this baby');
  }

  const startedAt = input.startedAt ?? nowIso();
  const now = nowIso();
  const bookTitle = normalizeOptionalText(input.bookTitle);
  const event: ReadingEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'reading',
    startedAt,
    endedAt: null,
    notes: normalizeNotes(input.notes),
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      ...(bookTitle !== undefined ? { bookTitle } : {}),
    },
  };

  return (await putEventAtomic(event, 'upsert')) as ReadingEvent;
}

export async function finishReading(input: {
  babyId: string;
  userId: string;
  bookTitle?: string | null;
  at?: string;
  notes?: string | null;
}): Promise<ReadingEvent> {
  const active = await getActiveTimersForBaby(input.babyId);
  if (!active.reading) {
    throw new Error('No active reading session found for this baby');
  }

  return (await updateEvent(active.reading.id, (existing) => {
    if (existing.type !== 'reading') {
      throw new Error('Expected reading event');
    }
    const endedAt = clampAtIso(existing.startedAt, input.at);
    const nextBookTitle =
      input.bookTitle !== undefined
        ? normalizeOptionalText(input.bookTitle)
        : existing.payload.bookTitle;

    return {
      ...existing,
      endedAt,
      notes:
        input.notes !== undefined
          ? normalizeNotes(input.notes)
          : existing.notes,
      updatedByUserId: input.userId,
      payload: {
        ...(nextBookTitle !== undefined ? { bookTitle: nextBookTitle } : {}),
      },
    };
  })) as ReadingEvent;
}

export async function logReading(input: {
  babyId: string;
  userId: string;
  userName?: string | null;
  startedAt: string;
  endedAt: string;
  bookTitle?: string | null;
  notes?: string | null;
}): Promise<ReadingEvent> {
  const endedAt = clampAtIso(input.startedAt, input.endedAt);
  const now = nowIso();
  const bookTitle = normalizeOptionalText(input.bookTitle);

  const event: ReadingEvent = {
    id: uuidv4(),
    babyId: input.babyId,
    type: 'reading',
    startedAt: input.startedAt,
    endedAt,
    notes: normalizeNotes(input.notes),
    loggedByUserId: input.userId,
    loggedByName: input.userName ?? null,
    updatedByUserId: input.userId,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    serverSeq: 0,
    payload: {
      ...(bookTitle !== undefined ? { bookTitle } : {}),
    },
  };

  return (await putEventAtomic(event, 'upsert')) as ReadingEvent;
}

// ============================================================================
// Bulk JSON Backup Import (Atomic IDB + Outbox, no sleep auto-end)
// ============================================================================

export interface ImportEventsOptions {
  babyId: string;
  backupBabyId: string;
  events: readonly TrackingEvent[];
  userId: string;
  userName?: string | null;
  allowPumping: boolean;
  overwriteExisting?: boolean;
}

export interface ImportEventsResult {
  importedCount: number;
  overwrittenCount: number;
  skippedExistingCount: number;
  skippedPumpingCount: number;
  skippedDeletedCount: number;
}

export async function importEventsForBaby(
  options: ImportEventsOptions,
): Promise<ImportEventsResult> {
  const {
    babyId,
    backupBabyId,
    events,
    userId,
    userName = null,
    allowPumping,
    overwriteExisting = false,
  } = options;

  const isSameBaby = backupBabyId === babyId;
  const now = nowIso();

  let importedCount = 0;
  let overwrittenCount = 0;
  let skippedExistingCount = 0;
  let skippedPumpingCount = 0;
  let skippedDeletedCount = 0;

  const db = await getDb();
  const tx = db.transaction(['events', 'outbox'], 'readwrite');
  const eventsStore = tx.objectStore('events');
  const outboxStore = tx.objectStore('outbox');

  const existingList = await eventsStore.index('by-babyId').getAll(babyId);
  const existingMap = new Map<string, TrackingEvent>(
    existingList.map((e) => [e.id, e]),
  );

  if (isSameBaby) {
    for (const ev of events) {
      if (ev.deletedAt != null) {
        skippedDeletedCount += 1;
        continue;
      }
      if (!allowPumping && ev.type === 'pumping') {
        skippedPumpingCount += 1;
        continue;
      }
      const existing = existingMap.get(ev.id);
      if (existing && !existing.deletedAt && !overwriteExisting) {
        skippedExistingCount += 1;
        continue;
      }

      const normalized = TrackingEventSchema.parse({
        ...ev,
        babyId,
        deletedAt: null,
        updatedAt: now,
        updatedByUserId: userId,
        loggedByName: ev.loggedByName ?? userName ?? null,
      });

      const outboxItem = makeOutboxItem(
        'event',
        normalized.id,
        'upsert',
        normalized as unknown as Record<string, unknown>,
        now,
      );

      await eventsStore.put(normalized);
      await outboxStore.put(outboxItem);

      if (existing && !existing.deletedAt) {
        overwrittenCount += 1;
      } else {
        importedCount += 1;
      }
    }
  } else {
    const eligible: TrackingEvent[] = [];
    const idMap = new Map<string, string>();

    for (const ev of events) {
      if (ev.deletedAt != null) {
        skippedDeletedCount += 1;
        continue;
      }
      if (!allowPumping && ev.type === 'pumping') {
        skippedPumpingCount += 1;
        continue;
      }
      eligible.push(ev);
      idMap.set(ev.id, uuidv4());
    }

    for (const ev of eligible) {
      const newId = idMap.get(ev.id)!;
      const nextPayload =
        ev.type === 'spit_up'
          ? {
              ...ev.payload,
              relatedFeedId: ev.payload.relatedFeedId
                ? (idMap.get(ev.payload.relatedFeedId) ?? null)
                : ev.payload.relatedFeedId,
            }
          : ev.payload;

      const normalized = TrackingEventSchema.parse({
        ...ev,
        id: newId,
        babyId,
        deletedAt: null,
        updatedAt: now,
        updatedByUserId: userId,
        loggedByName: ev.loggedByName ?? userName ?? null,
        serverSeq: 0,
        payload: nextPayload,
      });

      const outboxItem = makeOutboxItem(
        'event',
        normalized.id,
        'upsert',
        normalized as unknown as Record<string, unknown>,
        now,
      );

      await eventsStore.put(normalized);
      await outboxStore.put(outboxItem);
      importedCount += 1;
    }
  }

  await tx.done;

  if (importedCount + overwrittenCount > 0) {
    notifyStoreChange();
  }

  return {
    importedCount,
    overwrittenCount,
    skippedExistingCount,
    skippedPumpingCount,
    skippedDeletedCount,
  };
}
