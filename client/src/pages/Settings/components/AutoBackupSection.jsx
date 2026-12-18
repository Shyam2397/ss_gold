import { FiClock, FiDatabase, FiPlay, FiSave, FiAlertTriangle, FiRefreshCw } from "react-icons/fi";
import { ToggleField, SelectField, NumberField } from "./fields";

const WEEKDAY_OPTIONS = [
  { value: 0, label: "Sunday" },
  { value: 1, label: "Monday" },
  { value: 2, label: "Tuesday" },
  { value: 3, label: "Wednesday" },
  { value: 4, label: "Thursday" },
  { value: 5, label: "Friday" },
  { value: 6, label: "Saturday" },
];

const FREQUENCY_OPTIONS = [
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
];

const formatDateTime = (iso) => {
  if (!iso) return "Never";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
};

const AutoBackupSection = ({ autoBackup }) => {
  const {
    settings,
    status,
    nextRunAt,
    backupDir,
    bundledActive,
    loading,
    saving,
    runningNow,
    saveConfig,
    runNow,
    scheduleLabel,
  } = autoBackup;

  const update = (patch) => saveConfig({ ...settings, ...patch });

  const DAY_MS = 24 * 60 * 60 * 1000;
  const intervalMs = settings.frequency === "weekly" ? 7 * DAY_MS : DAY_MS;
  const lastSuccessMs = status?.lastSuccessAt ? Date.parse(status.lastSuccessAt) : null;
  const overdue =
    settings.enabled &&
    ((lastSuccessMs !== null && Date.now() - lastSuccessMs > intervalMs * 1.5) ||
      (lastSuccessMs === null &&
        status?.lastAttemptAt &&
        Date.now() - Date.parse(status.lastAttemptAt) > intervalMs));

  const lastResult = status?.lastResult;
  const resultBadge =
    lastResult === "success"
      ? { text: "Last run: success", cls: "text-green-700" }
      : lastResult === "error"
      ? { text: "Last run: failed", cls: "text-red-600" }
      : lastResult === "busy"
      ? { text: "Last run: skipped (busy)", cls: "text-amber-600" }
      : lastResult === "skipped"
      ? { text: "Last run: skipped (database offline)", cls: "text-amber-600" }
      : null;

  return (
    <section className="rounded-xl border border-amber-100 bg-white p-5 shadow-sm">
      <div className="mb-4 flex items-start justify-between gap-4">
        <div>
          <h3 className="flex items-center gap-2 text-base font-bold text-amber-900">
            <FiClock className="h-5 w-5 text-amber-600" />
            Automatic backup
          </h3>
          <p className="mt-0.5 text-sm text-amber-600">
            Schedule verified database backups. Only automatic backups are pruned by the
            retention count — manual, imported and safety backups are never touched.
          </p>
        </div>
        {bundledActive === false && (
          <span className="flex-shrink-0 rounded-full bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-700 ring-1 ring-inset ring-amber-200">
            Installed app only
          </span>
        )}
      </div>

      <div className="space-y-4">
        <ToggleField
          label="Enable automatic backups"
          icon={FiDatabase}
          value={settings.enabled}
          onChange={(value) => update({ enabled: value })}
          description="When off, no scheduled backups run. Manual backups are unaffected."
        />

        {settings.enabled && (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <SelectField
              label="Frequency"
              icon={FiClock}
              value={settings.frequency}
              onChange={(value) => update({ frequency: value })}
              options={FREQUENCY_OPTIONS}
            />
            {settings.frequency === "weekly" && (
              <SelectField
                label="Day of week"
                icon={FiClock}
                value={settings.dayOfWeek}
                onChange={(value) => update({ dayOfWeek: Number(value) })}
                options={WEEKDAY_OPTIONS}
              />
            )}
            <div>
              <label className="mb-1.5 flex items-center text-sm font-medium text-amber-900">
                <FiClock className="mr-1.5 h-4 w-4 text-amber-600" />
                Backup time
              </label>
              <input
                type="time"
                value={settings.time}
                onChange={(e) => update({ time: e.target.value })}
                className="w-full rounded-lg border border-amber-200 bg-white px-3 py-2 text-sm text-amber-900 outline-none transition-all focus:border-amber-400 focus:ring-2 focus:ring-amber-400"
              />
            </div>
            <NumberField
              label="Keep last N backups"
              icon={FiDatabase}
              value={settings.retention}
              onChange={(value) => update({ retention: Math.round(value) })}
              min={1}
              max={50}
            />
          </div>
        )}

        <div className="grid gap-3 rounded-lg border border-amber-100 bg-amber-50/50 p-4 text-sm sm:grid-cols-2">
          <div>
            <span className="font-medium text-amber-800">Schedule:</span>{" "}
            <span className="text-amber-700">{scheduleLabel}</span>
          </div>
          <div>
            <span className="font-medium text-amber-800">Last successful backup:</span>{" "}
            <span className="text-amber-700">{formatDateTime(status?.lastSuccessAt)}</span>
          </div>
          <div>
            <span className="font-medium text-amber-800">Next scheduled backup:</span>{" "}
            <span className="text-amber-700">
              {settings.enabled ? formatDateTime(nextRunAt) : "Disabled"}
            </span>
          </div>
          <div>
            <span className="font-medium text-amber-800">Storage location:</span>{" "}
            <span className="break-all font-mono text-xs text-amber-700">{backupDir || "—"}</span>
          </div>
          {resultBadge && <div className={resultBadge.cls}>{resultBadge.text}</div>}
          {status?.lastError && lastResult === "error" && (
            <div className="break-words text-red-600 sm:col-span-2">{status.lastError}</div>
          )}
        </div>

        {overdue && (
          <div className="flex items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3">
            <FiAlertTriangle className="mt-0.5 h-5 w-5 flex-shrink-0 text-amber-600" />
            <p className="text-sm text-amber-800">
              The last successful automatic backup is older than expected. The app may not
              have been running at the scheduled time — consider running a backup now.
            </p>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-amber-100 pt-3">
          <button
            type="button"
            onClick={runNow}
            disabled={runningNow || loading}
            className="flex items-center rounded-lg border border-amber-300 px-4 py-2 text-sm font-medium text-amber-700 transition-all hover:bg-amber-50 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {runningNow ? (
              <FiRefreshCw className="mr-1.5 h-4 w-4 animate-spin" />
            ) : (
              <FiPlay className="mr-1.5 h-4 w-4" />
            )}
            {runningNow ? "Running backup…" : "Back Up Now"}
          </button>
          <button
            type="button"
            onClick={() => saveConfig(settings)}
            disabled={saving || loading}
            className={`flex items-center rounded-lg px-4 py-2 text-sm font-medium text-white transition-all disabled:opacity-50 disabled:cursor-not-allowed ${
              saving
                ? "bg-amber-400 cursor-wait"
                : "bg-gradient-to-r from-amber-600 to-yellow-500 hover:from-amber-700 hover:to-yellow-600"
            }`}
          >
            <FiSave className="mr-1.5 h-4 w-4" />
            {saving ? "Saving…" : "Save schedule"}
          </button>
        </div>
      </div>
    </section>
  );
};

export default AutoBackupSection;
