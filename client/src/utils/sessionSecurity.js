// Session idle-timeout configuration + activity tracking.
//
// Storage (all localStorage, per-device — consistent with the existing
// preferences pattern):
//   session.idle.config.v1  -> { enabled: boolean, minutes: number }
//   session.idle.activity.v1 -> { token: string, at: number }
//
// The activity record is keyed by the auth token so a stale timestamp from a
// previous login can never trigger an instant logout for the next session,
// while remaining consistent if the app has more than one window.

export const SESSION_IDLE_CONFIG_KEY = 'session.idle.config.v1';
export const SESSION_IDLE_ACTIVITY_KEY = 'session.idle.activity.v1';

export const IDLE_TIMEOUT_OPTIONS = [5, 10, 15, 30];
export const DEFAULT_IDLE_MINUTES = 15;

export const DEFAULT_IDLE_CONFIG = { enabled: false, minutes: DEFAULT_IDLE_MINUTES };

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
// localStorage writes are throttled; the check loop runs far less often.
const ACTIVITY_WRITE_THROTTLE_MS = 1000;

export const getIdleConfig = () => {
  try {
    const raw = localStorage.getItem(SESSION_IDLE_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_IDLE_CONFIG };
    const parsed = JSON.parse(raw);
    const minutes = IDLE_TIMEOUT_OPTIONS.includes(Number(parsed?.minutes))
      ? Number(parsed.minutes)
      : DEFAULT_IDLE_MINUTES;
    return { enabled: parsed?.enabled === true, minutes };
  } catch (_) {
    return { ...DEFAULT_IDLE_CONFIG };
  }
};

export const saveIdleConfig = ({ enabled, minutes }) => {
  const config = {
    enabled: enabled === true,
    minutes: IDLE_TIMEOUT_OPTIONS.includes(Number(minutes))
      ? Number(minutes)
      : DEFAULT_IDLE_MINUTES,
  };
  localStorage.setItem(SESSION_IDLE_CONFIG_KEY, JSON.stringify(config));
  return config;
};

export const getAuthTokenSafe = () => {
  try {
    return localStorage.getItem('token') || '';
  } catch (_) {
    return '';
  }
};

// Returns ms epoch of last genuine user activity for the CURRENT session
// (token). A missing/stale record starts a fresh session clock.
export const getLastActivityAt = () => {
  try {
    const raw = localStorage.getItem(SESSION_IDLE_ACTIVITY_KEY);
    if (!raw) return Date.now();
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.token !== getAuthTokenSafe() || typeof parsed.at !== 'number') {
      return Date.now();
    }
    return parsed.at;
  } catch (_) {
    return Date.now();
  }
};

let lastWriteAt = 0;
export const recordActivity = (now = Date.now()) => {
  if (now - lastWriteAt < ACTIVITY_WRITE_THROTTLE_MS) return;
  lastWriteAt = now;
  try {
    localStorage.setItem(
      SESSION_IDLE_ACTIVITY_KEY,
      JSON.stringify({ token: getAuthTokenSafe(), at: now })
    );
  } catch (_) {
    // storage full/blocked - idle tracking degrades to in-memory only
  }
};

export const attachActivityListeners = (target = window) => {
  const handler = () => recordActivity();
  ACTIVITY_EVENTS.forEach((evt) => target.addEventListener(evt, handler, { passive: true }));
  return () => ACTIVITY_EVENTS.forEach((evt) => target.removeEventListener(evt, handler));
};
