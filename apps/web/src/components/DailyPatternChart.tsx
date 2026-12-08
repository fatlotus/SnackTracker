import { useEffect, useMemo, useState } from 'react';
import {
  addDays,
  buildDailyActivityPattern,
  type ActivityPatternSegment,
  type DailyActivityRow,
  type TrackingEvent,
} from '@baby-tracker/shared';
import { useI18n } from '../lib/i18n.js';
import {
  getLocalTimeZone,
  getTodayDateKey,
  type VolumeUnit,
} from './uiUtils.js';

type PatternRangeDays = 14 | 30 | 90 | 180;

interface DailyPatternChartProps {
  events: TrackingEvent[];
  volumeUnit: VolumeUnit;
  nowMs: number;
  canAccessPumping?: boolean;
  babyDob?: string;
}

const RANGE_OPTIONS: readonly PatternRangeDays[] = [14, 30, 90, 180];
const DESKTOP_HOURS = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24] as const;

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseDateKeyUtcMs(dateKey: string): number | null {
  const m = DATE_KEY_RE.exec(dateKey);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const ms = Date.UTC(year, month - 1, day);
  const dt = new Date(ms);
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

function daysBetweenKeys(fromKey: string, toKey: string): number | null {
  const fromMs = parseDateKeyUtcMs(fromKey);
  const toMs = parseDateKeyUtcMs(toKey);
  if (fromMs === null || toMs === null) return null;
  return Math.round((toMs - fromMs) / 86_400_000);
}

function formatHourTick(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

function formatShortCalendarDate(dateKey: string, locale: string): string {
  const ms = parseDateKeyUtcMs(dateKey);
  if (ms === null) return dateKey;
  return new Intl.DateTimeFormat(locale || undefined, {
    month: 'numeric',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(ms));
}

function formatCalendarMonth(dateKey: string, locale: string): string {
  const ms = parseDateKeyUtcMs(dateKey);
  if (ms === null) return dateKey.slice(0, 7);
  return new Intl.DateTimeFormat(locale || undefined, {
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(ms));
}

function getRowHeightClass(rangeDays: PatternRangeDays): string {
  switch (rangeDays) {
    case 14:
      return 'h-5';
    case 30:
      return 'h-3.5';
    case 90:
      return 'h-2';
    case 180:
      return 'h-1.5';
  }
}

function getRowGapClass(rangeDays: PatternRangeDays): string {
  return rangeDays <= 30 ? 'gap-[2px]' : 'gap-px';
}

interface YAxisLabel {
  primary: string;
  secondary?: string;
}

function getYAxisLabel(
  row: DailyActivityRow,
  index: number,
  totalRows: number,
  rangeDays: PatternRangeDays,
  locale: string,
  babyDob: string | undefined,
  t: (key: 'trends.pattern.monthN' | 'trends.pattern.dayN', vars: Record<string, string | number>) => string,
): YAxisLabel | null {
  const isFirst = index === 0;
  const isLast = index === totalRows - 1;

  if (rangeDays === 14) {
    if (isFirst || isLast || index % 2 === 0) {
      return { primary: formatShortCalendarDate(row.dateKey, locale) };
    }
    return null;
  }

  if (rangeDays === 30) {
    const isMonthStart = row.dateKey.endsWith('-01');
    if (isFirst || isLast || isMonthStart || index % 5 === 0) {
      return { primary: formatShortCalendarDate(row.dateKey, locale) };
    }
    return null;
  }

  // 90d / 180d: prefer Month N / Day N from babyDob if valid & in range, else calendar month boundaries
  if (babyDob) {
    const delta = daysBetweenKeys(babyDob, row.dateKey);
    if (delta !== null && delta >= 0) {
      const dayOfLife = delta + 1;
      if (dayOfLife === 1 || (dayOfLife - 1) % 30 === 0) {
        const monthNum = Math.floor((dayOfLife - 1) / 30) + 1;
        return {
          primary: t('trends.pattern.monthN', { month: monthNum }),
          secondary: t('trends.pattern.dayN', { day: dayOfLife }),
        };
      }
      if (isLast) {
        return { primary: t('trends.pattern.dayN', { day: dayOfLife }) };
      }
      if (isFirst) {
        return { primary: t('trends.pattern.dayN', { day: dayOfLife }) };
      }
      return null;
    }
  }

  const isMonthStart = row.dateKey.endsWith('-01');
  if (isMonthStart || isFirst) {
    return { primary: formatCalendarMonth(row.dateKey, locale) };
  }
  if (isLast) {
    return { primary: formatShortCalendarDate(row.dateKey, locale) };
  }
  return null;
}

function TimeAxisRow() {
  return (
    <div className="flex items-center">
      <div className="w-12 shrink-0 sm:w-16" aria-hidden="true" />
      <div className="relative h-4 flex-1 min-w-0 select-none text-[10px] text-slate-500 dark:text-slate-400">
        {DESKTOP_HOURS.map((hour) => {
          const pct = (hour / 24) * 100;
          const alignClass =
            hour === 0
              ? 'translate-x-0'
              : hour === 24
                ? '-translate-x-full'
                : '-translate-x-1/2';
          const responsiveClass = hour % 6 === 0 ? '' : 'hidden sm:inline';
          return (
            <span
              key={hour}
              className={`tabular-nums-clock absolute top-0 whitespace-nowrap ${alignClass} ${responsiveClass}`}
              style={{ left: `${pct}%` }}
            >
              {formatHourTick(hour)}
            </span>
          );
        })}
      </div>
    </div>
  );
}

export function DailyPatternChart({
  events,
  volumeUnit,
  nowMs,
  canAccessPumping = false,
  babyDob,
}: DailyPatternChartProps) {
  const { t, locale, formatDurationShort, formatLocalTime, formatVolume } =
    useI18n();
  const [rangeDays, setRangeDays] = useState<PatternRangeDays>(30);
  const [showSleep, setShowSleep] = useState(true);
  const [showAwake, setShowAwake] = useState(true);
  const [showEating, setShowEating] = useState(true);
  const [showPumping, setShowPumping] = useState(true);
  const [selectedDateKey, setSelectedDateKey] = useState<string | null>(null);

  // Defense-in-depth: reset pumping toggle immediately if role downgrades
  useEffect(() => {
    if (!canAccessPumping) {
      setShowPumping(false);
    } else {
      setShowPumping(true);
    }
  }, [canAccessPumping]);

  const timeZone = getLocalTimeZone();
  const nowMinute = Math.floor(nowMs / 60_000);
  const snappedNowMs = nowMinute * 60_000 + 59_999;
  const endDateKey = getTodayDateKey(timeZone, snappedNowMs);
  const startDateKey = addDays(endDateKey, -(rangeDays - 1));

  const rows = useMemo(
    () =>
      buildDailyActivityPattern(
        events,
        startDateKey,
        endDateKey,
        timeZone,
        snappedNowMs,
        { includePumping: canAccessPumping },
      ),
    [events, startDateKey, endDateKey, timeZone, snappedNowMs, canAccessPumping],
  );

  const hasAnyData = useMemo(() => rows.some((r) => r.hasData), [rows]);

  // Clear selection if selected date falls outside the active range
  const selectedRow = useMemo(() => {
    if (!selectedDateKey) return null;
    return rows.find((r) => r.dateKey === selectedDateKey) ?? null;
  }, [rows, selectedDateKey]);

  const selectedSegments = useMemo<ActivityPatternSegment[]>(() => {
    if (!selectedRow) return [];
    const combined = canAccessPumping
      ? [...selectedRow.segments, ...selectedRow.pumpingSegments]
      : [...selectedRow.segments];
    return combined.sort((a, b) => a.startMs - b.startMs);
  }, [selectedRow, canAccessPumping]);

  const rowHeightClass = getRowHeightClass(rangeDays);
  const rowGapClass = getRowGapClass(rangeDays);

  const getSegmentLabel = (seg: ActivityPatternSegment): string => {
    switch (seg.subKind) {
      case 'nap':
        return t('trends.pattern.nap');
      case 'night':
        return t('trends.pattern.nightSleep');
      case 'breast_feed':
        return t('trends.pattern.breastFeed');
      case 'bottle_feed':
        return t('trends.pattern.bottleFeed');
      case 'pumping':
        return t('trends.pattern.pumping');
    }
  };

  const getSegmentDotClass = (seg: ActivityPatternSegment): string => {
    switch (seg.kind) {
      case 'sleep':
        return 'bg-indigo-500 dark:bg-indigo-400';
      case 'eating':
        return 'bg-teal-500 dark:bg-teal-400';
      case 'pumping':
        return 'bg-purple-600 dark:bg-purple-400';
    }
  };

  const chartAriaLabel = canAccessPumping
    ? t('trends.pattern.chartAria', { days: rangeDays })
    : t('trends.pattern.chartAriaNoPumping', { days: rangeDays });

  return (
    <div className="space-y-4">
      {/* Header & Range Selector */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            {t('trends.pattern.title')}
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t('trends.pattern.subtitle', {
              start: startDateKey,
              end: endDateKey,
              tz: timeZone,
            })}
          </p>
        </div>

        <div className="bt-card inline-flex p-1">
          {RANGE_OPTIONS.map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={rangeDays === d}
              onClick={() => setRangeDays(d)}
              className={`bt-focus-ring min-h-[44px] rounded-lg px-2.5 text-sm font-medium sm:px-3 ${
                rangeDays === d
                  ? 'bg-teal-600 text-white'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              {t('trends.daysUnit', { days: d })}
            </button>
          ))}
        </div>
      </div>

      {/* Main Chart Card */}
      <section
        className="bt-card bt-card-sleep overflow-hidden p-3 sm:p-4"
        aria-label={chartAriaLabel}
        data-testid="daily-pattern-chart"
      >
        {/* Interactive Legend Filter Pills */}
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={showSleep}
            onClick={() => setShowSleep((v) => !v)}
            className={`bt-focus-ring inline-flex min-h-[44px] items-center gap-2 rounded-full border px-3 text-xs font-medium transition-opacity ${
              showSleep
                ? 'border-indigo-200 bg-indigo-50 text-indigo-800 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-200'
                : 'border-slate-200 bg-transparent text-slate-400 opacity-60 dark:border-slate-700 dark:text-slate-500'
            }`}
          >
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-sm bg-indigo-500 dark:bg-indigo-400"
              aria-hidden="true"
            />
            {t('trends.pattern.sleep')}
          </button>

          <button
            type="button"
            aria-pressed={showAwake}
            onClick={() => setShowAwake((v) => !v)}
            className={`bt-focus-ring inline-flex min-h-[44px] items-center gap-2 rounded-full border px-3 text-xs font-medium transition-opacity ${
              showAwake
                ? 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200'
                : 'border-slate-200 bg-transparent text-slate-400 opacity-60 dark:border-slate-700 dark:text-slate-500'
            }`}
          >
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-sm bg-amber-300 dark:bg-amber-400"
              aria-hidden="true"
            />
            {t('trends.pattern.awake')}
          </button>

          <button
            type="button"
            aria-pressed={showEating}
            onClick={() => setShowEating((v) => !v)}
            className={`bt-focus-ring inline-flex min-h-[44px] items-center gap-2 rounded-full border px-3 text-xs font-medium transition-opacity ${
              showEating
                ? 'border-teal-200 bg-teal-50 text-teal-800 dark:border-teal-800 dark:bg-teal-950/60 dark:text-teal-200'
                : 'border-slate-200 bg-transparent text-slate-400 opacity-60 dark:border-slate-700 dark:text-slate-500'
            }`}
          >
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-sm bg-teal-500 dark:bg-teal-400"
              aria-hidden="true"
            />
            {t('trends.pattern.eating')}
          </button>

          {canAccessPumping && (
            <button
              type="button"
              aria-pressed={showPumping}
              onClick={() => setShowPumping((v) => !v)}
              className={`bt-focus-ring inline-flex min-h-[44px] items-center gap-2 rounded-full border px-3 text-xs font-medium transition-opacity ${
                showPumping
                  ? 'border-purple-200 bg-purple-50 text-purple-800 dark:border-purple-800 dark:bg-purple-950/60 dark:text-purple-200'
                  : 'border-slate-200 bg-transparent text-slate-400 opacity-60 dark:border-slate-700 dark:text-slate-500'
              }`}
            >
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-sm bg-purple-600 dark:bg-purple-400"
                aria-hidden="true"
              />
              {t('trends.pattern.pumping')}
            </button>
          )}
        </div>

        {!hasAnyData ? (
          <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-4 py-10 text-center text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-400">
            {t('trends.pattern.emptyState')}
          </div>
        ) : (
          <div className="space-y-1.5">
            {/* Top 00:00-24:00 X-Axis */}
            <TimeAxisRow />

            {/* Stacked Day Rows with Vertical Gridlines */}
            <div className="relative">
              {/* Vertical gridlines overlay aligned to the bar track */}
              <div
                className="pointer-events-none absolute inset-y-0 left-12 right-0 sm:left-16"
                aria-hidden="true"
              >
                {[25, 50, 75].map((pct) => (
                  <div
                    key={`m-${pct}`}
                    className="absolute inset-y-0 border-l border-slate-300/40 dark:border-slate-700/50"
                    style={{ left: `${pct}%` }}
                  />
                ))}
                {DESKTOP_HOURS.slice(1, -1).map((hour) => (
                  <div
                    key={`d-${hour}`}
                    className="absolute inset-y-0 hidden border-l border-slate-300/25 sm:block dark:border-slate-700/35"
                    style={{ left: `${(hour / 24) * 100}%` }}
                  />
                ))}
              </div>

              <div className={`flex flex-col ${rowGapClass}`}>
                {rows.map((row, index) => {
                  const yLabel = getYAxisLabel(
                    row,
                    index,
                    rows.length,
                    rangeDays,
                    locale,
                    babyDob,
                    t,
                  );
                  const isSelected = selectedDateKey === row.dateKey;
                  const showNoDataLabel =
                    !row.hasData &&
                    rangeDays <= 30 &&
                    (index === 0 || rows[index - 1]?.hasData === true);

                  return (
                    <button
                      key={row.dateKey}
                      type="button"
                      onClick={() =>
                        setSelectedDateKey((prev) =>
                          prev === row.dateKey ? null : row.dateKey,
                        )
                      }
                      aria-label={t('trends.pattern.rowAria', {
                        date: row.dateKey,
                      })}
                      aria-pressed={isSelected}
                      data-testid={`pattern-row-${row.dateKey}`}
                      data-has-data={row.hasData ? 'true' : 'false'}
                      className={`bt-focus-ring group flex w-full items-center rounded-[2px] text-left ${
                        isSelected
                          ? 'relative z-40 ring-2 ring-teal-500 dark:ring-teal-400'
                          : ''
                      }`}
                    >
                      {/* Y-axis label */}
                      <span className="tabular-nums-clock flex w-12 shrink-0 flex-col justify-center pr-1.5 text-right text-[10px] leading-none text-slate-500 sm:w-16 dark:text-slate-400">
                        {yLabel && (
                          <>
                            <span className="truncate font-medium">
                              {yLabel.primary}
                            </span>
                            {yLabel.secondary && (
                              <span className="hidden truncate text-[9px] text-slate-400 sm:inline dark:text-slate-500">
                                {yLabel.secondary}
                              </span>
                            )}
                          </>
                        )}
                      </span>

                      {/* 24-hour horizontal strip */}
                      <span
                        className={`relative block flex-1 min-w-0 overflow-hidden rounded-[2px] bg-stone-200/75 dark:bg-slate-800/80 ${rowHeightClass}`}
                      >
                        {showNoDataLabel && (
                          <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-[9px] font-medium text-slate-500 dark:text-slate-400">
                            {t('trends.pattern.noData')}
                          </span>
                        )}

                        {/* Layer 0: Awake baseline */}
                        {row.hasData && showAwake && row.awakeEndPct > 0 && (
                          <span
                            data-activity="awake"
                            className="absolute inset-y-0 left-0 bg-amber-300/85 dark:bg-amber-400/75"
                            style={{ width: `${row.awakeEndPct}%` }}
                          />
                        )}

                        {/* Layer 1: Sleep */}
                        {showSleep &&
                          row.segments
                            .filter((seg) => seg.kind === 'sleep')
                            .map((seg, i) => (
                              <span
                                key={`${seg.eventId}-sleep-${i}`}
                                data-activity="sleep"
                                data-subkind={seg.subKind}
                                className="absolute inset-y-0 z-10 bg-indigo-500 dark:bg-indigo-400"
                                style={{
                                  left: `${Math.min(seg.startPct, 99.5)}%`,
                                  width: `${seg.widthPct}%`,
                                  minWidth: '2px',
                                }}
                              />
                            ))}

                        {/* Layer 2: Eating (breast + bottle) */}
                        {showEating &&
                          row.segments
                            .filter((seg) => seg.kind === 'eating')
                            .map((seg, i) => (
                              <span
                                key={`${seg.eventId}-eat-${i}`}
                                data-activity="eating"
                                data-subkind={seg.subKind}
                                className="absolute inset-y-0 z-20 bg-teal-500 dark:bg-teal-400"
                                style={{
                                  left: `${Math.min(seg.startPct, 99.2)}%`,
                                  width: `${seg.widthPct}%`,
                                  minWidth: '3px',
                                }}
                              />
                            ))}

                        {/* Layer 3: Pumping (parent-only, non-occluding bottom band) */}
                        {canAccessPumping &&
                          showPumping &&
                          row.pumpingSegments.map((seg, i) => (
                            <span
                              key={`${seg.eventId}-pump-${i}`}
                              data-activity="pumping"
                              className="absolute bottom-0 z-30 h-[55%] rounded-t-[1px] bg-purple-600 ring-1 ring-white/80 dark:bg-purple-400 dark:ring-slate-900/80"
                              style={{
                                left: `${Math.min(seg.startPct, 99.2)}%`,
                                width: `${seg.widthPct}%`,
                                minWidth: '3px',
                              }}
                            />
                          ))}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Bottom 00:00-24:00 X-Axis */}
            <TimeAxisRow />

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-slate-500 dark:text-slate-400">
              <span>{t('trends.pattern.tapDayHint')}</span>
              <span className="font-medium">{t('trends.pattern.timeOfDay')}</span>
            </div>
          </div>
        )}
      </section>

      {/* Inline Day Detail Inspector */}
      {selectedRow && (
        <section
          className="bt-card p-4"
          aria-live="polite"
          data-testid="daily-pattern-inspector"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              {t('trends.pattern.dayDetailTitle', { date: selectedRow.dateKey })}
            </h4>
            <button
              type="button"
              onClick={() => setSelectedDateKey(null)}
              className="bt-focus-ring min-h-[44px] rounded-lg px-2.5 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              {t('common.dismiss')}
            </button>
          </div>

          {!selectedRow.hasData ? (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {t('trends.pattern.dayDetailNoEvents')}
            </p>
          ) : selectedSegments.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {t('trends.pattern.dayDetailOtherOnly')}
            </p>
          ) : (
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {selectedSegments.map((seg, i) => {
                const startStr = formatLocalTime(
                  new Date(seg.startMs).toISOString(),
                  timeZone,
                );
                const endStr = formatLocalTime(
                  new Date(seg.endMs).toISOString(),
                  timeZone,
                );
                const timeRange =
                  seg.durationSeconds > 0
                    ? `${startStr} – ${endStr}`
                    : startStr;

                return (
                  <li
                    key={`${seg.eventId}-${seg.kind}-${i}`}
                    className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className={`h-2.5 w-2.5 shrink-0 rounded-full ${getSegmentDotClass(seg)}`}
                        aria-hidden="true"
                      />
                      <span className="font-medium text-slate-800 dark:text-slate-100">
                        {getSegmentLabel(seg)}
                      </span>
                      {seg.isOngoing && (
                        <span className="rounded-full bg-teal-100 px-1.5 py-0.5 text-[10px] font-medium text-teal-800 dark:bg-teal-900/60 dark:text-teal-200">
                          {t('trends.pattern.ongoing')}
                        </span>
                      )}
                    </div>

                    <div className="tabular-nums-clock flex items-center gap-2 text-slate-600 dark:text-slate-300">
                      <span>{timeRange}</span>
                      {seg.durationSeconds > 0 && (
                        <span className="text-slate-400 dark:text-slate-500">
                          · {formatDurationShort(seg.durationSeconds)}
                        </span>
                      )}
                      {seg.volumeMl != null && (
                        <span className="font-medium text-slate-700 dark:text-slate-200">
                          · {formatVolume(seg.volumeMl, volumeUnit)}
                        </span>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
