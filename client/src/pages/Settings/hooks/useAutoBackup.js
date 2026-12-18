import { useCallback, useEffect, useState } from "react";

const hasApi = () =>
  typeof window !== "undefined" && Boolean(window.electron?.getAutoBackupStatus);

export const AUTO_BACKUP_DEFAULTS = {
  enabled: false,
  frequency: "daily",
  dayOfWeek: 1,
  time: "08:00",
  retention: 10,
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export const describeSchedule = (settings) => {
  if (!settings) return "";
  const time = settings.time || "08:00";
  if (settings.frequency === "weekly") {
    return `Every ${WEEKDAYS[settings.dayOfWeek] ?? "Monday"} at ${time}`;
  }
  return `Every day at ${time}`;
};

// Read/write the automatic-backup schedule through the main-process IPC.
// The renderer only ever sees validated settings + run status - the actual
// backup always executes in the main process via the verified pipeline.
export const useAutoBackup = ({ showMessage, active = true } = {}) => {
  const isElectronEnv = hasApi() && active;
  const [settings, setSettings] = useState(AUTO_BACKUP_DEFAULTS);
  const [status, setStatus] = useState(null);
  const [meta, setMeta] = useState({ nextRunAt: null, running: false, backupDir: null, bundledActive: false });
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [runningNow, setRunningNow] = useState(false);

  const load = useCallback(async () => {
    if (!isElectronEnv) return;
    setLoading(true);
    try {
      const result = await window.electron.getAutoBackupStatus();
      if (result?.success) {
        setSettings({ ...AUTO_BACKUP_DEFAULTS, ...(result.settings || {}) });
        setStatus(result.status || null);
        setMeta({
          nextRunAt: result.nextRunAt || null,
          running: Boolean(result.running),
          backupDir: result.backupDir || null,
          bundledActive: Boolean(result.bundledActive),
        });
      } else {
        showMessage?.("error", result?.error || "Failed to load automatic backup settings");
      }
    } catch (error) {
      showMessage?.("error", `Failed to load automatic backup settings: ${error.message}`);
    } finally {
      setLoading(false);
    }
  }, [isElectronEnv, showMessage]);

  useEffect(() => {
    load();
  }, [load]);

  const saveConfig = useCallback(
    async (next) => {
      if (!isElectronEnv || saving) return;
      setSaving(true);
      try {
        const result = await window.electron.setAutoBackupConfig(next);
        if (result?.success) {
          setSettings({ ...AUTO_BACKUP_DEFAULTS, ...(result.settings || next) });
          setStatus(result.status || null);
          setMeta((prev) => ({
            ...prev,
            nextRunAt: result.nextRunAt || null,
            backupDir: result.backupDir || prev.backupDir,
            bundledActive: result.bundledActive !== undefined ? result.bundledActive : prev.bundledActive,
          }));
          showMessage?.("success", "Automatic backup schedule saved.");
        } else {
          showMessage?.("error", result?.error || "Failed to save automatic backup settings");
        }
      } catch (error) {
        showMessage?.("error", `Failed to save automatic backup settings: ${error.message}`);
      } finally {
        setSaving(false);
      }
    },
    [isElectronEnv, saving, showMessage]
  );

  const runNow = useCallback(async () => {
    if (!isElectronEnv || runningNow) return;
    setRunningNow(true);
    try {
      const result = await window.electron.runAutoBackupNow();
      if (result?.success) {
        if (result.ran) {
          showMessage?.("success", `Automatic backup created: ${result.file || ""}`.trim());
        } else if (result.reason === "busy") {
          showMessage?.("error", "Another database operation is in progress. Try again shortly.");
        } else if (result.reason === "no-database") {
          showMessage?.("error", "Bundled database is not active; backup skipped.");
        } else {
          showMessage?.("error", result.error || "Automatic backup failed.");
        }
      } else {
        showMessage?.("error", result?.error || "Automatic backup failed.");
      }
      await load();
    } catch (error) {
      showMessage?.("error", `Automatic backup failed: ${error.message}`);
    } finally {
      setRunningNow(false);
    }
  }, [isElectronEnv, runningNow, showMessage, load]);

  return {
    isElectronEnv,
    available: isElectronEnv,
    loading,
    saving,
    runningNow,
    settings,
    status,
    nextRunAt: meta.nextRunAt,
    running: meta.running || runningNow,
    backupDir: meta.backupDir,
    bundledActive: meta.bundledActive,
    saveConfig,
    runNow,
    refresh: load,
    scheduleLabel: describeSchedule(settings),
  };
};

export default useAutoBackup;
