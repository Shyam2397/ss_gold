import { useEffect, useState } from "react";

// Read-only view of the license state owned by the Electron main process.
// The renderer never validates or stores license data itself - it only
// displays what `license-status` returns (see main/licenseGate.js).
export const useLicenseStatus = () => {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        if (window.electron && typeof window.electron.getLicenseStatus === "function") {
          const result = await window.electron.getLicenseStatus();
          if (!cancelled) setStatus(result && result.ok ? result : { ok: false, message: result?.message || "Could not check license status." });
        } else {
          // Browser/dev-server context: there is no license engine to query.
          if (!cancelled) setStatus({ available: false });
        }
      } catch (error) {
        console.warn("Failed to load license status:", error);
        if (!cancelled) setStatus({ ok: false, message: "Could not check license status." });
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return { status, loading };
};
