import { useEffect, useRef } from 'react';
import { useUser } from '../UserInterface/UserContext';
import {
  attachActivityListeners,
  getIdleConfig,
  getLastActivityAt,
  recordActivity,
} from '../../utils/sessionSecurity';

const CHECK_INTERVAL_MS = 15 * 1000;
const BUSY_RECHECK_MS = 30 * 1000;

// Session idle timeout: signs the user out after `minutes` without genuine
// input (click, key, scroll, touch). Configuration is device-wide and managed
// by admins in Settings > Users; the default is OFF.
//
// Safety:
//  - Before ending the session the main process is asked (session-busy-check)
//    whether a backup/restore/import or print job is in flight; while busy the
//    logout is postponed and re-checked, never forced mid-operation.
//  - Activity is tracked in localStorage keyed by the auth token, so the clock
//    survives route remounts and is consistent across app windows, and a new
//    login never inherits a stale idle timestamp.
//  - JWT expiry is untouched; this only ends the client session early.
export const useSessionIdleTimeout = ({ setLoggedIn }) => {
  const { user, signOut } = useUser();
  const signedIn = Boolean(user);
  const busyUntilRef = useRef(0);

  useEffect(() => {
    if (!signedIn) return undefined;

    const detach = attachActivityListeners();
    // The mount itself is user activity (login/navigation just happened).
    recordActivity();

    const interval = setInterval(async () => {
      const config = getIdleConfig();
      if (!config.enabled) return;
      if (Date.now() < busyUntilRef.current) return;

      const idleMs = Date.now() - getLastActivityAt();
      if (idleMs < config.minutes * 60 * 1000) return;

      // Idle long enough - do not end the session mid critical operation.
      try {
        const busy = typeof window !== 'undefined' && window.electron?.checkSessionBusy
          ? await window.electron.checkSessionBusy()
          : { busy: false };
        if (busy?.busy) {
          busyUntilRef.current = Date.now() + BUSY_RECHECK_MS;
          return;
        }
      } catch (_) {
        // Probe unavailable (browser dev) - fall through to normal logout.
      }

      signOut();
      setLoggedIn?.(false);
    }, CHECK_INTERVAL_MS);

    return () => {
      detach();
      clearInterval(interval);
    };
  }, [signedIn, signOut, setLoggedIn]);
};

export default useSessionIdleTimeout;
