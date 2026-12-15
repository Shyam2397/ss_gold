import { useState } from "react";
import {
  FiDatabase,
  FiSave,
  FiRefreshCw,
  FiShield,
  FiAlertTriangle,
  FiCheckCircle,
  FiXCircle,
} from "react-icons/fi";

const formatBytes = (bytes) => {
  if (!bytes && bytes !== 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const formatDate = (iso) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
};

const KIND_LABELS = {
  manual: "Manual",
  "pre-migration": "Pre-migration",
  "pre-bundled-migration": "Pre-upgrade",
  other: "Backup",
};

const DatabaseBackupPanel = ({
  backups,
  bundledActive,
  loading,
  busy,
  isElectronEnv,
  onCreate,
  onVerify,
  onRestore,
  onReload,
}) => {
  const [confirmingName, setConfirmingName] = useState(null);
  const busyAny = Boolean(busy);
  const confirming = backups.find((b) => b.name === confirmingName) || null;

  return (
    <div id="database-settings-panel" role="tabpanel" className="animate-slideIn space-y-4">
      <div className="bg-white rounded-xl shadow-sm border border-amber-100 overflow-hidden">
        <div className="p-3 bg-gradient-to-r from-amber-600 to-yellow-500">
          <div className="flex items-center justify-between">
            <div className="flex items-center text-white">
              <FiDatabase className="w-6 h-6 mr-3" />
              <div>
                <h3 className="text-lg font-bold">Database Backup &amp; Restore</h3>
                <p className="text-sm opacity-90">
                  {bundledActive
                    ? "Bundled database active — backups are stored on this computer"
                    : "Bundled database not active in this session"}
                </p>
              </div>
            </div>
            <button
              onClick={onReload}
              disabled={!isElectronEnv || loading || busyAny}
              className="flex items-center px-3 py-1.5 bg-white/20 hover:bg-white/30 text-white rounded-lg transition-all text-sm disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <FiRefreshCw className={`w-4 h-4 mr-1.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </div>
        </div>

        <div className="p-4 space-y-4">
          {!isElectronEnv && (
            <div className="flex items-start p-3 bg-yellow-50 border border-yellow-200 rounded-lg">
              <FiAlertTriangle className="w-5 h-5 text-yellow-600 mr-2 flex-shrink-0 mt-0.5" />
              <p className="text-sm text-yellow-800">
                Database backup is available in the desktop application.
              </p>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <button
              onClick={onCreate}
              disabled={!isElectronEnv || !bundledActive || busyAny}
              className="flex items-center gap-2 px-4 py-2 rounded-lg text-white text-sm font-semibold shadow hover:from-amber-700 hover:to-yellow-600 disabled:opacity-50 disabled:cursor-not-allowed bg-gradient-to-r from-amber-600 to-yellow-500"
            >
              <FiSave className="w-4 h-4" />
              {busy === "create" ? "Creating backup…" : "Create Backup"}
            </button>
            <p className="text-xs text-gray-500">
              Keeps the latest 10 verified manual backups. Pre-migration backups are always preserved.
            </p>
          </div>

          <div className="flex items-start p-3 bg-amber-50 border border-amber-200 rounded-lg">
            <FiAlertTriangle className="w-5 h-5 text-amber-600 mr-2 flex-shrink-0 mt-0.5" />
            <p className="text-sm text-amber-800">
              Restoring a backup **replaces the active application data after successful verification**.
              Your current database directory is preserved (never overwritten in place) so support can recover it if needed.
              Only restore when you are sure this is the correct company backup below.
            </p>
          </div>

          {confirming && (
            <div className="p-4 rounded-lg border-2 border-red-300 bg-red-50 space-y-3">
              <div className="flex items-center gap-2 text-red-800 font-semibold">
                <FiAlertTriangle className="w-5 h-5" />
                Confirm restore — this replaces the active data after verification
              </div>
              <div className="text-sm text-red-900 space-y-1">
                <p><span className="font-medium">Company:</span> {confirming.companyName || "—"}</p>
                <p><span className="font-medium">Backup date:</span> {formatDate(confirming.createdAt || confirming.modifiedAt)}</p>
                <p><span className="font-medium">App version:</span> {confirming.appVersion || "—"} · PostgreSQL {confirming.serverVersion || "—"}</p>
                <p><span className="font-medium">Size:</span> {formatBytes(confirming.bytes)}</p>
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => onRestore(confirming.name)}
                  disabled={busyAny}
                  className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {busy === `restore:${confirming.name}` ? "Restoring…" : "Confirm Restore"}
                </button>
                <button
                  onClick={() => setConfirmingName(null)}
                  disabled={busyAny}
                  className="px-4 py-2 rounded-lg border border-red-300 text-red-800 text-sm font-medium hover:bg-red-100 disabled:opacity-50"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          <div className="space-y-2">
            {loading && backups.length === 0 && (
              <p className="text-sm text-gray-500 flex items-center gap-2">
                <FiRefreshCw className="w-4 h-4 animate-spin" /> Loading backups…
              </p>
            )}
            {!loading && backups.length === 0 && (
              <p className="text-sm text-gray-500">No backups found yet. Create your first backup above.</p>
            )}
            {backups.map((backup) => (
              <div
                key={backup.name}
                className="flex flex-wrap items-center gap-3 p-3 rounded-lg border border-amber-100 bg-white shadow-sm"
              >
                <FiDatabase className="w-5 h-5 text-amber-600 flex-shrink-0" />
                <div className="flex-1 min-w-[200px]">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-semibold text-amber-900">
                      {KIND_LABELS[backup.kind] || "Backup"}
                    </span>
                    <span className="text-xs text-gray-500">{formatDate(backup.createdAt || backup.modifiedAt)}</span>
                    {backup.verified ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-green-700">
                        <FiCheckCircle className="w-3.5 h-3.5" /> Verified
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-red-600">
                        <FiXCircle className="w-3.5 h-3.5" /> Not verified{(backup.issues || []).length ? ` (${backup.issues.join(", ")})` : ""}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-gray-500 mt-0.5">
                    {backup.companyName ? `${backup.companyName} · ` : ""}
                    App {backup.appVersion || "—"} · PostgreSQL {backup.serverVersion || "—"} · {formatBytes(backup.bytes)}
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => onVerify(backup.name)}
                    disabled={!isElectronEnv || busyAny}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-300 text-amber-800 text-xs font-medium hover:bg-amber-50 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <FiShield className="w-3.5 h-3.5" />
                    {busy === `verify:${backup.name}` ? "Verifying…" : "Verify"}
                  </button>
                  <button
                    onClick={() => setConfirmingName(backup.name)}
                    disabled={!isElectronEnv || !bundledActive || busyAny || !backup.verified}
                    title={backup.verified ? "Restore this backup" : "Only verified backups can be restored"}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    Restore
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

export default DatabaseBackupPanel;
