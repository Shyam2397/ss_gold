import { useCallback, useEffect, useState } from 'react';

// Gold rate has two sources:
//  1. LIVE - LiveChennai feed fetched/scheduled in the Electron main process
//     (main/goldRate.js), delivered over IPC and cached in userData. This is
//     the preferred source whenever available.
//  2. MANUAL - the pre-existing per-machine value in localStorage, kept as a
//     fallback for browser dev / when the desktop feed has no validated rate.
//     It is never overwritten by live data.
//
// Live rates are informational dashboard data only - they are NOT connected
// to XRF testing, billing, token values or stock valuation.
const STORAGE_KEY = 'dashboard.goldRate.v1';

const EMPTY = { rate24k: 0, updatedAt: null };

const readManual = () => {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return EMPTY;
    const parsed = JSON.parse(raw);
    const rate24k = parseFloat(parsed?.rate24k);
    return {
      rate24k: Number.isFinite(rate24k) && rate24k > 0 ? rate24k : 0,
      updatedAt: parsed?.updatedAt || null,
    };
  } catch {
    return EMPTY;
  }
};

const hasElectronApi = () =>
  typeof window !== 'undefined' && Boolean(window.electron?.getGoldRate);

export function useGoldRate() {
  const [manual, setManual] = useState(readManual);
  const [live, setLive] = useState(null); // full status payload from main
  const [refreshing, setRefreshing] = useState(false);

  // Pull the cached live snapshot once, then follow main-process pushes.
  useEffect(() => {
    if (!hasElectronApi()) return undefined;
    let mounted = true;

    window.electron
      .getGoldRate()
      .then((res) => {
        if (mounted && res?.success) setLive(res);
      })
      .catch(() => {});

    const unsubscribe = window.electron.onGoldRateUpdate?.((payload) => {
      if (mounted && payload) setLive(payload);
    });

    return () => {
      mounted = false;
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, []);

  // Keep the manual fallback in sync across same-origin contexts.
  useEffect(() => {
    const onStorage = (event) => {
      if (event.key === STORAGE_KEY) setManual(readManual());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const save = useCallback((value) => {
    const parsed = parseFloat(value);
    const next = {
      rate24k: Number.isFinite(parsed) && parsed > 0 ? parsed : 0,
      updatedAt: new Date().toISOString(),
    };
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage can be unavailable (private mode); keep the in-memory value.
    }
    setManual(next);
  }, []);

  const refresh = useCallback(async () => {
    if (!hasElectronApi() || refreshing) return null;
    setRefreshing(true);
    try {
      const res = await window.electron.refreshGoldRate();
      // The push event normally delivers fresh status; pull once as a fallback
      // in case the event raced the response.
      const fresh = await window.electron.getGoldRate().catch(() => null);
      if (fresh?.success) setLive(fresh);
      return res;
    } catch {
      return null;
    } finally {
      setRefreshing(false);
    }
  }, [refreshing]);

  const cache = live?.cache || null;
  const hasLive = Boolean(cache && Number(cache.rate24k) > 0);

  const rate24k = hasLive ? cache.rate24k : manual.rate24k;
  const rate22k = hasLive ? cache.rate22k : manual.rate24k ? (manual.rate24k * 22) / 24 : 0;
  const rate18k = hasLive ? cache.rate18k : manual.rate24k ? (manual.rate24k * 18) / 24 : 0;

  return {
    rate24k,
    rate22k,
    rate18k,
    updatedAt: hasLive ? cache.sourceUpdateAt || cache.fetchedAt : manual.updatedAt,
    hasRate: rate24k > 0,
    save,
    // Live-feed metadata (null when running without the desktop feed)
    live: hasLive
      ? {
          rateDate: cache.rateDate || null,
          session: cache.session || null, // 'morning' | 'evening'
          sourceUpdateAt: cache.sourceUpdateAt || null,
          fetchedAt: cache.fetchedAt || null,
          lastSuccessAt: live?.status?.lastSuccessAt || cache.lastSuccessAt || null,
          lastError: live?.status?.lastError || null,
          lastResult: live?.status?.lastResult || null,
          nextRunAt: live?.nextRunAt || null,
          scheduleIST: live?.scheduleIST || null,
        }
      : null,
    feedAvailable: hasElectronApi(),
    refreshing,
    refresh,
  };
}

export default useGoldRate;
