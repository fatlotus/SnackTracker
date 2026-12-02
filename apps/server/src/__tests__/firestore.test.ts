import crypto from 'node:crypto';
import type { Firestore } from '@google-cloud/firestore';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FirestoreStorageAdapter } from '../db/firestore.js';

interface QueryFilter {
  field: string;
  op: '==' | '>';
  value: unknown;
}

class FakeDocRef {
  constructor(
    readonly collectionName: string,
    readonly id: string,
    private readonly store: FakeFirestore,
  ) {}

  async get() {
    return this.store.readDoc(this.collectionName, this.id);
  }

  async set(data: Record<string, unknown>, options?: { merge?: boolean }) {
    this.store.writeDoc(this.collectionName, this.id, data, options?.merge);
  }
}

class FakeQuery {
  constructor(
    private readonly collectionName: string,
    private readonly filters: QueryFilter[],
    private readonly store: FakeFirestore,
  ) {}

  where(field: string, op: '==' | '>', value: unknown): FakeQuery {
    return new FakeQuery(
      this.collectionName,
      [...this.filters, { field, op, value }],
      this.store,
    );
  }

  async get() {
    return this.store.runQuery(this.collectionName, this.filters);
  }
}

class FakeFirestore {
  readonly collections = new Map<string, Map<string, Record<string, unknown>>>();
  readonly readCounts = new Map<string, number>();
  simulateMissingEventsIndex = false;
  eventsIndexedQueryAttempts = 0;

  resetReadCounts(): void {
    this.readCounts.clear();
  }

  getReadCount(collectionName: string): number {
    return this.readCounts.get(collectionName) ?? 0;
  }

  getTotalReads(): number {
    let total = 0;
    for (const count of this.readCounts.values()) {
      total += count;
    }
    return total;
  }

  private bumpReads(collectionName: string, count: number): void {
    // Firestore bills at least 1 read for an empty query, and 1 per returned doc.
    const billed = Math.max(1, count);
    this.readCounts.set(
      collectionName,
      (this.readCounts.get(collectionName) ?? 0) + billed,
    );
  }

  private getCol(name: string): Map<string, Record<string, unknown>> {
    let col = this.collections.get(name);
    if (!col) {
      col = new Map();
      this.collections.set(name, col);
    }
    return col;
  }

  collection(name: string) {
    return {
      doc: (id: string) => new FakeDocRef(name, id, this),
      where: (field: string, op: '==' | '>', value: unknown) =>
        new FakeQuery(name, [{ field, op, value }], this),
    };
  }

  readDoc(collectionName: string, id: string) {
    this.bumpReads(collectionName, 1);
    const data = this.getCol(collectionName).get(id);
    const ref = new FakeDocRef(collectionName, id, this);
    return {
      id,
      ref,
      exists: data !== undefined,
      data: () => (data ? structuredClone(data) : undefined),
    };
  }

  writeDoc(
    collectionName: string,
    id: string,
    data: Record<string, unknown>,
    merge?: boolean,
  ): void {
    const col = this.getCol(collectionName);
    const existing = col.get(id);
    const next =
      merge && existing
        ? { ...structuredClone(existing), ...structuredClone(data) }
        : structuredClone(data);
    col.set(id, next);
  }

  runQuery(collectionName: string, filters: QueryFilter[]) {
    const isCompositeEventsSeqQuery =
      collectionName === 'events' &&
      filters.some((f) => f.field === 'babyId' && f.op === '==') &&
      filters.some((f) => f.field === 'serverSeq' && f.op === '>');

    if (isCompositeEventsSeqQuery) {
      this.eventsIndexedQueryAttempts += 1;
      if (this.simulateMissingEventsIndex) {
        const err = new Error(
          '9 FAILED_PRECONDITION: The query requires an index.',
        ) as Error & { code: number };
        err.code = 9;
        throw err;
      }
    }

    const col = this.getCol(collectionName);
    const matches: Array<{
      id: string;
      ref: FakeDocRef;
      exists: true;
      data: () => Record<string, unknown>;
    }> = [];

    for (const [id, doc] of col.entries()) {
      const ok = filters.every((f) => {
        const val = doc[f.field];
        if (f.op === '==') return val === f.value;
        if (f.op === '>') {
          return typeof val === 'number' && typeof f.value === 'number' && val > f.value;
        }
        return false;
      });
      if (ok) {
        matches.push({
          id,
          ref: new FakeDocRef(collectionName, id, this),
          exists: true,
          data: () => structuredClone(doc),
        });
      }
    }

    this.bumpReads(collectionName, matches.length);
    return {
      empty: matches.length === 0,
      docs: matches,
    };
  }

  async runTransaction<T>(
    fn: (tx: {
      get: (target: FakeDocRef | FakeQuery) => Promise<unknown>;
      set: (
        ref: FakeDocRef,
        data: Record<string, unknown>,
        options?: { merge?: boolean },
      ) => void;
    }) => Promise<T>,
  ): Promise<T> {
    const pendingWrites: Array<{
      ref: FakeDocRef;
      data: Record<string, unknown>;
      merge?: boolean;
    }> = [];
    const tx = {
      get: async (target: FakeDocRef | FakeQuery) => target.get(),
      set: (
        ref: FakeDocRef,
        data: Record<string, unknown>,
        options?: { merge?: boolean },
      ) => {
        pendingWrites.push({ ref, data, merge: options?.merge });
      },
    };
    const result = await fn(tx);
    for (const w of pendingWrites) {
      this.writeDoc(w.ref.collectionName, w.ref.id, w.data, w.merge);
    }
    return result;
  }

  async terminate(): Promise<void> {}
}

function makeDiaperEvent(babyId: string, userId: string, nowIso: string) {
  return {
    id: crypto.randomUUID(),
    babyId,
    type: 'diaper' as const,
    startedAt: nowIso,
    endedAt: nowIso,
    payload: { kind: 'wet' as const },
    notes: null,
    loggedByUserId: userId,
    loggedByName: 'Parent',
    updatedByUserId: userId,
    createdAt: nowIso,
    updatedAt: nowIso,
    deletedAt: null,
  };
}

function makeBabyPayload(id: string, userId: string, nowIso: string, name = 'Ada') {
  return {
    id,
    name,
    dob: '2026-01-15',
    birthWeightGrams: 3400,
    avatarColor: '#2563eb',
    notes: null,
    isArchived: false,
    createdByUserId: userId,
    createdAt: nowIso,
    updatedAt: nowIso,
    deletedAt: null,
  };
}

describe('FirestoreStorageAdapter read optimizations', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function setupAdapter(fakeDb = new FakeFirestore()) {
    const adapter = new FirestoreStorageAdapter({
      firestore: fakeDb as unknown as Firestore,
    });
    await adapter.init();
    return { adapter, fakeDb };
  }

  it('short-circuits pullSince with a single sync_meta read when latestSeq <= sinceSeq', async () => {
    const { adapter, fakeDb } = await setupAdapter();
    const now = '2026-06-01T12:00:00.000Z';
    const userId = crypto.randomUUID();
    const babyId = crypto.randomUUID();

    await adapter.createUser({
      id: userId,
      email: 'a@example.com',
      displayName: 'Alice',
      passwordHash: 'hash',
      createdAt: now,
    });

    await adapter.applySyncMutations({
      userId,
      userDisplayName: 'Alice',
      serverNowIso: now,
      mutations: [
        {
          mutationId: crypto.randomUUID(),
          entityType: 'baby',
          op: 'upsert',
          data: makeBabyPayload(babyId, userId, now),
          clientUpdatedAt: now,
        },
        ...Array.from({ length: 20 }, () => ({
          mutationId: crypto.randomUUID(),
          entityType: 'event' as const,
          op: 'upsert' as const,
          data: makeDiaperEvent(babyId, userId, now),
          clientUpdatedAt: now,
        })),
      ],
    });

    const initialPull = await adapter.pullSince({ userId, sinceSeq: 0 });
    expect(initialPull.babies).toHaveLength(1);
    expect(initialPull.events).toHaveLength(20);
    // Internal lastEventSeq must never leak to API responses
    expect('lastEventSeq' in initialPull.babies[0]!).toBe(false);

    // Idle poll at latestSeq should only read sync_meta/seq (1 read total)
    fakeDb.resetReadCounts();
    const idlePull = await adapter.pullSince({
      userId,
      sinceSeq: initialPull.latestSeq,
    });
    expect(idlePull).toEqual({
      babies: [],
      members: [],
      events: [],
      latestSeq: initialPull.latestSeq,
    });
    expect(fakeDb.getTotalReads()).toBe(1);
    expect(fakeDb.getReadCount('sync_meta')).toBe(1);
    expect(fakeDb.getReadCount('events')).toBe(0);
    expect(fakeDb.getReadCount('babies')).toBe(0);
    expect(fakeDb.getReadCount('baby_members')).toBe(0);
  });

  it('skips querying events when another account advances global latestSeq', async () => {
    const { adapter, fakeDb } = await setupAdapter();
    const now = '2026-06-01T12:00:00.000Z';
    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    const babyA = crypto.randomUUID();
    const babyB = crypto.randomUUID();

    await adapter.createUser({
      id: userA,
      email: 'a@example.com',
      displayName: 'Alice',
      passwordHash: 'hash',
      createdAt: now,
    });
    await adapter.createUser({
      id: userB,
      email: 'b@example.com',
      displayName: 'Bob',
      passwordHash: 'hash',
      createdAt: now,
    });

    await adapter.applySyncMutations({
      userId: userA,
      userDisplayName: 'Alice',
      serverNowIso: now,
      mutations: [
        {
          mutationId: crypto.randomUUID(),
          entityType: 'baby',
          op: 'upsert',
          data: makeBabyPayload(babyA, userA, now, 'Baby A'),
          clientUpdatedAt: now,
        },
        ...Array.from({ length: 50 }, () => ({
          mutationId: crypto.randomUUID(),
          entityType: 'event' as const,
          op: 'upsert' as const,
          data: makeDiaperEvent(babyA, userA, now),
          clientUpdatedAt: now,
        })),
      ],
    });

    const pullA1 = await adapter.pullSince({ userId: userA, sinceSeq: 0 });
    expect(pullA1.events).toHaveLength(50);

    // Account B creates a baby and logs an event, advancing global latestSeq
    await adapter.applySyncMutations({
      userId: userB,
      userDisplayName: 'Bob',
      serverNowIso: now,
      mutations: [
        {
          mutationId: crypto.randomUUID(),
          entityType: 'baby',
          op: 'upsert',
          data: makeBabyPayload(babyB, userB, now, 'Baby B'),
          clientUpdatedAt: now,
        },
        {
          mutationId: crypto.randomUUID(),
          entityType: 'event',
          op: 'upsert',
          data: makeDiaperEvent(babyB, userB, now),
          clientUpdatedAt: now,
        },
      ],
    });

    // Account A polls: global latestSeq advanced, but babyA.lastEventSeq <= pullA1.latestSeq
    fakeDb.resetReadCounts();
    const pullA2 = await adapter.pullSince({
      userId: userA,
      sinceSeq: pullA1.latestSeq,
    });
    expect(pullA2.babies).toEqual([]);
    expect(pullA2.members).toEqual([]);
    expect(pullA2.events).toEqual([]);
    expect(pullA2.latestSeq).toBeGreaterThan(pullA1.latestSeq);
    // Zero reads on events collection!
    expect(fakeDb.getReadCount('events')).toBe(0);
  });

  it('uses indexed serverSeq delta query when baby has new events, reading only deltas', async () => {
    const { adapter, fakeDb } = await setupAdapter();
    const now = '2026-06-01T12:00:00.000Z';
    const userId = crypto.randomUUID();
    const babyId = crypto.randomUUID();

    await adapter.createUser({
      id: userId,
      email: 'a@example.com',
      displayName: 'Alice',
      passwordHash: 'hash',
      createdAt: now,
    });

    await adapter.applySyncMutations({
      userId,
      userDisplayName: 'Alice',
      serverNowIso: now,
      mutations: [
        {
          mutationId: crypto.randomUUID(),
          entityType: 'baby',
          op: 'upsert',
          data: makeBabyPayload(babyId, userId, now),
          clientUpdatedAt: now,
        },
        ...Array.from({ length: 40 }, () => ({
          mutationId: crypto.randomUUID(),
          entityType: 'event' as const,
          op: 'upsert' as const,
          data: makeDiaperEvent(babyId, userId, now),
          clientUpdatedAt: now,
        })),
      ],
    });

    const pull1 = await adapter.pullSince({ userId, sinceSeq: 0 });
    expect(pull1.events).toHaveLength(40);

    // Add 1 new event
    const newEvt = makeDiaperEvent(babyId, userId, '2026-06-01T12:05:00.000Z');
    await adapter.applySyncMutations({
      userId,
      userDisplayName: 'Alice',
      serverNowIso: '2026-06-01T12:05:00.000Z',
      mutations: [
        {
          mutationId: crypto.randomUUID(),
          entityType: 'event',
          op: 'upsert',
          data: newEvt,
          clientUpdatedAt: '2026-06-01T12:05:00.000Z',
        },
      ],
    });

    fakeDb.resetReadCounts();
    const pull2 = await adapter.pullSince({ userId, sinceSeq: pull1.latestSeq });
    expect(pull2.events).toHaveLength(1);
    expect(pull2.events[0]!.id).toBe(newEvt.id);
    // Only 1 event document read (instead of all 41)
    expect(fakeDb.getReadCount('events')).toBe(1);
    expect(fakeDb.eventsIndexedQueryAttempts).toBe(1);
  });

  it('falls back gracefully when composite index is missing and retries after cooldown', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));

    const fakeDb = new FakeFirestore();
    fakeDb.simulateMissingEventsIndex = true;
    const { adapter } = await setupAdapter(fakeDb);
    const now = '2026-06-01T12:00:00.000Z';
    const userId = crypto.randomUUID();
    const babyId = crypto.randomUUID();

    await adapter.createUser({
      id: userId,
      email: 'a@example.com',
      displayName: 'Alice',
      passwordHash: 'hash',
      createdAt: now,
    });

    await adapter.applySyncMutations({
      userId,
      userDisplayName: 'Alice',
      serverNowIso: now,
      mutations: [
        {
          mutationId: crypto.randomUUID(),
          entityType: 'baby',
          op: 'upsert',
          data: makeBabyPayload(babyId, userId, now),
          clientUpdatedAt: now,
        },
        ...Array.from({ length: 10 }, () => ({
          mutationId: crypto.randomUUID(),
          entityType: 'event' as const,
          op: 'upsert' as const,
          data: makeDiaperEvent(babyId, userId, now),
          clientUpdatedAt: now,
        })),
      ],
    });

    const pull1 = await adapter.pullSince({ userId, sinceSeq: 0 });
    expect(pull1.events).toHaveLength(10);

    // Write event #11 while composite index is missing -> falls back cleanly
    const evt11 = makeDiaperEvent(babyId, userId, '2026-06-01T12:01:00.000Z');
    await adapter.applySyncMutations({
      userId,
      userDisplayName: 'Alice',
      serverNowIso: '2026-06-01T12:01:00.000Z',
      mutations: [
        {
          mutationId: crypto.randomUUID(),
          entityType: 'event',
          op: 'upsert',
          data: evt11,
          clientUpdatedAt: '2026-06-01T12:01:00.000Z',
        },
      ],
    });

    const pull2 = await adapter.pullSince({ userId, sinceSeq: pull1.latestSeq });
    expect(pull2.events).toHaveLength(1);
    expect(pull2.events[0]!.id).toBe(evt11.id);
    expect(fakeDb.eventsIndexedQueryAttempts).toBe(1);

    // Write event #12 immediately -> uses cached fallback without retrying failed index query
    const evt12 = makeDiaperEvent(babyId, userId, '2026-06-01T12:02:00.000Z');
    await adapter.applySyncMutations({
      userId,
      userDisplayName: 'Alice',
      serverNowIso: '2026-06-01T12:02:00.000Z',
      mutations: [
        {
          mutationId: crypto.randomUUID(),
          entityType: 'event',
          op: 'upsert',
          data: evt12,
          clientUpdatedAt: '2026-06-01T12:02:00.000Z',
        },
      ],
    });

    const pull3 = await adapter.pullSince({ userId, sinceSeq: pull2.latestSeq });
    expect(pull3.events).toHaveLength(1);
    expect(pull3.events[0]!.id).toBe(evt12.id);
    expect(fakeDb.eventsIndexedQueryAttempts).toBe(1);

    // Advance past 10-minute cooldown after index is created -> uses indexed query again
    fakeDb.simulateMissingEventsIndex = false;
    vi.advanceTimersByTime(10 * 60_000 + 1);

    const evt13 = makeDiaperEvent(babyId, userId, '2026-06-01T12:15:00.000Z');
    await adapter.applySyncMutations({
      userId,
      userDisplayName: 'Alice',
      serverNowIso: '2026-06-01T12:15:00.000Z',
      mutations: [
        {
          mutationId: crypto.randomUUID(),
          entityType: 'event',
          op: 'upsert',
          data: evt13,
          clientUpdatedAt: '2026-06-01T12:15:00.000Z',
        },
      ],
    });

    fakeDb.resetReadCounts();
    const pull4 = await adapter.pullSince({ userId, sinceSeq: pull3.latestSeq });
    expect(pull4.events).toHaveLength(1);
    expect(pull4.events[0]!.id).toBe(evt13.id);
    expect(fakeDb.eventsIndexedQueryAttempts).toBe(2);
    expect(fakeDb.getReadCount('events')).toBe(1);
  });

  it('caches findUserById within TTL and clears cache on close', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));

    const { adapter, fakeDb } = await setupAdapter();
    const now = '2026-06-01T12:00:00.000Z';
    const userId = crypto.randomUUID();

    await adapter.createUser({
      id: userId,
      email: 'cache@example.com',
      displayName: 'Cached User',
      passwordHash: 'hash',
      createdAt: now,
    });

    // createUser warms the cache -> 0 Firestore reads
    fakeDb.resetReadCounts();
    const u1 = await adapter.findUserById(userId);
    expect(u1?.displayName).toBe('Cached User');
    expect(fakeDb.getReadCount('users')).toBe(0);

    // Advance past 5-minute TTL -> hits Firestore once, then caches again
    vi.advanceTimersByTime(5 * 60_000 + 1);
    const u2 = await adapter.findUserById(userId);
    expect(u2?.displayName).toBe('Cached User');
    expect(fakeDb.getReadCount('users')).toBe(1);

    const u3 = await adapter.findUserById(userId);
    expect(u3?.displayName).toBe('Cached User');
    expect(fakeDb.getReadCount('users')).toBe(1);

    // close() clears cache
    await adapter.close();
    await adapter.init();
    fakeDb.resetReadCounts();
    const u4 = await adapter.findUserById(userId);
    expect(u4?.displayName).toBe('Cached User');
    expect(fakeDb.getReadCount('users')).toBe(1);
  });

  it('updates lastEventSeq on event delete and supports legacy babies without lastEventSeq', async () => {
    const { adapter, fakeDb } = await setupAdapter();
    const now = '2026-06-01T12:00:00.000Z';
    const userId = crypto.randomUUID();
    const babyId = crypto.randomUUID();

    await adapter.createUser({
      id: userId,
      email: 'legacy@example.com',
      displayName: 'Legacy User',
      passwordHash: 'hash',
      createdAt: now,
    });

    const evt = makeDiaperEvent(babyId, userId, now);
    await adapter.applySyncMutations({
      userId,
      userDisplayName: 'Legacy User',
      serverNowIso: now,
      mutations: [
        {
          mutationId: crypto.randomUUID(),
          entityType: 'baby',
          op: 'upsert',
          data: makeBabyPayload(babyId, userId, now),
          clientUpdatedAt: now,
        },
        {
          mutationId: crypto.randomUUID(),
          entityType: 'event',
          op: 'upsert',
          data: evt,
          clientUpdatedAt: now,
        },
      ],
    });

    // Simulate a legacy baby doc written before lastEventSeq existed
    const storedBaby = fakeDb.collections.get('babies')?.get(babyId);
    expect(storedBaby).toBeDefined();
    delete storedBaby!.lastEventSeq;

    const pull1 = await adapter.pullSince({ userId, sinceSeq: 0 });
    expect(pull1.events).toHaveLength(1);

    // Delete the event -> should populate lastEventSeq and return deleted tombstone
    const delTime = '2026-06-01T12:05:00.000Z';
    await adapter.applySyncMutations({
      userId,
      userDisplayName: 'Legacy User',
      serverNowIso: delTime,
      mutations: [
        {
          mutationId: crypto.randomUUID(),
          entityType: 'event',
          op: 'delete',
          data: { id: evt.id, deletedAt: delTime },
          clientUpdatedAt: delTime,
        },
      ],
    });

    const pull2 = await adapter.pullSince({ userId, sinceSeq: pull1.latestSeq });
    expect(pull2.events).toHaveLength(1);
    expect(pull2.events[0]!.deletedAt).toBe(delTime);
    expect(
      typeof fakeDb.collections.get('babies')?.get(babyId)?.lastEventSeq,
    ).toBe('number');
  });
});
