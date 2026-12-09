import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FiX, FiZoomIn, FiZoomOut, FiRefreshCw, FiMaximize2, FiDownload } from 'react-icons/fi';
import logo from '../../../../assets/logo.png';
import { PVC_ASPECT, renderPvcCardToBlob, PVC_W, PVC_H } from './pvcCardRender';

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

const formatDate = (dateString) => {
  if (!dateString) return 'N/A';
  try {
    return new Date(dateString).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: '2-digit' }).replace(/\//g, '-');
  } catch {
    return 'N/A';
  }
};
const formatWeight = (value) => {
  if (value == null || value === '') return '-';
  const num = parseFloat(value);
  return Number.isNaN(num) ? '-' : num.toFixed(3);
};

export default function PVCCardDialog({ open, photoUrl, formData, onClose }) {
  const [userScale, setUserScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState(null);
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
      const previewCardW = previewSize.w || 1;
      const previewCardH = previewSize.h || 1;
      const photoBoxW = previewCardW * 0.42;
      const photoBoxH = previewCardH * 0.65;
      const scaleX = (PVC_W * 0.42) / Math.max(1, photoBoxW);
      const scaleY = (PVC_H * 0.65) / Math.max(1, photoBoxH);
      const avgScale = (scaleX + scaleY) / 2;
      const exportPanX = pan.x * avgScale;
      const exportPanY = pan.y * avgScale;

      const blob = await renderPvcCardToBlob(photoUrl || null, formData || {}, {
        userScale,
        panX: exportPanX,
        panY: exportPanY,
      });
      const bridge = typeof window !== 'undefined' ? window.electron || window.electronAPI : null;
      if (bridge && typeof bridge.saveImage === 'function') {
        const buffer = await blob.arrayBuffer();
        const res = await bridge.saveImage({
          buffer,
          defaultPath: 'pvc-card-86x54.jpg',
          filters: [{ name: 'JPEG Image', extensions: ['jpg', 'jpeg'] }],
        });
        if (res && !res.success && !res.canceled) setError(res.error || 'Export failed.');
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'pvc-card-86x54.jpg';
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
  }, [photoUrl, formData, userScale, pan, previewSize]);

  if (!open) return null;
  const fd = formData || {};
  const xrfText = `XRF Accuracy +/-${fd.xrfAccuracy || fd.xrf_accuracy || '0.25'}%`;

  // Scale the preview to the export's 1016px design width so every font size /
  // row height maps 1:1 to pvcCardRender.js (no viewport (vw) dependence).
  const cardScale = previewSize.w > 0 ? previewSize.w / PVC_W : 0.45;
  const fsz = (n) => `${Math.max(6, n * cardScale)}px`;
  const rowH = PVC_H * 0.083 * cardScale;

  // Match render: rows start at y = 26% of card, each row is 8.3% tall
  const rows = [
    { label: 'T.No', value: fd.tokenNo || fd.token_no || 'N/A' },
    { label: 'Date', value: formatDate(fd.date) },
    { label: 'Name', value: fd.name || 'N/A' },
    { label: 'Product', value: fd.sample || fd.product || 'N/A' },
    { label: 'Weight', value: formatWeight(fd.weight) },
    { label: 'GOLD', value: fd.goldFineness || fd.gold_fineness || '0.00', gold: true },
    { label: 'Karat', value: fd.karat || '0.00', karat: true },
    { label: 'Remark', value: fd.remarks || fd.remark || '-', remark: true },
  ];

  const modal = (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/60 p-3 sm:p-6" onClick={onClose}>
      <div
        className="flex w-full max-w-6xl flex-col overflow-hidden rounded-xl bg-white shadow-2xl"
        style={{ maxHeight: 'calc(100dvh - 24px)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 sm:px-6">
          <div>
            <h3 className="text-base font-semibold text-slate-800 sm:text-lg">PVC Card Template</h3>
            <p className="text-xs text-slate-500">86 × 54 mm (landscape) · 1016 × 638 px · JPEG 300 DPI</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-700" aria-label="Close">
            <FiX size={20} />
          </button>
        </div>

        <div className="flex flex-1 flex-col gap-4 overflow-auto p-4 sm:flex-row sm:p-6">
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center">
            <div
              ref={previewRef}
              className="relative overflow-hidden rounded-lg border border-slate-300 bg-white"
              style={{
                aspectRatio: `${PVC_ASPECT}`,
                width: `min(100%, calc(70vh * ${PVC_ASPECT}))`,
                maxHeight: '70vh',
              }}
            >
              <div className="absolute inset-0" style={{ fontFamily: 'Arial, sans-serif' }}>
                {/* Header - mirrors render px/percent positions and sizes */}
                <img
                  src={logo}
                  alt="SS GOLD"
                  className="absolute object-contain object-left-top"
                  style={{ left: '1.5%', top: '3%', width: '14%', height: '17%' }}
                />
                <div className="absolute font-bold leading-none" style={{ left: '15%', top: '5%', color: '#D6A406', fontSize: fsz(52) }}>
                  SS GOLD
                </div>
                <div className="absolute font-bold" style={{ left: '51%', top: '10%', color: '#D60000', fontSize: fsz(32) }}>
                  Computer X-ray Testing
                </div>
                <div className="absolute font-bold" style={{ left: '17%', top: '17%', color: '#159B32', fontSize: fsz(36) }}>
                  59, Main Bazaar, Nilakottai - 624 208
                </div>

                {/* Body: left block at x=3%, y=26%, width 47%; rows 8.3% tall */}
                <div className="absolute" style={{ left: '3%', top: '26%', width: '47%' }}>
                  {rows.map((r) => (
                    <div key={r.label} className="flex items-start font-bold" style={{ height: `${rowH}px`, lineHeight: 1.2 }}>
                      <span style={{ width: '31.9%', flexShrink: 0, color: '#476AD2', fontSize: fsz(33) }}>{r.label}</span>
                      <span style={{ width: '3.2%', flexShrink: 0, color: '#476AD2', fontSize: fsz(33) }}>:</span>
                      <span
                        className="truncate"
                        style={{
                          flex: 1,
                          fontSize: r.gold ? fsz(38) : r.karat || r.remark ? fsz(36) : fsz(33),
                          color: r.gold ? '#FFD800' : r.karat || r.remark ? '#D60000' : '#476AD2',
                        }}
                      >
                        {r.value}
                      </span>
                    </div>
                  ))}
                </div>

                {/* Right photo area: X 52.5%, Y 24%, 42% x 65% */}
                <div className="absolute" style={{ left: '52.5%', top: '24%', width: '42%', height: '65%' }}>
                  <div
                    className="relative h-full w-full overflow-hidden bg-white"
                    onPointerDown={handlePointerDown}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                    onPointerLeave={handlePointerUp}
                    style={{ touchAction: 'none', cursor: photoUrl ? 'grab' : 'default' }}
                  >
                    {!photoUrl ? (
                      <div className="flex h-full w-full items-center justify-center text-xs text-slate-400">No photo</div>
                    ) : (
                      <img
                        src={photoUrl}
                        alt="PVC preview"
                        draggable={false}
                        className="max-w-none select-none"
                        style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'contain',
                          transform: `translate(${pan.x}px, ${pan.y}px) scale(${userScale})`,
                          transformOrigin: 'center center',
                        }}
                      />
                    )}
                  </div>
                  <div
                    className="absolute right-0 whitespace-nowrap font-bold text-[#D60000]"
                    style={{ top: '100%', marginTop: `${8 * cardScale}px`, fontSize: fsz(31), lineHeight: 1.2 }}
                  >
                    {xrfText}
                  </div>
                </div>
              </div>
            </div>
            <p className="mt-2 text-[11px] text-slate-400">Drag photo to reposition · Zoom controls</p>
          </div>

          <div className="w-full shrink-0 sm:w-72">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
              <p className="mb-3 text-xs font-semibold uppercase tracking-wide text-slate-500">Photo position</p>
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
              <div className="mt-5 border-t border-slate-200 pt-4">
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
