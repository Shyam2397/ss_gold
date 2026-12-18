import { FiCheckCircle, FiClock, FiShield, FiAlertTriangle } from "react-icons/fi";
import { useLicenseStatus } from "../hooks/useLicenseStatus";

// The license engine only ever issues LICENSE_TYPE "lifetime" licenses
// (enforced by payload validation in main/license.js), so an activated
// license is always a lifetime license.
const LICENSE_TYPE_LABEL = "Lifetime";

const maskLicenseId = (id) => {
  if (!id) return "—";
  const value = String(id);
  if (value.length <= 4) return "••••";
  return `••••${value.slice(-4)}`;
};

const shortDeviceId = (hash) => {
  if (!hash) return null;
  return `${String(hash).slice(0, 8)}…`;
};

const statusView = (status) => {
  if (!status.required) {
    return {
      badge: "Development Mode",
      badgeClass: "bg-slate-100 text-slate-600 ring-slate-200",
      icon: FiClock,
      iconClass: "text-slate-500",
      title: "License check not enforced",
      description:
        "This build is running in development mode, so license activation is not required. License details will appear here in the installed application.",
    };
  }
  if (status.licensed) {
    return {
      badge: "Activated",
      badgeClass: "bg-emerald-50 text-emerald-700 ring-emerald-200",
      icon: FiCheckCircle,
      iconClass: "text-emerald-600",
      title: "License activated",
      description: "This installation is activated with a valid SS Gold license.",
    };
  }
  const invalid = status.code && status.code !== "no-license-file";
  return {
    badge: invalid ? "Invalid" : "Not Activated",
    badgeClass: invalid ? "bg-red-50 text-red-700 ring-red-200" : "bg-amber-50 text-amber-700 ring-amber-200",
    icon: invalid ? FiAlertTriangle : FiClock,
    iconClass: invalid ? "text-red-500" : "text-amber-500",
    title: invalid ? "License problem detected" : "No license activated",
    description: status.message || "This installation does not have a valid license.",
  };
};

const Field = ({ label, children }) => (
  <div className="flex items-start justify-between gap-4 py-2.5 border-b border-amber-50 last:border-b-0">
    <span className="text-sm text-amber-700 flex-shrink-0">{label}</span>
    <span className="text-sm font-semibold text-amber-950 text-right break-words">{children}</span>
  </div>
);

const LicensePanel = () => {
  const { status, loading } = useLicenseStatus();

  return (
    <div id="license-settings-panel" role="tabpanel" className="animate-slideIn">
      <div className="rounded-xl border border-amber-100 bg-white p-5 shadow-sm">
        <div className="mb-5 flex items-start gap-4">
          <div className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-amber-500 to-yellow-500 shadow-sm">
            <FiShield className="h-6 w-6 text-white" />
          </div>
          <div className="min-w-0">
            <h2 className="text-lg font-bold text-amber-900">License &amp; Activation</h2>
            <p className="text-sm leading-6 text-amber-700">
              Commercial license information for this installation. License verification is
              performed by the application; this panel is read-only.
            </p>
          </div>
        </div>

        {loading ? (
          <div className="rounded-lg border border-amber-100 bg-amber-50/50 px-4 py-6 text-center text-sm text-amber-600">
            Checking license status…
          </div>
        ) : !status || status.available === false ? (
          <div className="rounded-lg border border-amber-100 bg-amber-50/50 px-4 py-6 text-center text-sm text-amber-700">
            License status is only available in the installed desktop application.
          </div>
        ) : status.ok === false ? (
          <div className="rounded-lg border border-red-100 bg-red-50 px-4 py-4 text-sm text-red-700">
            {status.message || "Could not check license status."}
          </div>
        ) : (
          (() => {
            const view = statusView(status);
            const StatusIcon = view.icon;
            return (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-3">
                  <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold ring-1 ring-inset ${view.badgeClass}`}>
                    <StatusIcon className="h-3.5 w-3.5" />
                    {view.badge}
                  </span>
                  <span className="text-sm font-semibold text-amber-900">{view.title}</span>
                </div>
                <p className="text-sm leading-6 text-amber-700">{view.description}</p>

                {status.licensed && status.license && (
                  <div className="rounded-lg border border-amber-200/70 bg-gradient-to-br from-amber-50/80 to-yellow-50/60 p-4">
                    <Field label="Licensed to">{status.license.customerName || "—"}</Field>
                    <Field label="Company">{status.license.companyName || "—"}</Field>
                    <Field label="License type">{LICENSE_TYPE_LABEL}</Field>
                    <Field label="License ID">{maskLicenseId(status.license.licenseId)}</Field>
                    <Field label="Device">This device{shortDeviceId(status.machineHash) ? ` · ID ${shortDeviceId(status.machineHash)}` : ""}</Field>
                    <Field label="Product version">{typeof __APP_VERSION__ !== "undefined" ? `v${__APP_VERSION__}` : "—"}</Field>
                  </div>
                )}

                {!status.licensed && status.required && status.machineHash && (
                  <p className="text-xs text-amber-500">
                    Device ID: {shortDeviceId(status.machineHash)} — licenses are bound to this device.
                  </p>
                )}
              </div>
            );
          })()
        )}
      </div>
    </div>
  );
};

export default LicensePanel;
