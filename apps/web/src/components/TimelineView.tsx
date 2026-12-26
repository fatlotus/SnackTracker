import { useEffect, useState } from 'react';
import {
  addDays,
  computeWindowStats,
  getEventsForTimeWindow,
  getWakeWindowsForWindow,
  localDayBounds,
  localOvernightBounds,
  toLocalDateKey,
  type TrackingEvent,
  type WakeWindow,
} from '@baby-tracker/shared';
import {
  Activity,
  Baby as BabyIcon,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Droplets,
  GlassWater,
  Milk,
  Moon,
  Pencil,
  Pill,
  Sparkles,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import { deleteEvent } from '../lib/store.js';
import { useI18n } from '../lib/i18n.js';
import {
  ALL_SUMMARY_CATEGORIES,
  DailySummaryCards,
  NON_PARENT_SUMMARY_CATEGORIES,
  type SummaryCardCategory,
} from './DailySummaryCards.js';
import {
  getLocalTimeZone,
  getTodayDateKey,
  getYesterdayDateKey,
  type VolumeUnit,
} from './uiUtils.js';

type TimelineWindowMode = 'day' | 'night' | 'last_24h';

type TimelineFilter =
  | 'all'
  | 'feeds'
  | 'sleep'
  | 'wake_window'
  | 'diaper'
  | 'spit_up'
  | 'vitamin'
  | 'pumping'
  | 'tummy_time'
  | 'reading';

type TimelineItem =
  | { kind: 'event'; event: TrackingEvent; startMs: number; sortTie: 1 }
  | { kind: 'wake_window'; wakeWindow: WakeWindow; startMs: number; sortTie: 0 };

interface TimelineViewProps {
  events: TrackingEvent[];
  userId: string;
  volumeUnit: VolumeUnit;
  nowMs: number;
  canAccessPumping?: boolean;
  initialDateKey?: string | null;
  onEditEvent: (event: TrackingEvent) => void;
}

export function TimelineView({
  events,
  userId,
  volumeUnit,
  nowMs,
  canAccessPumping = true,
  initialDateKey = null,
  onEditEvent,
}: TimelineViewProps) {
  const { t, locale, formatDurationShort, formatLocalTime, formatVolume } =
    useI18n();
  const timeZone = getLocalTimeZone();
  const todayKey = getTodayDateKey(timeZone, nowMs);
  const yesterdayKey = getYesterdayDateKey(timeZone, nowMs);

  const [windowMode, setWindowMode] = useState<TimelineWindowMode>('day');
  const [selectedDateOverride, setSelectedDateOverride] = useState<string | null>(
    () => (initialDateKey && initialDateKey !== todayKey ? initialDateKey : null),
  );
  const selectedDateKey = selectedDateOverride ?? todayKey;

  function selectDate(dateKey: string) {
    setWindowMode('day');
    setSelectedDateOverride(dateKey === todayKey ? null : dateKey);
  }

  function selectNight(morningDateKey: string) {
    setWindowMode('night');
    setSelectedDateOverride(morningDateKey === todayKey ? null : morningDateKey);
  }

  function selectLast24h() {
    setWindowMode('last_24h');
  }

  const [filter, setFilter] = useState<TimelineFilter>('all');
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    if (!canAccessPumping && filter === 'pumping') {
      setFilter('all');
    }
  }, [canAccessPumping, filter]);

  const activeFilter: TimelineFilter =
    !canAccessPumping && filter === 'pumping' ? 'all' : filter;

  async function handleDeleteEvent(eventId: string) {
    setDeleteError(null);
    try {
      await deleteEvent(eventId, userId);
    } catch (err) {
      setDeleteError(
        err instanceof Error ? err.message : t('timeline.deleteFailed'),
      );
    }
  }

  const { startMs: windowStartMs, endMs: windowEndMs } =
    windowMode === 'day'
      ? localDayBounds(selectedDateKey, timeZone)
      : windowMode === 'night'
        ? localOvernightBounds(selectedDateKey, timeZone)
        : { startMs: nowMs - 24 * 60 * 60 * 1000, endMs: nowMs };

  const nightStartDateKey = addDays(selectedDateKey, -1);
  const windowStartDateKey = toLocalDateKey(windowStartMs, timeZone);

  const windowStats = computeWindowStats(
    events,
    windowStartMs,
    windowEndMs,
    selectedDateKey,
    timeZone,
    nowMs,
  );
  const windowEvents = getEventsForTimeWindow(
    events,
    windowStartMs,
    windowEndMs,
    nowMs,
  ).filter((e) => canAccessPumping || e.type !== 'pumping');

  const windowWakeWindows = getWakeWindowsForWindow(
    events,
    windowStartMs,
    windowEndMs,
    nowMs,
  );

  const filteredEvents = windowEvents.filter((e) => {
    if (activeFilter === 'all') return true;
    if (activeFilter === 'feeds') {
      return e.type === 'breast_feed' || e.type === 'bottle_feed';
    }
    if (activeFilter === 'sleep') return e.type === 'sleep';
    if (activeFilter === 'wake_window') return false;
    if (activeFilter === 'diaper') return e.type === 'diaper';
    if (activeFilter === 'spit_up') return e.type === 'spit_up';
    if (activeFilter === 'pumping') return canAccessPumping && e.type === 'pumping';
    if (activeFilter === 'tummy_time') return e.type === 'tummy_time';
    if (activeFilter === 'reading') return e.type === 'reading';
    return e.type === 'vitamin';
  });

  const includeWakeWindows =
    activeFilter === 'all' ||
    activeFilter === 'sleep' ||
    activeFilter === 'wake_window';

  const timelineItems: TimelineItem[] = [
    ...filteredEvents.map(
      (event): TimelineItem => ({
        kind: 'event',
        event,
        startMs: Date.parse(event.startedAt),
        sortTie: 1,
      }),
    ),
    ...(includeWakeWindows
      ? windowWakeWindows.map(
          (wakeWindow): TimelineItem => ({
            kind: 'wake_window',
            wakeWindow,
            startMs: wakeWindow.startMs,
            sortTie: 0,
          }),
        )
      : []),
  ].sort((a, b) => {
    if (b.startMs !== a.startMs) return b.startMs - a.startMs;
    if (b.sortTie !== a.sortTie) return b.sortTie - a.sortTie;
    if (a.kind === 'event' && b.kind === 'event') {
      return Date.parse(b.event.createdAt) - Date.parse(a.event.createdAt);
    }
    return 0;
  });

  const visibleSummaryCategories: readonly SummaryCardCategory[] =
    activeFilter === 'all'
      ? canAccessPumping
        ? ALL_SUMMARY_CATEGORIES
        : NON_PARENT_SUMMARY_CATEGORIES
      : activeFilter === 'feeds'
        ? ['feeding']
        : activeFilter === 'sleep'
          ? ['sleep', 'wake_windows']
          : activeFilter === 'wake_window'
            ? ['wake_windows']
            : activeFilter === 'diaper' || activeFilter === 'spit_up'
              ? ['diapers']
              : activeFilter === 'pumping'
                ? canAccessPumping
                  ? ['pumping']
                  : []
                : activeFilter === 'tummy_time'
                  ? ['tummy_time']
                  : activeFilter === 'reading'
                    ? ['reading']
                    : [];

  const summaryAriaLabel =
    windowMode === 'day'
      ? t('timeline.daySummaryAria', { date: selectedDateKey })
      : windowMode === 'night'
        ? t('timeline.nightSummaryAria', {
            startDate: nightStartDateKey,
            endDate: selectedDateKey,
          })
        : t('timeline.last24hSummaryAria');

  function formatDateDividerLabel(dateKey: string): string {
    if (dateKey === todayKey) return `${t('timeline.today')} · ${dateKey}`;
    if (dateKey === yesterdayKey) {
      return `${t('timeline.yesterday')} · ${dateKey}`;
    }
    return dateKey;
  }

  function renderWakeWindowContext(ww: WakeWindow): string {
    if (
      ww.precedingSleepCategory === 'night' &&
      ww.followingSleepCategory === 'night'
    ) {
      return t('timeline.wakeContextNightWaking');
    }
    if (ww.precedingSleepCategory === 'night') {
      return t('timeline.wakeContextAfterNight');
    }
    return t('timeline.wakeContextAfterNap');
  }

  function renderSummary(event: TrackingEvent): {
    title: string;
    detail: string;
    icon: React.ReactNode;
    badgeClass: string;
    cardClass: string;
  } {
    switch (event.type) {
      case 'breast_feed': {
        const leftMin = Math.round(event.payload.totalLeftSeconds / 60);
        const rightMin = Math.round(event.payload.totalRightSeconds / 60);
        const totalSec =
          event.payload.totalLeftSeconds + event.payload.totalRightSeconds;
        return {
          title: t('timeline.breastTitle'),
          detail:
            event.endedAt === null
              ? t('timeline.activeTimer')
              : locale === 'zh-CN'
                ? `${formatDurationShort(totalSec)}（左 ${leftMin}分 · 右 ${rightMin}分）`
                : `${formatDurationShort(totalSec)} (L ${leftMin}m · R ${rightMin}m)`,
          icon: <BabyIcon className="h-4 w-4" />,
          badgeClass: 'bt-badge-breast',
          cardClass: 'bt-card-breast',
        };
      }
      case 'bottle_feed': {
        const vol = formatVolume(event.payload.volumeMl, volumeUnit);
        const partialsBreakdown =
          event.payload.partials && event.payload.partials.length > 1
            ? ` (${event.payload.partials
                .map((p) => formatVolume(p.volumeMl, volumeUnit))
                .join(' + ')})`
            : '';
        const milk = event.payload.milkType
          ? ` · ${t(`modals.bottle.milk.${event.payload.milkType}`)}`
          : '';
        const hasVolume =
          event.payload.volumeMl !== null && event.payload.volumeMl > 0;
        return {
          title: t('timeline.bottleTitle'),
          detail:
            event.endedAt === null
              ? hasVolume
                ? `${t('timeline.activeTimer')} · ${vol}${partialsBreakdown}${milk}`
                : t('timeline.activeTimer')
              : `${vol}${partialsBreakdown}${milk}`,
          icon: <Milk className="h-4 w-4" />,
          badgeClass: 'bt-badge-bottle',
          cardClass: 'bt-card-bottle',
        };
      }
      case 'sleep': {
        const durSec =
          event.endedAt !== null
            ? Math.max(
                0,
                (Date.parse(event.endedAt) - Date.parse(event.startedAt)) / 1000,
              )
            : Math.max(0, (nowMs - Date.parse(event.startedAt)) / 1000);
        const loc = event.payload.location
          ? ` · ${t(`modals.sleep.loc.${event.payload.location}`)}`
          : '';
        return {
          title:
            event.payload.category === 'night'
              ? t('timeline.nightSleepTitle')
              : t('timeline.napTitle'),
          detail: `${event.endedAt === null ? t('timeline.sleepingPrefix') : ''}${formatDurationShort(durSec)}${loc}`,
          icon: <Moon className="h-4 w-4" />,
          badgeClass: 'bt-badge-sleep',
          cardClass: 'bt-card-sleep',
        };
      }
      case 'diaper': {
        const parts: string[] = [t(`modals.diaper.kind.${event.payload.kind}`)];
        if (event.payload.amount) parts.push(t(`common.${event.payload.amount}`));
        if (event.payload.hasRash) parts.push(t('timeline.rash'));
        return {
          title: t('timeline.diaperTitle'),
          detail: parts.join(' · '),
          icon: <Droplets className="h-4 w-4" />,
          badgeClass: 'bt-badge-diaper',
          cardClass: 'bt-card-diaper',
        };
      }
      case 'spit_up': {
        const sev = event.payload.severity
          ? t(`common.${event.payload.severity}`)
          : t('dashboard.loggedFallback');
        const linked = event.payload.relatedFeedId
          ? t('timeline.linkedToFeed')
          : '';
        return {
          title: t('timeline.spitUpTitle'),
          detail: `${sev}${linked}`,
          icon: <Sparkles className="h-4 w-4" />,
          badgeClass: 'bt-badge-spitup',
          cardClass: 'bt-card-spitup',
        };
      }
      case 'vitamin': {
        return {
          title: t('timeline.vitaminTitle'),
          detail: t('timeline.vitaminDetail'),
          icon: <Pill className="h-4 w-4" />,
          badgeClass: 'bt-badge-vitamin',
          cardClass: 'bt-card-vitamin',
        };
      }
      case 'pumping': {
        const durSec =
          event.endedAt !== null
            ? Math.max(
                0,
                (Date.parse(event.endedAt) - Date.parse(event.startedAt)) / 1000,
              )
            : Math.max(0, (nowMs - Date.parse(event.startedAt)) / 1000);
        const parts: string[] = [];
        if (event.endedAt === null) {
          parts.push(t('timeline.activeTimer'));
        } else {
          if (event.payload.volumeMl !== null) {
            parts.push(formatVolume(event.payload.volumeMl, volumeUnit));
          }
          if (durSec > 0) {
            parts.push(formatDurationShort(durSec));
          }
          if (event.payload.side) {
            parts.push(t(`modals.pumping.side.${event.payload.side}`));
          }
          if (parts.length === 0) {
            parts.push(t('dashboard.loggedFallback'));
          }
        }
        return {
          title: t('timeline.pumpingTitle'),
          detail: parts.join(' · '),
          icon: <GlassWater className="h-4 w-4" />,
          badgeClass: 'bt-badge-pumping',
          cardClass: 'bt-card-pumping',
        };
      }
      case 'tummy_time': {
        const durSec =
          event.endedAt !== null
            ? Math.max(
                0,
                (Date.parse(event.endedAt) - Date.parse(event.startedAt)) / 1000,
              )
            : Math.max(0, (nowMs - Date.parse(event.startedAt)) / 1000);
        const mood = event.payload.mood
          ? ` · ${t(`modals.tummy.mood.${event.payload.mood}`)}`
          : '';
        return {
          title: t('timeline.tummyTimeTitle'),
          detail: `${event.endedAt === null ? t('timeline.tummyTimePrefix') : ''}${formatDurationShort(durSec)}${mood}`,
          icon: <Activity className="h-4 w-4" />,
          badgeClass: 'bt-badge-tummy',
          cardClass: 'bt-card-tummy',
        };
      }
      case 'reading': {
        const durSec =
          event.endedAt !== null
            ? Math.max(
                0,
                (Date.parse(event.endedAt) - Date.parse(event.startedAt)) / 1000,
              )
            : Math.max(0, (nowMs - Date.parse(event.startedAt)) / 1000);
        const bookTitle = event.payload.bookTitle
          ? ` · ${event.payload.bookTitle}`
          : '';
        return {
          title: t('timeline.readingTitle'),
          detail: `${event.endedAt === null ? t('timeline.readingPrefix') : ''}${formatDurationShort(durSec)}${bookTitle}`,
          icon: <BookOpen className="h-4 w-4" />,
          badgeClass: 'bt-badge-reading',
          cardClass: 'bt-card-reading',
        };
      }
    }
  }

  return (
    <div className="space-y-4">
      {deleteError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2 text-sm text-rose-700 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-300"
        >
          <span>{deleteError}</span>
          <button
            type="button"
            onClick={() => setDeleteError(null)}
            aria-label={t('common.dismissError')}
            className="bt-focus-ring inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg hover:bg-rose-100 dark:hover:bg-rose-900/50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Window / Day Navigation */}
      <div className="bt-card space-y-2 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-label={
                windowMode === 'night'
                  ? t('timeline.previousNightAria')
                  : t('timeline.previousDayAria')
              }
              onClick={() => {
                if (windowMode === 'night') {
                  selectNight(addDays(selectedDateKey, -1));
                } else if (windowMode === 'last_24h') {
                  selectDate(yesterdayKey);
                } else {
                  selectDate(addDays(selectedDateKey, -1));
                }
              }}
              className="bt-focus-ring inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-slate-200 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <input
              type="date"
              aria-label={t('timeline.selectDateAria')}
              value={selectedDateKey}
              onChange={(e) => {
                if (!e.target.value) return;
                if (windowMode === 'night') {
                  selectNight(e.target.value);
                } else {
                  selectDate(e.target.value);
                }
              }}
              className="bt-focus-ring min-h-[44px] rounded-xl border border-slate-200 bg-white px-3 text-sm font-medium dark:border-slate-700 dark:bg-slate-950"
            />
            <button
              type="button"
              aria-label={
                windowMode === 'night'
                  ? t('timeline.nextNightAria')
                  : t('timeline.nextDayAria')
              }
              onClick={() => {
                if (windowMode === 'night') {
                  selectNight(addDays(selectedDateKey, 1));
                } else if (windowMode === 'last_24h') {
                  selectDate(todayKey);
                } else {
                  selectDate(addDays(selectedDateKey, 1));
                }
              }}
              className="bt-focus-ring inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-slate-200 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-pressed={windowMode === 'day' && selectedDateKey === yesterdayKey}
              onClick={() => selectDate(yesterdayKey)}
              className={`bt-focus-ring min-h-[44px] rounded-xl px-3 text-xs font-semibold ${
                windowMode === 'day' && selectedDateKey === yesterdayKey
                  ? 'bg-teal-600 text-white'
                  : 'border border-slate-200 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
              }`}
            >
              {t('timeline.yesterday')}
            </button>
            <button
              type="button"
              aria-pressed={windowMode === 'night' && selectedDateKey === todayKey}
              onClick={() => selectNight(todayKey)}
              className={`bt-focus-ring min-h-[44px] rounded-xl px-3 text-xs font-semibold ${
                windowMode === 'night' && selectedDateKey === todayKey
                  ? 'bg-indigo-600 text-white'
                  : 'border border-slate-200 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
              }`}
            >
              {t('timeline.lastNight')}
            </button>
            <button
              type="button"
              aria-pressed={windowMode === 'day' && selectedDateKey === todayKey}
              onClick={() => selectDate(todayKey)}
              className={`bt-focus-ring min-h-[44px] rounded-xl px-3 text-xs font-semibold ${
                windowMode === 'day' && selectedDateKey === todayKey
                  ? 'bg-teal-600 text-white'
                  : 'border border-slate-200 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
              }`}
            >
              {t('timeline.today')}
            </button>
            <button
              type="button"
              aria-pressed={windowMode === 'last_24h'}
              onClick={() => selectLast24h()}
              className={`bt-focus-ring min-h-[44px] rounded-xl px-3 text-xs font-semibold ${
                windowMode === 'last_24h'
                  ? 'bg-teal-600 text-white'
                  : 'border border-slate-200 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
              }`}
            >
              {t('timeline.last24h')}
            </button>
          </div>
        </div>

        {windowMode !== 'day' && (
          <div
            data-testid="timeline-window-banner"
            className="rounded-xl bg-slate-50 px-3 py-2 text-xs font-medium text-slate-600 dark:bg-slate-800/70 dark:text-slate-300"
          >
            {windowMode === 'night'
              ? t('timeline.nightRangeLabel', {
                  startDate: nightStartDateKey,
                  startTime: formatLocalTime(
                    new Date(windowStartMs).toISOString(),
                    timeZone,
                  ),
                  endDate: selectedDateKey,
                  endTime: formatLocalTime(
                    new Date(windowEndMs).toISOString(),
                    timeZone,
                  ),
                })
              : t('timeline.last24hRangeLabel', {
                  startDate: windowStartDateKey,
                  startTime: formatLocalTime(
                    new Date(windowStartMs).toISOString(),
                    timeZone,
                  ),
                })}
          </div>
        )}
      </div>

      {/* Selected Window Summary */}
      {visibleSummaryCategories.length > 0 && (
        <section
          aria-label={summaryAriaLabel}
          className={`grid gap-3 ${
            visibleSummaryCategories.length === 1
              ? 'grid-cols-1'
              : visibleSummaryCategories.length <= 4
                ? 'grid-cols-2 sm:grid-cols-2 lg:grid-cols-4'
                : visibleSummaryCategories.length <= 6
                  ? 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-3'
                  : 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-4'
          }`}
        >
          <DailySummaryCards
            stats={windowStats}
            volumeUnit={volumeUnit}
            isToday={windowMode === 'day' && selectedDateKey === todayKey}
            categories={visibleSummaryCategories}
            compact
          />
        </section>
      )}

      {/* Category Filter */}
      <div className="flex flex-wrap gap-2">
        {(
          [
            { id: 'all', label: t('timeline.filter.all') },
            { id: 'feeds', label: t('timeline.filter.feeds') },
            { id: 'sleep', label: t('timeline.filter.sleep') },
            { id: 'wake_window', label: t('timeline.filter.wake_window') },
            { id: 'diaper', label: t('timeline.filter.diaper') },
            { id: 'spit_up', label: t('timeline.filter.spit_up') },
            { id: 'vitamin', label: t('timeline.filter.vitamin') },
            ...(canAccessPumping
              ? [{ id: 'pumping', label: t('timeline.filter.pumping') } as const]
              : []),
            { id: 'tummy_time', label: t('timeline.filter.tummy_time') },
            { id: 'reading', label: t('timeline.filter.reading') },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            aria-pressed={activeFilter === tab.id}
            onClick={() => setFilter(tab.id)}
            className={`bt-focus-ring min-h-[44px] rounded-xl px-3.5 text-sm font-medium transition ${
              activeFilter === tab.id
                ? 'bg-slate-900 text-white dark:bg-teal-600'
                : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Chronological List */}
      {timelineItems.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
          {windowMode === 'day'
            ? t('timeline.noEvents', { date: selectedDateKey })
            : t('timeline.noEventsWindow', {
                window:
                  windowMode === 'night'
                    ? `${nightStartDateKey} – ${selectedDateKey}`
                    : t('timeline.last24h'),
              })}
        </div>
      ) : (
        <div className="space-y-2.5">
          {(() => {
            let lastDividerKey: string | null = null;
            return timelineItems.map((item) => {
              const itemDateKey = toLocalDateKey(item.startMs, timeZone);
              const showDivider =
                windowMode !== 'day' && itemDateKey !== lastDividerKey;
              if (showDivider) {
                lastDividerKey = itemDateKey;
              }

              const dividerNode = showDivider ? (
                <div
                  key={`divider-${itemDateKey}`}
                  data-testid={`timeline-date-divider-${itemDateKey}`}
                  className="flex items-center gap-2 pt-2 text-xs font-semibold text-slate-500 dark:text-slate-400"
                >
                  <span>{formatDateDividerLabel(itemDateKey)}</span>
                  <span className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
                </div>
              ) : null;

              if (item.kind === 'wake_window') {
                const ww = item.wakeWindow;
                const durationLabel = formatDurationShort(ww.durationSeconds);
                const timeLabel = ww.isOngoing
                  ? `${formatLocalTime(ww.startedAt, timeZone)} – ${t('timeline.now')}`
                  : `${formatLocalTime(ww.startedAt, timeZone)} – ${formatLocalTime(ww.endedAt!, timeZone)}`;
                const contextLabel = renderWakeWindowContext(ww);
                const detailLabel = `${ww.isOngoing ? t('timeline.awakePrefix') : ''}${durationLabel} · ${contextLabel}`;

                return (
                  <div key={ww.id} className="space-y-2.5">
                    {dividerNode}
                    <div
                      data-testid="wake-window-item"
                      className="bt-card bt-card-wake flex items-start justify-between gap-3 border-dashed p-3.5"
                    >
                      <div className="flex min-w-0 items-start gap-3">
                        <span className="bt-badge-wake mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl">
                          <Sun className="h-4 w-4" />
                        </span>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="font-semibold text-slate-900 dark:text-slate-100">
                              {t('timeline.wakeWindowTitle')}
                            </span>
                            <span className="bt-badge-wake rounded-full px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide">
                              {t('timeline.autoBadge')}
                            </span>
                            <span className="tabular-nums-clock text-xs text-slate-500 dark:text-slate-400">
                              {timeLabel}
                            </span>
                          </div>
                          <p className="text-sm text-slate-700 dark:text-slate-300">
                            {detailLabel}
                          </p>
                        </div>
                      </div>
                      <span className="bt-badge-wake tabular-nums-clock shrink-0 rounded-xl px-2.5 py-1 text-xs font-semibold">
                        {durationLabel}
                      </span>
                    </div>
                  </div>
                );
              }

              const event = item.event;
              const info = renderSummary(event);
              const timeLabel =
                event.endedAt && event.endedAt !== event.startedAt
                  ? `${formatLocalTime(event.startedAt, timeZone)} – ${formatLocalTime(event.endedAt, timeZone)}`
                  : formatLocalTime(event.startedAt, timeZone);

              return (
                <div key={event.id} className="space-y-2.5">
                  {dividerNode}
                  <div
                    className={`bt-card ${info.cardClass} flex items-start justify-between gap-3 p-3.5`}
                  >
                    <div className="flex min-w-0 items-start gap-3">
                      <span
                        className={`mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${info.badgeClass}`}
                      >
                        {info.icon}
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="font-semibold text-slate-900 dark:text-slate-100">
                            {info.title}
                          </span>
                          <span className="tabular-nums-clock text-xs text-slate-500 dark:text-slate-400">
                            {timeLabel}
                          </span>
                        </div>
                        <p className="text-sm text-slate-700 dark:text-slate-300">
                          {info.detail}
                        </p>
                        {event.notes && (
                          <p className="mt-1 text-xs italic text-slate-500 dark:text-slate-400">
                            “{event.notes}”
                          </p>
                        )}
                        {event.loggedByName && (
                          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                            {t('timeline.loggedBy', { name: event.loggedByName })}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {event.type !== 'vitamin' && (
                        <button
                          type="button"
                          aria-label={t('timeline.editAria', { title: info.title })}
                          onClick={() => onEditEvent(event)}
                          className="bt-focus-ring inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
                        >
                          <Pencil className="h-4 w-4" />
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={t('timeline.deleteAria', { title: info.title })}
                        onClick={() => void handleDeleteEvent(event.id)}
                        className="bt-focus-ring inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-rose-500 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/60"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            });
          })()}
        </div>
      )}
    </div>
  );
}
