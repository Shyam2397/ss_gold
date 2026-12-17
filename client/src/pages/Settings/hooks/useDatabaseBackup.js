import { useCallback, useEffect, useState } from "react";

const hasBackupApi = () =>
  typeof window !== "undefined" && Boolean(window.electron?.listBackups);

export const useDatabaseBackup = ({ showMessage }) => {
  const isElectronEnv = hasBackupApi();
  const [backups, setBackups] = useState([]);
  const [bundledActive, setBundledActive] = useState(false);
  const [loading, setLoading] = useState(false);
  // null | 'create' | `verify:<name>` | `restore:<name>`
  const [busy, setBusy] = useState(null);

  const load = useCallback(async () => {
    if (!isElectronEnv) return;
    setLoading(true);
    try {
      const result = await window.electron.listBackups();
      if (result?.success) {
        setBackups(result.backups || []);
        setBundledActive(Boolean(result.bundledActive));
      } else {
        showMessage("error", result?.error || "Failed to load backups");
      }
    } catch (error) {
      showMessage("error", `Failed to load backups: ${error.message}`);
    } finally {
      setLoading(false);
    }
  }, [isElectronEnv, showMessage]);

  useEffect(() => {
    load();
  }, [load]);

  const createBackup = useCallback(async () => {
    if (!isElectronEnv || busy) return;
    setBusy("create");
    try {
      const result = await window.electron.createBackup();
      if (result?.success) {
        showMessage("success", "Backup created and verified");
        await load();
      } else {
        showMessage("error", result?.error || "Backup failed");
      }
    } catch (error) {
      showMessage("error", `Backup failed: ${error.message}`);
    } finally {
      setBusy(null);
    }
  }, [isElectronEnv, busy, load, showMessage]);

  const verifyBackup = useCallback(async (name) => {
    if (!isElectronEnv || busy) return;
    setBusy(`verify:${name}`);
    try {
      const result = await window.electron.verifyBackup(name);
      if (result?.success && result.ok) {
        showMessage("success", "Backup verified OK");
      } else if (result?.success) {
        showMessage("error", `Backup verification failed: ${(result.issues || []).join(", ")}`);
      } else {
        showMessage("error", result?.error || "Verification failed");
      }
      await load();
    } catch (error) {
      showMessage("error", `Verification failed: ${error.message}`);
    } finally {
      setBusy(null);
    }
  }, [isElectronEnv, busy, load, showMessage]);

  const restoreBackup = useCallback(async (name) => {
    if (!isElectronEnv || busy) return;
    setBusy(`restore:${name}`);
    try {
      const result = await window.electron.restoreBackup(name, true);
      if (result?.success) {
        showMessage("success", "Database restored and verified. The app has restarted on the restored data.");
        await load();
      } else {
        showMessage("error", result?.error || "Restore failed");
        await load();
      }
    } catch (error) {
      showMessage("error", `Restore failed: ${error.message}`);
    } finally {
      setBusy(null);
    }
  }, [isElectronEnv, busy, load, showMessage]);

  // External pgAdmin backup import: opens the main-process file picker,
  // validates the archive, and stages a copy into db-backups.
  const importBackup = useCallback(async () => {
    if (!isElectronEnv || busy) return;
    setBusy("import");
    try {
      const result = await window.electron.importBackup();
      if (result?.canceled) return;
      if (result?.success) {
        showMessage("success", "Backup imported. Review it below, then use Restore.");
        await load();
      } else {
        showMessage("error", result?.error || "Import failed");
      }
    } catch (error) {
      showMessage("error", `Import failed: ${error.message}`);
    } finally {
      setBusy(null);
    }
  }, [isElectronEnv, busy, load, showMessage]);

  // Preflight an imported backup on a disposable cluster; resolves with the
  // company identity and record counts for the confirmation dialog.
  const previewImport = useCallback(async (name) => {
    try {
      const result = await window.electron.previewImport(name);
      if (result?.success) return result;
      throw new Error(result?.error || "Backup preview failed");
    } catch (error) {
      showMessage("error", `Backup preview failed: ${error.message}`);
      throw error;
    }
  }, [showMessage]);

  return {
    isElectronEnv,
    backups,
    bundledActive,
    loading,
    busy,
    load,
    createBackup,
    verifyBackup,
    restoreBackup,
    importBackup,
    previewImport,
  };
};
