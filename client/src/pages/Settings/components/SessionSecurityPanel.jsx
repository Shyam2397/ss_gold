import { useState } from "react";
import { FiClock, FiShield, FiAlertTriangle } from "react-icons/fi";
import { ToggleField, SelectField } from "./fields";
import {
  getIdleConfig,
  saveIdleConfig,
  IDLE_TIMEOUT_OPTIONS,
} from "../../../utils/sessionSecurity";

const TIMEOUT_OPTIONS = IDLE_TIMEOUT_OPTIONS.map((m) => ({
  value: m,
  label: `${m} minutes`,
}));

// Admin-only session security controls. Stored per-device in localStorage
// (same pattern as Preferences) and read live by the idle-timeout hook in
// MainLayout - changes apply to every signed-in window on next check.
const SessionSecurityPanel = () => {
  const [config, setConfig] = useState(() => getIdleConfig());

  const update = (patch) => {
    const next = saveIdleConfig({ ...config, ...patch });
    setConfig(next);
  };

  return (
    <section className="rounded-xl border border-amber-100 bg-white p-5 shadow-sm">
      <div className="mb-4">
        <h3 className="flex items-center gap-2 text-base font-bold text-amber-900">
          <FiShield className="h-5 w-5 text-amber-600" />
          Session security
        </h3>
        <p className="mt-0.5 text-sm text-amber-600">
          Automatically sign out after a period of inactivity. Applies to this device for
          all users. Printing, backup and restore operations are never interrupted - the
          sign-out waits until they finish.
        </p>
      </div>

      <div className="space-y-4">
        <ToggleField
          label="Enable idle sign-out"
          icon={FiClock}
          value={config.enabled}
          onChange={(value) => update({ enabled: value })}
          description="When off, sessions stay signed in until manual logout or token expiry."
        />

        {config.enabled && (
          <div className="max-w-xs">
            <SelectField
              label="Sign out after"
              icon={FiClock}
              value={config.minutes}
              onChange={(value) => update({ minutes: Number(value) })}
              options={TIMEOUT_OPTIONS}
            />
          </div>
        )}

        <div className="flex items-start gap-3 rounded-lg border border-amber-100 bg-amber-50/50 px-4 py-3">
          <FiAlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-500" />
          <p className="text-xs text-amber-700">
            Idle sign-out ends the session and returns to the login screen - it does not
            lock the screen. Anyone at this device would need the password to sign back
            in. Setting is saved on this device only.
          </p>
        </div>
      </div>
    </section>
  );
};

export default SessionSecurityPanel;
