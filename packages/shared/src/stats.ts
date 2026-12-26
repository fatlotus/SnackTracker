import type {
  BreastFeedEvent,
  BottleFeedEvent,
  BreastSide,
  DiaperEvent,
  DiaperKind,
  MilkType,
  PumpingEvent,
  PumpingSide,
  ReadingEvent,
  SleepCategory,
  SleepEvent,
  SpitUpEvent,
  SpitUpSeverity,
  TrackingEvent,
  TummyTimeEvent,
  TummyTimeMood,
  VitaminEvent,
} from './schemas.js';

// ============================================================================
// Constants & Unit Conversions
// ============================================================================

export const ML_PER_OZ = 29.5735295625;

export function mlToOz(ml: number): number {
  return ml / ML_PER_OZ;
}

export function ozToMl(oz: number): number {
  return oz * ML_PER_OZ;
}

// ============================================================================
// DST-Safe Timezone & Calendar Helpers (Pure Intl.DateTimeFormat)
// ============================================================================

const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();
const dateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getDateFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = dateFormatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dateFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = dateTimeFormatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    dateTimeFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function toEpochMs(isoOrMs: string | number): number {
  return typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
}

/**
 * Formats an ISO-8601 timestamp or epoch ms into a `YYYY-MM-DD` local date key
 * in the specified IANA timezone.
 */
export function toLocalDateKey(
  isoOrMs: string | number,
  timeZone: string,
): string {
  const ms = toEpochMs(isoOrMs);
  const parts = getDateFormatter(timeZone).formatToParts(new Date(ms));
  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  return `${year}-${month}-${day}`;
}

/**
 * Formats an ISO-8601 timestamp or epoch ms into `YYYY-MM-DD HH:mm:ss`
 * in the specified IANA timezone.
 */
export function formatLocalDateTime(
  isoOrMs: string | number,
  timeZone: string,
): string {
  const ms = toEpochMs(isoOrMs);
  const parts = getDateTimeFormatter(timeZone).formatToParts(new Date(ms));
  let year = '';
  let month = '';
  let day = '';
  let hour = '00';
  let minute = '00';
  let second = '00';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
    else if (part.type === 'hour') hour = part.value === '24' ? '00' : part.value;
    else if (part.type === 'minute') minute = part.value;
    else if (part.type === 'second') second = part.value;
  }
  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseDateKey(dateKey: string): { year: number; month: number; day: number } {
  const match = DATE_KEY_RE.exec(dateKey);
  if (!match) {
    throw new RangeError(`Invalid dateKey "${dateKey}": expected YYYY-MM-DD`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    throw new RangeError(`Invalid calendar dateKey "${dateKey}"`);
  }
  return { year, month, day };
}

/**
 * Adds `days` (positive or negative) to a `YYYY-MM-DD` date key using pure
 * UTC calendar arithmetic (immune to DST).
 */
export function addDays(dateKey: string, days: number): string {
  const { year, month, day } = parseDateKey(dateKey);
  const dt = new Date(Date.UTC(year, month - 1, day + days));
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getLocalClockAsUtcMs(utcMs: number, timeZone: string): number {
  const parts = getDateTimeFormatter(timeZone).formatToParts(new Date(utcMs));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') {
      const h = Number(part.value);
      hour = h === 24 ? 0 : h;
    } else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
  }
  return Date.UTC(year, month - 1, day, hour, minute, second, 0);
}

export const DEFAULT_OVERNIGHT_START_HOUR = 18;
export const DEFAULT_OVERNIGHT_END_HOUR = 9;

/**
 * Returns the exact UTC epoch millisecond timestamp for a local clock time
 * (`dateKey` at `hour:minute:00`) in `timeZone`, with iterative offset
 * refinement to handle DST transitions accurately.
 */
export function localTimeMs(
  dateKey: string,
  hour: number,
  timeZone: string,
  minute: number = 0,
): number {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new RangeError(`Invalid hour "${hour}": expected integer 0..23`);
  }
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new RangeError(`Invalid minute "${minute}": expected integer 0..59`);
  }
  const { year, month, day } = parseDateKey(dateKey);
  const targetLocalAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let candidate = targetLocalAsUtc;

  // Iterative offset refinement handles DST transitions accurately
  for (let i = 0; i < 3; i++) {
    const localAsUtc = getLocalClockAsUtcMs(candidate, timeZone);
    const diff = targetLocalAsUtc - localAsUtc;
    if (diff === 0) break;
    candidate += diff;
  }

  return candidate;
}

function localMidnightMs(dateKey: string, timeZone: string): number {
  return localTimeMs(dateKey, 0, timeZone, 0);
}

/**
 * Returns the exact UTC epoch millisecond bounds `[startMs, endMs)` for a local
 * calendar day in `timeZone`. On DST spring-forward days this is 23h; on
 * fall-back days this is 25h.
 */
export function localDayBounds(
  dateKey: string,
  timeZone: string,
): { startMs: number; endMs: number } {
  const startMs = localMidnightMs(dateKey, timeZone);
  const nextDateKey = addDays(dateKey, 1);
  const endMs = localMidnightMs(nextDateKey, timeZone);
  return { startMs, endMs };
}

/**
 * Returns the exact UTC epoch millisecond bounds `[startMs, endMs)` for an
 * overnight window ending on `morningDateKey` (default 18:00 the prior evening
 * through 09:00 that morning). DST-safe: 14h on spring-forward nights, 16h on
 * fall-back nights, 15h on standard nights.
 */
export function localOvernightBounds(
  morningDateKey: string,
  timeZone: string,
  startHour: number = DEFAULT_OVERNIGHT_START_HOUR,
  endHour: number = DEFAULT_OVERNIGHT_END_HOUR,
): { startMs: number; endMs: number } {
  const prevDateKey = addDays(morningDateKey, -1);
  const startMs = localTimeMs(prevDateKey, startHour, timeZone, 0);
  const endMs = localTimeMs(morningDateKey, endHour, timeZone, 0);
  return { startMs, endMs };
}

function overlapSeconds(
  segStartMs: number,
  segEndMs: number,
  dayStartMs: number,
  dayEndMs: number,
): number {
  const start = Math.max(segStartMs, dayStartMs);
  const end = Math.min(segEndMs, dayEndMs);
  return end > start ? (end - start) / 1000 : 0;
}

// ============================================================================
// Stats Types & Aggregation
// ============================================================================

export interface DailyStats {
  dateKey: string;

  // Sleep
  totalSleepSeconds: number;
  napSleepSeconds: number;
  nightSleepSeconds: number;
  sleepSessionCount: number;
  napCount: number;
  nightCount: number;

  // Breast feeding
  breastLeftSeconds: number;
  breastRightSeconds: number;
  breastTotalSeconds: number;
  breastFeedCount: number;
  lastBreastSide: BreastSide | null;

  // Bottle feeding
  bottleTotalSeconds: number;
  bottleFeedCount: number;
  bottleTotalMl: number;
  bottleMlByMilkType: Partial<Record<MilkType, number>>;

  // Combined feeding
  totalFeedCount: number;

  // Diaper (clinical counting: `both` increments wetCount, poopyCount, AND bothCount)
  wetCount: number;
  poopyCount: number;
  bothCount: number;
  diaperEventCount: number;
  rashCount: number;

  // Spit-up
  spitUpCount: number;
  spitUpBySeverity: {
    small: number;
    medium: number;
    large: number;
    unspecified: number;
  };
  linkedSpitUpCount: number;
  standaloneSpitUpCount: number;

  // Vitamins
  vitaminCount: number;
  vitaminGiven: boolean;

  // Pumping
  pumpingCount: number;
  pumpingTotalSeconds: number;
  pumpingTotalMl: number;

  // Tummy Time
  tummyTimeCount: number;
  tummyTimeTotalSeconds: number;

  // Reading Aloud
  readingCount: number;
  readingTotalSeconds: number;

  // Wake windows (implicitly calculated from gaps between sleep sessions)
  wakeWindowCount: number;
  totalWakeWindowSeconds: number;
  avgWakeWindowSeconds: number;
  longestWakeWindowSeconds: number;
}

export function createEmptyDailyStats(dateKey: string): DailyStats {
  return {
    dateKey,
    totalSleepSeconds: 0,
    napSleepSeconds: 0,
    nightSleepSeconds: 0,
    sleepSessionCount: 0,
    napCount: 0,
    nightCount: 0,
    breastLeftSeconds: 0,
    breastRightSeconds: 0,
    breastTotalSeconds: 0,
    breastFeedCount: 0,
    lastBreastSide: null,
    bottleTotalSeconds: 0,
    bottleFeedCount: 0,
    bottleTotalMl: 0,
    bottleMlByMilkType: {},
    totalFeedCount: 0,
    wetCount: 0,
    poopyCount: 0,
    bothCount: 0,
    diaperEventCount: 0,
    rashCount: 0,
    spitUpCount: 0,
    spitUpBySeverity: {
      small: 0,
      medium: 0,
      large: 0,
      unspecified: 0,
    },
    linkedSpitUpCount: 0,
    standaloneSpitUpCount: 0,
    vitaminCount: 0,
    vitaminGiven: false,
    pumpingCount: 0,
    pumpingTotalSeconds: 0,
    pumpingTotalMl: 0,
    tummyTimeCount: 0,
    tummyTimeTotalSeconds: 0,
    readingCount: 0,
    readingTotalSeconds: 0,
    wakeWindowCount: 0,
    totalWakeWindowSeconds: 0,
    avgWakeWindowSeconds: 0,
    longestWakeWindowSeconds: 0,
  };
}

function effectiveEventEndMs(event: TrackingEvent, nowMs: number): number {
  if (event.endedAt !== null) {
    return Date.parse(event.endedAt);
  }
  return Math.max(Date.parse(event.startedAt), nowMs);
}

function isActiveEvent(event: TrackingEvent): boolean {
  return event.deletedAt == null;
}

// ============================================================================
// Implicit Wake Window Calculation
// ============================================================================

/**
 * Maximum duration (in seconds) for a calculated wake window. Prevents
 * multi-day logging gaps from producing bogus multi-day wake windows.
 */
export const MAX_WAKE_WINDOW_SECONDS = 24 * 3600;

export interface WakeWindow {
  id: string;
  startedAt: string;
  endedAt: string | null;
  startMs: number;
  endMs: number;
  durationSeconds: number;
  isOngoing: boolean;
  precedingSleepId: string;
  precedingSleepCategory: SleepCategory;
  followingSleepId: string | null;
  followingSleepCategory: SleepCategory | null;
}

/**
 * Computes chronological wake windows from gaps between consecutive non-deleted
 * sleep events. Overlapping or touching sleep spans are merged so they never
 * produce zero or negative wake windows. When the latest sleep span has ended
 * and `nowMs` is later (within `maxDurationSeconds`), an ongoing wake window
 * is appended.
 */
export function computeWakeWindows(
  events: readonly TrackingEvent[],
  nowMs: number = Date.now(),
  maxDurationSeconds: number = MAX_WAKE_WINDOW_SECONDS,
): WakeWindow[] {
  const sleeps = events
    .filter((e): e is SleepEvent => isActiveEvent(e) && e.type === 'sleep')
    .map((event) => ({
      event,
      startMs: Date.parse(event.startedAt),
      endMs: effectiveEventEndMs(event, nowMs),
      isOngoing: event.endedAt === null,
    }))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  if (sleeps.length === 0) {
    return [];
  }

  interface MergedSleepSpan {
    startMs: number;
    endMs: number;
    isOngoing: boolean;
    firstSleep: SleepEvent;
    lastSleep: SleepEvent;
  }

  const merged: MergedSleepSpan[] = [];
  for (const s of sleeps) {
    const prev = merged[merged.length - 1];
    if (prev && s.startMs <= prev.endMs) {
      if (s.endMs >= prev.endMs) {
        prev.endMs = s.endMs;
        prev.lastSleep = s.event;
      }
      prev.isOngoing = prev.isOngoing || s.isOngoing;
    } else {
      merged.push({
        startMs: s.startMs,
        endMs: s.endMs,
        isOngoing: s.isOngoing,
        firstSleep: s.event,
        lastSleep: s.event,
      });
    }
  }

  const wakeWindows: WakeWindow[] = [];
  for (let i = 0; i < merged.length - 1; i++) {
    const prevSpan = merged[i]!;
    const nextSpan = merged[i + 1]!;
    const startMs = prevSpan.endMs;
    const endMs = nextSpan.startMs;
    const durationSeconds = (endMs - startMs) / 1000;
    if (durationSeconds > 0 && durationSeconds <= maxDurationSeconds) {
      wakeWindows.push({
        id: `wake:${prevSpan.lastSleep.id}:${nextSpan.firstSleep.id}`,
        startedAt: new Date(startMs).toISOString(),
        endedAt: new Date(endMs).toISOString(),
        startMs,
        endMs,
        durationSeconds,
        isOngoing: false,
        precedingSleepId: prevSpan.lastSleep.id,
        precedingSleepCategory: prevSpan.lastSleep.payload.category,
        followingSleepId: nextSpan.firstSleep.id,
        followingSleepCategory: nextSpan.firstSleep.payload.category,
      });
    }
  }

  const last = merged[merged.length - 1]!;
  if (!last.isOngoing && nowMs > last.endMs) {
    const durationSeconds = (nowMs - last.endMs) / 1000;
    if (durationSeconds > 0 && durationSeconds <= maxDurationSeconds) {
      wakeWindows.push({
        id: `wake:${last.lastSleep.id}:ongoing`,
        startedAt: new Date(last.endMs).toISOString(),
        endedAt: null,
        startMs: last.endMs,
        endMs: nowMs,
        durationSeconds,
        isOngoing: true,
        precedingSleepId: last.lastSleep.id,
        precedingSleepCategory: last.lastSleep.payload.category,
        followingSleepId: null,
        followingSleepCategory: null,
      });
    }
  }

  return wakeWindows;
}

/**
 * Computes aggregated statistics for an arbitrary UTC epoch window
 * `[windowStartMs, windowEndMs)` (e.g. a local calendar day, an overnight
 * "Last Night" window, or a rolling 24-hour window).
 * - Soft-deleted events (`deletedAt != null`) are excluded.
 * - Ongoing timers (`endedAt === null`) are clamped to `nowMs`.
 * - Timed durations (sleep, bottle, breast segments, pumping, tummy time, reading,
 *   and wake window awake time) are clipped to `[windowStartMs, windowEndMs)`.
 * - Event counts and wake window count/avg/longest are attributed to windows
 *   where the event or wake window starts inside `[windowStartMs, windowEndMs)`.
 */
export function computeWindowStats(
  events: readonly TrackingEvent[],
  windowStartMs: number,
  windowEndMs: number,
  dateKey: string,
  _timeZone: string,
  nowMs: number = Date.now(),
): DailyStats {
  const stats = createEmptyDailyStats(dateKey);

  // Sort chronologically so lastBreastSide reflects the latest event/segment
  const activeEvents = events
    .filter(isActiveEvent)
    .slice()
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));

  for (const event of activeEvents) {
    const startMs = Date.parse(event.startedAt);
    const endMs = effectiveEventEndMs(event, nowMs);
    const startsInWindow = startMs >= windowStartMs && startMs < windowEndMs;

    switch (event.type) {
      case 'sleep': {
        const secs = overlapSeconds(startMs, endMs, windowStartMs, windowEndMs);
        if (secs > 0) {
          stats.totalSleepSeconds += secs;
          if (event.payload.category === 'nap') {
            stats.napSleepSeconds += secs;
          } else {
            stats.nightSleepSeconds += secs;
          }
        }
        if (startsInWindow) {
          stats.sleepSessionCount += 1;
          if (event.payload.category === 'nap') {
            stats.napCount += 1;
          } else {
            stats.nightCount += 1;
          }
        }
        break;
      }

      case 'breast_feed': {
        const { segments, pausedAt, totalLeftSeconds, totalRightSeconds } =
          event.payload;

        if (segments.length > 0) {
          for (const seg of segments) {
            const segStartMs = Date.parse(seg.startedAt);
            let segEndMs: number;
            if (seg.endedAt !== null) {
              segEndMs = Date.parse(seg.endedAt);
            } else if (event.endedAt !== null) {
              segEndMs = Date.parse(event.endedAt);
            } else if (pausedAt !== null) {
              segEndMs = Date.parse(pausedAt);
            } else {
              segEndMs = Math.max(segStartMs, nowMs);
            }

            const secs = overlapSeconds(
              segStartMs,
              segEndMs,
              windowStartMs,
              windowEndMs,
            );
            if (secs > 0) {
              if (seg.side === 'left') {
                stats.breastLeftSeconds += secs;
              } else {
                stats.breastRightSeconds += secs;
              }
            }

            // Track last breast side if segment starts or overlaps this window
            if (
              secs > 0 ||
              (segStartMs >= windowStartMs && segStartMs < windowEndMs)
            ) {
              stats.lastBreastSide = seg.side;
            }
          }
        } else if (startsInWindow) {
          // Fallback when segments is empty: attribute totals to startedAt window
          stats.breastLeftSeconds += totalLeftSeconds;
          stats.breastRightSeconds += totalRightSeconds;
          if (totalRightSeconds > 0 && totalLeftSeconds === 0) {
            stats.lastBreastSide = 'right';
          } else if (totalLeftSeconds > 0 && totalRightSeconds === 0) {
            stats.lastBreastSide = 'left';
          }
        }

        if (startsInWindow) {
          stats.breastFeedCount += 1;
        }
        break;
      }

      case 'bottle_feed': {
        const secs = overlapSeconds(startMs, endMs, windowStartMs, windowEndMs);
        if (secs > 0) {
          stats.bottleTotalSeconds += secs;
        }
        if (startsInWindow) {
          stats.bottleFeedCount += 1;
          const ml = event.payload.volumeMl ?? 0;
          stats.bottleTotalMl += ml;
          if (event.payload.milkType) {
            const prev = stats.bottleMlByMilkType[event.payload.milkType] ?? 0;
            stats.bottleMlByMilkType[event.payload.milkType] = prev + ml;
          }
        }
        break;
      }

      case 'diaper': {
        if (startsInWindow) {
          stats.diaperEventCount += 1;
          const { kind, hasRash } = event.payload;
          if (kind === 'wet') {
            stats.wetCount += 1;
          } else if (kind === 'poopy') {
            stats.poopyCount += 1;
          } else if (kind === 'both') {
            stats.wetCount += 1;
            stats.poopyCount += 1;
            stats.bothCount += 1;
          }
          if (hasRash === true) {
            stats.rashCount += 1;
          }
        }
        break;
      }

      case 'spit_up': {
        if (startsInWindow) {
          stats.spitUpCount += 1;
          const sev = event.payload.severity ?? 'unspecified';
          stats.spitUpBySeverity[sev] += 1;
          if (event.payload.relatedFeedId != null) {
            stats.linkedSpitUpCount += 1;
          } else {
            stats.standaloneSpitUpCount += 1;
          }
        }
        break;
      }

      case 'vitamin': {
        if (startsInWindow) {
          stats.vitaminCount += 1;
          stats.vitaminGiven = true;
        }
        break;
      }

      case 'pumping': {
        const secs = overlapSeconds(startMs, endMs, windowStartMs, windowEndMs);
        if (secs > 0) {
          stats.pumpingTotalSeconds += secs;
        }
        if (startsInWindow) {
          stats.pumpingCount += 1;
          stats.pumpingTotalMl += event.payload.volumeMl ?? 0;
        }
        break;
      }

      case 'tummy_time': {
        const secs = overlapSeconds(startMs, endMs, windowStartMs, windowEndMs);
        if (secs > 0) {
          stats.tummyTimeTotalSeconds += secs;
        }
        if (startsInWindow) {
          stats.tummyTimeCount += 1;
        }
        break;
      }

      case 'reading': {
        const secs = overlapSeconds(startMs, endMs, windowStartMs, windowEndMs);
        if (secs > 0) {
          stats.readingTotalSeconds += secs;
        }
        if (startsInWindow) {
          stats.readingCount += 1;
        }
        break;
      }
    }
  }

  let startedWakeDurationSum = 0;
  for (const ww of computeWakeWindows(activeEvents, nowMs)) {
    const secs = overlapSeconds(ww.startMs, ww.endMs, windowStartMs, windowEndMs);
    if (secs > 0) {
      stats.totalWakeWindowSeconds += secs;
    }
    if (ww.startMs >= windowStartMs && ww.startMs < windowEndMs) {
      stats.wakeWindowCount += 1;
      startedWakeDurationSum += ww.durationSeconds;
      if (ww.durationSeconds > stats.longestWakeWindowSeconds) {
        stats.longestWakeWindowSeconds = ww.durationSeconds;
      }
    }
  }
  stats.avgWakeWindowSeconds =
    stats.wakeWindowCount > 0
      ? startedWakeDurationSum / stats.wakeWindowCount
      : 0;

  stats.breastTotalSeconds = stats.breastLeftSeconds + stats.breastRightSeconds;
  stats.totalFeedCount = stats.breastFeedCount + stats.bottleFeedCount;

  return stats;
}

/**
 * Computes aggregated statistics for a single local calendar day (`dateKey`) in `timeZone`.
 * - Soft-deleted events (`deletedAt != null`) are excluded.
 * - Ongoing timers (`endedAt === null`) are clamped to `nowMs`.
 * - Sleep, bottle durations, breast-feed segments, and wake window awake time are
 *   split across local midnight boundaries.
 */
export function computeDailyStats(
  events: readonly TrackingEvent[],
  dateKey: string,
  timeZone: string,
  nowMs: number = Date.now(),
): DailyStats {
  const { startMs: dayStartMs, endMs: dayEndMs } = localDayBounds(
    dateKey,
    timeZone,
  );
  return computeWindowStats(
    events,
    dayStartMs,
    dayEndMs,
    dateKey,
    timeZone,
    nowMs,
  );
}

/**
 * Computes zero-filled `DailyStats` for every local day in `[startDateKey, endDateKey]` inclusive.
 */
export function computeDateRangeStats(
  events: readonly TrackingEvent[],
  startDateKey: string,
  endDateKey: string,
  timeZone: string,
  nowMs: number = Date.now(),
): DailyStats[] {
  parseDateKey(startDateKey);
  parseDateKey(endDateKey);
  if (startDateKey > endDateKey) {
    return [];
  }

  const results: DailyStats[] = [];
  let current = startDateKey;
  while (current <= endDateKey) {
    results.push(computeDailyStats(events, current, timeZone, nowMs));
    current = addDays(current, 1);
  }
  return results;
}

export interface PeriodMetrics {
  totalSleepSeconds: number;
  napSleepSeconds: number;
  nightSleepSeconds: number;
  sleepSessionCount: number;
  breastLeftSeconds: number;
  breastRightSeconds: number;
  breastTotalSeconds: number;
  breastFeedCount: number;
  bottleTotalSeconds: number;
  bottleFeedCount: number;
  bottleTotalMl: number;
  totalFeedCount: number;
  wetCount: number;
  poopyCount: number;
  bothCount: number;
  diaperEventCount: number;
  rashCount: number;
  spitUpCount: number;
  vitaminDaysCount: number;
  pumpingCount: number;
  pumpingTotalSeconds: number;
  pumpingTotalMl: number;
  tummyTimeCount: number;
  tummyTimeTotalSeconds: number;
  readingCount: number;
  readingTotalSeconds: number;
  wakeWindowCount: number;
  totalWakeWindowSeconds: number;
  /** Weighted mean duration per wake window (NOT divided by number of days). */
  avgWakeWindowSeconds: number;
  /** In `totals`: maximum single wake window across the period. In `averagesPerDay`: mean daily longest across days with wake windows. */
  longestWakeWindowSeconds: number;
}

export interface PeriodAverages {
  days: number;
  totals: PeriodMetrics;
  averagesPerDay: PeriodMetrics;
}

function createEmptyMetrics(): PeriodMetrics {
  return {
    totalSleepSeconds: 0,
    napSleepSeconds: 0,
    nightSleepSeconds: 0,
    sleepSessionCount: 0,
    breastLeftSeconds: 0,
    breastRightSeconds: 0,
    breastTotalSeconds: 0,
    breastFeedCount: 0,
    bottleTotalSeconds: 0,
    bottleFeedCount: 0,
    bottleTotalMl: 0,
    totalFeedCount: 0,
    wetCount: 0,
    poopyCount: 0,
    bothCount: 0,
    diaperEventCount: 0,
    rashCount: 0,
    spitUpCount: 0,
    vitaminDaysCount: 0,
    pumpingCount: 0,
    pumpingTotalSeconds: 0,
    pumpingTotalMl: 0,
    tummyTimeCount: 0,
    tummyTimeTotalSeconds: 0,
    readingCount: 0,
    readingTotalSeconds: 0,
    wakeWindowCount: 0,
    totalWakeWindowSeconds: 0,
    avgWakeWindowSeconds: 0,
    longestWakeWindowSeconds: 0,
  };
}

/**
 * Computes totals and per-day averages across a list of `DailyStats` (e.g. 7, 14, or 30 days).
 * For wake windows:
 * - `averagesPerDay.wakeWindowCount` is mean wakings per day.
 * - `averagesPerDay.totalWakeWindowSeconds` is mean awake seconds per day.
 * - `totals.avgWakeWindowSeconds` and `averagesPerDay.avgWakeWindowSeconds` are
 *   the true weighted mean duration per wake window across the entire period.
 * - `totals.longestWakeWindowSeconds` is the period maximum single wake window.
 * - `averagesPerDay.longestWakeWindowSeconds` is the mean of daily longest wake
 *   windows across days that have at least one wake window.
 */
export function computePeriodAverages(
  dailyStats: readonly DailyStats[],
): PeriodAverages {
  const days = dailyStats.length;
  const totals = createEmptyMetrics();
  let weightedWakeDurationSum = 0;
  let daysWithWakeWindows = 0;
  let sumDailyLongestWake = 0;

  for (const day of dailyStats) {
    totals.totalSleepSeconds += day.totalSleepSeconds;
    totals.napSleepSeconds += day.napSleepSeconds;
    totals.nightSleepSeconds += day.nightSleepSeconds;
    totals.sleepSessionCount += day.sleepSessionCount;
    totals.breastLeftSeconds += day.breastLeftSeconds;
    totals.breastRightSeconds += day.breastRightSeconds;
    totals.breastTotalSeconds += day.breastTotalSeconds;
    totals.breastFeedCount += day.breastFeedCount;
    totals.bottleTotalSeconds += day.bottleTotalSeconds;
    totals.bottleFeedCount += day.bottleFeedCount;
    totals.bottleTotalMl += day.bottleTotalMl;
    totals.totalFeedCount += day.totalFeedCount;
    totals.wetCount += day.wetCount;
    totals.poopyCount += day.poopyCount;
    totals.bothCount += day.bothCount;
    totals.diaperEventCount += day.diaperEventCount;
    totals.rashCount += day.rashCount;
    totals.spitUpCount += day.spitUpCount;
    if (day.vitaminGiven) {
      totals.vitaminDaysCount += 1;
    }
    totals.pumpingCount += day.pumpingCount;
    totals.pumpingTotalSeconds += day.pumpingTotalSeconds;
    totals.pumpingTotalMl += day.pumpingTotalMl;
    totals.tummyTimeCount += day.tummyTimeCount;
    totals.tummyTimeTotalSeconds += day.tummyTimeTotalSeconds;
    totals.readingCount += day.readingCount;
    totals.readingTotalSeconds += day.readingTotalSeconds;
    totals.wakeWindowCount += day.wakeWindowCount;
    totals.totalWakeWindowSeconds += day.totalWakeWindowSeconds;
    weightedWakeDurationSum += day.avgWakeWindowSeconds * day.wakeWindowCount;
    if (day.longestWakeWindowSeconds > totals.longestWakeWindowSeconds) {
      totals.longestWakeWindowSeconds = day.longestWakeWindowSeconds;
    }
    if (day.wakeWindowCount > 0) {
      daysWithWakeWindows += 1;
      sumDailyLongestWake += day.longestWakeWindowSeconds;
    }
  }

  totals.avgWakeWindowSeconds =
    totals.wakeWindowCount > 0
      ? weightedWakeDurationSum / totals.wakeWindowCount
      : 0;

  const divisor = days > 0 ? days : 1;
  const averagesPerDay: PeriodMetrics = {
    totalSleepSeconds: totals.totalSleepSeconds / divisor,
    napSleepSeconds: totals.napSleepSeconds / divisor,
    nightSleepSeconds: totals.nightSleepSeconds / divisor,
    sleepSessionCount: totals.sleepSessionCount / divisor,
    breastLeftSeconds: totals.breastLeftSeconds / divisor,
    breastRightSeconds: totals.breastRightSeconds / divisor,
    breastTotalSeconds: totals.breastTotalSeconds / divisor,
    breastFeedCount: totals.breastFeedCount / divisor,
    bottleTotalSeconds: totals.bottleTotalSeconds / divisor,
    bottleFeedCount: totals.bottleFeedCount / divisor,
    bottleTotalMl: totals.bottleTotalMl / divisor,
    totalFeedCount: totals.totalFeedCount / divisor,
    wetCount: totals.wetCount / divisor,
    poopyCount: totals.poopyCount / divisor,
    bothCount: totals.bothCount / divisor,
    diaperEventCount: totals.diaperEventCount / divisor,
    rashCount: totals.rashCount / divisor,
    spitUpCount: totals.spitUpCount / divisor,
    vitaminDaysCount: totals.vitaminDaysCount / divisor,
    pumpingCount: totals.pumpingCount / divisor,
    pumpingTotalSeconds: totals.pumpingTotalSeconds / divisor,
    pumpingTotalMl: totals.pumpingTotalMl / divisor,
    tummyTimeCount: totals.tummyTimeCount / divisor,
    tummyTimeTotalSeconds: totals.tummyTimeTotalSeconds / divisor,
    readingCount: totals.readingCount / divisor,
    readingTotalSeconds: totals.readingTotalSeconds / divisor,
    wakeWindowCount: totals.wakeWindowCount / divisor,
    totalWakeWindowSeconds: totals.totalWakeWindowSeconds / divisor,
    avgWakeWindowSeconds: totals.avgWakeWindowSeconds,
    longestWakeWindowSeconds:
      daysWithWakeWindows > 0 ? sumDailyLongestWake / daysWithWakeWindows : 0,
  };

  return { days, totals, averagesPerDay };
}

// ============================================================================
// Last Activity Summary & Local-Day Event Filtering
// ============================================================================

export interface LastTimedActivity<T extends TrackingEvent = TrackingEvent> {
  event: T;
  startedAt: string;
  endedAt: string | null;
  isOngoing: boolean;
  secondsSinceStart: number;
  secondsSinceEnd: number;
}

export interface LastBreastFeedSummary extends LastTimedActivity<BreastFeedEvent> {
  lastSide: BreastSide | null;
  durationSeconds: number;
}

export interface LastBottleFeedSummary extends LastTimedActivity<BottleFeedEvent> {
  volumeMl: number | null;
}

export interface LastSleepSummary extends LastTimedActivity<SleepEvent> {
  category: SleepCategory;
}

export interface LastDiaperSummary {
  event: DiaperEvent;
  startedAt: string;
  kind: DiaperKind;
  secondsSinceStart: number;
}

export interface LastSpitUpSummary {
  event: SpitUpEvent;
  startedAt: string;
  severity: SpitUpSeverity | null;
  secondsSinceStart: number;
}

export interface LastVitaminSummary {
  event: VitaminEvent;
  startedAt: string;
  secondsSinceStart: number;
}

export interface LastPumpingSummary extends LastTimedActivity<PumpingEvent> {
  volumeMl: number | null;
  side: PumpingSide | null;
  durationSeconds: number;
}

export interface LastTummyTimeSummary extends LastTimedActivity<TummyTimeEvent> {
  mood: TummyTimeMood | null;
  durationSeconds: number;
}

export interface LastReadingSummary extends LastTimedActivity<ReadingEvent> {
  bookTitle: string | null;
  durationSeconds: number;
}

export interface LastActivitySummary {
  lastFeed:
    | (LastTimedActivity<BreastFeedEvent | BottleFeedEvent> & {
        feedType: 'breast_feed' | 'bottle_feed';
      })
    | null;
  lastBreastFeed: LastBreastFeedSummary | null;
  lastBottleFeed: LastBottleFeedSummary | null;
  lastSleep: LastSleepSummary | null;
  lastDiaper: LastDiaperSummary | null;
  lastSpitUp: LastSpitUpSummary | null;
  lastVitamin: LastVitaminSummary | null;
  lastPumping: LastPumpingSummary | null;
  lastTummyTime: LastTummyTimeSummary | null;
  lastReading: LastReadingSummary | null;
}

function buildTimedActivity<T extends TrackingEvent>(
  event: T,
  nowMs: number,
): LastTimedActivity<T> {
  const startMs = Date.parse(event.startedAt);
  const isOngoing = event.endedAt === null;
  const endMs = isOngoing ? nowMs : Date.parse(event.endedAt!);
  return {
    event,
    startedAt: event.startedAt,
    endedAt: event.endedAt,
    isOngoing,
    secondsSinceStart: Math.max(0, (nowMs - startMs) / 1000),
    secondsSinceEnd: isOngoing ? 0 : Math.max(0, (nowMs - endMs) / 1000),
  };
}

function getTimedDurationSeconds(event: TrackingEvent, nowMs: number): number {
  const startMs = Date.parse(event.startedAt);
  const endMs =
    event.endedAt !== null ? Date.parse(event.endedAt) : Math.max(startMs, nowMs);
  return Math.max(0, (endMs - startMs) / 1000);
}

function getLastSideFromBreastEvent(event: BreastFeedEvent): BreastSide | null {
  const { segments, totalLeftSeconds, totalRightSeconds } = event.payload;
  if (segments.length > 0) {
    return segments[segments.length - 1]!.side;
  }
  if (totalRightSeconds > 0 && totalLeftSeconds === 0) return 'right';
  if (totalLeftSeconds > 0 && totalRightSeconds === 0) return 'left';
  return null;
}

function getDurationSecondsFromBreastEvent(event: BreastFeedEvent): number {
  const { segments, totalLeftSeconds, totalRightSeconds } = event.payload;
  const total = Math.max(0, totalLeftSeconds + totalRightSeconds);
  if (total > 0 || segments.length === 0) {
    return total;
  }
  let closedSum = 0;
  for (const seg of segments) {
    if (seg.endedAt !== null) {
      closedSum += Math.max(
        0,
        (Date.parse(seg.endedAt) - Date.parse(seg.startedAt)) / 1000,
      );
    }
  }
  return closedSum;
}

/**
 * Computes the most recent activity per category (ignoring soft-deleted events).
 */
export function computeLastActivitySummary(
  events: readonly TrackingEvent[],
  nowMs: number = Date.now(),
): LastActivitySummary {
  // Sort descending by startedAt (most recent first)
  const sorted = events
    .filter(isActiveEvent)
    .slice()
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));

  let lastBreastFeed: LastBreastFeedSummary | null = null;
  let lastBottleFeed: LastBottleFeedSummary | null = null;
  let lastSleep: LastSleepSummary | null = null;
  let lastDiaper: LastDiaperSummary | null = null;
  let lastSpitUp: LastSpitUpSummary | null = null;
  let lastVitamin: LastVitaminSummary | null = null;
  let lastPumping: LastPumpingSummary | null = null;
  let lastTummyTime: LastTummyTimeSummary | null = null;
  let lastReading: LastReadingSummary | null = null;
  let lastFeed: LastActivitySummary['lastFeed'] = null;

  for (const event of sorted) {
    if (event.type === 'breast_feed') {
      if (!lastBreastFeed) {
        lastBreastFeed = {
          ...buildTimedActivity(event, nowMs),
          lastSide: getLastSideFromBreastEvent(event),
          durationSeconds: getDurationSecondsFromBreastEvent(event),
        };
      }
      if (!lastFeed) {
        lastFeed = {
          ...buildTimedActivity(event, nowMs),
          feedType: 'breast_feed',
        };
      }
    } else if (event.type === 'bottle_feed') {
      if (!lastBottleFeed) {
        lastBottleFeed = {
          ...buildTimedActivity(event, nowMs),
          volumeMl: event.payload.volumeMl,
        };
      }
      if (!lastFeed) {
        lastFeed = {
          ...buildTimedActivity(event, nowMs),
          feedType: 'bottle_feed',
        };
      }
    } else if (event.type === 'sleep' && !lastSleep) {
      lastSleep = {
        ...buildTimedActivity(event, nowMs),
        category: event.payload.category,
      };
    } else if (event.type === 'diaper' && !lastDiaper) {
      lastDiaper = {
        event,
        startedAt: event.startedAt,
        kind: event.payload.kind,
        secondsSinceStart: Math.max(0, (nowMs - Date.parse(event.startedAt)) / 1000),
      };
    } else if (event.type === 'spit_up' && !lastSpitUp) {
      lastSpitUp = {
        event,
        startedAt: event.startedAt,
        severity: event.payload.severity ?? null,
        secondsSinceStart: Math.max(0, (nowMs - Date.parse(event.startedAt)) / 1000),
      };
    } else if (event.type === 'vitamin' && !lastVitamin) {
      lastVitamin = {
        event,
        startedAt: event.startedAt,
        secondsSinceStart: Math.max(0, (nowMs - Date.parse(event.startedAt)) / 1000),
      };
    } else if (event.type === 'pumping' && !lastPumping) {
      lastPumping = {
        ...buildTimedActivity(event, nowMs),
        volumeMl: event.payload.volumeMl,
        side: event.payload.side ?? null,
        durationSeconds: getTimedDurationSeconds(event, nowMs),
      };
    } else if (event.type === 'tummy_time' && !lastTummyTime) {
      lastTummyTime = {
        ...buildTimedActivity(event, nowMs),
        mood: event.payload.mood ?? null,
        durationSeconds: getTimedDurationSeconds(event, nowMs),
      };
    } else if (event.type === 'reading' && !lastReading) {
      lastReading = {
        ...buildTimedActivity(event, nowMs),
        bookTitle: event.payload.bookTitle ?? null,
        durationSeconds: getTimedDurationSeconds(event, nowMs),
      };
    }

    if (
      lastFeed &&
      lastBreastFeed &&
      lastBottleFeed &&
      lastSleep &&
      lastDiaper &&
      lastSpitUp &&
      lastVitamin &&
      lastPumping &&
      lastTummyTime &&
      lastReading
    ) {
      break;
    }
  }

  return {
    lastFeed,
    lastBreastFeed,
    lastBottleFeed,
    lastSleep,
    lastDiaper,
    lastSpitUp,
    lastVitamin,
    lastPumping,
    lastTummyTime,
    lastReading,
  };
}

/**
 * Returns all non-deleted events that start on or overlap `[windowStartMs, windowEndMs)`,
 * sorted chronologically by `startedAt` ascending.
 * Point (0-duration) events match when `startMs >= windowStartMs && startMs < windowEndMs`.
 */
export function getEventsForTimeWindow(
  events: readonly TrackingEvent[],
  windowStartMs: number,
  windowEndMs: number,
  nowMs: number = Date.now(),
): TrackingEvent[] {
  return events
    .filter((event) => {
      if (!isActiveEvent(event)) return false;
      const startMs = Date.parse(event.startedAt);
      const endMs = effectiveEventEndMs(event, nowMs);
      if (endMs <= startMs) {
        return startMs >= windowStartMs && startMs < windowEndMs;
      }
      return endMs > windowStartMs && startMs < windowEndMs;
    })
    .slice()
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

/**
 * Returns all non-deleted events that start on or overlap the local day `dateKey`
 * in `timeZone`, sorted chronologically by `startedAt` ascending.
 */
export function getEventsForLocalDay(
  events: readonly TrackingEvent[],
  dateKey: string,
  timeZone: string,
  nowMs: number = Date.now(),
): TrackingEvent[] {
  const { startMs: dayStartMs, endMs: dayEndMs } = localDayBounds(
    dateKey,
    timeZone,
  );
  return getEventsForTimeWindow(events, dayStartMs, dayEndMs, nowMs);
}

/**
 * Computes wake windows across the full `events` list (never pre-filtered) and
 * returns those overlapping `[windowStartMs, windowEndMs)` sorted chronologically.
 */
export function getWakeWindowsForWindow(
  events: readonly TrackingEvent[],
  windowStartMs: number,
  windowEndMs: number,
  nowMs: number = Date.now(),
): WakeWindow[] {
  return computeWakeWindows(events, nowMs).filter(
    (ww) => ww.endMs > windowStartMs && ww.startMs < windowEndMs,
  );
}

// ============================================================================
// 24-Hour Daily Activity Pattern Builder (DST-Safe, ACL-Guarded)
// ============================================================================

export type ActivityPatternKind = 'sleep' | 'eating' | 'pumping';

export type ActivityPatternSubKind =
  | 'nap'
  | 'night'
  | 'breast_feed'
  | 'bottle_feed'
  | 'pumping';

export interface ActivityPatternSegment {
  kind: ActivityPatternKind;
  subKind: ActivityPatternSubKind;
  eventId: string;
  startMs: number;
  endMs: number;
  startPct: number;
  widthPct: number;
  durationSeconds: number;
  isOngoing: boolean;
  volumeMl?: number | null;
  side?: PumpingSide | BreastSide | null;
}

export interface DailyActivityRow {
  dateKey: string;
  dayStartMs: number;
  dayEndMs: number;
  hasData: boolean;
  awakeEndPct: number;
  segments: ActivityPatternSegment[];
  pumpingSegments: ActivityPatternSegment[];
}

export interface BuildDailyActivityPatternOptions {
  includePumping: boolean;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 100) return 100;
  return value;
}

interface InternalDayBucket {
  dateKey: string;
  dayStartMs: number;
  dayEndMs: number;
  dayDurationMs: number;
  hasData: boolean;
  segments: ActivityPatternSegment[];
  pumpingSegments: ActivityPatternSegment[];
}

function findDayIndexForTimestamp(
  buckets: readonly InternalDayBucket[],
  tsMs: number,
): number {
  let lo = 0;
  let hi = buckets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const b = buckets[mid]!;
    if (tsMs < b.dayStartMs) {
      hi = mid - 1;
    } else if (tsMs >= b.dayEndMs) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

/**
 * Builds a DST-safe, per-day 24-hour activity pattern across `[startDateKey, endDateKey]`
 * (oldest first) for the time-of-day visualization.
 *
 * - Soft-deleted events (`deletedAt != null`) are excluded.
 * - When `options.includePumping` is `false`, pumping events are filtered out BEFORE
 *   computing `hasData`, preventing any side-channel leak on pumping-only days.
 * - `pumpingSegments` are kept separate from baby-state `segments` (sleep & eating)
 *   so overlapping pumping never erases sleep or feeding bars.
 * - 23h spring-forward and 25h fall-back DST days are normalized proportionally to `[0, 100]`
 *   using exact `localDayBounds(dateKey, timeZone)`.
 */
export function buildDailyActivityPattern(
  events: readonly TrackingEvent[],
  startDateKey: string,
  endDateKey: string,
  timeZone: string,
  nowMs: number,
  options: BuildDailyActivityPatternOptions,
): DailyActivityRow[] {
  // Validate date keys upfront (throws RangeError on malformed dates)
  parseDateKey(startDateKey);
  parseDateKey(endDateKey);
  if (startDateKey > endDateKey) {
    return [];
  }

  const buckets: InternalDayBucket[] = [];
  let current = startDateKey;
  while (current <= endDateKey) {
    const { startMs, endMs } = localDayBounds(current, timeZone);
    buckets.push({
      dateKey: current,
      dayStartMs: startMs,
      dayEndMs: endMs,
      dayDurationMs: Math.max(1, endMs - startMs),
      hasData: false,
      segments: [],
      pumpingSegments: [],
    });
    current = addDays(current, 1);
  }

  if (buckets.length === 0) {
    return [];
  }

  const rangeStartMs = buckets[0]!.dayStartMs;
  const rangeEndMs = buckets[buckets.length - 1]!.dayEndMs;

  const markDaysWithData = (segStartMs: number, segEndMs: number): void => {
    if (segEndMs < rangeStartMs || segStartMs >= rangeEndMs) return;
    if (segEndMs <= segStartMs) {
      const idx = findDayIndexForTimestamp(buckets, segStartMs);
      if (idx >= 0) {
        buckets[idx]!.hasData = true;
      }
      return;
    }
    const clampedStart = Math.max(segStartMs, rangeStartMs);
    let idx = findDayIndexForTimestamp(buckets, clampedStart);
    if (idx < 0) return;
    while (idx < buckets.length && buckets[idx]!.dayStartMs < segEndMs) {
      buckets[idx]!.hasData = true;
      idx += 1;
    }
  };

  const addClippedSegments = (
    target: 'segments' | 'pumpingSegments',
    segStartMs: number,
    segEndMs: number,
    meta: Omit<
      ActivityPatternSegment,
      'startMs' | 'endMs' | 'startPct' | 'widthPct' | 'durationSeconds'
    >,
  ): void => {
    if (segEndMs < rangeStartMs || segStartMs >= rangeEndMs) return;

    if (segEndMs <= segStartMs) {
      const idx = findDayIndexForTimestamp(buckets, segStartMs);
      if (idx < 0) return;
      const bucket = buckets[idx]!;
      bucket.hasData = true;
      const startPct = clampPct(
        ((segStartMs - bucket.dayStartMs) / bucket.dayDurationMs) * 100,
      );
      bucket[target].push({
        ...meta,
        startMs: segStartMs,
        endMs: segStartMs,
        startPct,
        widthPct: 0,
        durationSeconds: 0,
      });
      return;
    }

    const clampedInitialStart = Math.max(segStartMs, rangeStartMs);
    let idx = findDayIndexForTimestamp(buckets, clampedInitialStart);
    if (idx < 0) return;

    while (idx < buckets.length && buckets[idx]!.dayStartMs < segEndMs) {
      const bucket = buckets[idx]!;
      const clampedStart = Math.max(segStartMs, bucket.dayStartMs);
      const clampedEnd = Math.min(segEndMs, bucket.dayEndMs);
      if (clampedEnd > clampedStart) {
        bucket.hasData = true;
        const startPct = clampPct(
          ((clampedStart - bucket.dayStartMs) / bucket.dayDurationMs) * 100,
        );
        const endPct = clampPct(
          ((clampedEnd - bucket.dayStartMs) / bucket.dayDurationMs) * 100,
        );
        bucket[target].push({
          ...meta,
          startMs: clampedStart,
          endMs: clampedEnd,
          startPct,
          widthPct: Math.max(0, endPct - startPct),
          durationSeconds: (clampedEnd - clampedStart) / 1000,
        });
      }
      idx += 1;
    }
  };

  for (const event of events) {
    if (!isActiveEvent(event)) continue;
    // Strict ACL guard BEFORE touching hasData (prevents side-channel leak)
    if (!options.includePumping && event.type === 'pumping') continue;

    const evStartMs = Date.parse(event.startedAt);
    const evEndMs = effectiveEventEndMs(event, nowMs);

    switch (event.type) {
      case 'sleep': {
        addClippedSegments('segments', evStartMs, evEndMs, {
          kind: 'sleep',
          subKind: event.payload.category,
          eventId: event.id,
          isOngoing: event.endedAt === null,
        });
        break;
      }

      case 'breast_feed': {
        const { segments, pausedAt, totalLeftSeconds, totalRightSeconds } =
          event.payload;
        if (segments.length > 0) {
          for (const seg of segments) {
            const segStartMs = Date.parse(seg.startedAt);
            let segEndMs: number;
            let segOngoing = false;
            if (seg.endedAt !== null) {
              segEndMs = Date.parse(seg.endedAt);
            } else if (event.endedAt !== null) {
              segEndMs = Date.parse(event.endedAt);
            } else if (pausedAt !== null) {
              segEndMs = Math.max(segStartMs, Date.parse(pausedAt));
            } else {
              segEndMs = Math.max(segStartMs, nowMs);
              segOngoing = true;
            }
            addClippedSegments(
              'segments',
              segStartMs,
              Math.max(segStartMs, segEndMs),
              {
                kind: 'eating',
                subKind: 'breast_feed',
                eventId: event.id,
                isOngoing: segOngoing,
                side: seg.side,
              },
            );
          }
        } else {
          const fallbackDurationMs =
            Math.max(0, totalLeftSeconds + totalRightSeconds) * 1000;
          const isOngoing = event.endedAt === null && pausedAt === null;
          let fallbackEndMs: number;
          if (event.endedAt !== null) {
            fallbackEndMs = Math.max(evEndMs, evStartMs + fallbackDurationMs);
          } else if (pausedAt !== null) {
            fallbackEndMs = Math.max(
              evStartMs,
              Date.parse(pausedAt),
              evStartMs + fallbackDurationMs,
            );
          } else {
            fallbackEndMs = Math.max(evEndMs, evStartMs + fallbackDurationMs);
          }
          const side: BreastSide | null =
            totalLeftSeconds > 0 && totalRightSeconds === 0
              ? 'left'
              : totalRightSeconds > 0 && totalLeftSeconds === 0
                ? 'right'
                : null;
          addClippedSegments('segments', evStartMs, fallbackEndMs, {
            kind: 'eating',
            subKind: 'breast_feed',
            eventId: event.id,
            isOngoing,
            side,
          });
        }
        break;
      }

      case 'bottle_feed': {
        addClippedSegments('segments', evStartMs, evEndMs, {
          kind: 'eating',
          subKind: 'bottle_feed',
          eventId: event.id,
          isOngoing: event.endedAt === null,
          volumeMl: event.payload.volumeMl,
        });
        break;
      }

      case 'pumping': {
        addClippedSegments('pumpingSegments', evStartMs, evEndMs, {
          kind: 'pumping',
          subKind: 'pumping',
          eventId: event.id,
          isOngoing: event.endedAt === null,
          volumeMl: event.payload.volumeMl,
          side: event.payload.side ?? null,
        });
        break;
      }

      case 'diaper':
      case 'spit_up':
      case 'vitamin':
      case 'tummy_time':
      case 'reading': {
        markDaysWithData(evStartMs, evEndMs);
        break;
      }
    }
  }

  return buckets.map((bucket) => {
    bucket.segments.sort(
      (a, b) =>
        a.startMs - b.startMs ||
        (a.kind === b.kind ? 0 : a.kind === 'sleep' ? -1 : 1),
    );
    bucket.pumpingSegments.sort((a, b) => a.startMs - b.startMs);

    let awakeEndPct = 0;
    if (bucket.hasData && nowMs > bucket.dayStartMs) {
      if (nowMs >= bucket.dayEndMs) {
        awakeEndPct = 100;
      } else {
        awakeEndPct = clampPct(
          ((nowMs - bucket.dayStartMs) / bucket.dayDurationMs) * 100,
        );
      }
    }

    return {
      dateKey: bucket.dateKey,
      dayStartMs: bucket.dayStartMs,
      dayEndMs: bucket.dayEndMs,
      hasData: bucket.hasData,
      awakeEndPct,
      segments: bucket.segments,
      pumpingSegments: bucket.pumpingSegments,
    };
  });
}

