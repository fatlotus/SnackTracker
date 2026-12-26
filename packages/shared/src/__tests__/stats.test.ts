import { describe, expect, it } from 'vitest';
import type { TrackingEvent } from '../schemas.js';
import {
  addDays,
  buildDailyActivityPattern,
  computeDailyStats,
  computeDateRangeStats,
  computeLastActivitySummary,
  computePeriodAverages,
  computeWakeWindows,
  computeWindowStats,
  getEventsForLocalDay,
  getEventsForTimeWindow,
  getWakeWindowsForWindow,
  localDayBounds,
  localOvernightBounds,
  localTimeMs,
  mlToOz,
  ozToMl,
  toLocalDateKey,
} from '../stats.js';

const BABY_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
let seq = 1;

function nextId(): string {
  const n = String(seq++).padStart(12, '0');
  return `00000000-0000-4000-8000-${n}`;
}

function makeBase(startedAt: string, endedAt: string | null = startedAt) {
  return {
    id: nextId(),
    babyId: BABY_ID,
    startedAt,
    endedAt,
    notes: null,
    loggedByUserId: USER_ID,
    loggedByName: 'Alex',
    updatedByUserId: USER_ID,
    createdAt: startedAt,
    updatedAt: endedAt ?? startedAt,
    deletedAt: null,
    serverSeq: 0,
  };
}

describe('DST-safe timezone helpers', () => {
  const tz = 'America/New_York';

  it('computes local date keys and addDays accurately', () => {
    expect(toLocalDateKey('2026-03-08T04:30:00.000Z', tz)).toBe('2026-03-07');
    expect(toLocalDateKey('2026-03-08T05:30:00.000Z', tz)).toBe('2026-03-08');
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29'); // leap year
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('handles DST spring-forward (23h day) and fall-back (25h day)', () => {
    // 2026-03-08 is spring-forward in America/New_York (EST -> EDT at 02:00)
    const springBounds = localDayBounds('2026-03-08', tz);
    expect(springBounds.endMs - springBounds.startMs).toBe(23 * 3600 * 1000);

    // 2026-11-01 is fall-back in America/New_York (EDT -> EST at 02:00)
    const fallBounds = localDayBounds('2026-11-01', tz);
    expect(fallBounds.endMs - fallBounds.startMs).toBe(25 * 3600 * 1000);

    // Standard day is 24h
    const normalBounds = localDayBounds('2026-06-15', tz);
    expect(normalBounds.endMs - normalBounds.startMs).toBe(24 * 3600 * 1000);
  });

  it('converts ml <-> oz accurately', () => {
    const ml = 120;
    const oz = mlToOz(ml);
    expect(oz).toBeCloseTo(4.05768, 4);
    expect(ozToMl(oz)).toBeCloseTo(120, 6);
  });

  it('throws RangeError on invalid dateKey in addDays and computeDateRangeStats', () => {
    expect(() => addDays('not-a-date', 1)).toThrow(RangeError);
    expect(() => addDays('2026-02-30', 1)).toThrow(RangeError);
    expect(() =>
      computeDateRangeStats([], 'not-a-date', '2026-06-02', tz),
    ).toThrow(RangeError);
    expect(() =>
      computeDateRangeStats([], '2026-06-01', '2026-02-30', tz),
    ).toThrow(RangeError);
  });
});

describe('computeDailyStats & midnight splits', () => {
  const tz = 'America/New_York'; // EDT (-04:00) in June

  it('splits multi-day sleep across local midnight boundaries', () => {
    // Starts 2026-06-01 22:00 EDT (2026-06-02T02:00:00Z)
    // Ends   2026-06-03 06:00 EDT (2026-06-03T10:00:00Z) -> 32 hours total:
    // June 1: 2h (7200s), June 2: 24h (86400s), June 3: 6h (21600s)
    const sleep: TrackingEvent = {
      ...makeBase('2026-06-02T02:00:00.000Z', '2026-06-03T10:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'night', location: 'crib' },
    };

    const d1 = computeDailyStats([sleep], '2026-06-01', tz);
    const d2 = computeDailyStats([sleep], '2026-06-02', tz);
    const d3 = computeDailyStats([sleep], '2026-06-03', tz);

    expect(d1.nightSleepSeconds).toBe(7200);
    expect(d1.totalSleepSeconds).toBe(7200);
    expect(d1.sleepSessionCount).toBe(1);
    expect(d1.nightCount).toBe(1);

    expect(d2.nightSleepSeconds).toBe(86400);
    expect(d2.totalSleepSeconds).toBe(86400);
    expect(d2.sleepSessionCount).toBe(0);

    expect(d3.nightSleepSeconds).toBe(21600);
    expect(d3.totalSleepSeconds).toBe(21600);
    expect(d3.sleepSessionCount).toBe(0);
  });

  it('splits sleep accurately across DST spring-forward and fall-back nights', () => {
    // Spring-forward: 2026-03-08 00:00 EST (05:00Z) to 2026-03-09 00:00 EDT (04:00Z) -> 23h
    const springSleep: TrackingEvent = {
      ...makeBase('2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'night' },
    };
    const springStats = computeDailyStats([springSleep], '2026-03-08', tz);
    expect(springStats.totalSleepSeconds).toBe(23 * 3600);

    // Fall-back: 2026-11-01 00:00 EDT (04:00Z) to 2026-11-02 00:00 EST (05:00Z) -> 25h
    const fallSleep: TrackingEvent = {
      ...makeBase('2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'night' },
    };
    const fallStats = computeDailyStats([fallSleep], '2026-11-01', tz);
    expect(fallStats.totalSleepSeconds).toBe(25 * 3600);
  });

  it('clamps ongoing timers (endedAt: null) to nowMs and excludes soft-deleted events', () => {
    const ongoingNap: TrackingEvent = {
      ...makeBase('2026-06-10T14:00:00.000Z', null), // 10:00 EDT
      type: 'sleep',
      payload: { category: 'nap' },
    };
    const deletedNap: TrackingEvent = {
      ...makeBase('2026-06-10T15:00:00.000Z', '2026-06-10T16:00:00.000Z'),
      type: 'sleep',
      deletedAt: '2026-06-10T16:05:00.000Z',
      payload: { category: 'nap' },
    };
    const nowMs = Date.parse('2026-06-10T14:45:00.000Z'); // 45 mins later

    const stats = computeDailyStats([ongoingNap, deletedNap], '2026-06-10', tz, nowMs);
    expect(stats.napSleepSeconds).toBe(45 * 60);
    expect(stats.sleepSessionCount).toBe(1);
    expect(stats.napCount).toBe(1);
  });

  it('splits breast_feed segments across midnight and falls back when segments empty', () => {
    // 2026-06-01 23:50 EDT = 2026-06-02T03:50:00Z
    // Left: 23:50 - 00:05 EDT (10m on June 1, 5m on June 2)
    // Right: 00:05 - 00:15 EDT (10m on June 2)
    const bfSplit: TrackingEvent = {
      ...makeBase('2026-06-02T03:50:00.000Z', '2026-06-02T04:15:00.000Z'),
      type: 'breast_feed',
      payload: {
        segments: [
          {
            side: 'left',
            startedAt: '2026-06-02T03:50:00.000Z',
            endedAt: '2026-06-02T04:05:00.000Z',
          },
          {
            side: 'right',
            startedAt: '2026-06-02T04:05:00.000Z',
            endedAt: '2026-06-02T04:15:00.000Z',
          },
        ],
        pausedAt: null,
        totalLeftSeconds: 900,
        totalRightSeconds: 600,
      },
    };

    // Empty segments fallback on June 2
    const bfFallback: TrackingEvent = {
      ...makeBase('2026-06-02T14:00:00.000Z', '2026-06-02T14:20:00.000Z'),
      type: 'breast_feed',
      payload: {
        segments: [],
        pausedAt: null,
        totalLeftSeconds: 400,
        totalRightSeconds: 500,
      },
    };

    const june1 = computeDailyStats([bfSplit, bfFallback], '2026-06-01', tz);
    expect(june1.breastLeftSeconds).toBe(600);
    expect(june1.breastRightSeconds).toBe(0);
    expect(june1.breastFeedCount).toBe(1);
    expect(june1.lastBreastSide).toBe('left');

    const june2 = computeDailyStats([bfSplit, bfFallback], '2026-06-02', tz);
    expect(june2.breastLeftSeconds).toBe(300 + 400);
    expect(june2.breastRightSeconds).toBe(600 + 500);
    expect(june2.breastTotalSeconds).toBe(1800);
    expect(june2.breastFeedCount).toBe(1);
    expect(june2.lastBreastSide).toBe('right');
  });

  it('handles bottle_feed (including 0 ml and null ml), clinical diaper counting, and spit_up', () => {
    const events: TrackingEvent[] = [
      {
        ...makeBase('2026-06-10T12:00:00.000Z', '2026-06-10T12:15:00.000Z'),
        type: 'bottle_feed',
        payload: { volumeMl: 90, milkType: 'breastmilk' },
      },
      {
        ...makeBase('2026-06-10T15:00:00.000Z', '2026-06-10T15:05:00.000Z'),
        type: 'bottle_feed',
        payload: { volumeMl: 0, milkType: 'formula' },
      },
      {
        ...makeBase('2026-06-10T18:00:00.000Z', '2026-06-10T18:10:00.000Z'),
        type: 'bottle_feed',
        payload: { volumeMl: null },
      },
      {
        ...makeBase('2026-06-10T13:00:00.000Z'),
        type: 'diaper',
        payload: { kind: 'wet' },
      },
      {
        ...makeBase('2026-06-10T14:00:00.000Z'),
        type: 'diaper',
        payload: { kind: 'poopy', hasRash: true },
      },
      {
        ...makeBase('2026-06-10T16:00:00.000Z'),
        type: 'diaper',
        payload: { kind: 'both', hasRash: false },
      },
      {
        ...makeBase('2026-06-10T12:20:00.000Z'),
        type: 'spit_up',
        payload: { severity: 'medium', relatedFeedId: nextId(), relatedFeedType: 'bottle_feed' },
      },
      {
        ...makeBase('2026-06-10T17:00:00.000Z'),
        type: 'spit_up',
        payload: { severity: 'large', relatedFeedId: null, relatedFeedType: null },
      },
    ];

    const stats = computeDailyStats(events, '2026-06-10', tz);
    expect(stats.bottleFeedCount).toBe(3);
    expect(stats.bottleTotalMl).toBe(90);
    expect(stats.bottleTotalSeconds).toBe(30 * 60);
    expect(stats.bottleMlByMilkType).toEqual({ breastmilk: 90, formula: 0 });

    // Clinical diaper counting: 1 wet + 1 poopy + 1 both => 2 wet, 2 poopy, 1 both, 3 events
    expect(stats.wetCount).toBe(2);
    expect(stats.poopyCount).toBe(2);
    expect(stats.bothCount).toBe(1);
    expect(stats.diaperEventCount).toBe(3);
    expect(stats.rashCount).toBe(1);

    expect(stats.spitUpCount).toBe(2);
    expect(stats.spitUpBySeverity).toEqual({
      small: 0,
      medium: 1,
      large: 1,
      unspecified: 0,
    });
    expect(stats.linkedSpitUpCount).toBe(1);
    expect(stats.standaloneSpitUpCount).toBe(1);
  });
});

describe('range stats, period averages, last activity, and day events', () => {
  const tz = 'UTC';

  it('zero-fills date range and computes 7/14/30-day averages', () => {
    const events: TrackingEvent[] = [
      {
        ...makeBase('2026-06-01T10:00:00.000Z', '2026-06-01T11:00:00.000Z'),
        type: 'sleep',
        payload: { category: 'nap' },
      },
      {
        ...makeBase('2026-06-03T12:00:00.000Z', '2026-06-03T12:10:00.000Z'),
        type: 'bottle_feed',
        payload: { volumeMl: 140, milkType: 'formula' },
      },
    ];

    const range7 = computeDateRangeStats(events, '2026-06-01', '2026-06-07', tz);
    expect(range7).toHaveLength(7);
    expect(range7[1]!.totalSleepSeconds).toBe(0);

    const avg7 = computePeriodAverages(range7);
    expect(avg7.days).toBe(7);
    expect(avg7.totals.totalSleepSeconds).toBe(3600);
    expect(avg7.averagesPerDay.bottleTotalMl).toBe(20);

    const range14 = computeDateRangeStats(events, '2026-06-01', '2026-06-14', tz);
    expect(computePeriodAverages(range14).days).toBe(14);

    const range30 = computeDateRangeStats(events, '2026-06-01', '2026-06-30', tz);
    expect(computePeriodAverages(range30).days).toBe(30);
  });

  it('computes last activity summary including ongoing timers and getEventsForLocalDay', () => {
    const ongoingSleep: TrackingEvent = {
      ...makeBase('2026-06-01T23:00:00.000Z', null),
      type: 'sleep',
      payload: { category: 'night' },
    };
    const bottle: TrackingEvent = {
      ...makeBase('2026-06-01T20:00:00.000Z', '2026-06-01T20:15:00.000Z'),
      type: 'bottle_feed',
      payload: { volumeMl: 100 },
    };
    const nowMs = Date.parse('2026-06-02T01:00:00.000Z');

    const summary = computeLastActivitySummary([bottle, ongoingSleep], nowMs);
    expect(summary.lastSleep?.isOngoing).toBe(true);
    expect(summary.lastSleep?.secondsSinceEnd).toBe(0);
    expect(summary.lastSleep?.secondsSinceStart).toBe(7200);
    expect(summary.lastFeed?.feedType).toBe('bottle_feed');
    expect(summary.lastBottleFeed?.volumeMl).toBe(100);
    expect(summary.lastFeed?.secondsSinceEnd).toBe(4 * 3600 + 45 * 60);

    const day2Events = getEventsForLocalDay([bottle, ongoingSleep], '2026-06-02', tz, nowMs);
    expect(day2Events).toHaveLength(1);
    expect(day2Events[0]!.id).toBe(ongoingSleep.id);
  });

  it('T5-SHARED-1: handles paused/ongoing breast_feed segments, startDateKey > endDateKey, and computePeriodAverages([])', () => {
    const pausedBf: TrackingEvent = {
      ...makeBase('2026-06-10T10:00:00.000Z', null),
      type: 'breast_feed',
      payload: {
        segments: [
          {
            side: 'left',
            startedAt: '2026-06-10T10:00:00.000Z',
            endedAt: null,
          },
        ],
        pausedAt: '2026-06-10T10:05:00.000Z', // 5 min = 300s
        totalLeftSeconds: 300,
        totalRightSeconds: 0,
      },
    };

    const ongoingBf: TrackingEvent = {
      ...makeBase('2026-06-10T12:00:00.000Z', null),
      type: 'breast_feed',
      payload: {
        segments: [
          {
            side: 'right',
            startedAt: '2026-06-10T12:00:00.000Z',
            endedAt: null,
          },
        ],
        pausedAt: null,
        totalLeftSeconds: 0,
        totalRightSeconds: 0,
      },
    };

    const nowMs = Date.parse('2026-06-10T12:12:00.000Z'); // 12 min = 720s after ongoingBf start
    const stats = computeDailyStats([pausedBf, ongoingBf], '2026-06-10', tz, nowMs);
    expect(stats.breastLeftSeconds).toBe(300);
    expect(stats.breastRightSeconds).toBe(720);
    expect(stats.breastTotalSeconds).toBe(1020);
    expect(stats.breastFeedCount).toBe(2);
    expect(stats.lastBreastSide).toBe('right');

    // Reversed date range returns []
    expect(
      computeDateRangeStats([pausedBf], '2026-06-15', '2026-06-10', tz),
    ).toEqual([]);

    // Empty period averages returns 0 days and zeroed metrics
    const emptyAvg = computePeriodAverages([]);
    expect(emptyAvg.days).toBe(0);
    expect(emptyAvg.totals.totalSleepSeconds).toBe(0);
    expect(emptyAvg.totals.totalFeedCount).toBe(0);
    expect(emptyAvg.averagesPerDay.totalSleepSeconds).toBe(0);
    expect(emptyAvg.averagesPerDay.bottleTotalMl).toBe(0);
  });

  it('aggregates vitamin events, concurrent offline logs, soft-deletes, DST boundaries, and period averages', () => {
    const vit1: TrackingEvent = {
      ...makeBase('2026-03-08T13:00:00.000Z', '2026-03-08T13:00:00.000Z'),
      type: 'vitamin',
      payload: {},
    };
    const vit2Concurrent: TrackingEvent = {
      ...makeBase('2026-03-08T14:30:00.000Z', '2026-03-08T14:30:00.000Z'),
      type: 'vitamin',
      payload: {},
    };
    const vitDeleted: TrackingEvent = {
      ...makeBase('2026-03-09T13:00:00.000Z', '2026-03-09T13:00:00.000Z'),
      deletedAt: '2026-03-09T13:05:00.000Z',
      type: 'vitamin',
      payload: {},
    };
    const vitFallBack: TrackingEvent = {
      ...makeBase('2026-11-01T16:00:00.000Z', '2026-11-01T16:00:00.000Z'),
      type: 'vitamin',
      payload: {},
    };

    const nyTz = 'America/New_York';
    // 0 events
    const emptyStats = computeDailyStats([], '2026-03-07', nyTz);
    expect(emptyStats.vitaminCount).toBe(0);
    expect(emptyStats.vitaminGiven).toBe(false);

    // 2 concurrent events on spring-forward DST day (2026-03-08)
    const dstSpringStats = computeDailyStats([vit1, vit2Concurrent], '2026-03-08', nyTz);
    expect(dstSpringStats.vitaminCount).toBe(2);
    expect(dstSpringStats.vitaminGiven).toBe(true);

    // Soft-deleted event on 2026-03-09
    const deletedStats = computeDailyStats([vitDeleted], '2026-03-09', nyTz);
    expect(deletedStats.vitaminCount).toBe(0);
    expect(deletedStats.vitaminGiven).toBe(false);

    // Fall-back DST day (2026-11-01)
    const dstFallStats = computeDailyStats([vitFallBack], '2026-11-01', nyTz);
    expect(dstFallStats.vitaminCount).toBe(1);
    expect(dstFallStats.vitaminGiven).toBe(true);

    // Period averages counts days where vitaminGiven is true (2 days out of 3)
    const avg = computePeriodAverages([emptyStats, dstSpringStats, dstFallStats]);
    expect(avg.totals.vitaminDaysCount).toBe(2);

    // LastActivitySummary picks up latest active vitamin
    const summary = computeLastActivitySummary(
      [vit1, vit2Concurrent, vitDeleted],
      Date.parse('2026-03-08T15:00:00.000Z'),
    );
    expect(summary.lastVitamin?.event.id).toBe(vit2Concurrent.id);
    expect(summary.lastVitamin?.secondsSinceStart).toBe(1800);
  });

  it('computes lastBreastFeed summary for null, ongoing, completed, segment fallback, and missing-side cases', () => {
    const nowMs = Date.parse('2026-06-15T14:30:00.000Z');

    // 1. No breast_feed events -> null
    expect(computeLastActivitySummary([], nowMs).lastBreastFeed).toBeNull();

    // 2. Ongoing breast_feed -> isOngoing: true, secondsSinceEnd: 0
    const ongoingBf: TrackingEvent = {
      ...makeBase('2026-06-15T14:20:00.000Z', null),
      type: 'breast_feed',
      payload: {
        segments: [
          {
            side: 'left',
            startedAt: '2026-06-15T14:20:00.000Z',
            endedAt: '2026-06-15T14:25:00.000Z',
          },
          {
            side: 'right',
            startedAt: '2026-06-15T14:25:00.000Z',
            endedAt: null,
          },
        ],
        pausedAt: null,
        totalLeftSeconds: 300,
        totalRightSeconds: 0,
      },
    };
    const ongoingSummary = computeLastActivitySummary([ongoingBf], nowMs);
    expect(ongoingSummary.lastBreastFeed?.isOngoing).toBe(true);
    expect(ongoingSummary.lastBreastFeed?.secondsSinceEnd).toBe(0);
    expect(ongoingSummary.lastBreastFeed?.lastSide).toBe('right');
    expect(ongoingSummary.lastBreastFeed?.durationSeconds).toBe(300);

    // 3. Completed breast_feed with totals -> side + durationSeconds + secondsSinceEnd
    const completedBf: TrackingEvent = {
      ...makeBase('2026-06-15T12:00:00.000Z', '2026-06-15T12:15:00.000Z'),
      type: 'breast_feed',
      payload: {
        segments: [
          {
            side: 'left',
            startedAt: '2026-06-15T12:00:00.000Z',
            endedAt: '2026-06-15T12:08:00.000Z',
          },
          {
            side: 'right',
            startedAt: '2026-06-15T12:08:00.000Z',
            endedAt: '2026-06-15T12:15:00.000Z',
          },
        ],
        pausedAt: null,
        totalLeftSeconds: 480,
        totalRightSeconds: 420,
      },
    };
    const completedSummary = computeLastActivitySummary([completedBf], nowMs);
    expect(completedSummary.lastBreastFeed?.isOngoing).toBe(false);
    expect(completedSummary.lastBreastFeed?.lastSide).toBe('right');
    expect(completedSummary.lastBreastFeed?.durationSeconds).toBe(900);
    expect(completedSummary.lastBreastFeed?.secondsSinceEnd).toBe(2 * 3600 + 15 * 60);

    // 4. Completed breast_feed with zero totals -> falls back to closed segment sum
    const segmentFallbackBf: TrackingEvent = {
      ...makeBase('2026-06-15T13:00:00.000Z', '2026-06-15T13:10:00.000Z'),
      type: 'breast_feed',
      payload: {
        segments: [
          {
            side: 'left',
            startedAt: '2026-06-15T13:00:00.000Z',
            endedAt: '2026-06-15T13:10:00.000Z',
          },
        ],
        pausedAt: null,
        totalLeftSeconds: 0,
        totalRightSeconds: 0,
      },
    };
    const fallbackSummary = computeLastActivitySummary([segmentFallbackBf], nowMs);
    expect(fallbackSummary.lastBreastFeed?.lastSide).toBe('left');
    expect(fallbackSummary.lastBreastFeed?.durationSeconds).toBe(600);
    expect(fallbackSummary.lastBreastFeed?.secondsSinceEnd).toBe(80 * 60);

    // 5. Missing-side fallback -> lastSide: null, durationSeconds from totals
    const missingSideBf: TrackingEvent = {
      ...makeBase('2026-06-15T14:00:00.000Z', '2026-06-15T14:10:00.000Z'),
      type: 'breast_feed',
      payload: {
        segments: [],
        pausedAt: null,
        totalLeftSeconds: 300,
        totalRightSeconds: 300,
      },
    };
    const missingSideSummary = computeLastActivitySummary([missingSideBf], nowMs);
    expect(missingSideSummary.lastBreastFeed?.lastSide).toBeNull();
    expect(missingSideSummary.lastBreastFeed?.durationSeconds).toBe(600);
    expect(missingSideSummary.lastBreastFeed?.secondsSinceEnd).toBe(20 * 60);
  });

  it('computes pumping and tummy_time daily stats with midnight splitting, ongoing timer clamping, and keeps totalFeedCount unaffected', () => {
    const tz = 'UTC';
    const pumpCrossingMidnight: TrackingEvent = {
      ...makeBase('2026-06-14T23:50:00.000Z', '2026-06-15T00:10:00.000Z'),
      type: 'pumping',
      payload: { side: 'both', volumeMl: 140, leftVolumeMl: 70, rightVolumeMl: 70 },
    };
    const ongoingPump: TrackingEvent = {
      ...makeBase('2026-06-15T08:00:00.000Z', null),
      type: 'pumping',
      payload: { side: 'left', volumeMl: null },
    };
    const deletedPump: TrackingEvent = {
      ...makeBase('2026-06-15T07:00:00.000Z', '2026-06-15T07:15:00.000Z'),
      deletedAt: '2026-06-15T07:20:00.000Z',
      type: 'pumping',
      payload: { side: 'right', volumeMl: 90 },
    };
    const tummyCrossingMidnight: TrackingEvent = {
      ...makeBase('2026-06-14T23:57:00.000Z', '2026-06-15T00:03:00.000Z'),
      type: 'tummy_time',
      payload: { mood: 'happy' },
    };
    const ongoingTummy: TrackingEvent = {
      ...makeBase('2026-06-15T08:05:00.000Z', null),
      type: 'tummy_time',
      payload: {},
    };

    const nowMs = Date.parse('2026-06-15T08:10:00.000Z');
    const allEvents = [
      pumpCrossingMidnight,
      ongoingPump,
      deletedPump,
      tummyCrossingMidnight,
      ongoingTummy,
    ];

    const day1 = computeDailyStats(allEvents, '2026-06-14', tz, nowMs);
    expect(day1.pumpingCount).toBe(1);
    expect(day1.pumpingTotalMl).toBe(140);
    expect(day1.pumpingTotalSeconds).toBe(600); // 10m before midnight
    expect(day1.totalFeedCount).toBe(0); // pumping does NOT increment totalFeedCount
    expect(day1.tummyTimeCount).toBe(1);
    expect(day1.tummyTimeTotalSeconds).toBe(180); // 3m before midnight

    const day2 = computeDailyStats(allEvents, '2026-06-15', tz, nowMs);
    expect(day2.pumpingCount).toBe(1); // only ongoingPump started on day 2 (deletedPump excluded)
    expect(day2.pumpingTotalMl).toBe(0);
    expect(day2.pumpingTotalSeconds).toBe(600 + 600); // 10m spillover + 10m ongoing
    expect(day2.totalFeedCount).toBe(0);
    expect(day2.tummyTimeCount).toBe(1);
    expect(day2.tummyTimeTotalSeconds).toBe(180 + 300); // 3m spillover + 5m ongoing

    const period = computePeriodAverages([day1, day2]);
    expect(period.totals.pumpingCount).toBe(2);
    expect(period.totals.pumpingTotalMl).toBe(140);
    expect(period.totals.pumpingTotalSeconds).toBe(1800);
    expect(period.averagesPerDay.pumpingTotalMl).toBe(70);
    expect(period.totals.tummyTimeCount).toBe(2);
    expect(period.totals.tummyTimeTotalSeconds).toBe(660);
    expect(period.averagesPerDay.tummyTimeTotalSeconds).toBe(330);
  });

  it('finds lastPumping and lastTummyTime in computeLastActivitySummary even when all other 6 categories are newer', () => {
    const nowMs = Date.parse('2026-06-15T18:00:00.000Z');
    const olderPump: TrackingEvent = {
      ...makeBase('2026-06-15T06:00:00.000Z', '2026-06-15T06:15:00.000Z'),
      type: 'pumping',
      payload: { side: 'both', volumeMl: 110 },
    };
    const olderTummy: TrackingEvent = {
      ...makeBase('2026-06-15T07:00:00.000Z', '2026-06-15T07:05:00.000Z'),
      type: 'tummy_time',
      payload: { mood: 'neutral' },
    };
    const newerEvents: TrackingEvent[] = [
      {
        ...makeBase('2026-06-15T12:00:00.000Z', '2026-06-15T12:10:00.000Z'),
        type: 'breast_feed',
        payload: { segments: [], pausedAt: null, totalLeftSeconds: 600, totalRightSeconds: 0 },
      },
      {
        ...makeBase('2026-06-15T13:00:00.000Z', '2026-06-15T13:10:00.000Z'),
        type: 'bottle_feed',
        payload: { volumeMl: 90, milkType: 'formula' },
      },
      {
        ...makeBase('2026-06-15T14:00:00.000Z', '2026-06-15T15:00:00.000Z'),
        type: 'sleep',
        payload: { category: 'nap' },
      },
      {
        ...makeBase('2026-06-15T15:10:00.000Z', '2026-06-15T15:10:00.000Z'),
        type: 'diaper',
        payload: { kind: 'wet' },
      },
      {
        ...makeBase('2026-06-15T15:20:00.000Z', '2026-06-15T15:20:00.000Z'),
        type: 'spit_up',
        payload: { severity: 'small' },
      },
      {
        ...makeBase('2026-06-15T15:30:00.000Z', '2026-06-15T15:30:00.000Z'),
        type: 'vitamin',
        payload: {},
      },
    ];

    const summary = computeLastActivitySummary(
      [olderPump, olderTummy, ...newerEvents],
      nowMs,
    );
    expect(summary.lastPumping?.event.id).toBe(olderPump.id);
    expect(summary.lastPumping?.volumeMl).toBe(110);
    expect(summary.lastPumping?.side).toBe('both');
    expect(summary.lastPumping?.durationSeconds).toBe(900);

    expect(summary.lastTummyTime?.event.id).toBe(olderTummy.id);
    expect(summary.lastTummyTime?.mood).toBe('neutral');
    expect(summary.lastTummyTime?.durationSeconds).toBe(300);
  });

  it('computes reading daily stats, midnight splitting, ongoing clamping, period averages, lastReading, and pattern hasData', () => {
    const tz = 'UTC';
    const readingCrossingMidnight: TrackingEvent = {
      ...makeBase('2026-06-14T23:55:00.000Z', '2026-06-15T00:05:00.000Z'),
      type: 'reading',
      payload: { bookTitle: 'Goodnight Moon' },
    };
    const ongoingReading: TrackingEvent = {
      ...makeBase('2026-06-15T08:00:00.000Z', null),
      type: 'reading',
      payload: {},
    };
    const deletedReading: TrackingEvent = {
      ...makeBase('2026-06-15T07:00:00.000Z', '2026-06-15T07:10:00.000Z'),
      deletedAt: '2026-06-15T07:15:00.000Z',
      type: 'reading',
      payload: { bookTitle: 'Deleted Book' },
    };
    const nowMs = Date.parse('2026-06-15T08:12:00.000Z');
    const allEvents = [readingCrossingMidnight, ongoingReading, deletedReading];

    const day1 = computeDailyStats(allEvents, '2026-06-14', tz, nowMs);
    expect(day1.readingCount).toBe(1);
    expect(day1.readingTotalSeconds).toBe(300); // 5m before midnight
    expect(day1.totalFeedCount).toBe(0);
    expect(day1.totalSleepSeconds).toBe(0);

    const day2 = computeDailyStats(allEvents, '2026-06-15', tz, nowMs);
    expect(day2.readingCount).toBe(1);
    expect(day2.readingTotalSeconds).toBe(300 + 720); // 5m spillover + 12m ongoing
    expect(day2.totalFeedCount).toBe(0);
    expect(day2.totalSleepSeconds).toBe(0);

    const period = computePeriodAverages([day1, day2]);
    expect(period.totals.readingCount).toBe(2);
    expect(period.totals.readingTotalSeconds).toBe(1320);
    expect(period.averagesPerDay.readingTotalSeconds).toBe(660);

    const summary = computeLastActivitySummary(
      [readingCrossingMidnight, deletedReading],
      nowMs,
    );
    expect(summary.lastReading?.event.id).toBe(readingCrossingMidnight.id);
    expect(summary.lastReading?.bookTitle).toBe('Goodnight Moon');
    expect(summary.lastReading?.durationSeconds).toBe(600);

    const patternRows = buildDailyActivityPattern(
      [readingCrossingMidnight],
      '2026-06-14',
      '2026-06-15',
      tz,
      nowMs,
      { includePumping: false },
    );
    expect(patternRows[0]?.hasData).toBe(true);
    expect(patternRows[1]?.hasData).toBe(true);
  });
});

describe('buildDailyActivityPattern', () => {
  const tz = 'America/New_York';

  it('splits overnight and multi-day sleep across local midnight boundaries', () => {
    // Starts 2026-06-01 22:00 EDT (2026-06-02T02:00:00Z)
    // Ends   2026-06-03 06:00 EDT (2026-06-03T10:00:00Z) -> 32h across 3 days
    const sleep: TrackingEvent = {
      ...makeBase('2026-06-02T02:00:00.000Z', '2026-06-03T10:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'night', location: 'crib' },
    };
    const nowMs = Date.parse('2026-06-05T12:00:00.000Z');

    const rows = buildDailyActivityPattern(
      [sleep],
      '2026-06-01',
      '2026-06-04',
      tz,
      nowMs,
      { includePumping: true },
    );

    expect(rows.map((r) => r.dateKey)).toEqual([
      '2026-06-01',
      '2026-06-02',
      '2026-06-03',
      '2026-06-04',
    ]);

    // Day 1: 22:00–24:00 (2h / 24h)
    expect(rows[0]!.hasData).toBe(true);
    expect(rows[0]!.awakeEndPct).toBe(100);
    expect(rows[0]!.segments).toHaveLength(1);
    expect(rows[0]!.segments[0]!.startPct).toBeCloseTo((22 / 24) * 100, 4);
    expect(rows[0]!.segments[0]!.widthPct).toBeCloseTo((2 / 24) * 100, 4);
    expect(rows[0]!.segments[0]!.durationSeconds).toBe(7200);
    expect(rows[0]!.segments[0]!.subKind).toBe('night');

    // Day 2: 00:00–24:00 (full day)
    expect(rows[1]!.hasData).toBe(true);
    expect(rows[1]!.segments).toHaveLength(1);
    expect(rows[1]!.segments[0]!.startPct).toBeCloseTo(0, 4);
    expect(rows[1]!.segments[0]!.widthPct).toBeCloseTo(100, 4);
    expect(rows[1]!.segments[0]!.durationSeconds).toBe(86400);

    // Day 3: 00:00–06:00 (6h / 24h)
    expect(rows[2]!.hasData).toBe(true);
    expect(rows[2]!.segments).toHaveLength(1);
    expect(rows[2]!.segments[0]!.startPct).toBeCloseTo(0, 4);
    expect(rows[2]!.segments[0]!.widthPct).toBeCloseTo(25, 4);
    expect(rows[2]!.segments[0]!.durationSeconds).toBe(21600);

    // Day 4: no data
    expect(rows[3]!.hasData).toBe(false);
    expect(rows[3]!.awakeEndPct).toBe(0);
    expect(rows[3]!.segments).toHaveLength(0);
  });

  it('normalizes 23h DST spring-forward and 25h DST fall-back days proportionally to [0, 100]', () => {
    // Spring-forward: 2026-03-08 00:00 EST (05:00Z) to 2026-03-09 00:00 EDT (04:00Z) -> 23h
    const springSleep: TrackingEvent = {
      ...makeBase('2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'night' },
    };
    const springRows = buildDailyActivityPattern(
      [springSleep],
      '2026-03-08',
      '2026-03-08',
      tz,
      Date.parse('2026-03-10T12:00:00.000Z'),
      { includePumping: false },
    );
    expect(springRows[0]!.segments).toHaveLength(1);
    expect(springRows[0]!.segments[0]!.startPct).toBeCloseTo(0, 4);
    expect(springRows[0]!.segments[0]!.widthPct).toBeCloseTo(100, 4);
    expect(springRows[0]!.segments[0]!.durationSeconds).toBe(23 * 3600);

    // Fall-back: 2026-11-01 00:00 EDT (04:00Z) to 2026-11-02 00:00 EST (05:00Z) -> 25h
    const fallSleep: TrackingEvent = {
      ...makeBase('2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'night' },
    };
    const fallRows = buildDailyActivityPattern(
      [fallSleep],
      '2026-11-01',
      '2026-11-01',
      tz,
      Date.parse('2026-11-05T12:00:00.000Z'),
      { includePumping: false },
    );
    expect(fallRows[0]!.segments).toHaveLength(1);
    expect(fallRows[0]!.segments[0]!.startPct).toBeCloseTo(0, 4);
    expect(fallRows[0]!.segments[0]!.widthPct).toBeCloseTo(100, 4);
    expect(fallRows[0]!.segments[0]!.widthPct).toBeLessThanOrEqual(100);
    expect(fallRows[0]!.segments[0]!.durationSeconds).toBe(25 * 3600);
  });

  it('handles ongoing timers, paused breast feeds, empty-segments fallback, and clock skew', () => {
    // Today is 2026-06-10 in UTC, nowMs = 12:00:00Z (50% of day)
    const nowMs = Date.parse('2026-06-10T12:00:00.000Z');

    // Ongoing sleep started at 10:00Z
    const ongoingSleep: TrackingEvent = {
      ...makeBase('2026-06-10T10:00:00.000Z', null),
      type: 'sleep',
      payload: { category: 'nap' },
    };

    // Paused breast_feed with 2 segments and a 10m pause gap
    const pausedBreast: TrackingEvent = {
      ...makeBase('2026-06-10T06:00:00.000Z', null),
      type: 'breast_feed',
      payload: {
        segments: [
          {
            side: 'left',
            startedAt: '2026-06-10T06:00:00.000Z',
            endedAt: '2026-06-10T06:10:00.000Z',
          },
          {
            side: 'right',
            startedAt: '2026-06-10T06:20:00.000Z',
            endedAt: null,
          },
        ],
        pausedAt: '2026-06-10T06:30:00.000Z',
        totalLeftSeconds: 600,
        totalRightSeconds: 600,
      },
    };

    // Manual breast_feed with empty segments falling back to totalLeftSeconds + totalRightSeconds
    const fallbackBreast: TrackingEvent = {
      ...makeBase('2026-06-10T08:00:00.000Z', '2026-06-10T08:00:00.000Z'),
      type: 'breast_feed',
      payload: {
        segments: [],
        pausedAt: null,
        totalLeftSeconds: 600,
        totalRightSeconds: 300,
      },
    };

    // Clock-skewed ongoing event with startedAt > nowMs
    const skewedFeed: TrackingEvent = {
      ...makeBase('2026-06-10T12:30:00.000Z', null),
      type: 'bottle_feed',
      payload: { volumeMl: 60, milkType: 'formula' },
    };

    const rows = buildDailyActivityPattern(
      [ongoingSleep, pausedBreast, fallbackBreast, skewedFeed],
      '2026-06-10',
      '2026-06-11',
      'UTC',
      nowMs,
      { includePumping: true },
    );

    // Today (2026-06-10): awakeEndPct = 50%
    expect(rows[0]!.hasData).toBe(true);
    expect(rows[0]!.awakeEndPct).toBeCloseTo(50, 4);

    // Segments: pausedBreast (2 segs), fallbackBreast (1 seg), ongoingSleep (1 seg), skewedFeed (1 seg)
    const segs = rows[0]!.segments;
    expect(segs).toHaveLength(5);

    expect(segs[0]!.subKind).toBe('breast_feed');
    expect(segs[0]!.durationSeconds).toBe(600);
    expect(segs[0]!.isOngoing).toBe(false);

    expect(segs[1]!.subKind).toBe('breast_feed');
    expect(segs[1]!.durationSeconds).toBe(600); // clamped to pausedAt 06:30Z
    expect(segs[1]!.isOngoing).toBe(false);

    expect(segs[2]!.subKind).toBe('breast_feed');
    expect(segs[2]!.durationSeconds).toBe(900); // 600 + 300 fallback

    expect(segs[3]!.subKind).toBe('nap');
    expect(segs[3]!.durationSeconds).toBe(7200); // 10:00Z -> 12:00Z
    expect(segs[3]!.isOngoing).toBe(true);

    expect(segs[4]!.subKind).toBe('bottle_feed');
    expect(segs[4]!.widthPct).toBe(0);
    expect(segs[4]!.durationSeconds).toBe(0);
    expect(segs[4]!.isOngoing).toBe(true);

    // Future day (2026-06-11): awakeEndPct = 0
    expect(rows[1]!.hasData).toBe(false);
    expect(rows[1]!.awakeEndPct).toBe(0);
  });

  it('preserves zero-duration manual bottle/pumping logs, excludes soft-deleted events, and keeps overlapping pumping separate', () => {
    const nowMs = Date.parse('2026-06-12T00:00:00.000Z');
    const sleep: TrackingEvent = {
      ...makeBase('2026-06-10T00:00:00.000Z', '2026-06-10T06:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'night' },
    };
    const zeroBottle: TrackingEvent = {
      ...makeBase('2026-06-10T09:00:00.000Z', '2026-06-10T09:00:00.000Z'),
      type: 'bottle_feed',
      payload: { volumeMl: 120, milkType: 'breastmilk' },
    };
    const overlapPump: TrackingEvent = {
      ...makeBase('2026-06-10T03:00:00.000Z', '2026-06-10T03:20:00.000Z'),
      type: 'pumping',
      payload: { volumeMl: 95, side: 'both' },
    };
    const zeroPump: TrackingEvent = {
      ...makeBase('2026-06-10T15:00:00.000Z', '2026-06-10T15:00:00.000Z'),
      type: 'pumping',
      payload: { volumeMl: 80, side: 'left' },
    };
    const deletedSleep: TrackingEvent = {
      ...makeBase('2026-06-10T12:00:00.000Z', '2026-06-10T14:00:00.000Z'),
      deletedAt: '2026-06-10T14:05:00.000Z',
      type: 'sleep',
      payload: { category: 'nap' },
    };

    const rows = buildDailyActivityPattern(
      [sleep, zeroBottle, overlapPump, zeroPump, deletedSleep],
      '2026-06-10',
      '2026-06-10',
      'UTC',
      nowMs,
      { includePumping: true },
    );

    const day = rows[0]!;
    expect(day.hasData).toBe(true);
    // Baby-state segments: sleep + zeroBottle (deletedSleep excluded, pumping kept separate)
    expect(day.segments).toHaveLength(2);
    expect(day.segments[0]!.kind).toBe('sleep');
    expect(day.segments[0]!.widthPct).toBeCloseTo(25, 4);
    expect(day.segments[1]!.kind).toBe('eating');
    expect(day.segments[1]!.subKind).toBe('bottle_feed');
    expect(day.segments[1]!.startPct).toBeCloseTo(37.5, 4);
    expect(day.segments[1]!.widthPct).toBe(0);
    expect(day.segments[1]!.durationSeconds).toBe(0);
    expect(day.segments[1]!.volumeMl).toBe(120);

    // Pumping overlay segments: overlapPump + zeroPump
    expect(day.pumpingSegments).toHaveLength(2);
    expect(day.pumpingSegments[0]!.startPct).toBeCloseTo(12.5, 4);
    expect(day.pumpingSegments[0]!.durationSeconds).toBe(1200);
    expect(day.pumpingSegments[0]!.volumeMl).toBe(95);
    expect(day.pumpingSegments[1]!.startPct).toBeCloseTo(62.5, 4);
    expect(day.pumpingSegments[1]!.widthPct).toBe(0);
    expect(day.pumpingSegments[1]!.durationSeconds).toBe(0);
  });

  it('enforces includePumping: false ACL with zero side-channel leak on pumping-only days', () => {
    const nowMs = Date.parse('2026-06-12T00:00:00.000Z');
    const pumpOnlyDayEvent: TrackingEvent = {
      ...makeBase('2026-06-09T10:00:00.000Z', '2026-06-09T10:20:00.000Z'),
      type: 'pumping',
      payload: { volumeMl: 100, side: 'both' },
    };
    const sharedDayDiaper: TrackingEvent = {
      ...makeBase('2026-06-10T11:00:00.000Z', '2026-06-10T11:00:00.000Z'),
      type: 'diaper',
      payload: { kind: 'wet' },
    };
    const sharedDayPump: TrackingEvent = {
      ...makeBase('2026-06-10T14:00:00.000Z', '2026-06-10T14:15:00.000Z'),
      type: 'pumping',
      payload: { volumeMl: 90, side: 'right' },
    };

    const nonParentRows = buildDailyActivityPattern(
      [pumpOnlyDayEvent, sharedDayDiaper, sharedDayPump],
      '2026-06-09',
      '2026-06-10',
      'UTC',
      nowMs,
      { includePumping: false },
    );

    // Day 1 (pumping-only): MUST remain hasData: false & awakeEndPct: 0!
    expect(nonParentRows[0]!.hasData).toBe(false);
    expect(nonParentRows[0]!.awakeEndPct).toBe(0);
    expect(nonParentRows[0]!.segments).toHaveLength(0);
    expect(nonParentRows[0]!.pumpingSegments).toHaveLength(0);

    // Day 2 (diaper + pumping): hasData: true from diaper, zero pumpingSegments
    expect(nonParentRows[1]!.hasData).toBe(true);
    expect(nonParentRows[1]!.awakeEndPct).toBe(100);
    expect(nonParentRows[1]!.segments).toHaveLength(0);
    expect(nonParentRows[1]!.pumpingSegments).toHaveLength(0);

    // Parent sees both days with pumpingSegments populated
    const parentRows = buildDailyActivityPattern(
      [pumpOnlyDayEvent, sharedDayDiaper, sharedDayPump],
      '2026-06-09',
      '2026-06-10',
      'UTC',
      nowMs,
      { includePumping: true },
    );
    expect(parentRows[0]!.hasData).toBe(true);
    expect(parentRows[0]!.awakeEndPct).toBe(100);
    expect(parentRows[0]!.pumpingSegments).toHaveLength(1);
    expect(parentRows[1]!.pumpingSegments).toHaveLength(1);
  });

  it('handles reversed or invalid date ranges safely', () => {
    const nowMs = Date.parse('2026-06-12T00:00:00.000Z');
    expect(
      buildDailyActivityPattern([], '2026-06-10', '2026-06-05', 'UTC', nowMs, {
        includePumping: false,
      }),
    ).toEqual([]);
    expect(() =>
      buildDailyActivityPattern([], 'invalid', '2026-06-10', 'UTC', nowMs, {
        includePumping: false,
      }),
    ).toThrow(RangeError);
  });
});

describe('localTimeMs & localOvernightBounds (DST-safe)', () => {
  const tz = 'America/New_York';

  it('computes 15h standard, 14h spring-forward, and 16h fall-back overnight windows', () => {
    const standard = localOvernightBounds('2026-06-15', tz);
    expect(standard.endMs - standard.startMs).toBe(15 * 3600 * 1000);
    expect(standard.startMs).toBe(localTimeMs('2026-06-14', 18, tz, 0));
    expect(standard.endMs).toBe(localTimeMs('2026-06-15', 9, tz, 0));

    // Spring-forward overnight: 2026-03-07 18:00 EST -> 2026-03-08 09:00 EDT = 14h
    const spring = localOvernightBounds('2026-03-08', tz);
    expect(spring.endMs - spring.startMs).toBe(14 * 3600 * 1000);

    // Fall-back overnight: 2026-10-31 18:00 EDT -> 2026-11-01 09:00 EST = 16h
    const fall = localOvernightBounds('2026-11-01', tz);
    expect(fall.endMs - fall.startMs).toBe(16 * 3600 * 1000);
  });

  it('throws RangeError for invalid hour or minute', () => {
    expect(() => localTimeMs('2026-06-15', 24, tz)).toThrow(RangeError);
    expect(() => localTimeMs('2026-06-15', -1, tz)).toThrow(RangeError);
    expect(() => localTimeMs('2026-06-15', 12, tz, 60)).toThrow(RangeError);
  });
});

describe('computeWakeWindows & time window helpers', () => {
  const tz = 'America/New_York'; // EDT (-04:00) in June

  it('returns empty array for no sleeps or a single ongoing sleep', () => {
    expect(computeWakeWindows([], Date.parse('2026-06-10T12:00:00.000Z'))).toEqual([]);

    const ongoing: TrackingEvent = {
      ...makeBase('2026-06-10T10:00:00.000Z', null),
      type: 'sleep',
      payload: { category: 'nap' },
    };
    expect(computeWakeWindows([ongoing], Date.parse('2026-06-10T11:00:00.000Z'))).toEqual([]);
  });

  it('appends an ongoing wake window after a completed sleep within max duration', () => {
    const sleep: TrackingEvent = {
      ...makeBase('2026-06-10T10:00:00.000Z', '2026-06-10T11:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'nap' },
    };
    const nowMs = Date.parse('2026-06-10T12:30:00.000Z');
    const windows = computeWakeWindows([sleep], nowMs);
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({
      isOngoing: true,
      durationSeconds: 90 * 60,
      precedingSleepId: sleep.id,
      precedingSleepCategory: 'nap',
      followingSleepId: null,
      followingSleepCategory: null,
      endedAt: null,
    });

    // If endedAt >= nowMs, no ongoing wake window
    expect(computeWakeWindows([sleep], Date.parse('2026-06-10T11:00:00.000Z'))).toEqual([]);
    // If gap > 24h, stale ongoing wake window is omitted
    expect(computeWakeWindows([sleep], Date.parse('2026-06-12T12:00:00.000Z'))).toEqual([]);
  });

  it('computes completed wake windows, merges overlapping/touching sleeps, ignores soft-deleted and >24h gaps', () => {
    const night1: TrackingEvent = {
      ...makeBase('2026-06-10T00:00:00.000Z', '2026-06-10T03:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'night' },
    };
    // Overlapping sleep extending night1 to 03:30
    const overlap: TrackingEvent = {
      ...makeBase('2026-06-10T02:30:00.000Z', '2026-06-10T03:30:00.000Z'),
      type: 'sleep',
      payload: { category: 'night' },
    };
    // Touching sleep extending span to 04:00
    const touching: TrackingEvent = {
      ...makeBase('2026-06-10T03:30:00.000Z', '2026-06-10T04:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'night' },
    };
    // Soft-deleted sleep that must be ignored
    const deleted: TrackingEvent = {
      ...makeBase('2026-06-10T04:10:00.000Z', '2026-06-10T04:20:00.000Z'),
      type: 'sleep',
      deletedAt: '2026-06-10T04:25:00.000Z',
      payload: { category: 'nap' },
    };
    // Next night sleep 45m later (04:45 - 06:00)
    const night2: TrackingEvent = {
      ...makeBase('2026-06-10T04:45:00.000Z', '2026-06-10T06:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'night' },
    };
    // Nap after a >24h logging gap (2026-06-11T07:00)
    const afterGap: TrackingEvent = {
      ...makeBase('2026-06-11T07:00:00.000Z', '2026-06-11T08:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'nap' },
    };

    const nowMs = Date.parse('2026-06-11T09:00:00.000Z');
    const windows = computeWakeWindows(
      [afterGap, night2, deleted, touching, overlap, night1],
      nowMs,
    );
    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({
      startMs: Date.parse('2026-06-10T04:00:00.000Z'),
      endMs: Date.parse('2026-06-10T04:45:00.000Z'),
      durationSeconds: 45 * 60,
      isOngoing: false,
      precedingSleepId: touching.id,
      precedingSleepCategory: 'night',
      followingSleepId: night2.id,
      followingSleepCategory: 'night',
    });
    // Ongoing wake window after `afterGap`
    expect(windows[1]).toMatchObject({
      startMs: Date.parse('2026-06-11T08:00:00.000Z'),
      endMs: nowMs,
      durationSeconds: 60 * 60,
      isOngoing: true,
      precedingSleepId: afterGap.id,
      precedingSleepCategory: 'nap',
    });
  });

  it('filters events and wake windows accurately for an overnight window', () => {
    // 2026-06-14 20:00 EDT (2026-06-15T00:00Z) - 23:30 EDT (03:30Z)
    const eveningSleep: TrackingEvent = {
      ...makeBase('2026-06-15T00:00:00.000Z', '2026-06-15T03:30:00.000Z'),
      type: 'sleep',
      payload: { category: 'night' },
    };
    // 2026-06-15 00:15 EDT (04:15Z) - 04:00 EDT (08:00Z)
    const midNightSleep: TrackingEvent = {
      ...makeBase('2026-06-15T04:15:00.000Z', '2026-06-15T08:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'night' },
    };
    // 2026-06-15 00:00 EDT (point event at exact midnight)
    const midnightDiaper: TrackingEvent = {
      ...makeBase('2026-06-15T04:00:00.000Z'),
      type: 'diaper',
      payload: { kind: 'wet' },
    };
    // Daytime nap outside overnight window: 2026-06-15 11:00 EDT (15:00Z) - 12:00 EDT (16:00Z)
    const middayNap: TrackingEvent = {
      ...makeBase('2026-06-15T15:00:00.000Z', '2026-06-15T16:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'nap' },
    };

    const allEvents = [eveningSleep, midNightSleep, midnightDiaper, middayNap];
    const bounds = localOvernightBounds('2026-06-15', tz);
    const nowMs = Date.parse('2026-06-15T16:00:00.000Z');

    const windowEvents = getEventsForTimeWindow(
      allEvents,
      bounds.startMs,
      bounds.endMs,
      nowMs,
    );
    expect(windowEvents.map((e) => e.id)).toEqual([
      eveningSleep.id,
      midnightDiaper.id,
      midNightSleep.id,
    ]);

    const windowWakes = getWakeWindowsForWindow(
      allEvents,
      bounds.startMs,
      bounds.endMs,
      nowMs,
    );
    // 45m night waking (23:30-00:15) AND morning wake window (04:00-11:00) overlapping 09:00
    expect(windowWakes).toHaveLength(2);
    expect(windowWakes[0]!.durationSeconds).toBe(45 * 60);
    expect(windowWakes[1]!.durationSeconds).toBe(7 * 3600);

    const stats = computeWindowStats(
      allEvents,
      bounds.startMs,
      bounds.endMs,
      '2026-06-15',
      tz,
      nowMs,
    );
    expect(stats.wakeWindowCount).toBe(2);
    // Overlap inside [18:00, 09:00): 45m + 5h (04:00..09:00) = 5h 45m
    expect(stats.totalWakeWindowSeconds).toBe((45 + 300) * 60);
    expect(stats.longestWakeWindowSeconds).toBe(7 * 3600);
    expect(stats.avgWakeWindowSeconds).toBe(((45 + 420) * 60) / 2);
  });

  it('splits cross-midnight wake window awake seconds and computes weighted period averages', () => {
    // June 14 23:00 EDT (2026-06-15T03:00Z) wake -> June 15 01:00 EDT (05:00Z) sleep (120m total: 60m June 14, 60m June 15)
    const s0: TrackingEvent = {
      ...makeBase('2026-06-15T01:00:00.000Z', '2026-06-15T03:00:00.000Z'),
      type: 'sleep',
      payload: { category: 'night' },
    };
    const s1: TrackingEvent = {
      ...makeBase('2026-06-15T05:00:00.000Z', '2026-06-15T06:00:00.000Z'), // 120m wake started June 14
      type: 'sleep',
      payload: { category: 'night' },
    };
    // Three 60m wake windows on June 15
    const s2: TrackingEvent = {
      ...makeBase('2026-06-15T07:00:00.000Z', '2026-06-15T08:00:00.000Z'), // 60m wake
      type: 'sleep',
      payload: { category: 'night' },
    };
    const s3: TrackingEvent = {
      ...makeBase('2026-06-15T09:00:00.000Z', '2026-06-15T10:00:00.000Z'), // 60m wake
      type: 'sleep',
      payload: { category: 'nap' },
    };
    const s4: TrackingEvent = {
      ...makeBase('2026-06-15T11:00:00.000Z', '2026-06-15T12:00:00.000Z'), // 60m wake
      type: 'sleep',
      payload: { category: 'nap' },
    };
    const nowMs = Date.parse('2026-06-15T12:00:00.000Z');

    const d14 = computeDailyStats([s0, s1, s2, s3, s4], '2026-06-14', tz, nowMs);
    const d15 = computeDailyStats([s0, s1, s2, s3, s4], '2026-06-15', tz, nowMs);

    expect(d14.wakeWindowCount).toBe(1);
    expect(d14.totalWakeWindowSeconds).toBe(60 * 60);
    expect(d14.avgWakeWindowSeconds).toBe(120 * 60);
    expect(d14.longestWakeWindowSeconds).toBe(120 * 60);

    expect(d15.wakeWindowCount).toBe(3);
    expect(d15.totalWakeWindowSeconds).toBe((60 + 180) * 60); // 60m spillover + 3x60m
    expect(d15.avgWakeWindowSeconds).toBe(60 * 60);
    expect(d15.longestWakeWindowSeconds).toBe(60 * 60);

    const period = computePeriodAverages([d14, d15]);
    expect(period.totals.wakeWindowCount).toBe(4);
    expect(period.averagesPerDay.wakeWindowCount).toBe(2);
    // Weighted mean: (1*120 + 3*60) / 4 = 75m (NOT unweighted 90m)
    expect(period.totals.avgWakeWindowSeconds).toBe(75 * 60);
    expect(period.averagesPerDay.avgWakeWindowSeconds).toBe(75 * 60);
    expect(period.totals.longestWakeWindowSeconds).toBe(120 * 60);
    expect(period.averagesPerDay.longestWakeWindowSeconds).toBe(90 * 60);
  });
});


