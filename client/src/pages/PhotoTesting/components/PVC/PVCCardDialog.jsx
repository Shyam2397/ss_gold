import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FiX, FiZoomIn, FiZoomOut, FiRefreshCw, FiMaximize2, FiDownload } from 'react-icons/fi';
import { useCompanyDetails } from '../../../../context/CompanyDetailsContext';
import { resolvePrintCompany } from '../../../../lib/companyBranding';
import { PVC_W, PVC_H, PVC_ASPECT, PVC_FONT } from './pvcLayout';
import { getXrfText } from './pvcFormat';
import { renderPvcCardToBlob } from './pvcCardRender';
import PvcHeader from './sections/PvcHeader';
import PvcLeftDetails from './sections/PvcLeftDetails';
import PvcPhoto from './sections/PvcPhoto';

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

export default function PVCCardDialog({ open, photoUrl, formData, onClose }) {
  const [userScale, setUserScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState(null);
  const { companyDetails } = useCompanyDetails();
  const printCompany = useMemo(() => resolvePrintCompany(companyDetails), [companyDetails]);
  const dragRef = useRef(null);
  const previewRef = useRef(null);
  const [previewSize, setPreviewSize] = useState({ w: 0, h: 0 });

  useEffect(() => {
    if (!open) return undefined;
    const el = previewRef.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(() => setPreviewSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setPreviewSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [open]);

  const resetView = useCallback(() => {
    setUserScale(1);
    setPan({ x: 0, y: 0 });
    setError(null);
  }, []);

  useEffect(() => {
    if (open) resetView();
  }, [open, resetView]);

  const handlePointerDown = useCallback(
    (e) => {
      if (!photoUrl) return;
      dragRef.current = { startX: e.clientX, startY: e.clientY, pan: { ...pan } };
      e.currentTarget.setPointerCapture?.(e.pointerId);
    },
    [photoUrl, pan]
  );

  const handlePointerMove = useCallback((e) => {
    const d = dragRef.current;
    if (!d) return;
    setPan({ x: d.pan.x + (e.clientX - d.startX), y: d.pan.y + (e.clientY - d.startY) });
  }, []);

  const handlePointerUp = useCallback((e) => {
    dragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      /* ignore */
    }
  }, []);

  const handleExport = useCallback(async () => {
    setExporting(true);
    setError(null);
    try {
      const scaleX = PVC_W / Math.max(1, previewSize.w || 1);
      const scaleY = PVC_H / Math.max(1, previewSize.h || 1);
      const avgScale = (scaleX + scaleY) / 2;
      const exportPanX = pan.x * avgScale;
      const exportPanY = pan.y * avgScale;

      const blob = await renderPvcCardToBlob(photoUrl || null, formData || {}, {
        userScale,
        panX: exportPanX,
        panY: exportPanY,
      }, printCompany);
      const tokenNo = String(formData?.tokenNo || formData?.token_no || '').trim();
      const safeToken = tokenNo.replace(/[\\/:*?"<>|]/g, '-');
      const fileName = safeToken ? `pvc-${safeToken}.jpg` : 'pvc-card-86x54.jpg';
      const bridge = typeof window !== 'undefined' ? window.electron || window.electronAPI : null;
      if (bridge && typeof bridge.saveImage === 'function') {
        const buffer = await blob.arrayBuffer();
        const res = await bridge.saveImage({
          buffer,
          defaultPath: fileName,
          filters: [{ name: 'JPEG Image', extensions: ['jpg', 'jpeg'] }],
        });
        if (res && !res.success && !res.canceled) setError(res.error || 'Export failed.');
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
      }
    } catch (e) {
      setError(e?.message || 'Export failed. Please try again.');
    } finally {
      setExporting(false);
    }
  }, [photoUrl, formData, userScale, pan, previewSize, printCompany]);

  if (!open) return null;
  const fd = formData || {};
  const cardScale = previewSize.w > 0 ? previewSize.w / PVC_W : 0.45;
  const photoHandlers = {
    onPointerDown: handlePointerDown,
    onPointerMove: handlePointerMove,
    onPointerUp: handlePointerUp,
    onPointerLeave: handlePointerUp,
  };

  const modal = (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/60 p-2 sm:p-4" onClick={onClose}>
      <div
        className="flex w-full max-w-6xl flex-col overflow-hidden rounded-xl bg-white shadow-2xl"
        style={{ maxHeight: 'calc(100dvh - 16px)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2.5 sm:px-5">
          <div>
            <h3 className="text-base font-semibold text-slate-800 sm:text-lg">PVC Card Template</h3>
            <p className="text-xs text-slate-500">86 × 54 mm (landscape) · 1016 × 638 px · JPEG 300 DPI</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-700" aria-label="Close">
            <FiX size={20} />
          </button>
        </div>

        <div className="flex flex-1 flex-col gap-3 overflow-auto p-2 sm:flex-row sm:p-3">
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center">
            <div
              ref={previewRef}
              className="relative overflow-hidden rounded-lg border border-slate-300 bg-white"
              style={{
                aspectRatio: `${PVC_ASPECT}`,
                width: `min(100%, calc(74vh * ${PVC_ASPECT}))`,
                maxHeight: '74vh',
              }}
            >
              {/* Card is composed of the three working areas */}
              <div className="absolute inset-0" style={{ fontFamily: PVC_FONT }}>
                <PvcHeader scale={cardScale} company={printCompany} />
                <PvcLeftDetails formData={fd} scale={cardScale} />
                <PvcPhoto
                  photoUrl={photoUrl}
                  pan={pan}
                  userScale={userScale}
                  handlers={photoHandlers}
                  xrfText={getXrfText(fd)}
                  scale={cardScale}
                />
              </div>
            </div>
            <p className="mt-2 text-[11px] text-slate-400">Drag photo to reposition · Zoom controls</p>
          </div>

          <div className="w-full shrink-0 sm:w-64">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <p className="mb-2.5 text-xs font-semibold uppercase tracking-wide text-slate-500">Photo position</p>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => setUserScale((s) => clamp(s - 0.1, 0.5, 4))} disabled={!photoUrl || exporting} className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40" title="Zoom out">
                  <FiZoomOut size={18} />
                </button>
                <span className="min-w-[56px] text-center text-sm font-medium tabular-nums text-slate-700">{Math.round(userScale * 100)}%</span>
                <button type="button" onClick={() => setUserScale((s) => clamp(s + 0.1, 0.5, 4))} disabled={!photoUrl || exporting} className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40" title="Zoom in">
                  <FiZoomIn size={18} />
                </button>
                <button type="button" onClick={resetView} disabled={!photoUrl || exporting} className="ml-auto flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40" title="Fit">
                  <FiMaximize2 size={14} /> Fit
                </button>
              </div>
              <button type="button" onClick={resetView} disabled={!photoUrl || exporting} className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40">
                <FiRefreshCw size={14} /> Reset
              </button>
              {error && <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}
              <div className="mt-4 border-t border-slate-200 pt-3">
                <button type="button" onClick={handleExport} disabled={exporting} className="flex w-full items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-amber-600 to-yellow-500 px-4 py-2.5 text-sm font-semibold text-white shadow hover:from-amber-700 hover:to-yellow-600 disabled:opacity-50">
                  {exporting ? (
                    <>
                      <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" /> Exporting…
                    </>
                  ) : (
                    <>
                      <FiDownload size={16} /> Export JPEG
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
  return createPortal(modal, document.body);
}
