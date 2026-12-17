import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowUpDown,
  Bell,
  Calendar,
  CheckSquare,
  Columns,
  FastForward,
  Flag,
  Info,
  Layers,
  Minus,
  MousePointer,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Settings2,
  SkipForward,
  Square,
  Trash2,
  TrendingUp,
  X,
} from 'lucide-react';
import { BottomAccountPanel } from './components/BottomAccountPanel';
import { BrandLogo } from './components/BrandLogo';
import { ChartPane, DrawingToolMode, RRPrefillParams } from './components/ChartPane';
import { LeaderboardModal } from './components/LeaderboardModal';
import { MacroInspectorModal } from './components/MacroInspectorModal';
import { MobileMacroNewsBanners } from './components/MobileMacroNewsBanners';
import { OrderPanel, OrderPrefillRequest } from './components/OrderPanel';
import { SessionLauncher } from './components/SessionLauncher';
import { SettlementModal } from './components/SettlementModal';
import { MarketDataset, loadMarketDataset } from './data/binanceService';
import { formatAssetPrice, getAssetSpec, normalizeSymbol } from './data/assets';
import { MacroModalViewId } from './components/MacroMonitorWidget';
import {
  COLOR_SWATCHES,
  DEFAULT_INDICATOR_CONFIG,
  isLegacyV1MaList,
  loadIndicatorPrefs,
  saveIndicatorPrefs,
} from './data/indicatorPrefs';
import { getMacroEventsForRange } from './data/macroCalendar';
import { NewsFlashItem, buildLiveNewsFeed } from './data/newsWire';
import { deleteSession, listSessions, saveSession } from './data/storage';
import { getBucketTime, getCurrentMarkPrice, lowerBoundTime } from './engine/aggregator';
import {
  WEEKEND_GAP_SECONDS,
  cancelLimitOrder,
  computeAccountEquity,
  computeUnrealizedPnl,
  findUpcomingWeekendClose,
  isFridayPreWeekendWindow,
  placeLimitOrder,
  placeMarketOrder,
  processMinuteBar,
  setSessionMarginMode,
  updateLimitOrderPrice,
  updatePositionTpSl,
} from './engine/matchingEngine';
import {
  ALL_TIMEFRAMES,
  DrawingItem,
  IndicatorConfig,
  MarginMode,
  MarketSymbol,
  OrderSide,
  PlaybackSpeed,
  ReplaySession,
  TIMEFRAME_LABELS,
  TIMEFRAME_SECONDS,
  Timeframe,
} from './types/trading';
import { formatPct, formatPrice, formatUSDT, formatUTC } from './utils/format';
import { useI18n } from './i18n/I18nContext';

interface ToastNotice {
  id: string;
  text: string;
  tone: 'info' | 'warn' | 'success';
}

export const App: React.FC = () => {
  const { lang, setLang, tr } = useI18n();
  const [savedSessions, setSavedSessions] = useState<ReplaySession[]>([]);
  const [activeSession, setActiveSession] = useState<ReplaySession | null>(null);
  const [dataset, setDataset] = useState<MarketDataset | null>(null);

  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [loadingPct, setLoadingPct] = useState<number>(0);
  const [loadingMsg, setLoadingMsg] = useState<string>('');

  // 3~5s opening warmup fly-through clock (null when finished)
  const [warmupClock, setWarmupClock] = useState<number | null>(null);

  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [speed, setSpeed] = useState<PlaybackSpeed>(15);
  const [drawingTool, setDrawingTool] = useState<DrawingToolMode>('CURSOR');
  const [openPopover, setOpenPopover] = useState<'TF' | 'IND' | 'AUTOPAUSE' | 'RR' | null>(null);
  const [prefillOrder, setPrefillOrder] = useState<OrderPrefillRequest | null>(null);
  const [weekendPause, setWeekendPause] = useState<{
    closeTime: number;
    closePrice: number;
    nextOpenTime: number;
    gapHours: number;
  } | null>(null);
  const [fridayAlarm, setFridayAlarm] = useState<{
    currentTime: number;
    closeTime: number;
    nextOpenTime: number;
    hoursRemaining: number;
    gapHours: number;
  } | null>(null);
  const warnedWeekendClosesRef = useRef<Set<number>>(new Set());
  const [showSettlement, setShowSettlement] = useState<boolean>(false);
  const [showCalendarPrompt, setShowCalendarPrompt] = useState<boolean>(false);
  const [showStartGuide, setShowStartGuide] = useState<boolean>(false);
  const [dontShowGuideAgain, setDontShowGuideAgain] = useState<boolean>(false);
  const [showLeaderboard, setShowLeaderboard] = useState<boolean>(false);
  const [inspectedMacroAsset, setInspectedMacroAsset] = useState<MacroModalViewId | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ time: number; seq: number } | null>(null);
  const [toasts, setToasts] = useState<ToastNotice[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [newsPopupEnabled, setNewsPopupEnabled] = useState<boolean>(true);
  const [activePopupNews, setActivePopupNews] = useState<NewsFlashItem | null>(null);
  const [popupHoverPaused, setPopupHoverPaused] = useState<boolean>(false);
  const pendingStartGuideRef = useRef<boolean>(false);
  const defaultRightWidth =
    typeof window !== 'undefined' && window.innerWidth < 1360 ? 356 : 380;
  const [rightPanelWidth, setRightPanelWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('trader_trainer_sidebar_width_v2'));
      if (Number.isFinite(saved) && saved >= 270 && saved <= 620) return saved;
    } catch {
      // ignore
    }
    return defaultRightWidth;
  });
  const [isResizingSidebar, setIsResizingSidebar] = useState<boolean>(false);
  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 900px)').matches : false
  );
  const [mobileSheet, setMobileSheet] = useState<'NONE' | 'TRADE' | 'ACCOUNT'>('NONE');

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(max-width: 900px)');
    const onChange = (e: MediaQueryListEvent) => {
      setIsMobile(e.matches);
      if (!e.matches) setMobileSheet('NONE');
    };
    setIsMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const sessionRef = useRef<ReplaySession | null>(null);
  sessionRef.current = activeSession;
  const seenNewsIdsRef = useRef<Set<string>>(new Set());
  const newsSeededSessionRef = useRef<string | null>(null);
  const newsQueueRef = useRef<NewsFlashItem[]>([]);

  const pushToast = useCallback((text: string, tone: ToastNotice['tone'] = 'info') => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, text, tone }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  const refreshSavedList = useCallback(async () => {
    const list = await listSessions();
    setSavedSessions(list);
  }, []);

  useEffect(() => {
    void refreshSavedList();
  }, [refreshSavedList]);

  // Drag-resize handler for the left/right workspace splitter
  useEffect(() => {
    if (!isResizingSidebar) return;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (e: MouseEvent) => {
      const maxAllowed = Math.min(620, Math.floor(window.innerWidth * 0.52));
      const nextWidth = Math.max(270, Math.min(maxAllowed, window.innerWidth - e.clientX));
      setRightPanelWidth(nextWidth);
    };

    const onUp = () => {
      setIsResizingSidebar(false);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [isResizingSidebar]);

  useEffect(() => {
    try {
      localStorage.setItem('trader_trainer_sidebar_width_v2', String(rightPanelWidth));
    } catch {
      // ignore
    }
  }, [rightPanelWidth]);

  // Auto-persist active session changes to IndexedDB
  useEffect(() => {
    if (!activeSession) return;
    const timer = setTimeout(() => {
      void saveSession(activeSession);
    }, 350);
    return () => clearTimeout(timer);
  }, [activeSession]);

  // Enqueue newly arrived exogenous breaking headlines to pop out one-by-one!
  const newsClockBucket = activeSession ? Math.floor(activeSession.currentClock / 300) * 300 : 0;
  useEffect(() => {
    if (!activeSession || warmupClock !== null || showCalendarPrompt || showStartGuide) return;
    const feed = buildLiveNewsFeed(activeSession.currentClock, 20, lang);

    if (newsSeededSessionRef.current !== activeSession.id) {
      newsSeededSessionRef.current = activeSession.id;
      seenNewsIdsRef.current = new Set(feed.map((f) => f.id));
      newsQueueRef.current = [];
      if (newsPopupEnabled && feed.length > 0) {
        setActivePopupNews(feed[0]);
      }
      return;
    }

    const newlyArrived: NewsFlashItem[] = [];
    for (const item of feed) {
      if (!seenNewsIdsRef.current.has(item.id)) {
        seenNewsIdsRef.current.add(item.id);
        newlyArrived.push(item);
      }
    }

    if (newlyArrived.length > 0 && newsPopupEnabled) {
      newlyArrived.sort((a, b) => a.time - b.time);
      newsQueueRef.current.push(...newlyArrived);
      if (newsQueueRef.current.length > 5) {
        newsQueueRef.current = newsQueueRef.current.slice(-5);
      }
      if (!activePopupNews) {
        const nextItem = newsQueueRef.current.shift() ?? null;
        if (nextItem) setActivePopupNews(nextItem);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSession?.id, newsClockBucket, warmupClock, showCalendarPrompt, showStartGuide, newsPopupEnabled, lang]);

  // Trigger onboarding guide once BOTH calendar prompt is dismissed AND warmup fly-through finishes
  useEffect(() => {
    if (
      activeSession &&
      pendingStartGuideRef.current &&
      !showCalendarPrompt &&
      warmupClock === null
    ) {
      pendingStartGuideRef.current = false;
      let suppressed = false;
      try {
        suppressed = localStorage.getItem('trader_trainer_hide_start_guide') === '1';
      } catch {
        // ignore
      }
      if (!suppressed) {
        setShowStartGuide(true);
      }
    }
  }, [activeSession, showCalendarPrompt, warmupClock]);

  // Auto-advance staggered breaking news popup queue (pauses while hovered!)
  useEffect(() => {
    if (!activePopupNews || popupHoverPaused) return;
    const stayMs = activePopupNews.urgent ? 6200 : 4800;
    const timer = setTimeout(() => {
      setActivePopupNews(null);
      if (newsQueueRef.current.length > 0) {
        setTimeout(() => {
          const nextItem = newsQueueRef.current.shift() ?? null;
          if (nextItem) setActivePopupNews(nextItem);
        }, 320);
      }
    }, stayMs);
    return () => clearTimeout(timer);
  }, [activePopupNews, popupHoverPaused]);

  const updateIndicators = useCallback((nextInd: IndicatorConfig) => {
    saveIndicatorPrefs(nextInd);
    setActiveSession((prev) => (prev ? { ...prev, indicators: nextInd } : prev));
  }, []);

  const macroEvents = useMemo(() => {
    if (!activeSession) return [];
    return getMacroEventsForRange(activeSession.startTime, activeSession.endTime, lang);
  }, [activeSession?.startTime, activeSession?.endTime, lang]);

  const effectiveClock = warmupClock ?? activeSession?.currentClock ?? 0;

  const markPrice = useMemo(() => {
    if (!dataset || !activeSession) return 0;
    return getCurrentMarkPrice(dataset.minuteBars, dataset.preWarm['5m'], effectiveClock);
  }, [dataset, activeSession, effectiveClock]);

  // Opening 3.5-second rapid fly-through animation for newly created sessions
  useEffect(() => {
    if (warmupClock === null || !activeSession || !dataset) return;
    const fromClock = dataset.flythroughStartClock;
    const toClock = activeSession.startTime;
    if (toClock <= fromClock) {
      setWarmupClock(null);
      return;
    }

    const durationMs = 3600;
    const startTs = performance.now();
    let rafId = 0;

    const frame = (now: number) => {
      const elapsed = now - startTs;
      const ratio = Math.min(1, elapsed / durationMs);
      const eased = 1 - Math.pow(1 - ratio, 3);
      const nextClock = Math.floor((fromClock + (toClock - fromClock) * eased) / 60) * 60;
      if (ratio >= 1) {
        setWarmupClock(null);
        pushToast(
          tr(
            '前序走势热身完毕，已停在模拟起点（按空格键开始回放）',
            'Warmup complete — paused at session start (press Space to play)'
          ),
          'success'
        );
      } else {
        setWarmupClock(nextClock);
        rafId = requestAnimationFrame(frame);
      }
    };

    rafId = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(rafId);
  }, [warmupClock !== null, activeSession?.id, dataset, pushToast]);

  // Offline mode rejects ranges without local data; show why instead of hanging on the loader
  const loadDatasetOrReport = async (
    ...args: Parameters<typeof loadMarketDataset>
  ): Promise<MarketDataset | null> => {
    setLoadError(null);
    try {
      return await loadMarketDataset(...args);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
      setIsLoading(false);
      return null;
    }
  };

  const handleStartNewSession = async (cfg: {
    symbol: MarketSymbol;
    name: string;
    scenarioId?: string;
    startDate: string;
    endDate: string;
    initialCapital: number;
    pinnedTimeframes: Timeframe[];
    calendarEnabled: boolean;
  }) => {
    const startSec = Math.floor(Date.parse(`${cfg.startDate}T00:00:00Z`) / 1000);
    const endSec = Math.floor(Date.parse(`${cfg.endDate}T23:59:00Z`) / 1000) + 60;
    const sym = normalizeSymbol(cfg.symbol);

    setIsLoading(true);
    setLoadingPct(5);
    setLoadingMsg(tr('正在初始化历史回放区间...', 'Initializing historical replay window...'));

    const ds = await loadDatasetOrReport(
      startSec,
      endSec,
      (pct, msg) => {
        setLoadingPct(pct);
        setLoadingMsg(msg);
      },
      sym
    );
    if (!ds) return;

    // For non-24/7 assets (Gold / Nasdaq), snap starting clock to the first available bar >= startSec
    const firstActiveBarIdx = lowerBoundTime(ds.minuteBars, startSec);
    const effectiveStartSec =
      !getAssetSpec(sym).is24x7 && firstActiveBarIdx < ds.minuteBars.length
        ? ds.minuteBars[firstActiveBarIdx].time
        : startSec;

    const leftTf: Timeframe = cfg.pinnedTimeframes.includes('15m')
      ? '15m'
      : cfg.pinnedTimeframes[0];
    const rightTf: Timeframe = cfg.pinnedTimeframes.includes('4h')
      ? '4h'
      : cfg.pinnedTimeframes[cfg.pinnedTimeframes.length - 1];

    const preferredIndicators = loadIndicatorPrefs();

    const newSession: ReplaySession = {
      id: `ses_${Date.now().toString(36)}`,
      name: cfg.name,
      scenarioId: cfg.scenarioId,
      symbol: sym,
      startTime: effectiveStartSec,
      endTime: endSec,
      currentClock: effectiveStartSec,
      status: 'ACTIVE',
      initialCapital: cfg.initialCapital,
      walletBalance: cfg.initialCapital,
      marginMode: 'ISOLATED',
      position: null,
      openOrders: [],
      trades: [],
      equityHistory: [
        { time: startSec, equity: cfg.initialCapital, balance: cfg.initialCapital, drawdownPct: 0 },
      ],
      peakEquity: cfg.initialCapital,
      maxDrawdownPct: 0,
      drawings: [],
      pinnedTimeframes: cfg.pinnedTimeframes,
      layoutMode: 'SINGLE',
      leftTimeframe: leftTf,
      rightTimeframe: rightTf,
      indicators: preferredIndicators,
      autoPause: {
        onOrderFill: true,
        onTpSl: true,
        onPriceAlert: true,
        onMacroEvent: true,
      },
      calendarEnabled: cfg.calendarEnabled,
      notifiedMacroIds: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    await saveSession(newSession);
    await refreshSavedList();

    setDataset(ds);
    setActiveSession(newSession);
    setIsPlaying(false);
    setWeekendPause(null);
    setFridayAlarm(null);
    warnedWeekendClosesRef.current = new Set();
    setShowSettlement(false);
    setIsLoading(false);
    setWarmupClock(ds.flythroughStartClock);
    pendingStartGuideRef.current = true;
    setShowCalendarPrompt(true);
  };

  const handleResumeSession = async (saved: ReplaySession) => {
    const sym = normalizeSymbol(saved.symbol);
    setIsLoading(true);
    setLoadingPct(10);
    setLoadingMsg(tr('正在恢复历史行情缓存...', 'Restoring cached market data...'));
    const ds = await loadDatasetOrReport(
      saved.startTime,
      saved.endTime,
      (pct, msg) => {
        setLoadingPct(pct);
        setLoadingMsg(msg);
      },
      sym
    );
    if (!ds) return;

    // Seamlessly upgrade untouched v1 default EMA20/60/120 to user's preferred EMA 7/25/99
    const upgraded: ReplaySession = {
      ...(isLegacyV1MaList(saved.indicators.maList)
        ? { ...saved, indicators: loadIndicatorPrefs() }
        : saved),
      symbol: sym,
    };

    setDataset(ds);
    setActiveSession(upgraded);
    setWarmupClock(null);
    setIsPlaying(false);
    setWeekendPause(null);
    setFridayAlarm(null);
    warnedWeekendClosesRef.current = new Set();
    setShowSettlement(upgraded.status === 'COMPLETED');
    setIsLoading(false);
  };

  const handleDeleteSession = async (id: string) => {
    await deleteSession(id);
    await refreshSavedList();
  };

  // Core step executor: steps N 1m bars sequentially through matching engine
  const advanceMinutes = useCallback(
    (minuteCount: number) => {
      const cur = sessionRef.current;
      if (!cur || !dataset || cur.status === 'COMPLETED') {
        setIsPlaying(false);
        return;
      }

      const spec = getAssetSpec(cur.symbol);
      const next = structuredClone(cur);
      let shouldPauseNow = false;
      let hitWeekendPause: {
        closeTime: number;
        closePrice: number;
        nextOpenTime: number;
        gapHours: number;
      } | null = null;
      let hitFridayAlarm: {
        currentTime: number;
        closeTime: number;
        nextOpenTime: number;
        hoursRemaining: number;
        gapHours: number;
      } | null = null;

      for (let step = 0; step < minuteCount; step++) {
        if (next.currentClock >= next.endTime || next.status === 'COMPLETED') {
          next.status = 'COMPLETED';
          shouldPauseNow = true;
          break;
        }
        const barIdx = lowerBoundTime(dataset.minuteBars, next.currentClock);
        if (barIdx >= dataset.minuteBars.length) {
          next.status = 'COMPLETED';
          shouldPauseNow = true;
          break;
        }
        const bar = dataset.minuteBars[barIdx];
        const triggers = processMinuteBar(next, bar, macroEvents);
        for (const trig of triggers) {
          const tone =
            trig.type === 'LIQUIDATED' || trig.type === 'SL_HIT'
              ? 'warn'
              : trig.type === 'TP_HIT' || trig.type === 'ORDER_FILLED'
                ? 'success'
                : 'info';
          pushToast(trig.message, tone);
          if (trig.shouldPause) {
            shouldPauseNow = true;
          }
        }

        // Non-24/7 market hours handling (Gold XAUUSD & Nasdaq US100):
        // 1) 1-hour pre-weekend warning toast
        // 2) Blocking Weekend Close modal at Friday close (no last-second bailout)
        // 3) Silent skip of weekday 1h rollover maintenance
        if (
          !spec.is24x7 &&
          (next.status as ReplaySession['status']) !== 'COMPLETED' &&
          next.currentClock < next.endTime
        ) {
          const upcoming = findUpcomingWeekendClose(dataset.minuteBars, barIdx);
          if (upcoming) {
            if (upcoming.secondsUntilClose === 0 && upcoming.nextOpenBar.time < next.endTime) {
              hitWeekendPause = {
                closeTime: bar.time + 60,
                closePrice: bar.close,
                nextOpenTime: upcoming.nextOpenBar.time,
                gapHours: upcoming.gapHours,
              };
              shouldPauseNow = true;
              break;
            }
            if (
              isFridayPreWeekendWindow(bar.time, upcoming) &&
              upcoming.nextOpenBar.time < next.endTime &&
              !warnedWeekendClosesRef.current.has(upcoming.closeBar.time)
            ) {
              warnedWeekendClosesRef.current.add(upcoming.closeBar.time);
              hitFridayAlarm = {
                currentTime: bar.time,
                closeTime: upcoming.closeBar.time + 60,
                nextOpenTime: upcoming.nextOpenBar.time,
                hoursRemaining: Math.max(1, Math.round(upcoming.secondsUntilClose / 3600)),
                gapHours: upcoming.gapHours,
              };
              shouldPauseNow = true;
              break;
            }
          }

          const nextBar = dataset.minuteBars[barIdx + 1];
          if (
            nextBar &&
            nextBar.time > next.currentClock &&
            nextBar.time - bar.time < WEEKEND_GAP_SECONDS
          ) {
            // Silently jump over daily 1h rollover / minor liquidity pause
            next.currentClock = nextBar.time;
          }
        }

        if (shouldPauseNow || next.currentClock >= next.endTime) {
          if (next.currentClock >= next.endTime) {
            next.status = 'COMPLETED';
          }
          break;
        }
      }

      next.updatedAt = Date.now();
      setActiveSession(next);

      if (hitWeekendPause) {
        setFridayAlarm(null);
        setWeekendPause(hitWeekendPause);
        setIsPlaying(false);
      } else if (hitFridayAlarm) {
        setFridayAlarm(hitFridayAlarm);
        setIsPlaying(false);
      } else if (shouldPauseNow) {
        setIsPlaying(false);
      }
      if (next.status === 'COMPLETED') {
        setIsPlaying(false);
        setWeekendPause(null);
        setFridayAlarm(null);
        setShowSettlement(true);
      }
    },
    [dataset, macroEvents, pushToast, tr]
  );

  // Confirm Weekend Close -> jump cleanly across weekend to Monday open bar & execute any gap fills!
  const handleConfirmWeekendJump = useCallback(() => {
    const cur = sessionRef.current;
    if (!cur || !dataset || !weekendPause) return;

    const next = structuredClone(cur);
    next.currentClock = weekendPause.nextOpenTime;

    const openIdx = lowerBoundTime(dataset.minuteBars, weekendPause.nextOpenTime);
    if (openIdx < dataset.minuteBars.length) {
      const openBar = dataset.minuteBars[openIdx];
      const gapPct =
        weekendPause.closePrice > 0
          ? ((openBar.open - weekendPause.closePrice) / weekendPause.closePrice) * 100
          : 0;
      const triggers = processMinuteBar(next, openBar, macroEvents);
      if (Math.abs(gapPct) >= 0.05) {
        const dirText =
          gapPct >= 0
            ? tr(`高开 +${gapPct.toFixed(2)}%`, `gapped UP +${gapPct.toFixed(2)}%`)
            : tr(`低开 ${gapPct.toFixed(2)}%`, `gapped DOWN ${gapPct.toFixed(2)}%`);
        pushToast(
          tr(
            `新一周正式开盘：${getAssetSpec(next.symbol).symbol} ${dirText}（开盘价 ${formatAssetPrice(openBar.open, next.symbol)}）`,
            `Market reopened: ${getAssetSpec(next.symbol).symbol} ${dirText} (Open ${formatAssetPrice(openBar.open, next.symbol)})`
          ),
          Math.abs(gapPct) >= 0.5 ? 'warn' : 'info'
        );
      }
      for (const trig of triggers) {
        const tone =
          trig.type === 'LIQUIDATED' || trig.type === 'SL_HIT'
            ? 'warn'
            : trig.type === 'TP_HIT' || trig.type === 'ORDER_FILLED'
              ? 'success'
              : 'info';
        pushToast(trig.message, tone);
      }
    }

    next.updatedAt = Date.now();
    setActiveSession(next);
    setWeekendPause(null);
    setIsPlaying(false);
    if (next.status === 'COMPLETED') {
      setShowSettlement(true);
    }
  }, [dataset, weekendPause, macroEvents, pushToast, tr]);

  // Continuous playback interval driven by selected speed (5m/s, 15m/s, 60m/s)
  useEffect(() => {
    if (
      !isPlaying ||
      warmupClock !== null ||
      weekendPause !== null ||
      fridayAlarm !== null ||
      !activeSession ||
      activeSession.status === 'COMPLETED'
    ) {
      return;
    }

    const intervalMs = speed === 5 ? 200 : speed === 15 ? 67 : 50;
    const barsPerTick = speed === 60 ? 3 : 1;

    const timer = setInterval(() => {
      advanceMinutes(barsPerTick);
    }, intervalMs);

    return () => clearInterval(timer);
  }, [isPlaying, speed, warmupClock, weekendPause, fridayAlarm, activeSession?.status, advanceMinutes]);

  const handleStepNextBar = useCallback(() => {
    const cur = sessionRef.current;
    if (
      !cur ||
      warmupClock !== null ||
      weekendPause !== null ||
      fridayAlarm !== null ||
      cur.status === 'COMPLETED'
    ) {
      return;
    }
    setIsPlaying(false);
    const tf = cur.leftTimeframe;
    const nextBarEnd = getBucketTime(cur.currentClock, tf) + TIMEFRAME_SECONDS[tf];
    const mins = Math.max(1, Math.min(10080, Math.round((nextBarEnd - cur.currentClock) / 60)));
    advanceMinutes(mins);
  }, [warmupClock, weekendPause, fridayAlarm, advanceMinutes]);

  useEffect(() => {
    if (!activeSession) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.code === 'Space') {
        e.preventDefault();
        if (showCalendarPrompt || weekendPause !== null || fridayAlarm !== null) return;
        if (showStartGuide) {
          if (dontShowGuideAgain) {
            try {
              localStorage.setItem('trader_trainer_hide_start_guide', '1');
            } catch {
              // ignore
            }
          }
          setShowStartGuide(false);
          if (activeSession.status !== 'COMPLETED') {
            setIsPlaying(true);
          }
          return;
        }
        if (warmupClock !== null) {
          setWarmupClock(null);
          return;
        }
        if (activeSession.status !== 'COMPLETED') {
          setIsPlaying((p) => !p);
        }
      } else if (e.code === 'ArrowRight') {
        if (showCalendarPrompt || showStartGuide || weekendPause !== null || fridayAlarm !== null) return;
        e.preventDefault();
        handleStepNextBar();
      } else if (e.code === 'Escape') {
        setDrawingTool('CURSOR');
        setOpenPopover(null);
        if (showStartGuide) setShowStartGuide(false);
        if (fridayAlarm) setFridayAlarm(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeSession, warmupClock, weekendPause, fridayAlarm, showCalendarPrompt, showStartGuide, dontShowGuideAgain, handleStepNextBar]);

  const handleBackToLauncher = async () => {
    setIsPlaying(false);
    setWarmupClock(null);
    if (activeSession) {
      await saveSession(activeSession);
    }
    await refreshSavedList();
    setActiveSession(null);
    setDataset(null);
    setWeekendPause(null);
    setFridayAlarm(null);
    setShowSettlement(false);
    setShowCalendarPrompt(false);
    setShowStartGuide(false);
    setMobileSheet('NONE');
    pendingStartGuideRef.current = false;
  };

  const handleFinishSession = async () => {
    if (!activeSession) return;
    setIsPlaying(false);
    const next: ReplaySession = {
      ...activeSession,
      status: 'COMPLETED',
      updatedAt: Date.now(),
    };
    setActiveSession(next);
    await saveSession(next);
    setShowSettlement(true);
  };

  if (!activeSession || !dataset) {
    return (
      <>
        <SessionLauncher
          savedSessions={savedSessions}
          isLoading={isLoading}
          loadingPct={loadingPct}
          loadingMsg={loadingMsg}
          onStartNewSession={handleStartNewSession}
          onResumeSession={handleResumeSession}
          onDeleteSession={handleDeleteSession}
          onOpenLeaderboard={() => setShowLeaderboard(true)}
        />
        {loadError && (
          <div className="toast-stack" role="alert">
            <div className="toast-item toast-warn">{loadError}</div>
          </div>
        )}
        {showLeaderboard && (
          <LeaderboardModal onClose={() => setShowLeaderboard(false)} />
        )}
      </>
    );
  }

  const activeAssetSpec = getAssetSpec(activeSession.symbol);
  const fmtActivePrice = (v: number) => formatAssetPrice(v, activeSession.symbol);
  const equity = computeAccountEquity(activeSession, markPrice);
  const unrealized = computeUnrealizedPnl(activeSession.position, markPrice);
  const totalReturnPct =
    activeSession.initialCapital > 0
      ? ((equity - activeSession.initialCapital) / activeSession.initialCapital) * 100
      : 0;
  const progressPct = Math.min(
    100,
    Math.max(
      0,
      ((effectiveClock - activeSession.startTime) /
        Math.max(1, activeSession.endTime - activeSession.startTime)) *
        100
    )
  );

  return (
    <div className="terminal-shell" onClick={() => setOpenPopover(null)}>
      {/* Top Control Header */}
      <header className="terminal-topbar" onClick={(e) => e.stopPropagation()}>
        <div className="topbar-left">
          <button
            className="nav-back-btn"
            onClick={handleBackToLauncher}
            title={tr('保存并返回存档首页', 'Save & return home')}
          >
            <ArrowLeft size={14} />
          </button>

          <BrandLogo size={20} showWordmark={false} />

          <div
            className="symbol-clock-box"
            title={
              dataset.source === 'BINANCE'
                ? tr('Binance 1m 实盘源', 'Binance 1m Feed')
                : dataset.source === 'DUKASCOPY'
                  ? tr('Dukascopy 1m 机构源', 'Dukascopy 1m Feed')
                  : tr('本地高拟真源', 'Local Calibrated')
            }
          >
            <div className="symbol-row">
              <strong>{activeAssetSpec.symbol}</strong>
              <span className="perp-tag">
                {lang === 'en' ? activeAssetSpec.badgeEn : activeAssetSpec.badgeZh}
              </span>
              <span className="source-tag">
                {dataset.source === 'BINANCE'
                  ? tr('Binance 1m 实盘源', 'Binance 1m Feed')
                  : dataset.source === 'DUKASCOPY'
                    ? tr('Dukascopy 1m 机构源', 'Dukascopy 1m Feed')
                    : tr('本地高拟真源', 'Local Calibrated')}
              </span>
            </div>
            <div className="clock-row">
              <span>{formatUTC(effectiveClock)}</span>
              <span
                className="utc-info-trigger"
                tabIndex={0}
                aria-label={tr(
                  '历史行情时间采用 UTC（格林威治标准时间）',
                  'Historical market replay uses UTC (Greenwich Mean Time)'
                )}
              >
                <Info size={11} />
                <span className="utc-info-tooltip" role="tooltip">
                  {tr(
                    '历史行情与 K 线统一采用 UTC（格林威治标准时间），与交易所日线 00:00 收线保持一致。',
                    'Historical candles & replay clock use UTC (Greenwich Mean Time), aligned with exchange daily closes.'
                  )}
                </span>
              </span>
              <span className="progress-inline">({progressPct.toFixed(1)}%)</span>
            </div>
          </div>
        </div>

        {/* Center Playback Controls */}
        <div className="playback-bar">
          <button
            className={`play-toggle-btn ${isPlaying ? 'playing' : ''}`}
            disabled={
              warmupClock !== null ||
              weekendPause !== null ||
              activeSession.status === 'COMPLETED'
            }
            onClick={() => setIsPlaying((p) => !p)}
            title={tr('空格键 (Space) 播放 / 暂停', 'Space: Play / Pause')}
          >
            {isPlaying ? <Pause size={15} /> : <Play size={15} />}
            <span>{isPlaying ? tr('暂停', 'Pause') : tr('播放', 'Play')}</span>
          </button>

          <button
            className="step-btn"
            disabled={
              warmupClock !== null ||
              weekendPause !== null ||
              activeSession.status === 'COMPLETED'
            }
            onClick={handleStepNextBar}
            title={tr('右方向键 (→) 步进下一根主图 K 线', 'Right Arrow (→): Step next bar')}
          >
            <SkipForward size={14} />
            <span>{tr('+1 K线', '+1 Bar')}</span>
          </button>

          <div className="speed-selector">
            <FastForward size={13} />
            {([5, 15, 60] as PlaybackSpeed[]).map((sp) => (
              <button
                key={sp}
                className={speed === sp ? 'active' : ''}
                onClick={() => setSpeed(sp)}
              >
                {sp === 60 ? '1s=1h' : `1s=${sp}m`}
              </button>
            ))}
          </div>

          <div className="popover-anchor">
            <button
              className={`tool-btn ${openPopover === 'AUTOPAUSE' ? 'active' : ''}`}
              onClick={() => setOpenPopover(openPopover === 'AUTOPAUSE' ? null : 'AUTOPAUSE')}
            >
              <Bell size={14} /> {tr('自动暂停', 'Auto-Pause')}
            </button>
            {openPopover === 'AUTOPAUSE' && (
              <div className="dropdown-popover">
                <h4>{tr('智能自动暂停触发器', 'Auto-Pause Triggers')}</h4>
                <label className="pop-check">
                  <input
                    type="checkbox"
                    checked={activeSession.autoPause.onOrderFill}
                    onChange={(e) =>
                      setActiveSession({
                        ...activeSession,
                        autoPause: { ...activeSession.autoPause, onOrderFill: e.target.checked },
                      })
                    }
                  />
                  <span>{tr('限价委托成交时暂停', 'Pause on limit order fill')}</span>
                </label>
                <label className="pop-check">
                  <input
                    type="checkbox"
                    checked={activeSession.autoPause.onTpSl}
                    onChange={(e) =>
                      setActiveSession({
                        ...activeSession,
                        autoPause: { ...activeSession.autoPause, onTpSl: e.target.checked },
                      })
                    }
                  />
                  <span>{tr('止盈 / 止损触发时暂停', 'Pause on TP / SL trigger')}</span>
                </label>
                <label className="pop-check">
                  <input
                    type="checkbox"
                    checked={activeSession.autoPause.onPriceAlert}
                    onChange={(e) =>
                      setActiveSession({
                        ...activeSession,
                        autoPause: { ...activeSession.autoPause, onPriceAlert: e.target.checked },
                      })
                    }
                  />
                  <span>{tr('触及图表价格预警线暂停', 'Pause on price alert line')}</span>
                </label>
                <label className="pop-check">
                  <input
                    type="checkbox"
                    checked={activeSession.autoPause.onMacroEvent}
                    onChange={(e) =>
                      setActiveSession({
                        ...activeSession,
                        autoPause: { ...activeSession.autoPause, onMacroEvent: e.target.checked },
                      })
                    }
                  />
                  <span>{tr('高星级宏观事件前15m暂停', 'Pause 15m before high-impact macro')}</span>
                </label>
              </div>
            )}
          </div>
        </div>

        {/* Chart Layout, Custom EMA/MA Settings, Drawings & Calendar */}
        <div className="chart-tools-bar">
          <button
            className={`tool-btn icon-only-tool ${activeSession.layoutMode === 'SINGLE' ? 'active' : ''}`}
            onClick={() => setActiveSession({ ...activeSession, layoutMode: 'SINGLE' })}
            title={tr('单图模式', 'Single chart')}
          >
            <Square size={13} />
          </button>
          <button
            className={`tool-btn icon-only-tool ${activeSession.layoutMode === 'DUAL' ? 'active' : ''}`}
            onClick={() => setActiveSession({ ...activeSession, layoutMode: 'DUAL' })}
            title={tr('左右双周期同屏', 'Dual split-screen')}
          >
            <Columns size={13} />
          </button>

          <div className="popover-anchor">
            <button
              className={`tool-btn ${openPopover === 'TF' ? 'active' : ''}`}
              onClick={() => setOpenPopover(openPopover === 'TF' ? null : 'TF')}
            >
              <CheckSquare size={13} /> {tr('周期', 'TF')}
            </button>
            {openPopover === 'TF' && (
              <div className="dropdown-popover">
                <h4>{tr('配置常驻 K 线周期', 'Pinned Timeframes')}</h4>
                {ALL_TIMEFRAMES.map((tf) => (
                  <label key={tf} className="pop-check">
                    <input
                      type="checkbox"
                      checked={activeSession.pinnedTimeframes.includes(tf)}
                      onChange={() => {
                        const has = activeSession.pinnedTimeframes.includes(tf);
                        if (has && activeSession.pinnedTimeframes.length <= 1) return;
                        const nextList = has
                          ? activeSession.pinnedTimeframes.filter((t) => t !== tf)
                          : ALL_TIMEFRAMES.filter(
                              (t) => t === tf || activeSession.pinnedTimeframes.includes(t)
                            );
                        setActiveSession({ ...activeSession, pinnedTimeframes: nextList });
                      }}
                    />
                    <span>
                      {tr(`${TIMEFRAME_LABELS[tf]} (${tf})`, tf.toUpperCase())}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>

          {/* Upgraded Custom EMA(X) / MA(X), MACD & RSI Indicator Settings Popover */}
          <div className="popover-anchor">
            <button
              className={`tool-btn ${openPopover === 'IND' ? 'active' : ''}`}
              onClick={() => setOpenPopover(openPopover === 'IND' ? null : 'IND')}
              title={tr('配置均线、成交量、MACD 与 RSI 副图指标', 'Configure MA/EMA, Volume, MACD & RSI')}
            >
              <Settings2 size={13} /> {tr('指标', 'Indicators')}
            </button>
            {openPopover === 'IND' && (
              <div className="dropdown-popover ind-custom-popover">
                <div className="pop-header-row">
                  <h4>{tr('主图均线与副图指标', 'Overlays & Sub-Pane Indicators')}</h4>
                  <button
                    type="button"
                    className="reset-ma-btn"
                    onClick={() => updateIndicators(structuredClone(DEFAULT_INDICATOR_CONFIG))}
                    title={tr('重置为默认 EMA 7 / 25 / 99', 'Reset to default EMA 7/25/99')}
                  >
                    <RotateCcw size={11} /> {tr('默认 7/25/99', 'Reset 7/25/99')}
                  </button>
                </div>

                <label className="pop-check">
                  <input
                    type="checkbox"
                    checked={activeSession.indicators.showVolume}
                    onChange={(e) =>
                      updateIndicators({
                        ...activeSession.indicators,
                        showVolume: e.target.checked,
                      })
                    }
                  />
                  <span>{tr('显示底部成交量 (Volume)', 'Show Volume')}</span>
                </label>

                <label className="pop-check">
                  <input
                    type="checkbox"
                    checked={activeSession.indicators.showAxisLabels ?? true}
                    onChange={(e) =>
                      updateIndicators({
                        ...activeSession.indicators,
                        showAxisLabels: e.target.checked,
                      })
                    }
                  />
                  <span>{tr('在右侧价格轴显示均线数值标签', 'Show MA labels on price axis')}</span>
                </label>

                {/* Optional Sub-Pane Indicators (OFF by default for clean canvas) */}
                <div className="subpane-ind-section">
                  <div className="subpane-ind-title">
                    {tr('副图指标（可选开启）', 'Sub-Pane Oscillators (Optional)')}
                  </div>

                  <label className="pop-check">
                    <input
                      type="checkbox"
                      checked={Boolean(activeSession.indicators.showMacd)}
                      onChange={(e) =>
                        updateIndicators({
                          ...activeSession.indicators,
                          showMacd: e.target.checked,
                        })
                      }
                    />
                    <span>
                      MACD ({activeSession.indicators.macdFast ?? 12},{' '}
                      {activeSession.indicators.macdSlow ?? 26},{' '}
                      {activeSession.indicators.macdSignal ?? 9})
                    </span>
                  </label>

                  {activeSession.indicators.showMacd && (
                    <div className="subpane-params-row">
                      <label>
                        <span>Fast</span>
                        <input
                          type="number"
                          min={2}
                          max={100}
                          value={activeSession.indicators.macdFast ?? 12}
                          onChange={(e) =>
                            updateIndicators({
                              ...activeSession.indicators,
                              macdFast: Math.max(2, Math.min(100, Number(e.target.value) || 12)),
                            })
                          }
                        />
                      </label>
                      <label>
                        <span>Slow</span>
                        <input
                          type="number"
                          min={3}
                          max={200}
                          value={activeSession.indicators.macdSlow ?? 26}
                          onChange={(e) =>
                            updateIndicators({
                              ...activeSession.indicators,
                              macdSlow: Math.max(3, Math.min(200, Number(e.target.value) || 26)),
                            })
                          }
                        />
                      </label>
                      <label>
                        <span>Signal</span>
                        <input
                          type="number"
                          min={2}
                          max={60}
                          value={activeSession.indicators.macdSignal ?? 9}
                          onChange={(e) =>
                            updateIndicators({
                              ...activeSession.indicators,
                              macdSignal: Math.max(2, Math.min(60, Number(e.target.value) || 9)),
                            })
                          }
                        />
                      </label>
                    </div>
                  )}

                  <label className="pop-check">
                    <input
                      type="checkbox"
                      checked={Boolean(activeSession.indicators.showRsi)}
                      onChange={(e) =>
                        updateIndicators({
                          ...activeSession.indicators,
                          showRsi: e.target.checked,
                        })
                      }
                    />
                    <span>RSI ({activeSession.indicators.rsiPeriod ?? 14})</span>
                  </label>

                  {activeSession.indicators.showRsi && (
                    <div className="subpane-params-row">
                      <label>
                        <span>{tr('周期 Period', 'Period')}</span>
                        <input
                          type="number"
                          min={2}
                          max={100}
                          value={activeSession.indicators.rsiPeriod ?? 14}
                          onChange={(e) =>
                            updateIndicators({
                              ...activeSession.indicators,
                              rsiPeriod: Math.max(2, Math.min(100, Number(e.target.value) || 14)),
                            })
                          }
                        />
                      </label>
                    </div>
                  )}
                </div>

                <div className="ma-editor-list">
                  {activeSession.indicators.maList.map((ma, idx) => (
                    <div key={ma.id} className="pop-ma-custom-row">
                      <input
                        type="checkbox"
                        checked={ma.enabled}
                        onChange={(e) => {
                          const list = [...activeSession.indicators.maList];
                          list[idx] = { ...ma, enabled: e.target.checked };
                          updateIndicators({ ...activeSession.indicators, maList: list });
                        }}
                      />

                      <select
                        value={ma.type}
                        onChange={(e) => {
                          const list = [...activeSession.indicators.maList];
                          list[idx] = { ...ma, type: e.target.value as 'EMA' | 'MA' };
                          updateIndicators({ ...activeSession.indicators, maList: list });
                        }}
                      >
                        <option value="EMA">EMA</option>
                        <option value="MA">MA</option>
                      </select>

                      <input
                        type="number"
                        min={1}
                        max={999}
                        value={ma.period}
                        onChange={(e) => {
                          const p = Math.max(1, Math.min(999, Number(e.target.value) || 7));
                          const list = [...activeSession.indicators.maList];
                          list[idx] = { ...ma, period: p };
                          updateIndicators({ ...activeSession.indicators, maList: list });
                        }}
                        title={tr('自定义均线周期', 'Custom MA period')}
                      />

                      <input
                        type="color"
                        value={ma.color}
                        onChange={(e) => {
                          const list = [...activeSession.indicators.maList];
                          list[idx] = { ...ma, color: e.target.value };
                          updateIndicators({ ...activeSession.indicators, maList: list });
                        }}
                        title={tr('自定义均线颜色', 'Custom MA color')}
                      />

                      <button
                        type="button"
                        className="remove-ma-row-btn"
                        title={tr('删除该均线', 'Remove MA')}
                        onClick={() => {
                          const list = activeSession.indicators.maList.filter(
                            (item) => item.id !== ma.id
                          );
                          updateIndicators({ ...activeSession.indicators, maList: list });
                        }}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ))}
                </div>

                {activeSession.indicators.maList.length < 6 && (
                  <button
                    type="button"
                    className="add-ma-row-btn"
                    onClick={() => {
                      const nextIdx = activeSession.indicators.maList.length;
                      const nextColor = COLOR_SWATCHES[nextIdx % COLOR_SWATCHES.length];
                      const nextPeriod = [7, 25, 99, 144, 200, 50][nextIdx] ?? 30;
                      const list = [
                        ...activeSession.indicators.maList,
                        {
                          id: `ma_${Date.now().toString(36)}`,
                          type: 'EMA' as const,
                          period: nextPeriod,
                          color: nextColor,
                          enabled: true,
                        },
                      ];
                      updateIndicators({ ...activeSession.indicators, maList: list });
                    }}
                  >
                    <Plus size={13} /> {tr('新增自定义均线', 'Add Custom MA')}
                  </button>
                )}
              </div>
            )}
          </div>

          <span className="toolbar-divider" />

          {/* Drawing Tools */}
          <button
            className={`tool-btn ${drawingTool === 'CURSOR' ? 'active' : ''}`}
            onClick={() => setDrawingTool('CURSOR')}
            title={tr('常规看盘指针', 'Cursor')}
          >
            <MousePointer size={13} />
          </button>
          <button
            className={`tool-btn ${drawingTool === 'HLINE' ? 'active' : ''}`}
            onClick={() => setDrawingTool(drawingTool === 'HLINE' ? 'CURSOR' : 'HLINE')}
            title={tr('绘制水平支撑/阻力线', 'Draw horizontal S/R line')}
          >
            <Minus size={13} /> {tr('支撑线', 'S/R')}
          </button>
          <button
            className={`tool-btn ${drawingTool === 'ALERT_LINE' ? 'active' : ''}`}
            onClick={() => setDrawingTool(drawingTool === 'ALERT_LINE' ? 'CURSOR' : 'ALERT_LINE')}
            title={tr('放置价格预警线（触及自动暂停）', 'Place price alert line (auto-pauses)')}
          >
            <Bell size={13} /> {tr('预警线', 'Alert')}
          </button>
          <button
            className={`tool-btn ${drawingTool === 'TRENDLINE' ? 'active' : ''}`}
            onClick={() => setDrawingTool(drawingTool === 'TRENDLINE' ? 'CURSOR' : 'TRENDLINE')}
            title={tr('绘制跨周期同步趋势线', 'Draw synced trendline')}
          >
            <TrendingUp size={13} /> {tr('趋势线', 'Trend')}
          </button>
          <div className="popover-anchor">
            <button
              className={`tool-btn ${
                drawingTool === 'RR_LONG' || drawingTool === 'RR_SHORT' || openPopover === 'RR'
                  ? 'active'
                  : ''
              }`}
              onClick={() => setOpenPopover(openPopover === 'RR' ? null : 'RR')}
              title={tr('绘制多/空盈亏比 (R:R) 仓位计划框', 'Draw Long / Short Risk-Reward (R:R) tool')}
            >
              <ArrowUpDown size={13} /> {tr('盈亏比', 'R:R')}
            </button>
            {openPopover === 'RR' && (
              <div className="dropdown-popover rr-tool-popover">
                <h4>{tr('盈亏比计划工具 (R:R)', 'Risk-Reward Position Tool')}</h4>
                <button
                  type="button"
                  className={`rr-pop-option rr-long ${drawingTool === 'RR_LONG' ? 'active' : ''}`}
                  onClick={() => {
                    setDrawingTool('RR_LONG');
                    setOpenPopover(null);
                  }}
                >
                  <span className="rr-dot-up" />
                  <span>{tr('多头盈亏比 (Long R:R)', 'Long Position (R:R)')}</span>
                </button>
                <button
                  type="button"
                  className={`rr-pop-option rr-short ${drawingTool === 'RR_SHORT' ? 'active' : ''}`}
                  onClick={() => {
                    setDrawingTool('RR_SHORT');
                    setOpenPopover(null);
                  }}
                >
                  <span className="rr-dot-down" />
                  <span>{tr('空头盈亏比 (Short R:R)', 'Short Position (R:R)')}</span>
                </button>
              </div>
            )}
          </div>
          {activeSession.drawings.length > 0 && (
            <button
              className="tool-btn"
              title={tr('清空全部画线', 'Clear all drawings')}
              onClick={() => setActiveSession({ ...activeSession, drawings: [] })}
            >
              <Trash2 size={13} />
            </button>
          )}

          <span className="toolbar-divider" />

          <button
            className={`tool-btn ${activeSession.calendarEnabled ? 'active-gold' : ''}`}
            onClick={() =>
              setActiveSession({
                ...activeSession,
                calendarEnabled: !activeSession.calendarEnabled,
              })
            }
            title={tr('开关结构化财经日历模块', 'Toggle Economic Calendar panel')}
          >
            <Calendar size={13} /> {tr('财经日历', 'Calendar')}
          </button>
        </div>

        {/* Right Account Summary & Settle Button */}
        <div className="topbar-account">
          <div className="acct-stat">
            <small>{tr('账户净值', 'Equity')}</small>
            <strong>{formatUSDT(equity)}</strong>
          </div>
          <div className="acct-stat">
            <small>{tr('浮动盈亏', 'Unrealized')}</small>
            <strong className={unrealized >= 0 ? 'text-up' : 'text-down'}>
              {formatUSDT(unrealized, true)}
            </strong>
          </div>
          <div className="acct-stat">
            <small>{tr('总收益率', 'Return')}</small>
            <strong className={totalReturnPct >= 0 ? 'text-up' : 'text-down'}>
              {formatPct(totalReturnPct)}
            </strong>
          </div>

          <div
            className="terminal-lang-switch"
            role="group"
            aria-label={tr('切换语言', 'Switch language')}
          >
            <button
              type="button"
              className={lang === 'zh' ? 'active' : ''}
              onClick={() => setLang('zh')}
              title="切换中文"
            >
              中
            </button>
            <button
              type="button"
              className={lang === 'en' ? 'active' : ''}
              onClick={() => setLang('en')}
              title="Switch to English"
            >
              EN
            </button>
          </div>

          {activeSession.status === 'COMPLETED' ? (
            <button className="settle-btn done" onClick={() => setShowSettlement(true)}>
              <Activity size={14} /> {tr('查看复盘报告', 'Report')}
            </button>
          ) : (
            <button className="settle-btn" onClick={handleFinishSession}>
              <Flag size={14} /> {tr('结束结算', 'Settle')}
            </button>
          )}
        </div>
      </header>

      {/* Warmup Fly-through Banner */}
      {warmupClock !== null && (
        <div className="warmup-banner">
          <span>
            {tr(
              `PRE-SESSION WARMUP · 正在快速推演开局前历史走势 (${formatUTC(warmupClock)})`,
              `PRE-SESSION WARMUP · Fast-forwarding pre-session context (${formatUTC(warmupClock)})`
            )}
          </span>
          <button onClick={() => setWarmupClock(null)}>{tr('跳过热身', 'Skip')}</button>
        </div>
      )}

      {/* Toast Notifications */}
      {toasts.length > 0 && (
        <div
          className="toast-stack"
          style={isMobile ? undefined : { right: `${rightPanelWidth + 16}px` }}
        >
          {toasts.map((t) => (
            <div key={t.id} className={`toast-item toast-${t.tone}`}>
              {t.text}
            </div>
          ))}
        </div>
      )}

      {/* Interactive Staggered Breaking News Pop-Up Card (desktop only; mobile uses top scrolling marquee) */}
      {!isMobile && activePopupNews && newsPopupEnabled && (
        <div
          key={activePopupNews.id}
          className={`breaking-news-popup ${activePopupNews.urgent ? 'urgent' : ''}`}
          style={{ right: `${rightPanelWidth + 16}px` }}
          onMouseEnter={() => setPopupHoverPaused(true)}
          onMouseLeave={() => setPopupHoverPaused(false)}
          onClick={() => {
            setActivePopupNews(null);
            setInspectedMacroAsset('NEWS');
          }}
        >
          <div className="breaking-popup-top">
            <div className="breaking-popup-badges">
              <span className="live-pulse-dot" />
              <span className="breaking-label">{tr('突发快讯', 'BREAKING')}</span>
              <span className={`news-tag tag-${activePopupNews.tagKey}`}>
                {activePopupNews.tag}
              </span>
              <span className="breaking-time">{formatUTC(activePopupNews.time)}</span>
            </div>
            <button
              type="button"
              className="breaking-dismiss-btn"
              title={tr('关闭此条快讯', 'Dismiss')}
              onClick={(e) => {
                e.stopPropagation();
                setActivePopupNews(null);
                if (newsQueueRef.current.length > 0) {
                  setTimeout(() => {
                    const nextItem = newsQueueRef.current.shift() ?? null;
                    if (nextItem) setActivePopupNews(nextItem);
                  }, 250);
                }
              }}
            >
              <X size={13} />
            </button>
          </div>
          <h4>{activePopupNews.title}</h4>
          <p>{activePopupNews.text}</p>
          <div className="breaking-popup-footer">
            <span>{tr('点击查看完整突发快讯流 →', 'Open full news wire →')}</span>
            {newsQueueRef.current.length > 0 && (
              <span className="queue-count-badge">
                +{newsQueueRef.current.length} {tr('条待播', 'queued')}
              </span>
            )}
          </div>
          <div
            className={`breaking-countdown-bar ${popupHoverPaused ? 'paused' : ''}`}
            style={{
              animationDuration: `${activePopupNews.urgent ? 6.2 : 4.8}s`,
            }}
          />
        </div>
      )}

      {/* Mobile-Only Top Banners: 4-Column Macro Strip + Scrolling Breaking News Marquee */}
      {isMobile && (
        <MobileMacroNewsBanners
          currentClock={effectiveClock}
          onInspectView={(viewId) => setInspectedMacroAsset(viewId)}
        />
      )}

      {/* Main Workspace */}
      <div className="terminal-body">
        <div className="workspace-left">
          <div
            className={`charts-grid ${
              !isMobile && activeSession.layoutMode === 'DUAL' ? 'dual' : 'single'
            }`}
          >
            <ChartPane
              paneId="left"
              symbol={activeAssetSpec.symbol}
              timeframe={activeSession.leftTimeframe}
              pinnedTimeframes={activeSession.pinnedTimeframes}
              onChangeTimeframe={(tf) => setActiveSession({ ...activeSession, leftTimeframe: tf })}
              preWarmBars={dataset.preWarm[activeSession.leftTimeframe]}
              minuteBars={dataset.minuteBars}
              currentClock={effectiveClock}
              markPrice={markPrice}
              indicators={activeSession.indicators}
              position={activeSession.position}
              openOrders={activeSession.openOrders}
              trades={activeSession.trades}
              drawings={activeSession.drawings}
              activeTool={drawingTool}
              onAddDrawing={(d: DrawingItem) =>
                setActiveSession((prev) =>
                  prev ? { ...prev, drawings: [...prev.drawings, d] } : prev
                )
              }
              onUpdateDrawing={(updated: DrawingItem) =>
                setActiveSession((prev) =>
                  prev
                    ? {
                        ...prev,
                        drawings: prev.drawings.map((d) => (d.id === updated.id ? updated : d)),
                      }
                    : prev
                )
              }
              onRemoveDrawing={(id: string) =>
                setActiveSession((prev) =>
                  prev ? { ...prev, drawings: prev.drawings.filter((d) => d.id !== id) } : prev
                )
              }
              onResetTool={() => setDrawingTool('CURSOR')}
              onUpdateTpSl={(tp?: number, sl?: number) => {
                const res = updatePositionTpSl(activeSession, markPrice, tp, sl);
                if (res.error) {
                  pushToast(res.error, 'warn');
                  return res.error;
                }
                setActiveSession(res.session);
                pushToast(tr('持仓止盈/止损已更新', 'Position TP/SL updated'), 'success');
                return undefined;
              }}
              onModifyLimitOrder={(orderId: string, newPrice: number) => {
                const res = updateLimitOrderPrice(activeSession, orderId, newPrice, markPrice);
                if (res.error) {
                  pushToast(res.error, 'warn');
                  return res.error;
                }
                setActiveSession(res.session);
                pushToast(
                  tr(
                    `限价委托已改价至 ${fmtActivePrice(newPrice)}`,
                    `Limit order moved to ${fmtActivePrice(newPrice)}`
                  ),
                  'success'
                );
                return undefined;
              }}
              onCancelOrder={(orderId: string) => {
                setActiveSession(cancelLimitOrder(activeSession, orderId));
                pushToast(tr('限价委托已撤销', 'Limit order cancelled'), 'info');
              }}
              onPrefillOrderFromRR={(params: RRPrefillParams) => {
                setPrefillOrder((prev) => ({ seq: (prev?.seq ?? 0) + 1, ...params }));
                if (isMobile) setMobileSheet('TRADE');
                pushToast(
                  tr(
                    '已将盈亏比点位填入下单面板（请设置仓位后下单）',
                    'R:R levels loaded into Order Panel — set size & submit'
                  ),
                  'info'
                );
              }}
              onCloseVolume={() =>
                updateIndicators({ ...activeSession.indicators, showVolume: false })
              }
              onCloseMacd={() =>
                updateIndicators({ ...activeSession.indicators, showMacd: false })
              }
              onCloseRsi={() =>
                updateIndicators({ ...activeSession.indicators, showRsi: false })
              }
              macroEvents={macroEvents}
              calendarEnabled={activeSession.calendarEnabled}
              focusRequest={focusRequest}
            />

            {!isMobile && activeSession.layoutMode === 'DUAL' && (
              <ChartPane
                paneId="right"
                symbol={activeAssetSpec.symbol}
                timeframe={activeSession.rightTimeframe}
                pinnedTimeframes={activeSession.pinnedTimeframes}
                onChangeTimeframe={(tf) =>
                  setActiveSession({ ...activeSession, rightTimeframe: tf })
                }
                preWarmBars={dataset.preWarm[activeSession.rightTimeframe]}
                minuteBars={dataset.minuteBars}
                currentClock={effectiveClock}
                markPrice={markPrice}
                indicators={activeSession.indicators}
                position={activeSession.position}
                openOrders={activeSession.openOrders}
                trades={activeSession.trades}
                drawings={activeSession.drawings}
                activeTool={drawingTool}
                onAddDrawing={(d: DrawingItem) =>
                  setActiveSession((prev) =>
                    prev ? { ...prev, drawings: [...prev.drawings, d] } : prev
                  )
                }
                onUpdateDrawing={(updated: DrawingItem) =>
                  setActiveSession((prev) =>
                    prev
                      ? {
                          ...prev,
                          drawings: prev.drawings.map((d) => (d.id === updated.id ? updated : d)),
                        }
                      : prev
                  )
                }
                onRemoveDrawing={(id: string) =>
                  setActiveSession((prev) =>
                    prev ? { ...prev, drawings: prev.drawings.filter((d) => d.id !== id) } : prev
                  )
                }
                onResetTool={() => setDrawingTool('CURSOR')}
                onUpdateTpSl={(tp?: number, sl?: number) => {
                  const res = updatePositionTpSl(activeSession, markPrice, tp, sl);
                  if (res.error) {
                    pushToast(res.error, 'warn');
                    return res.error;
                  }
                  setActiveSession(res.session);
                  pushToast(tr('持仓止盈/止损已更新', 'Position TP/SL updated'), 'success');
                  return undefined;
                }}
                onModifyLimitOrder={(orderId: string, newPrice: number) => {
                  const res = updateLimitOrderPrice(activeSession, orderId, newPrice, markPrice);
                  if (res.error) {
                    pushToast(res.error, 'warn');
                    return res.error;
                  }
                  setActiveSession(res.session);
                  pushToast(
                    tr(
                      `限价委托已改价至 ${fmtActivePrice(newPrice)}`,
                      `Limit order moved to ${fmtActivePrice(newPrice)}`
                    ),
                    'success'
                  );
                  return undefined;
                }}
                onCancelOrder={(orderId: string) => {
                  setActiveSession(cancelLimitOrder(activeSession, orderId));
                  pushToast(tr('限价委托已撤销', 'Limit order cancelled'), 'info');
                }}
                onPrefillOrderFromRR={(params: RRPrefillParams) => {
                  setPrefillOrder((prev) => ({ seq: (prev?.seq ?? 0) + 1, ...params }));
                  pushToast(
                    tr(
                      '已将盈亏比点位填入下单面板（请设置仓位后下单）',
                      'R:R levels loaded into Order Panel — set size & submit'
                    ),
                    'info'
                  );
                }}
                onCloseVolume={() =>
                  updateIndicators({ ...activeSession.indicators, showVolume: false })
                }
                onCloseMacd={() =>
                  updateIndicators({ ...activeSession.indicators, showMacd: false })
                }
                onCloseRsi={() =>
                  updateIndicators({ ...activeSession.indicators, showRsi: false })
                }
                macroEvents={macroEvents}
                calendarEnabled={activeSession.calendarEnabled}
                focusRequest={focusRequest}
              />
            )}
          </div>

          {!isMobile && (
            <BottomAccountPanel
              session={activeSession}
              markPrice={markPrice}
              macroEvents={macroEvents}
              onClosePositionPct={(pct: number) => {
                if (!activeSession.position) return;
                const opp: OrderSide = activeSession.position.side === 'LONG' ? 'SHORT' : 'LONG';
                const sizeToClose =
                  pct >= 100
                    ? activeSession.position.size
                    : Number(((activeSession.position.size * pct) / 100).toFixed(6));
                const res = placeMarketOrder(activeSession, {
                  side: opp,
                  markPrice,
                  size: sizeToClose,
                  leverage: activeSession.position.leverage,
                  reduceOnly: true,
                });
                if (!res.error) {
                  setActiveSession(res.session);
                  pushToast(
                    tr(
                      `已市价平仓 ${pct}% (${sizeToClose} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(markPrice)})`,
                      `Market closed ${pct}% (${sizeToClose} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(markPrice)})`
                    ),
                    'info'
                  );
                }
              }}
              onPlaceLimitClose={(price: number, size: number) => {
                if (!activeSession.position) return tr('当前没有持仓', 'No open position');
                const opp: OrderSide = activeSession.position.side === 'LONG' ? 'SHORT' : 'LONG';
                const res = placeLimitOrder(activeSession, {
                  side: opp,
                  price,
                  markPrice,
                  size,
                  leverage: activeSession.position.leverage,
                  reduceOnly: true,
                });
                if (res.error) return res.error;
                setActiveSession(res.session);
                pushToast(
                  tr(
                    `已挂限价平仓单: ${opp === 'SHORT' ? '卖出平多' : '买入平空'} ${size} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(price)}`,
                    `Limit Close ${opp === 'SHORT' ? 'Long' : 'Short'}: ${size} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(price)}`
                  ),
                  'success'
                );
                return undefined;
              }}
              onUpdateTpSl={(tp?: number, sl?: number) => {
                const res = updatePositionTpSl(activeSession, markPrice, tp, sl);
                if (res.error) return res.error;
                setActiveSession(res.session);
                pushToast(tr('持仓止盈/止损已更新', 'Position TP/SL updated'), 'success');
                return undefined;
              }}
              onCancelOrder={(orderId: string) => {
                setActiveSession(cancelLimitOrder(activeSession, orderId));
                pushToast(tr('限价委托已撤销', 'Limit order cancelled'), 'info');
              }}
              onCancelAllOrders={() => {
                setActiveSession({ ...activeSession, openOrders: [], updatedAt: Date.now() });
                pushToast(tr('已撤销全部未成交委托', 'All open orders cancelled'), 'info');
              }}
              onFocusTradeTime={(time: number) =>
                setFocusRequest((prev) => ({ time, seq: (prev?.seq ?? 0) + 1 }))
              }
              onRemoveDrawing={(id: string) =>
                setActiveSession({
                  ...activeSession,
                  drawings: activeSession.drawings.filter((d) => d.id !== id),
                })
              }
              onToggleAlertArm={(id: string) =>
                setActiveSession({
                  ...activeSession,
                  drawings: activeSession.drawings.map((d) =>
                    d.id === id
                      ? {
                          ...d,
                          isAlert: true,
                          alertTriggered: false,
                          color: '#f59e0b',
                        }
                      : d
                  ),
                })
              }
            />
          )}
        </div>

        {!isMobile && (
          <div
            className={`sidebar-resizer ${isResizingSidebar ? 'dragging' : ''}`}
            title={tr('左右拖动调节面板宽度（双击恢复默认）', 'Drag to resize sidebar (double-click to reset)')}
            onMouseDown={(e) => {
              e.preventDefault();
              setIsResizingSidebar(true);
            }}
            onDoubleClick={() => setRightPanelWidth(defaultRightWidth)}
          >
            <span className="sidebar-resizer-grip" />
          </div>
        )}

        {!isMobile && (
          <OrderPanel
            session={activeSession}
            markPrice={markPrice}
            currentClock={effectiveClock}
            widthPx={rightPanelWidth}
            newsPopupEnabled={newsPopupEnabled}
            onToggleNewsPopup={() => {
              setNewsPopupEnabled((prev) => {
                if (prev) {
                  setActivePopupNews(null);
                  newsQueueRef.current = [];
                }
                return !prev;
              });
            }}
            disabled={
              warmupClock !== null ||
              weekendPause !== null ||
              activeSession.status === 'COMPLETED'
            }
            prefillOrder={prefillOrder}
            onInspectMacro={(viewId) => setInspectedMacroAsset(viewId)}
            onChangeMarginMode={(mode: MarginMode) => {
              const res = setSessionMarginMode(activeSession, mode);
              if (res.error) return res.error;
              setActiveSession(res.session);
              pushToast(
                tr(
                  `已切换为${mode === 'CROSS' ? '全仓 (Cross)' : '逐仓 (Isolated)'}保证金模式`,
                  `Switched to ${mode === 'CROSS' ? 'Cross' : 'Isolated'} Margin`
                ),
                'info'
              );
              return undefined;
            }}
            onSubmitMarket={(params) => {
              const res = placeMarketOrder(activeSession, { ...params, markPrice });
              if (res.error) return res.error;
              setActiveSession(res.session);
              pushToast(
                tr(
                  `市价${params.side === 'LONG' ? '买入/做多' : '卖出/做空'} ${params.size} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(markPrice)}`,
                  `Market ${params.side === 'LONG' ? 'Long' : 'Short'} ${params.size} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(markPrice)}`
                ),
                'success'
              );
              return undefined;
            }}
            onSubmitLimit={(params) => {
              const res = placeLimitOrder(activeSession, { ...params, markPrice });
              if (res.error) return res.error;
              setActiveSession(res.session);
              pushToast(
                tr(
                  `已提交限价委托: ${
                    params.reduceOnly
                      ? params.side === 'SHORT'
                        ? '卖出平多'
                        : '买入平空'
                      : params.side === 'LONG'
                        ? '买多'
                        : '卖空'
                  } ${params.size} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(params.price)}`,
                  `Limit ${
                    params.reduceOnly
                      ? params.side === 'SHORT'
                        ? 'Close Long'
                        : 'Close Short'
                      : params.side === 'LONG'
                        ? 'Long'
                        : 'Short'
                  } placed: ${params.size} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(params.price)}`
                ),
                'info'
              );
              return undefined;
            }}
          />
        )}
      </div>

      {/* Mobile Slim Live Position Bar + Pinned Bottom Trade Dock */}
      {isMobile && (
        <>
          {activeSession.position && (
            <button
              type="button"
              className="mobile-pos-quickbar"
              onClick={() => setMobileSheet('ACCOUNT')}
            >
              <div className="mpq-left">
                <span
                  className={`side-pill ${
                    activeSession.position.side === 'LONG' ? 'pill-long' : 'pill-short'
                  }`}
                >
                  {activeSession.position.side === 'LONG' ? tr('多', 'LONG') : tr('空', 'SHORT')}{' '}
                  {activeSession.position.leverage}x
                </span>
                <span className="mpq-size">
                  {activeSession.position.size} {activeAssetSpec.baseUnit} · {tr('均价', 'Entry')}{' '}
                  {fmtActivePrice(activeSession.position.entryPrice)}
                </span>
              </div>
              <div className="mpq-right">
                <strong className={unrealized >= 0 ? 'text-up' : 'text-down'}>
                  {formatUSDT(unrealized, true)} {activeAssetSpec.quoteUnit}
                </strong>
                <span className="mpq-manage">{tr('管理 →', 'Manage →')}</span>
              </div>
            </button>
          )}

          <div className="mobile-bottom-dock">
            <button
              type="button"
              className={`mobile-dock-acct-btn ${mobileSheet === 'ACCOUNT' ? 'active' : ''}`}
              onClick={() =>
                setMobileSheet((prev) => (prev === 'ACCOUNT' ? 'NONE' : 'ACCOUNT'))
              }
            >
              <Layers size={14} />
              <span>{tr('持仓/记录', 'Positions')}</span>
              {(activeSession.position || activeSession.openOrders.length > 0) && (
                <em className="mobile-dock-badge">
                  {(activeSession.position ? 1 : 0) + activeSession.openOrders.length}
                </em>
              )}
            </button>

            <button
              type="button"
              className="mobile-dock-long-btn"
              disabled={warmupClock !== null || activeSession.status === 'COMPLETED'}
              onClick={() => setMobileSheet('TRADE')}
            >
              {tr('买入 / 做多', 'Buy / Long')}
            </button>

            <button
              type="button"
              className="mobile-dock-short-btn"
              disabled={warmupClock !== null || activeSession.status === 'COMPLETED'}
              onClick={() => setMobileSheet('TRADE')}
            >
              {tr('卖出 / 做空', 'Sell / Short')}
            </button>
          </div>

          {/* Mobile Slide-Up Bottom Sheet (Trade Order Panel OR Account/Positions Drawer) */}
          {mobileSheet !== 'NONE' && (
            <div
              className="mobile-sheet-backdrop"
              onClick={() => setMobileSheet('NONE')}
            >
              <div
                className="mobile-sheet-drawer"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="mobile-sheet-header">
                  <div className="mobile-sheet-title">
                    <span className="mobile-sheet-pill" />
                    <strong>
                      {mobileSheet === 'TRADE'
                        ? `${tr('合约下单', 'Order')} · ${activeAssetSpec.symbol} (${fmtActivePrice(markPrice)})`
                        : tr('持仓、委托与交易记录', 'Positions, Orders & History')}
                    </strong>
                  </div>
                  <button
                    type="button"
                    className="icon-close-btn"
                    onClick={() => setMobileSheet('NONE')}
                    aria-label={tr('关闭面板', 'Close panel')}
                  >
                    <X size={17} />
                  </button>
                </div>

                <div className="mobile-sheet-body">
                  {mobileSheet === 'TRADE' ? (
                    <OrderPanel
                      session={activeSession}
                      markPrice={markPrice}
                      currentClock={effectiveClock}
                      widthPx={rightPanelWidth}
                      isMobileSheet
                      newsPopupEnabled={newsPopupEnabled}
                      onToggleNewsPopup={() => setNewsPopupEnabled((p) => !p)}
                      disabled={
                        warmupClock !== null ||
                        weekendPause !== null ||
                        activeSession.status === 'COMPLETED'
                      }
                      prefillOrder={prefillOrder}
                      onInspectMacro={(viewId) => {
                        setMobileSheet('NONE');
                        setInspectedMacroAsset(viewId);
                      }}
                      onChangeMarginMode={(mode: MarginMode) => {
                        const res = setSessionMarginMode(activeSession, mode);
                        if (res.error) return res.error;
                        setActiveSession(res.session);
                        pushToast(
                          tr(
                            `已切换为${mode === 'CROSS' ? '全仓 (Cross)' : '逐仓 (Isolated)'}保证金模式`,
                            `Switched to ${mode === 'CROSS' ? 'Cross' : 'Isolated'} Margin`
                          ),
                          'info'
                        );
                        return undefined;
                      }}
                      onSubmitMarket={(params) => {
                        const res = placeMarketOrder(activeSession, { ...params, markPrice });
                        if (res.error) return res.error;
                        setActiveSession(res.session);
                        setMobileSheet('NONE');
                        pushToast(
                          tr(
                            `市价${params.side === 'LONG' ? '买入/做多' : '卖出/做空'} ${params.size} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(markPrice)}`,
                            `Market ${params.side === 'LONG' ? 'Long' : 'Short'} ${params.size} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(markPrice)}`
                          ),
                          'success'
                        );
                        return undefined;
                      }}
                      onSubmitLimit={(params) => {
                        const res = placeLimitOrder(activeSession, { ...params, markPrice });
                        if (res.error) return res.error;
                        setActiveSession(res.session);
                        setMobileSheet('NONE');
                        pushToast(
                          tr(
                            `已提交限价委托: ${
                              params.reduceOnly
                                ? params.side === 'SHORT'
                                  ? '卖出平多'
                                  : '买入平空'
                                : params.side === 'LONG'
                                  ? '买多'
                                  : '卖空'
                            } ${params.size} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(params.price)}`,
                            `Limit ${
                              params.reduceOnly
                                ? params.side === 'SHORT'
                                  ? 'Close Long'
                                  : 'Close Short'
                                : params.side === 'LONG'
                                  ? 'Long'
                                  : 'Short'
                            } placed: ${params.size} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(params.price)}`
                          ),
                          'info'
                        );
                        return undefined;
                      }}
                    />
                  ) : (
                    <BottomAccountPanel
                      session={activeSession}
                      markPrice={markPrice}
                      macroEvents={macroEvents}
                      onClosePositionPct={(pct: number) => {
                        if (!activeSession.position) return;
                        const opp: OrderSide =
                          activeSession.position.side === 'LONG' ? 'SHORT' : 'LONG';
                        const sizeToClose =
                          pct >= 100
                            ? activeSession.position.size
                            : Number(((activeSession.position.size * pct) / 100).toFixed(6));
                        const res = placeMarketOrder(activeSession, {
                          side: opp,
                          markPrice,
                          size: sizeToClose,
                          leverage: activeSession.position.leverage,
                          reduceOnly: true,
                        });
                        if (!res.error) {
                          setActiveSession(res.session);
                          pushToast(
                            tr(
                              `已市价平仓 ${pct}% (${sizeToClose} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(markPrice)})`,
                              `Market closed ${pct}% (${sizeToClose} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(markPrice)})`
                            ),
                            'info'
                          );
                        }
                      }}
                      onPlaceLimitClose={(price: number, size: number) => {
                        if (!activeSession.position) return tr('当前没有持仓', 'No open position');
                        const opp: OrderSide =
                          activeSession.position.side === 'LONG' ? 'SHORT' : 'LONG';
                        const res = placeLimitOrder(activeSession, {
                          side: opp,
                          price,
                          markPrice,
                          size,
                          leverage: activeSession.position.leverage,
                          reduceOnly: true,
                        });
                        if (res.error) return res.error;
                        setActiveSession(res.session);
                        pushToast(
                          tr(
                            `已挂限价平仓单: ${opp === 'SHORT' ? '卖出平多' : '买入平空'} ${size} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(price)}`,
                            `Limit Close ${opp === 'SHORT' ? 'Long' : 'Short'}: ${size} ${activeAssetSpec.baseUnit} @ ${fmtActivePrice(price)}`
                          ),
                          'success'
                        );
                        return undefined;
                      }}
                      onUpdateTpSl={(tp?: number, sl?: number) => {
                        const res = updatePositionTpSl(activeSession, markPrice, tp, sl);
                        if (res.error) return res.error;
                        setActiveSession(res.session);
                        pushToast(tr('持仓止盈/止损已更新', 'Position TP/SL updated'), 'success');
                        return undefined;
                      }}
                      onCancelOrder={(orderId: string) => {
                        setActiveSession(cancelLimitOrder(activeSession, orderId));
                        pushToast(tr('限价委托已撤销', 'Limit order cancelled'), 'info');
                      }}
                      onCancelAllOrders={() => {
                        setActiveSession({
                          ...activeSession,
                          openOrders: [],
                          updatedAt: Date.now(),
                        });
                        pushToast(tr('已撤销全部未成交委托', 'All open orders cancelled'), 'info');
                      }}
                      onFocusTradeTime={(time: number) => {
                        setMobileSheet('NONE');
                        setFocusRequest((prev) => ({ time, seq: (prev?.seq ?? 0) + 1 }));
                      }}
                      onRemoveDrawing={(id: string) =>
                        setActiveSession({
                          ...activeSession,
                          drawings: activeSession.drawings.filter((d) => d.id !== id),
                        })
                      }
                      onToggleAlertArm={(id: string) =>
                        setActiveSession({
                          ...activeSession,
                          drawings: activeSession.drawings.map((d) =>
                            d.id === id
                              ? {
                                  ...d,
                                  isAlert: true,
                                  alertTriggered: false,
                                  color: '#f59e0b',
                                }
                              : d
                          ),
                        })
                      }
                    />
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {inspectedMacroAsset && (
        <MacroInspectorModal
          initialView={inspectedMacroAsset}
          currentClock={effectiveClock}
          onClose={() => setInspectedMacroAsset(null)}
        />
      )}

      {/* Warmup-time Structured Economic Calendar Opt-in Prompt (background K-lines keep sweeping!) */}
      {showCalendarPrompt && (
        <div className="warmup-calendar-overlay">
          <div className="warmup-calendar-card">
            <div className="warmup-cal-header">
              <Calendar size={18} />
              <h3>
                {tr(
                  '是否开启「结构化财经日历」面板？',
                  'Enable Structured Economic Calendar?'
                )}
              </h3>
            </div>
            <p className="warmup-cal-desc">
              {tr(
                '开启后将在底部新增美国 CPI、非农（NFP）与 FOMC 利率决议日程表，未到公布时刻严格隐藏公布值，并支持公布前自动暂停。',
                'Adds US CPI, Non-Farm Payrolls (NFP), and FOMC schedules. Actual values stay strictly masked until release time with optional auto-pause.'
              )}
            </p>
            <div className="warmup-cal-hint">
              {warmupClock !== null
                ? tr(
                    '背景正在为你推演前序走势，选择完毕即可直接进入交易',
                    'Pre-session context is playing in the background — choose to proceed.'
                  )
                : tr(
                    '前序走势已准备就绪，选完即可开始交易（盘中亦可在顶栏随时切换）',
                    'Pre-session context is ready — you can also toggle this anytime in the toolbar.'
                  )}
            </div>
            <div className="warmup-cal-actions">
              <button
                type="button"
                className="secondary-btn"
                onClick={() => {
                  setActiveSession((prev) => (prev ? { ...prev, calendarEnabled: false } : prev));
                  setShowCalendarPrompt(false);
                }}
              >
                {tr('暂不开启（纯净看盘）', 'Skip (Clean Chart)')}
              </button>
              <button
                type="button"
                className="primary-btn"
                onClick={() => {
                  setActiveSession((prev) => (prev ? { ...prev, calendarEnabled: true } : prev));
                  setShowCalendarPrompt(false);
                  pushToast(
                    tr('已开启底部「结构化财经日历」面板', 'Economic Calendar enabled'),
                    'success'
                  );
                }}
              >
                {tr('开启财经日历', 'Enable Calendar')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Post-Warmup Playback & Shortcut Onboarding Guide */}
      {showStartGuide && (
        <div
          className="warmup-calendar-overlay"
          onClick={() => {
            if (dontShowGuideAgain) {
              try {
                localStorage.setItem('trader_trainer_hide_start_guide', '1');
              } catch {
                // ignore
              }
            }
            setShowStartGuide(false);
          }}
        >
          <div
            className="warmup-calendar-card start-guide-card"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="start-guide-eyebrow">
              <span className="signal-square" />
              {tr('READY TO TRADE // 行情已停在起点', 'READY TO TRADE // PAUSED AT START')}
            </div>
            <h3>{tr('开始前快速了解操作方式', 'Quick Controls Before You Start')}</h3>

            <div className="guide-shortcut-list">
              <div className="guide-shortcut-row">
                <div className="guide-kbd-group">
                  <kbd>Space</kbd>
                </div>
                <div>
                  <strong>{tr('开始 / 暂停行情推演', 'Play / Pause Market Replay')}</strong>
                  <small>
                    {tr(
                      '随时按空格键（或点击顶部「播放 / 暂停」）启动或定格盘面，暂停时也可从容下单分析。',
                      'Press Space (or click Play/Pause in the top bar) anytime. You can analyze charts and place orders while paused.'
                    )}
                  </small>
                </div>
              </div>

              <div className="guide-shortcut-row">
                <div className="guide-kbd-group">
                  <kbd>→</kbd>
                </div>
                <div>
                  <strong>{tr('单步步进下一根 K 线 · 自由调速', 'Step Bar-by-Bar & Adjust Speed')}</strong>
                  <small>
                    {tr(
                      '按右方向键（或点「+1 K线」）逐根推进；顶栏可随时切换 1s=5m / 15m / 1h 倍速与单/双图。',
                      'Press Right Arrow (or +1 Bar) to advance one candle. Switch replay speed (1s=5m / 15m / 1h) anytime.'
                    )}
                  </small>
                </div>
              </div>

              <div className="guide-shortcut-row">
                <div className="guide-kbd-group">
                  <kbd>Del</kbd>
                </div>
                <div>
                  <strong>{tr('画线与下单 · 结算可冲击排行榜', 'Draw, Trade & Rank Globally')}</strong>
                  <small>
                    {tr(
                      '右侧面板支持逐仓/全仓市价与限价单；图上支撑线与趋势线可直接拖动微调或按 Delete 删除。',
                      'Trade Isolated/Cross Market & Limit orders with TP/SL. Drag support & trendlines directly or press Delete to remove.'
                    )}
                  </small>
                </div>
              </div>
            </div>

            <div className="start-guide-footer">
              <label className="inline-check">
                <input
                  type="checkbox"
                  checked={dontShowGuideAgain}
                  onChange={(e) => setDontShowGuideAgain(e.target.checked)}
                />
                <span>{tr('下次进入不再弹出', 'Don’t show again')}</span>
              </label>

              <div className="warmup-cal-actions">
                <button
                  type="button"
                  className="secondary-btn"
                  onClick={() => {
                    if (dontShowGuideAgain) {
                      try {
                        localStorage.setItem('trader_trainer_hide_start_guide', '1');
                      } catch {
                        // ignore
                      }
                    }
                    setShowStartGuide(false);
                  }}
                >
                  {tr('先观察盘面', 'Inspect Chart First')}
                </button>
                <button
                  type="button"
                  className="primary-btn"
                  onClick={() => {
                    if (dontShowGuideAgain) {
                      try {
                        localStorage.setItem('trader_trainer_hide_start_guide', '1');
                      } catch {
                        // ignore
                      }
                    }
                    setShowStartGuide(false);
                    if (activeSession.status !== 'COMPLETED') {
                      setIsPlaying(true);
                    }
                  }}
                >
                  <Play size={13} /> {tr('立即开始行情 (Space)', 'Start Replay (Space)')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Centered Friday Session Alarm Modal (triggers at Friday market open so traders have ample reaction time even at 1s=1h!) */}
      {fridayAlarm && (
        <div className="modal-backdrop">
          <div className="friday-alarm-modal" onClick={(e) => e.stopPropagation()}>
            <div className="friday-alarm-header">
              <div className="friday-alarm-icon-ring">
                <AlertTriangle size={22} />
              </div>
              <div>
                <div className="friday-alarm-eyebrow">
                  {tr('FRIDAY SESSION ALARM / 周五休市预警', 'FRIDAY SESSION ALARM')}
                </div>
                <h3>
                  {tr(
                    `已进入周五交易日 · 约 ${fridayAlarm.hoursRemaining} 小时后周末休市`,
                    `Friday Session Started · Weekend Close in ~${fridayAlarm.hoursRemaining}h`
                  )}
                </h3>
              </div>
            </div>

            <div className="friday-alarm-callout">
              {tr(
                '请注意控制仓位与止损！周末休市期间无法平仓、挂单或改价；若选择持仓过周末，周一开盘跳空越过止损价时将直接按正式开盘价成交。',
                'Manage your exposure before Friday close! Orders and stops are locked over the weekend; if Monday opens gapped past your SL, your stop fills at Monday’s actual open price.'
              )}
            </div>

            <div className="weekend-info-grid">
              <div>
                <span>{tr('预计收盘休市时间', 'Est. Weekend Close')}</span>
                <strong>{formatUTC(fridayAlarm.closeTime)}</strong>
              </div>
              <div>
                <span>{tr('当前持仓状态', 'Current Exposure')}</span>
                {activeSession.position ? (
                  <strong
                    className={
                      activeSession.position.side === 'LONG' ? 'text-up' : 'text-down'
                    }
                  >
                    {activeSession.position.side === 'LONG'
                      ? tr('多单', 'LONG')
                      : tr('空单', 'SHORT')}{' '}
                    {activeSession.position.size} {activeAssetSpec.baseUnit} · SL{' '}
                    {activeSession.position.stopLoss
                      ? fmtActivePrice(activeSession.position.stopLoss)
                      : tr('未设', 'None')}
                  </strong>
                ) : (
                  <strong>{tr('当前空仓', 'Flat (No Position)')}</strong>
                )}
              </div>
            </div>

            <div className="friday-alarm-actions">
              <button
                type="button"
                className="friday-alarm-pause-btn"
                onClick={() => {
                  setFridayAlarm(null);
                  setIsPlaying(false);
                }}
              >
                {tr('暂停并检查仓位', 'Stay Paused & Manage')}
              </button>
              <button
                type="button"
                className="swiss-primary-cta friday-alarm-resume-btn"
                onClick={() => {
                  setFridayAlarm(null);
                  if (activeSession.status !== 'COMPLETED') {
                    setIsPlaying(true);
                  }
                }}
              >
                <Play size={13} />
                <span>{tr('已知晓，继续播放', 'Acknowledge & Resume')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Blocking Weekend Market Close Modal (NO last-second bailout / close-position button!) */}
      {weekendPause && (
        <div className="modal-backdrop">
          <div className="weekend-close-modal" onClick={(e) => e.stopPropagation()}>
            <div className="weekend-modal-eyebrow">
              <span className="signal-square warn" />
              <span>
                {tr('MARKET CLOSED / 周末休市通知', 'MARKET CLOSED / WEEKEND BREAK')}
              </span>
            </div>
            <h3>
              {tr(
                `${activeAssetSpec.symbol} 本周已正式收盘`,
                `${activeAssetSpec.symbol} Weekly Session Closed`
              )}
            </h3>
            <p className="weekend-modal-desc">
              {tr(
                `市场已进入周末休市（约 ${weekendPause.gapHours} 小时）。休市期间无法挂单、撤单或修改止损；若下周一开盘跳空越过止损价，将按真实开盘价成交。`,
                `The market is now closed for the weekend (~${weekendPause.gapHours}h). Orders and stops cannot be modified while closed; any Monday open gap crossing your SL will fill at the actual opening price.`
              )}
            </p>

            <div className="weekend-info-grid">
              <div>
                <span>{tr('周五收盘时间', 'Friday Close')}</span>
                <strong>{formatUTC(weekendPause.closeTime)}</strong>
              </div>
              <div>
                <span>{tr('收盘标记价', 'Close Price')}</span>
                <strong>
                  {fmtActivePrice(weekendPause.closePrice)} {activeAssetSpec.quoteUnit}
                </strong>
              </div>
              <div>
                <span>{tr('下周开盘时间', 'Next Open')}</span>
                <strong>{formatUTC(weekendPause.nextOpenTime)}</strong>
              </div>
              <div>
                <span>{tr('过周末仓位状态', 'Weekend Exposure')}</span>
                {activeSession.position ? (
                  <strong
                    className={
                      activeSession.position.side === 'LONG' ? 'text-up' : 'text-down'
                    }
                  >
                    {activeSession.position.side === 'LONG'
                      ? tr('持有多单', 'LONG')
                      : tr('持有空单', 'SHORT')}{' '}
                    {activeSession.position.size} {activeAssetSpec.baseUnit} (
                    {activeSession.position.leverage}x)
                  </strong>
                ) : (
                  <strong>{tr('空仓无隔夜风险', 'Flat (No Exposure)')}</strong>
                )}
              </div>
            </div>

            {activeSession.position && (
              <div className="weekend-pos-warning">
                {tr(
                  `当前持仓均价 ${fmtActivePrice(activeSession.position.entryPrice)} · 止损价 ${
                    activeSession.position.stopLoss
                      ? fmtActivePrice(activeSession.position.stopLoss)
                      : '未设置'
                  } · 确认后将直接跳至周一开盘首根 K 线并按真实开盘价结算跳空风险。`,
                  `Open entry ${fmtActivePrice(activeSession.position.entryPrice)} · SL ${
                    activeSession.position.stopLoss
                      ? fmtActivePrice(activeSession.position.stopLoss)
                      : 'None'
                  } · Confirming jumps directly to Monday’s opening candle and resolves any gap fills at open.`
                )}
              </div>
            )}

            <div className="weekend-modal-actions">
              <button
                type="button"
                className="swiss-primary-cta weekend-confirm-btn"
                onClick={handleConfirmWeekendJump}
              >
                <span>
                  {tr('确认休市，跳至下周一开盘 →', 'Confirm Close & Jump to Monday Open →')}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {showSettlement && (
        <SettlementModal
          session={activeSession}
          markPrice={markPrice}
          onCloseModal={() => setShowSettlement(false)}
          onBackToLauncher={handleBackToLauncher}
          onOpenLeaderboard={() => setShowLeaderboard(true)}
          onRenameSession={(newName: string) => {
            const trimmed = newName.trim();
            if (!trimmed) return;
            setActiveSession((prev) =>
              prev ? { ...prev, name: trimmed, updatedAt: Date.now() } : prev
            );
            pushToast(
              tr(`存档名称已更新为「${trimmed}」`, `Archive renamed to "${trimmed}"`),
              'success'
            );
          }}
          onJumpToTrade={(time: number) =>
            setFocusRequest((prev) => ({ time, seq: (prev?.seq ?? 0) + 1 }))
          }
        />
      )}

      {showLeaderboard && (
        <LeaderboardModal
          highlightSessionId={activeSession.id}
          onClose={() => setShowLeaderboard(false)}
        />
      )}
    </div>
  );
};
