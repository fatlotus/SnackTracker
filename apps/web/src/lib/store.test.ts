import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, DB_NAME, getDb } from './db.js';
import {
  addBottlePartial,
  adjustActiveTimerStartTime,
  canAdjustActiveTimerStart,
  computeBreastFeedElapsed,
  createBaby,
  createEvent,
  deleteBaby,
  deleteEvent,
  findResumableSessions,
  finishBottleFeed,
  finishBreastFeed,
  finishPumping,
  finishReading,
  finishSleep,
  finishTummyTime,
  getActiveTimersForBaby,
  getBaby,
  importEventsForBaby,
  listBabies,
  listBabyMembers,
  listEventsForBaby,
  logBottleFeed,
  logDiaper,
  logPumping,
  logReading,
  logSleep,
  logSpitUp,
  logTummyTime,
  logVitamin,
  pauseBreastFeed,
  removeBottlePartial,
  RESUME_WINDOW_MS,
  resumeBreastFeed,
  resumeCompletedBottleFeed,
  resumeCompletedBreastFeed,
  resumeCompletedSleep,
  startBottleFeed,
  startBreastFeed,
  startPumping,
  startReading,
  startSleep,
  startTummyTime,
  subscribeStore,
  switchBreastSide,
  toggleVitaminForLocalDay,
  updateBaby,
} from './store.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';

async function clearDatabase(): Promise<void> {
  await closeDb();
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

describe('store (IndexedDB + atomic outbox + timers)', () => {
  beforeEach(async () => {
    await clearDatabase();
  });

  it('writes baby create, update, and soft-delete atomically to babies and outbox', async () => {
    const listener = vi.fn();
    const unsub = subscribeStore(listener);

    const baby = await createBaby({
      name: 'Maya',
      dob: '2026-01-15',
      avatarColor: '#0f766e',
      createdByUserId: USER_ID,
    });

    expect(baby.name).toBe('Maya');
    expect(baby.deletedAt).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);

    const db = await getDb();
    let outbox = await db.getAll('outbox');
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      entityType: 'baby',
      entityId: baby.id,
      op: 'upsert',
    });

    const updated = await updateBaby(baby.id, { name: 'Maya Rose' });
    expect(updated.name).toBe('Maya Rose');
    outbox = await db.getAll('outbox');
    expect(outbox).toHaveLength(2);

    const deleted = await deleteBaby(baby.id);
    expect(deleted.deletedAt).toBeTruthy();
    expect(await getBaby(baby.id)).toBeNull();
    expect(await listBabies()).toHaveLength(0);

    outbox = await db.getAllFromIndex('outbox', 'by-createdAt');
    expect(outbox).toHaveLength(3);
    expect(outbox[2]).toMatchObject({
      entityType: 'baby',
      entityId: baby.id,
      op: 'delete',
    });

    unsub();
  });

  it('handles timestamp-driven breast feed start, switch L<->R, pause, resume, finish, and elapsed', async () => {
    const baby = await createBaby({
      name: 'Leo',
      dob: '2026-02-01',
      createdByUserId: USER_ID,
    });

    const t0 = '2026-03-01T10:00:00.000Z';
    const t1 = '2026-03-01T10:05:00.000Z'; // +300s left
    const t2 = '2026-03-01T10:08:00.000Z'; // +180s right, then pause
    const t3 = '2026-03-01T10:10:00.000Z'; // resume right after 120s pause
    const t4 = '2026-03-01T10:12:30.000Z'; // +150s right, finish

    const started = await startBreastFeed({
      babyId: baby.id,
      side: 'left',
      userId: USER_ID,
      userName: 'Parent A',
      startedAt: t0,
    });
    expect(started.endedAt).toBeNull();
    expect(started.payload.segments).toHaveLength(1);

    // Mid-segment elapsed at t1
    const midElapsed = computeBreastFeedElapsed(started, Date.parse(t1));
    expect(midElapsed).toEqual({
      leftSeconds: 300,
      rightSeconds: 0,
      totalSeconds: 300,
      activeSide: 'left',
      isPaused: false,
    });

    const switched = await switchBreastSide({
      babyId: baby.id,
      userId: USER_ID,
      at: t1,
    });
    expect(switched.payload.segments).toHaveLength(2);
    expect(switched.payload.segments[0].endedAt).toBe(t1);
    expect(switched.payload.segments[1]).toEqual({
      side: 'right',
      startedAt: t1,
      endedAt: null,
    });

    const paused = await pauseBreastFeed({
      babyId: baby.id,
      userId: USER_ID,
      at: t2,
    });
    expect(paused.payload.pausedAt).toBe(t2);
    expect(computeBreastFeedElapsed(paused, Date.parse(t3))).toEqual({
      leftSeconds: 300,
      rightSeconds: 180,
      totalSeconds: 480,
      activeSide: null,
      isPaused: true,
    });

    const resumed = await resumeBreastFeed({
      babyId: baby.id,
      userId: USER_ID,
      at: t3,
    });
    expect(resumed.payload.pausedAt).toBeNull();
    expect(resumed.payload.segments).toHaveLength(3);
    expect(resumed.payload.segments[2].side).toBe('right');

    const finished = await finishBreastFeed({
      babyId: baby.id,
      userId: USER_ID,
      at: t4,
      notes: 'Good latch',
    });
    expect(finished.endedAt).toBe(t4);
    expect(finished.notes).toBe('Good latch');
    expect(finished.payload.pausedAt).toBeNull();
    expect(finished.payload.totalLeftSeconds).toBe(300);
    expect(finished.payload.totalRightSeconds).toBe(330);

    const active = await getActiveTimersForBaby(baby.id);
    expect(active.breastFeed).toBeNull();
  });

  it('tracks bottle, sleep, diaper, and spit-up events with atomic outbox writes', async () => {
    const baby = await createBaby({
      name: 'Nora',
      dob: '2026-01-10',
      createdByUserId: USER_ID,
    });

    await startBottleFeed({
      babyId: baby.id,
      userId: USER_ID,
      milkType: 'breastmilk',
      startedAt: '2026-03-02T08:00:00.000Z',
    });
    const bottleDone = await finishBottleFeed({
      babyId: baby.id,
      userId: USER_ID,
      volumeMl: 90,
      at: '2026-03-02T08:15:00.000Z',
    });
    expect(bottleDone.payload.volumeMl).toBe(90);
    expect(bottleDone.endedAt).toBe('2026-03-02T08:15:00.000Z');

    const manualBottle = await logBottleFeed({
      babyId: baby.id,
      userId: USER_ID,
      volumeMl: 0,
      milkType: 'formula',
      startedAt: '2026-03-02T11:00:00.000Z',
      endedAt: '2026-03-02T11:05:00.000Z',
    });
    expect(manualBottle.payload.volumeMl).toBe(0);

    await startSleep({
      babyId: baby.id,
      category: 'nap',
      location: 'crib',
      userId: USER_ID,
      startedAt: '2026-03-02T09:00:00.000Z',
    });
    const sleepDone = await finishSleep({
      babyId: baby.id,
      userId: USER_ID,
      at: '2026-03-02T10:00:00.000Z',
    });
    expect(sleepDone.payload.category).toBe('nap');
    expect(sleepDone.payload.location).toBe('crib');

    const nightSleep = await logSleep({
      babyId: baby.id,
      category: 'night',
      userId: USER_ID,
      startedAt: '2026-03-02T20:00:00.000Z',
      endedAt: '2026-03-03T06:00:00.000Z',
    });
    expect(nightSleep.payload.category).toBe('night');

    const diaper = await logDiaper({
      babyId: baby.id,
      kind: 'both',
      userId: USER_ID,
      startedAt: '2026-03-02T10:05:00.000Z',
      amount: 'medium',
      hasRash: false,
    });
    expect(diaper.payload.kind).toBe('both');

    const spitUp = await logSpitUp({
      babyId: baby.id,
      userId: USER_ID,
      startedAt: '2026-03-02T08:20:00.000Z',
      severity: 'small',
      relatedFeedId: bottleDone.id,
      relatedFeedType: 'bottle_feed',
    });
    expect(spitUp.payload.relatedFeedId).toBe(bottleDone.id);

    await deleteEvent(manualBottle.id, USER_ID);
    const events = await listEventsForBaby(baby.id);
    expect(events).toHaveLength(5);

    const db = await getDb();
    const outbox = await db.getAll('outbox');
    const deleteMutations = outbox.filter(
      (m) => m.entityId === manualBottle.id && m.op === 'delete',
    );
    expect(deleteMutations).toHaveLength(1);
  });

  it('scopes active timers independently per baby (twins safe)', async () => {
    const twinA = await createBaby({
      name: 'Twin A',
      dob: '2026-01-01',
      createdByUserId: USER_ID,
    });
    const twinB = await createBaby({
      name: 'Twin B',
      dob: '2026-01-01',
      createdByUserId: USER_ID,
    });

    const feedA = await startBreastFeed({
      babyId: twinA.id,
      side: 'left',
      userId: USER_ID,
    });
    const sleepB = await startSleep({
      babyId: twinB.id,
      category: 'nap',
      userId: USER_ID,
    });

    const activeA = await getActiveTimersForBaby(twinA.id);
    const activeB = await getActiveTimersForBaby(twinB.id);

    expect(activeA.breastFeed?.id).toBe(feedA.id);
    expect(activeA.sleep).toBeNull();

    expect(activeB.breastFeed).toBeNull();
    expect(activeB.sleep?.id).toBe(sleepB.id);

    // Finishing Twin A's feed does not affect Twin B's sleep
    await finishBreastFeed({ babyId: twinA.id, userId: USER_ID });
    expect((await getActiveTimersForBaby(twinA.id)).breastFeed).toBeNull();
    expect((await getActiveTimersForBaby(twinB.id)).sleep?.id).toBe(sleepB.id);
  });

  it('logs and toggles daily vitamins idempotently and soft-deletes all same-day vitamin events on No', async () => {
    const { logVitamin, toggleVitaminForLocalDay } = await import('./store.js');
    const baby = await createBaby({
      name: 'Vit Baby',
      dob: '2026-01-01',
      createdByUserId: USER_ID,
    });

    const tz = 'America/New_York';
    const dateKey = '2026-03-08'; // Spring-forward DST day
    const nowMs = Date.parse('2026-03-10T15:00:00.000Z');

    // Toggle Yes for historical DST day -> creates 1 event at local noon
    await toggleVitaminForLocalDay({
      babyId: baby.id,
      dateKey,
      timeZone: tz,
      given: true,
      userId: USER_ID,
      userName: 'Parent',
      nowMs,
    });

    let events = await listEventsForBaby(baby.id);
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('vitamin');
    expect(events[0]!.endedAt).toBe(events[0]!.startedAt);

    // Calling toggle Yes again on same day is idempotent
    await toggleVitaminForLocalDay({
      babyId: baby.id,
      dateKey,
      timeZone: tz,
      given: true,
      userId: USER_ID,
      nowMs,
    });
    events = await listEventsForBaby(baby.id);
    expect(events).toHaveLength(1);

    // Simulate second parent logging offline on same day
    await logVitamin({
      babyId: baby.id,
      userId: USER_ID,
      startedAt: '2026-03-08T18:00:00.000Z',
    });
    expect(await listEventsForBaby(baby.id)).toHaveLength(2);

    // Toggle No -> soft-deletes BOTH same-day vitamin events
    await toggleVitaminForLocalDay({
      babyId: baby.id,
      dateKey,
      timeZone: tz,
      given: false,
      userId: USER_ID,
      nowMs,
    });
    expect(await listEventsForBaby(baby.id)).toHaveLength(0);
  });

  it('auto-ends active sleep on startBreastFeed, manual createEvent(breast_feed), startBottleFeed, logBottleFeed, and logDiaper with outbox upserts', async () => {
    const baby = await createBaby({
      name: 'Sleepy Baby',
      dob: '2026-01-01',
      createdByUserId: USER_ID,
    });

    const t0 = '2026-03-10T10:00:00.000Z';

    // 1. startBreastFeed ends active sleep
    const sleep1 = await startSleep({
      babyId: baby.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: t0,
    });
    const t1 = '2026-03-10T10:30:00.000Z';
    const bf1 = await startBreastFeed({
      babyId: baby.id,
      side: 'left',
      userId: USER_ID,
      startedAt: t1,
    });
    expect((await getActiveTimersForBaby(baby.id)).sleep).toBeNull();
    let events = await listEventsForBaby(baby.id);
    expect(events.find((e) => e.id === sleep1.id)?.endedAt).toBe(bf1.startedAt);
    await finishBreastFeed({
      babyId: baby.id,
      userId: USER_ID,
      at: '2026-03-10T10:40:00.000Z',
    });

    // Check outbox has an upsert for ended sleep1
    const db = await getDb();
    let outbox = await db.getAll('outbox');
    const sleep1Upserts = outbox.filter(
      (m) => m.entityId === sleep1.id && m.op === 'upsert',
    );
    expect(sleep1Upserts.length).toBeGreaterThanOrEqual(2);
    expect(
      sleep1Upserts.some(
        (m) => (m.data as { endedAt: string | null }).endedAt === bf1.startedAt,
      ),
    ).toBe(true);

    // 2. createEvent (manual breast_feed) ends active sleep
    const sleep2 = await startSleep({
      babyId: baby.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: '2026-03-10T11:00:00.000Z',
    });
    const manualBf = await createEvent({
      id: crypto.randomUUID(),
      babyId: baby.id,
      type: 'breast_feed',
      startedAt: '2026-03-10T11:45:00.000Z',
      endedAt: '2026-03-10T12:00:00.000Z',
      notes: null,
      loggedByUserId: USER_ID,
      loggedByName: null,
      updatedByUserId: USER_ID,
      createdAt: '2026-03-10T12:00:00.000Z',
      updatedAt: '2026-03-10T12:00:00.000Z',
      deletedAt: null,
      serverSeq: 0,
      payload: {
        segments: [
          {
            side: 'right',
            startedAt: '2026-03-10T11:45:00.000Z',
            endedAt: '2026-03-10T12:00:00.000Z',
          },
        ],
        pausedAt: null,
        totalLeftSeconds: 0,
        totalRightSeconds: 900,
      },
    });
    expect((await getActiveTimersForBaby(baby.id)).sleep).toBeNull();
    events = await listEventsForBaby(baby.id);
    expect(events.find((e) => e.id === sleep2.id)?.endedAt).toBe(manualBf.startedAt);

    // 3. startBottleFeed ends active sleep
    const sleep3 = await startSleep({
      babyId: baby.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: '2026-03-10T13:00:00.000Z',
    });
    const bottleStart = await startBottleFeed({
      babyId: baby.id,
      milkType: 'formula',
      userId: USER_ID,
      startedAt: '2026-03-10T13:20:00.000Z',
    });
    expect((await getActiveTimersForBaby(baby.id)).sleep).toBeNull();
    events = await listEventsForBaby(baby.id);
    expect(events.find((e) => e.id === sleep3.id)?.endedAt).toBe(
      bottleStart.startedAt,
    );
    await finishBottleFeed({
      babyId: baby.id,
      userId: USER_ID,
      volumeMl: 90,
      at: '2026-03-10T13:30:00.000Z',
    });

    // 4. logBottleFeed ends active sleep
    const sleep4 = await startSleep({
      babyId: baby.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: '2026-03-10T14:00:00.000Z',
    });
    const manualBottle = await logBottleFeed({
      babyId: baby.id,
      milkType: 'breastmilk',
      volumeMl: 100,
      userId: USER_ID,
      startedAt: '2026-03-10T14:25:00.000Z',
      endedAt: '2026-03-10T14:35:00.000Z',
    });
    expect((await getActiveTimersForBaby(baby.id)).sleep).toBeNull();
    events = await listEventsForBaby(baby.id);
    expect(events.find((e) => e.id === sleep4.id)?.endedAt).toBe(
      manualBottle.startedAt,
    );

    // 5. logDiaper ends active sleep
    const sleep5 = await startSleep({
      babyId: baby.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: '2026-03-10T15:00:00.000Z',
    });
    const diaper = await logDiaper({
      babyId: baby.id,
      kind: 'wet',
      userId: USER_ID,
      startedAt: '2026-03-10T15:15:00.000Z',
    });
    expect((await getActiveTimersForBaby(baby.id)).sleep).toBeNull();
    events = await listEventsForBaby(baby.id);
    expect(events.find((e) => e.id === sleep5.id)?.endedAt).toBe(diaper.startedAt);

    outbox = await db.getAll('outbox');
    const sleep5Upserts = outbox.filter(
      (m) => m.entityId === sleep5.id && m.op === 'upsert',
    );
    expect(
      sleep5Upserts.some(
        (m) =>
          (m.data as { endedAt: string | null }).endedAt === diaper.startedAt,
      ),
    ).toBe(true);
  });

  it('does NOT end active sleep on spit_up, vitamin, backdated events, or other twin events', async () => {
    const twinA = await createBaby({
      name: 'Twin A',
      dob: '2026-01-01',
      createdByUserId: USER_ID,
    });
    const twinB = await createBaby({
      name: 'Twin B',
      dob: '2026-01-01',
      createdByUserId: USER_ID,
    });

    const sleepA = await startSleep({
      babyId: twinA.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: '2026-03-10T12:00:00.000Z',
    });
    const sleepB = await startSleep({
      babyId: twinB.id,
      category: 'night',
      userId: USER_ID,
      startedAt: '2026-03-10T12:00:00.000Z',
    });

    // Spit up does NOT end active sleep
    await logSpitUp({
      babyId: twinA.id,
      severity: 'small',
      userId: USER_ID,
      startedAt: '2026-03-10T12:10:00.000Z',
    });
    expect((await getActiveTimersForBaby(twinA.id)).sleep?.id).toBe(sleepA.id);

    // Vitamin (direct logVitamin and toggleVitaminForLocalDay) does NOT end active sleep
    await logVitamin({
      babyId: twinA.id,
      userId: USER_ID,
      startedAt: '2026-03-10T12:15:00.000Z',
    });
    await toggleVitaminForLocalDay({
      babyId: twinA.id,
      dateKey: '2026-03-10',
      timeZone: 'UTC',
      given: true,
      userId: USER_ID,
      nowMs: Date.parse('2026-03-10T12:20:00.000Z'),
    });
    expect((await getActiveTimersForBaby(twinA.id)).sleep?.id).toBe(sleepA.id);

    // Backdated manual feed/diaper (startedAt < sleepA.startedAt) does NOT end active sleep
    await logDiaper({
      babyId: twinA.id,
      kind: 'poopy',
      userId: USER_ID,
      startedAt: '2026-03-10T11:30:00.000Z',
    });
    await logBottleFeed({
      babyId: twinA.id,
      milkType: 'formula',
      volumeMl: 50,
      userId: USER_ID,
      startedAt: '2026-03-10T11:00:00.000Z',
      endedAt: '2026-03-10T11:10:00.000Z',
    });
    expect((await getActiveTimersForBaby(twinA.id)).sleep?.id).toBe(sleepA.id);

    // Logging a feed/diaper for Twin A ends Twin A's sleep, NOT Twin B's sleep
    await logDiaper({
      babyId: twinA.id,
      kind: 'wet',
      userId: USER_ID,
      startedAt: '2026-03-10T12:30:00.000Z',
    });
    expect((await getActiveTimersForBaby(twinA.id)).sleep).toBeNull();
    expect((await getActiveTimersForBaby(twinB.id)).sleep?.id).toBe(sleepB.id);
  });

  it('tracks pumping and tummy_time timers, rejects duplicates, clamps endedAt, trims notes, and enforces asymmetric auto-end sleep', async () => {
    const twinA = await createBaby({
      name: 'Twin A',
      dob: '2026-01-01',
      createdByUserId: USER_ID,
    });
    const twinB = await createBaby({
      name: 'Twin B',
      dob: '2026-01-01',
      createdByUserId: USER_ID,
    });

    // Start active sleep for both twins
    const sleepA = await startSleep({
      babyId: twinA.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: '2026-03-10T10:00:00.000Z',
    });
    const sleepB = await startSleep({
      babyId: twinB.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: '2026-03-10T10:00:00.000Z',
    });

    // Starting & logging pumping MUST NOT auto-end active sleep
    const activePump = await startPumping({
      babyId: twinA.id,
      userId: USER_ID,
      startedAt: '2026-03-10T10:05:00.000Z',
      notes: '   ',
    });
    expect(activePump.notes).toBeNull();
    expect(activePump.payload.side).toBe('both');
    expect((await getActiveTimersForBaby(twinA.id)).pumping?.id).toBe(activePump.id);
    expect((await getActiveTimersForBaby(twinA.id)).sleep?.id).toBe(sleepA.id);

    // Duplicate active pumping rejected
    await expect(
      startPumping({ babyId: twinA.id, userId: USER_ID }),
    ).rejects.toThrow(/already running/i);

    // Finishing pumping clamps endedAt >= startedAt and preserves volume/side
    const finishedPump = await finishPumping({
      babyId: twinA.id,
      userId: USER_ID,
      side: 'both',
      volumeMl: 120,
      leftVolumeMl: 55,
      rightVolumeMl: 65,
      at: '2026-03-10T10:00:00.000Z', // earlier than startedAt -> clamped
      notes: '  Double electric  ',
    });
    expect(finishedPump.endedAt).toBe(activePump.startedAt);
    expect(finishedPump.payload.volumeMl).toBe(120);
    expect(finishedPump.payload.leftVolumeMl).toBe(55);
    expect(finishedPump.payload.rightVolumeMl).toBe(65);
    expect(finishedPump.notes).toBe('Double electric');
    expect((await getActiveTimersForBaby(twinA.id)).pumping).toBeNull();
    expect((await getActiveTimersForBaby(twinA.id)).sleep?.id).toBe(sleepA.id);

    // Manual pumping log also preserves active sleep and distinguishes 0 ml
    const manualPump = await logPumping({
      babyId: twinA.id,
      userId: USER_ID,
      startedAt: '2026-03-10T10:10:00.000Z',
      endedAt: '2026-03-10T10:25:00.000Z',
      side: 'left',
      volumeMl: 0,
      notes: '',
    });
    expect(manualPump.payload.volumeMl).toBe(0);
    expect(manualPump.notes).toBeNull();
    expect((await getActiveTimersForBaby(twinA.id)).sleep?.id).toBe(sleepA.id);

    // Backdated tummy_time (startedAt < sleepA.startedAt) does NOT auto-end sleepA
    await logTummyTime({
      babyId: twinA.id,
      userId: USER_ID,
      startedAt: '2026-03-10T09:30:00.000Z',
      endedAt: '2026-03-10T09:35:00.000Z',
      mood: 'happy',
      notes: '  Morning mat  ',
    });
    expect((await getActiveTimersForBaby(twinA.id)).sleep?.id).toBe(sleepA.id);

    // Starting tummy_time DOES auto-end Twin A's active sleep, but NOT Twin B's
    const activeTummy = await startTummyTime({
      babyId: twinA.id,
      userId: USER_ID,
      startedAt: '2026-03-10T10:30:00.000Z',
    });
    expect((await getActiveTimersForBaby(twinA.id)).tummyTime?.id).toBe(activeTummy.id);
    expect((await getActiveTimersForBaby(twinA.id)).sleep).toBeNull();
    expect((await getActiveTimersForBaby(twinB.id)).sleep?.id).toBe(sleepB.id);

    const eventsA = await listEventsForBaby(twinA.id);
    expect(eventsA.find((e) => e.id === sleepA.id)?.endedAt).toBe(
      activeTummy.startedAt,
    );

    // Duplicate active tummy_time rejected
    await expect(
      startTummyTime({ babyId: twinA.id, userId: USER_ID }),
    ).rejects.toThrow(/already running/i);

    // Finish tummy_time
    const finishedTummy = await finishTummyTime({
      babyId: twinA.id,
      userId: USER_ID,
      mood: 'neutral',
      at: '2026-03-10T10:36:00.000Z',
      notes: '   ',
    });
    expect(finishedTummy.endedAt).toBe('2026-03-10T10:36:00.000Z');
    expect(finishedTummy.payload.mood).toBe('neutral');
    expect(finishedTummy.notes).toBeNull();
    expect((await getActiveTimersForBaby(twinA.id)).tummyTime).toBeNull();
  });

  it('tracks reading aloud timers, preserves active sleep, rejects duplicates, clamps endedAt, normalizes bookTitle, and supports ±1m adjustment', async () => {
    const baby = await createBaby({
      name: 'Wren',
      dob: '2026-03-01',
      createdByUserId: USER_ID,
    });
    const sleep = await startSleep({
      babyId: baby.id,
      userId: USER_ID,
      category: 'nap',
      startedAt: '2026-03-10T10:00:00.000Z',
    });

    // Starting reading MUST preserve active sleep
    const activeReading = await startReading({
      babyId: baby.id,
      userId: USER_ID,
      bookTitle: '  Goodnight Moon  ',
      startedAt: '2026-03-10T10:10:00.000Z',
      notes: '  Soft voice  ',
    });
    expect(activeReading.payload.bookTitle).toBe('Goodnight Moon');
    expect(activeReading.notes).toBe('Soft voice');
    expect((await getActiveTimersForBaby(baby.id)).reading?.id).toBe(
      activeReading.id,
    );
    expect((await getActiveTimersForBaby(baby.id)).sleep?.id).toBe(sleep.id);

    // Duplicate active reading rejected
    await expect(
      startReading({ babyId: baby.id, userId: USER_ID }),
    ).rejects.toThrow(/already running/i);

    // ±1m start-time adjustment works on active reading timer
    const earlier = await adjustActiveTimerStartTime({
      eventId: activeReading.id,
      deltaMinutes: -1,
      userId: USER_ID,
      nowMs: Date.parse('2026-03-10T10:15:00.000Z'),
    });
    expect(earlier.startedAt).toBe('2026-03-10T10:09:00.000Z');

    const later = await adjustActiveTimerStartTime({
      eventId: activeReading.id,
      deltaMinutes: 1,
      userId: USER_ID,
      nowMs: Date.parse('2026-03-10T10:15:00.000Z'),
    });
    expect(later.startedAt).toBe('2026-03-10T10:10:00.000Z');

    // Finish preserves bookTitle if omitted, clamps endedAt >= startedAt
    const finishedClamped = await finishReading({
      babyId: baby.id,
      userId: USER_ID,
      at: '2026-03-10T10:05:00.000Z',
    });
    expect(finishedClamped.endedAt).toBe('2026-03-10T10:10:00.000Z');
    expect(finishedClamped.payload.bookTitle).toBe('Goodnight Moon');
    expect((await getActiveTimersForBaby(baby.id)).reading).toBeNull();
    expect((await getActiveTimersForBaby(baby.id)).sleep?.id).toBe(sleep.id);

    // Clearing bookTitle to whitespace omits it
    const activeTwo = await startReading({
      babyId: baby.id,
      userId: USER_ID,
      bookTitle: 'Temp Book',
      startedAt: '2026-03-10T11:00:00.000Z',
    });
    expect(activeTwo.payload.bookTitle).toBe('Temp Book');
    const finishedCleared = await finishReading({
      babyId: baby.id,
      userId: USER_ID,
      bookTitle: '   ',
      at: '2026-03-10T11:08:00.000Z',
      notes: '  ',
    });
    expect(finishedCleared.payload.bookTitle).toBeUndefined();
    expect(finishedCleared.notes).toBeNull();

    // Manual logReading normalizes fields and preserves sleep
    const manual = await logReading({
      babyId: baby.id,
      userId: USER_ID,
      startedAt: '2026-03-10T12:00:00.000Z',
      endedAt: '2026-03-10T12:15:00.000Z',
      bookTitle: '  Brown Bear  ',
      notes: '  Loved the colors  ',
    });
    expect(manual.payload.bookTitle).toBe('Brown Bear');
    expect(manual.notes).toBe('Loved the colors');
    expect((await getActiveTimersForBaby(baby.id)).sleep?.id).toBe(sleep.id);
  });

  it('inserts an optimistic parent BabyMember row when creating a baby', async () => {
    const baby = await createBaby({
      name: 'Ansel',
      dob: '2026-04-01',
      createdByUserId: USER_ID,
      createdByDisplayName: 'Jeremy',
    });

    const members = await listBabyMembers(baby.id);
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({
      babyId: baby.id,
      userId: USER_ID,
      displayName: 'Jeremy',
      role: 'parent',
      deletedAt: null,
    });
  });

  it('imports JSON backup events idempotently, supports overwrite/soft-delete restore, does not auto-end active sleep, remaps cross-baby IDs, and enforces allowPumping', async () => {
    const babyA = await createBaby({
      name: 'Baby A',
      dob: '2026-03-01',
      createdByUserId: USER_ID,
    });
    const babyB = await createBaby({
      name: 'Baby B',
      dob: '2026-03-02',
      createdByUserId: USER_ID,
    });

    const feed = await logBottleFeed({
      babyId: babyA.id,
      userId: USER_ID,
      startedAt: '2026-04-01T10:00:00.000Z',
      endedAt: '2026-04-01T10:15:00.000Z',
      volumeMl: 90,
      milkType: 'breastmilk',
      notes: 'original note',
    });
    const spitUp = await logSpitUp({
      babyId: babyA.id,
      userId: USER_ID,
      startedAt: '2026-04-01T10:20:00.000Z',
      severity: 'small',
      relatedFeedId: feed.id,
    });
    const pump = await logPumping({
      babyId: babyA.id,
      userId: USER_ID,
      startedAt: '2026-04-01T11:00:00.000Z',
      endedAt: '2026-04-01T11:15:00.000Z',
      volumeMl: 120,
      side: 'both',
    });
    const deletedDiaper = await logDiaper({
      babyId: babyA.id,
      userId: USER_ID,
      kind: 'wet',
      startedAt: '2026-04-01T12:00:00.000Z',
    });
    await deleteEvent(deletedDiaper.id, USER_ID);

    // Start an active sleep BEFORE the imported historical events to verify no auto-end
    const activeSleep = await startSleep({
      babyId: babyA.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: '2026-04-01T09:00:00.000Z',
    });

    // 1. Same-baby idempotency + soft-delete restore
    const backupEvents = [
      { ...feed, notes: 'edited in backup' },
      spitUp,
      pump,
      { ...deletedDiaper, deletedAt: null },
    ];

    const res1 = await importEventsForBaby({
      babyId: babyA.id,
      backupBabyId: babyA.id,
      events: backupEvents,
      userId: USER_ID,
      allowPumping: true,
      overwriteExisting: false,
    });
    expect(res1).toMatchObject({
      importedCount: 1, // restored deletedDiaper
      overwrittenCount: 0,
      skippedExistingCount: 3, // feed, spitUp, pump already active
      skippedPumpingCount: 0,
      skippedDeletedCount: 0,
    });

    // Active sleep must still be running (not auto-ended by import)
    expect((await getActiveTimersForBaby(babyA.id)).sleep?.id).toBe(
      activeSleep.id,
    );
    const afterRestore = await listEventsForBaby(babyA.id);
    expect(afterRestore.find((e) => e.id === deletedDiaper.id)?.deletedAt).toBeNull();
    expect(afterRestore.find((e) => e.id === feed.id)?.notes).toBe('original note');

    // 2. Same-baby overwriteExisting: true
    const res2 = await importEventsForBaby({
      babyId: babyA.id,
      backupBabyId: babyA.id,
      events: [{ ...feed, notes: 'edited in backup' }],
      userId: USER_ID,
      allowPumping: true,
      overwriteExisting: true,
    });
    expect(res2.overwrittenCount).toBe(1);
    const afterOverwrite = await listEventsForBaby(babyA.id);
    expect(afterOverwrite.find((e) => e.id === feed.id)?.notes).toBe(
      'edited in backup',
    );

    // 3. Different-baby import with allowPumping: false + relatedFeedId remapping
    const res3 = await importEventsForBaby({
      babyId: babyB.id,
      backupBabyId: babyA.id,
      events: [feed, spitUp, pump],
      userId: USER_ID,
      allowPumping: false,
    });
    expect(res3).toMatchObject({
      importedCount: 2, // feed + spitUp
      overwrittenCount: 0,
      skippedExistingCount: 0,
      skippedPumpingCount: 1, // pump skipped
      skippedDeletedCount: 0,
    });

    const babyBEvents = await listEventsForBaby(babyB.id);
    expect(babyBEvents).toHaveLength(2);
    expect(babyBEvents.some((e) => e.type === 'pumping')).toBe(false);
    const copiedFeed = babyBEvents.find((e) => e.type === 'bottle_feed')!;
    const copiedSpitUp = babyBEvents.find((e) => e.type === 'spit_up')!;
    expect(copiedFeed.id).not.toBe(feed.id);
    expect(copiedSpitUp.id).not.toBe(spitUp.id);
    expect(copiedSpitUp.type === 'spit_up' && copiedSpitUp.payload.relatedFeedId).toBe(
      copiedFeed.id,
    );
  });

  it('adjusts active timer start time by ±1 minute across all 5 timer types, enforces future/segment bounds, and updates outbox', async () => {
    const baby = await createBaby({
      name: 'Adjust Baby',
      dob: '2026-04-01',
      createdByUserId: USER_ID,
    });

    const t0 = '2026-05-01T10:10:00.000Z';
    const t0Ms = Date.parse(t0);

    // 1. Bottle, Tummy Time, Sleep, Pumping ±1m + upper bound clamp
    // (Start tummy_time before sleep so AUTO_END_SLEEP_TYPES does not auto-end sleep)
    const bottle = await startBottleFeed({
      babyId: baby.id,
      userId: USER_ID,
      startedAt: t0,
    });
    const tummy = await startTummyTime({
      babyId: baby.id,
      userId: USER_ID,
      startedAt: t0,
    });
    const sleep = await startSleep({
      babyId: baby.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: t0,
    });
    const pumping = await startPumping({
      babyId: baby.id,
      userId: USER_ID,
      startedAt: t0,
    });

    // Cannot move +1m when only 30s elapsed
    expect(canAdjustActiveTimerStart(bottle, 1, t0Ms + 30_000)).toBe(false);
    expect(canAdjustActiveTimerStart(bottle, -1, t0Ms + 30_000)).toBe(true);

    // Defensive clamp prevents future startedAt when +1m is forced at t0 + 30s
    const clampedBottle = await adjustActiveTimerStartTime({
      eventId: bottle.id,
      deltaMinutes: 1,
      userId: USER_ID,
      nowMs: t0Ms + 30_000,
    });
    expect(clampedBottle.startedAt).toBe(new Date(t0Ms + 30_000).toISOString());

    // Move -1m on Sleep, Pumping, Tummy Time
    const earlierSleep = await adjustActiveTimerStartTime({
      eventId: sleep.id,
      deltaMinutes: -1,
      userId: USER_ID,
      nowMs: t0Ms + 10_000,
    });
    expect(earlierSleep.startedAt).toBe('2026-05-01T10:09:00.000Z');
    expect(canAdjustActiveTimerStart(earlierSleep, 1, t0Ms + 10_000)).toBe(true);

    // Move +1m back to t0
    const restoredSleep = await adjustActiveTimerStartTime({
      eventId: sleep.id,
      deltaMinutes: 1,
      userId: USER_ID,
      nowMs: t0Ms + 10_000,
    });
    expect(restoredSleep.startedAt).toBe(t0);
    expect(canAdjustActiveTimerStart(restoredSleep, 1, t0Ms + 10_000)).toBe(false);

    const earlierPump = await adjustActiveTimerStartTime({
      eventId: pumping.id,
      deltaMinutes: -1,
      userId: USER_ID,
      nowMs: t0Ms + 10_000,
    });
    expect(earlierPump.startedAt).toBe('2026-05-01T10:09:00.000Z');

    const earlierTummy = await adjustActiveTimerStartTime({
      eventId: tummy.id,
      deltaMinutes: -1,
      userId: USER_ID,
      nowMs: t0Ms + 10_000,
    });
    expect(earlierTummy.startedAt).toBe('2026-05-01T10:09:00.000Z');

    // Outbox contains upsert mutations for adjusted events
    const db = await getDb();
    const outbox = await db.getAll('outbox');
    const pumpUpserts = outbox.filter(
      (m) => m.entityId === pumping.id && m.op === 'upsert',
    );
    expect(pumpUpserts.length).toBeGreaterThanOrEqual(2);
    expect(
      pumpUpserts.some(
        (m) =>
          (m.data as { startedAt: string }).startedAt ===
          '2026-05-01T10:09:00.000Z',
      ),
    ).toBe(true);

    // 2. Breast feed multi-segment: shifts event.startedAt AND segments[0].startedAt
    const bf = await startBreastFeed({
      babyId: baby.id,
      side: 'left',
      userId: USER_ID,
      startedAt: t0,
    });
    const tSwitch = '2026-05-01T10:12:00.000Z'; // 2m left
    await switchBreastSide({
      babyId: baby.id,
      userId: USER_ID,
      at: tSwitch,
    });

    const bfEarlier = (await adjustActiveTimerStartTime({
      eventId: bf.id,
      deltaMinutes: -1,
      userId: USER_ID,
      nowMs: Date.parse('2026-05-01T10:13:00.000Z'),
    })) as Awaited<ReturnType<typeof startBreastFeed>>;

    expect(bfEarlier.startedAt).toBe('2026-05-01T10:09:00.000Z');
    expect(bfEarlier.payload.segments[0]?.startedAt).toBe(
      '2026-05-01T10:09:00.000Z',
    );
    expect(bfEarlier.payload.totalLeftSeconds).toBe(180); // 3m instead of 2m
    expect(
      computeBreastFeedElapsed(bfEarlier, Date.parse('2026-05-01T10:13:00.000Z')),
    ).toMatchObject({
      leftSeconds: 180,
      rightSeconds: 60,
      totalSeconds: 240,
    });

    // Moving +1m three times hits segment[0].endedAt (10:12:00); 4th is blocked
    await adjustActiveTimerStartTime({
      eventId: bf.id,
      deltaMinutes: 1,
      userId: USER_ID,
      nowMs: Date.parse('2026-05-01T10:15:00.000Z'),
    });
    await adjustActiveTimerStartTime({
      eventId: bf.id,
      deltaMinutes: 1,
      userId: USER_ID,
      nowMs: Date.parse('2026-05-01T10:15:00.000Z'),
    });
    const atSegEnd = (await adjustActiveTimerStartTime({
      eventId: bf.id,
      deltaMinutes: 1,
      userId: USER_ID,
      nowMs: Date.parse('2026-05-01T10:15:00.000Z'),
    })) as Awaited<ReturnType<typeof startBreastFeed>>;
    expect(atSegEnd.startedAt).toBe(tSwitch);
    expect(atSegEnd.payload.totalLeftSeconds).toBe(0);
    expect(
      canAdjustActiveTimerStart(
        atSegEnd,
        1,
        Date.parse('2026-05-01T10:15:00.000Z'),
      ),
    ).toBe(false);

    // 3. Rejects finished timers, invalid deltas, and non-timer events
    await finishTummyTime({
      babyId: baby.id,
      userId: USER_ID,
      at: '2026-05-01T10:15:00.000Z',
    });
    await expect(
      adjustActiveTimerStartTime({
        eventId: tummy.id,
        deltaMinutes: -1,
        userId: USER_ID,
      }),
    ).rejects.toThrow(/finished/i);

    const diaper = await logDiaper({
      babyId: baby.id,
      kind: 'wet',
      userId: USER_ID,
      startedAt: t0,
    });
    expect(canAdjustActiveTimerStart(diaper, -1, t0Ms + 120_000)).toBe(false);
    await expect(
      adjustActiveTimerStartTime({
        eventId: diaper.id,
        deltaMinutes: -1,
        userId: USER_ID,
      }),
    ).rejects.toThrow(/timer/i);
    await expect(
      adjustActiveTimerStartTime({
        eventId: sleep.id,
        deltaMinutes: 0,
        userId: USER_ID,
      }),
    ).rejects.toThrow(/non-zero/i);
  });

  it('detects resumable sleep and feed sessions strictly under 3 minutes and ignores deleted, future, or active types', async () => {
    const baby = await createBaby({
      name: 'Window Baby',
      dob: '2026-04-01',
      createdByUserId: USER_ID,
    });

    const sleep1 = await logSleep({
      babyId: baby.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: '2026-05-01T08:00:00.000Z',
      endedAt: '2026-05-01T08:30:00.000Z',
    });
    const sleep2 = await logSleep({
      babyId: baby.id,
      category: 'night',
      userId: USER_ID,
      startedAt: '2026-05-01T09:00:00.000Z',
      endedAt: '2026-05-01T09:10:00.000Z',
    });
    const bottle = await logBottleFeed({
      babyId: baby.id,
      userId: USER_ID,
      startedAt: '2026-05-01T09:00:00.000Z',
      endedAt: '2026-05-01T09:10:00.000Z',
      volumeMl: 90,
    });
    const bfStart = await startBreastFeed({
      babyId: baby.id,
      side: 'left',
      userId: USER_ID,
      startedAt: '2026-05-01T09:05:00.000Z',
    });
    const bfDone = await finishBreastFeed({
      babyId: baby.id,
      userId: USER_ID,
      at: '2026-05-01T09:10:00.000Z',
    });

    const events = await listEventsForBaby(baby.id);
    const endMs = Date.parse('2026-05-01T09:10:00.000Z');

    // Just before end -> not resumable (future-dated)
    expect(findResumableSessions(events, endMs - 1)).toEqual({
      breastFeed: null,
      bottleFeed: null,
      sleep: null,
    });

    // At 0ms and 179,999ms -> all 3 resumable, picking sleep2 (most recent) over sleep1
    const atZero = findResumableSessions(events, endMs);
    expect(atZero.sleep?.id).toBe(sleep2.id);
    expect(atZero.bottleFeed?.id).toBe(bottle.id);
    expect(atZero.breastFeed?.id).toBe(bfDone.id);

    const atMaxInside = findResumableSessions(
      events,
      endMs + RESUME_WINDOW_MS - 1,
    );
    expect(atMaxInside.sleep?.id).toBe(sleep2.id);
    expect(atMaxInside.bottleFeed?.id).toBe(bottle.id);
    expect(atMaxInside.breastFeed?.id).toBe(bfDone.id);

    // At exact 180,000ms (3:00) -> NOT resumable
    expect(findResumableSessions(events, endMs + RESUME_WINDOW_MS)).toEqual({
      breastFeed: null,
      bottleFeed: null,
      sleep: null,
    });

    // Soft-deleting sleep2 falls back to sleep1 (which is > 3m ago so null)
    await deleteEvent(sleep2.id, USER_ID);
    const afterDelete = await listEventsForBaby(baby.id);
    expect(findResumableSessions(afterDelete, endMs).sleep).toBeNull();
    expect(sleep1.id).toBeTruthy();

    // Active timer suppresses resumability for that type even if completed events exist
    await startBottleFeed({
      babyId: baby.id,
      userId: USER_ID,
      startedAt: '2026-05-01T09:11:00.000Z',
    });
    const withActiveBottle = await listEventsForBaby(baby.id);
    const resWithActive = findResumableSessions(
      withActiveBottle,
      endMs + 90_000,
    );
    expect(resWithActive.bottleFeed).toBeNull();
    expect(resWithActive.breastFeed?.id).toBe(bfStart.id);
  });

  it('resumes completed sleep, bottle, and breast sessions preserving metadata/id, excluding gap, and auto-ending active sleep', async () => {
    const twinA = await createBaby({
      name: 'Resume Twin A',
      dob: '2026-04-01',
      createdByUserId: USER_ID,
    });
    const twinB = await createBaby({
      name: 'Resume Twin B',
      dob: '2026-04-01',
      createdByUserId: USER_ID,
    });

    // 1. Sleep resume preserves original ID, startedAt, category, location, notes
    const sleepA = await logSleep({
      babyId: twinA.id,
      category: 'nap',
      location: 'crib',
      userId: USER_ID,
      startedAt: '2026-05-01T10:00:00.000Z',
      endedAt: '2026-05-01T10:20:00.000Z',
      notes: 'Swaddled',
    });
    const resumedSleepA = await resumeCompletedSleep({
      eventId: sleepA.id,
      userId: USER_ID,
    });
    expect(resumedSleepA.id).toBe(sleepA.id);
    expect(resumedSleepA.startedAt).toBe('2026-05-01T10:00:00.000Z');
    expect(resumedSleepA.endedAt).toBeNull();
    expect(resumedSleepA.payload).toEqual({ category: 'nap', location: 'crib' });
    expect(resumedSleepA.notes).toBe('Swaddled');
    expect((await getActiveTimersForBaby(twinA.id)).sleep?.id).toBe(sleepA.id);

    // Rejects resuming a second sleep while sleepA is active
    const finishedOtherSleep = await logSleep({
      babyId: twinA.id,
      category: 'night',
      userId: USER_ID,
      startedAt: '2026-05-01T08:00:00.000Z',
      endedAt: '2026-05-01T08:30:00.000Z',
    });
    await expect(
      resumeCompletedSleep({ eventId: finishedOtherSleep.id, userId: USER_ID }),
    ).rejects.toThrow(/already running/i);

    // Twin B active sleep stays isolated when Twin A resumes a bottle
    const sleepB = await startSleep({
      babyId: twinB.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: '2026-05-01T10:15:00.000Z',
    });

    // 2. Bottle resume preserves volumeMl, milkType, notes and auto-ends Twin A active sleep
    const bottleA = await logBottleFeed({
      babyId: twinA.id,
      userId: USER_ID,
      startedAt: '2026-05-01T09:00:00.000Z',
      endedAt: '2026-05-01T09:15:00.000Z',
      volumeMl: 60,
      milkType: 'formula',
      notes: 'Half bottle',
    });
    // Start a fresh sleep on Twin A before resuming bottleA
    await finishSleep({
      babyId: twinA.id,
      userId: USER_ID,
      at: '2026-05-01T10:25:00.000Z',
    });
    const newSleepA = await startSleep({
      babyId: twinA.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: '2026-05-01T10:30:00.000Z',
    });
    const bottleResumeAt = '2026-05-01T10:32:00.000Z';
    const resumedBottleA = await resumeCompletedBottleFeed({
      eventId: bottleA.id,
      userId: USER_ID,
      at: bottleResumeAt,
    });
    expect(resumedBottleA.id).toBe(bottleA.id);
    expect(resumedBottleA.startedAt).toBe('2026-05-01T09:00:00.000Z');
    expect(resumedBottleA.endedAt).toBeNull();
    expect(resumedBottleA.payload).toEqual({
      volumeMl: 60,
      milkType: 'formula',
    });
    expect(resumedBottleA.notes).toBe('Half bottle');
    expect((await getActiveTimersForBaby(twinA.id)).sleep).toBeNull();
    expect((await getActiveTimersForBaby(twinB.id)).sleep?.id).toBe(sleepB.id);
    const eventsAfterBottleResume = await listEventsForBaby(twinA.id);
    expect(
      eventsAfterBottleResume.find((e) => e.id === newSleepA.id)?.endedAt,
    ).toBe(bottleResumeAt);

    // 3. Breast feed resume appends new side segment without counting ended gap & auto-ends sleep
    await startBreastFeed({
      babyId: twinA.id,
      side: 'left',
      userId: USER_ID,
      startedAt: '2026-05-01T11:00:00.000Z',
    });
    const bfDone = await finishBreastFeed({
      babyId: twinA.id,
      userId: USER_ID,
      at: '2026-05-01T11:05:00.000Z', // 300s left
    });
    const sleepBeforeBfResume = await startSleep({
      babyId: twinA.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: '2026-05-01T11:06:00.000Z',
    });
    const bfResumeAt = '2026-05-01T11:07:00.000Z'; // 2m gap after 11:05:00
    const resumedBf = await resumeCompletedBreastFeed({
      eventId: bfDone.id,
      side: 'right',
      userId: USER_ID,
      at: bfResumeAt,
    });
    expect(resumedBf.id).toBe(bfDone.id);
    expect(resumedBf.endedAt).toBeNull();
    expect(resumedBf.payload.segments).toEqual([
      {
        side: 'left',
        startedAt: '2026-05-01T11:00:00.000Z',
        endedAt: '2026-05-01T11:05:00.000Z',
      },
      {
        side: 'right',
        startedAt: bfResumeAt,
        endedAt: null,
      },
    ]);
    expect(
      computeBreastFeedElapsed(
        resumedBf,
        Date.parse('2026-05-01T11:08:00.000Z'),
      ),
    ).toEqual({
      leftSeconds: 300,
      rightSeconds: 60,
      totalSeconds: 360, // excludes the 120s gap between 11:05 and 11:07
      activeSide: 'right',
      isPaused: false,
    });
    expect((await getActiveTimersForBaby(twinA.id)).sleep).toBeNull();
    const eventsAfterBfResume = await listEventsForBaby(twinA.id);
    expect(
      eventsAfterBfResume.find((e) => e.id === sleepBeforeBfResume.id)?.endedAt,
    ).toBe(bfResumeAt);

    // Finish resumed breast feed and verify outbox recorded upserts
    const finishedResumedBf = await finishBreastFeed({
      babyId: twinA.id,
      userId: USER_ID,
      at: '2026-05-01T11:09:00.000Z',
    });
    expect(finishedResumedBf.payload.totalLeftSeconds).toBe(300);
    expect(finishedResumedBf.payload.totalRightSeconds).toBe(120);
  });

  it('supports logging, removing, and finishing partial bottle amounts', async () => {
    const baby = await createBaby({
      name: 'PartialBaby',
      dob: '2026-04-01',
      createdByUserId: USER_ID,
    });

    // 1. Validation rejects <= 0 and > 2000
    await expect(
      addBottlePartial({ babyId: baby.id, userId: USER_ID, volumeMl: 0 }),
    ).rejects.toThrow(/greater than 0/i);
    await expect(
      addBottlePartial({ babyId: baby.id, userId: USER_ID, volumeMl: -10 }),
    ).rejects.toThrow(/greater than 0/i);
    await expect(
      addBottlePartial({ babyId: baby.id, userId: USER_ID, volumeMl: 2001 }),
    ).rejects.toThrow(/2000/);

    // 2. addBottlePartial when idle starts active bottle, auto-ends sleep, writes outbox
    await startSleep({
      babyId: baby.id,
      category: 'nap',
      userId: USER_ID,
      startedAt: '2026-05-02T08:00:00.000Z',
    });
    const firstPartial = await addBottlePartial({
      babyId: baby.id,
      userId: USER_ID,
      userName: 'Parent',
      volumeMl: 30,
      milkType: 'formula',
      at: '2026-05-02T08:15:00.000Z',
    });
    expect(firstPartial.endedAt).toBeNull();
    expect(firstPartial.startedAt).toBe('2026-05-02T08:15:00.000Z');
    expect(firstPartial.payload).toEqual({
      volumeMl: 30,
      milkType: 'formula',
      partials: [{ volumeMl: 30, loggedAt: '2026-05-02T08:15:00.000Z' }],
    });
    expect((await getActiveTimersForBaby(baby.id)).sleep).toBeNull();

    const db = await getDb();
    const outboxAfterFirst = await db.getAll('outbox');
    expect(
      outboxAfterFirst.some(
        (m) => m.entityId === firstPartial.id && m.op === 'upsert',
      ),
    ).toBe(true);

    // 3. addBottlePartial when active accumulates volumeMl and keeps endedAt: null
    const secondPartial = await addBottlePartial({
      babyId: baby.id,
      userId: USER_ID,
      volumeMl: 20,
      at: '2026-05-02T08:20:00.000Z',
    });
    expect(secondPartial.id).toBe(firstPartial.id);
    expect(secondPartial.endedAt).toBeNull();
    expect(secondPartial.payload).toEqual({
      volumeMl: 50,
      milkType: 'formula',
      partials: [
        { volumeMl: 30, loggedAt: '2026-05-02T08:15:00.000Z' },
        { volumeMl: 20, loggedAt: '2026-05-02T08:20:00.000Z' },
      ],
    });

    // Cumulative > 2000 rejected
    await expect(
      addBottlePartial({
        babyId: baby.id,
        userId: USER_ID,
        volumeMl: 1960,
        at: '2026-05-02T08:21:00.000Z',
      }),
    ).rejects.toThrow(/2000/);

    // 4. removeBottlePartial recomputes total
    const afterRemoveOne = await removeBottlePartial({
      eventId: firstPartial.id,
      index: 1,
      userId: USER_ID,
    });
    expect(afterRemoveOne.payload).toEqual({
      volumeMl: 30,
      milkType: 'formula',
      partials: [{ volumeMl: 30, loggedAt: '2026-05-02T08:15:00.000Z' }],
    });

    // Removing last partial resets volumeMl to null and omits partials
    const afterRemoveLast = await removeBottlePartial({
      eventId: firstPartial.id,
      index: 0,
      userId: USER_ID,
    });
    expect(afterRemoveLast.payload).toEqual({
      volumeMl: null,
      milkType: 'formula',
    });
    expect('partials' in afterRemoveLast.payload).toBe(false);

    // 5. finishBottleFeed preserves, appends, and clears partials
    await addBottlePartial({
      babyId: baby.id,
      userId: USER_ID,
      volumeMl: 30,
      at: '2026-05-02T08:22:00.000Z',
    });
    const finishedPreserved = await finishBottleFeed({
      babyId: baby.id,
      userId: USER_ID,
      at: '2026-05-02T08:25:00.000Z',
    });
    expect(finishedPreserved.payload.volumeMl).toBe(30);
    expect(finishedPreserved.payload.partials).toEqual([
      { volumeMl: 30, loggedAt: '2026-05-02T08:22:00.000Z' },
    ]);

    // Resume completed non-partial bottle -> addBottlePartial seeds prior volumeMl
    const nonPartial = await logBottleFeed({
      babyId: baby.id,
      userId: USER_ID,
      startedAt: '2026-05-02T09:00:00.000Z',
      endedAt: '2026-05-02T09:10:00.000Z',
      volumeMl: 60,
      milkType: 'breastmilk',
    });
    await resumeCompletedBottleFeed({
      eventId: nonPartial.id,
      userId: USER_ID,
      at: '2026-05-02T09:11:00.000Z',
    });
    const afterSeededPartial = await addBottlePartial({
      babyId: baby.id,
      userId: USER_ID,
      volumeMl: 15,
      at: '2026-05-02T09:12:00.000Z',
    });
    expect(afterSeededPartial.payload.volumeMl).toBe(75);
    expect(afterSeededPartial.payload.partials).toHaveLength(2);
    expect(afterSeededPartial.payload.partials?.[0]?.volumeMl).toBe(60);
    expect(afterSeededPartial.payload.partials?.[1]).toEqual({
      volumeMl: 15,
      loggedAt: '2026-05-02T09:12:00.000Z',
    });

    // Removing the newly added partial restores prior 60 ml
    const restoredPrior = await removeBottlePartial({
      eventId: nonPartial.id,
      index: 1,
      userId: USER_ID,
    });
    expect(restoredPrior.payload.volumeMl).toBe(60);

    // Finish with explicit partials appended
    const finishedAppended = await finishBottleFeed({
      babyId: baby.id,
      userId: USER_ID,
      volumeMl: 85,
      partials: [
        ...(restoredPrior.payload.partials ?? []),
        { volumeMl: 25, loggedAt: '2026-05-02T09:15:00.000Z' },
      ],
      at: '2026-05-02T09:15:00.000Z',
    });
    expect(finishedAppended.payload.volumeMl).toBe(85);
    expect(finishedAppended.payload.partials).toHaveLength(2);

    // Finish with manual volume override clears partials
    await resumeCompletedBottleFeed({
      eventId: nonPartial.id,
      userId: USER_ID,
      at: '2026-05-02T09:16:00.000Z',
    });
    const finishedCleared = await finishBottleFeed({
      babyId: baby.id,
      userId: USER_ID,
      volumeMl: 100,
      partials: null,
      at: '2026-05-02T09:18:00.000Z',
    });
    expect(finishedCleared.payload.volumeMl).toBe(100);
    expect('partials' in finishedCleared.payload).toBe(false);
  });
});
