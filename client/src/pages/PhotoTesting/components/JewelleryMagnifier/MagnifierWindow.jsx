import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Crosshair, GripVertical, RotateCcw, X } from 'lucide-react';
import {
  ZOOM_LEVELS,
  MAGNIFIER_SIZE_LIMITS,
  HIGHLIGHT_SIZE_LIMITS,
} from './useJewelleryMagnifier';
import { drawMagnifier, mapArrowsToImage } from './magnifierRender';

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

/**
 * Floating, draggable circular magnifier. Renders the source image region under
 * the selected spot at `zoom`× the preview scale, using the real image pixels
 * with high-quality interpolation. Purely an overlay — never mutates the photo.
 */
export default function MagnifierWindow({
  image,
  natural,
  arrows = [],
  selection,
  zoom,
  setZoom,
  magnifierSize,
  setMagnifierSize,
  highlightSize,
  setHighlightSize,
  resetZoom,
  clearSelection,
  enabled,
  setEnabled,
  magnifierPos,
  setMagnifierPos,
  photoAreaRef,
  previewScale = 1,
}) {
  const canvasRef = useRef(null);
  const panelRef = useRef(null);
  const dragRef = useRef(null);

  // Draw the magnified region into the circular canvas.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 3);
    const cssSize = magnifierSize;
    canvas.width = Math.round(cssSize * dpr);
    canvas.height = Math.round(cssSize * dpr);
    canvas.style.width = `${cssSize}px`;
    canvas.style.height = `${cssSize}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const area = photoAreaRef?.current;
    const imageArrows = mapArrowsToImage({
      arrows,
      areaW: area?.clientWidth || 0,
      areaH: area?.clientHeight || 0,
      natural,
      previewScale,
    });
    drawMagnifier(ctx, {
      image,
      natural,
      selection,
      zoom,
      previewScale,
      displaySize: cssSize,
      drawSize: cssSize,
      arrows: imageArrows,
    });
  }, [image, natural, arrows, selection, zoom, magnifierSize, previewScale, photoAreaRef]);

  // Initial placement beside the photo (only when no position yet).
  useEffect(() => {
    if (!enabled || magnifierPos) return;
    const area = photoAreaRef?.current;
    const panelW = panelRef.current?.offsetWidth || magnifierSize + 32;
    const panelH = panelRef.current?.offsetHeight || magnifierSize + 190;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    let x = 16;
    let y = 16;
    if (area) {
      const r = area.getBoundingClientRect();
      // Clear the photo-control column that sits just right of the card.
      x = r.right + 104;
      if (x + panelW > vw - 8) x = Math.max(8, r.left - panelW - 72);
      x = Math.min(Math.max(8, x), Math.max(8, vw - panelW - 8));
      y = r.top + (r.height - panelH) / 2;
      y = Math.min(Math.max(8, y), Math.max(8, vh - panelH - 8));
    }
    setMagnifierPos({ x, y });
  }, [enabled, magnifierPos, magnifierSize, photoAreaRef, setMagnifierPos]);

  if (!enabled || typeof document === 'undefined') return null;

  const startDrag = (event) => {
    if (event.button != null && event.button !== 0) return;
    const pos = magnifierPos || { x: 16, y: 16 };
    dragRef.current = { dx: event.clientX - pos.x, dy: event.clientY - pos.y };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  };

  const onDrag = (event) => {
    if (!dragRef.current) return;
    const panelW = panelRef.current?.offsetWidth || 240;
    const maxX = Math.max(8, window.innerWidth - panelW - 8);
    const maxY = Math.max(8, window.innerHeight - 60);
    setMagnifierPos({
      x: clamp(event.clientX - dragRef.current.dx, 8, maxX),
      y: clamp(event.clientY - dragRef.current.dy, 8, maxY),
    });
  };

  const endDrag = (event) => {
    dragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      /* ignore */
    }
  };

  const panelWidth = Math.max(magnifierSize + 32, 224);

  return createPortal(
    <div
      ref={panelRef}
      className="fixed z-[90] overflow-hidden rounded-2xl border border-amber-200 bg-white/95 shadow-2xl backdrop-blur"
      style={{
        left: magnifierPos?.x ?? -9999,
        top: magnifierPos?.y ?? -9999,
        width: panelWidth,
        visibility: magnifierPos ? 'visible' : 'hidden',
      }}
    >
      <div
        className="flex cursor-grab select-none items-center justify-between gap-2 bg-gradient-to-r from-amber-500 to-yellow-400 px-3 py-1.5 text-white active:cursor-grabbing"
        style={{ touchAction: 'none' }}
        onPointerDown={startDrag}
        onPointerMove={onDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        title="Drag to reposition"
      >
        <span className="flex items-center gap-1.5 text-xs font-semibold">
          <GripVertical className="h-3.5 w-3.5" />
          Magnifier
        </span>
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => setEnabled(false)}
          title="Disable magnifier"
          aria-label="Disable magnifier"
          className="flex h-5 w-5 items-center justify-center rounded-full transition-colors hover:bg-white/25"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex flex-col items-center gap-2 p-3">
        <div
          className="relative overflow-hidden rounded-full border-[3px] border-amber-300 bg-white shadow-[0_0_0_2px_rgba(0,0,0,0.06),0_8px_24px_rgba(15,23,42,0.28)]"
          style={{ width: magnifierSize, height: magnifierSize }}
        >
          <canvas ref={canvasRef} className="block rounded-full" />
          {!selection && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 px-2 text-center text-[10px] font-medium text-gray-500">
              <Crosshair className="h-4 w-4 text-amber-500" />
              Click a spot on the photo
            </div>
          )}
        </div>

        <div className="text-[11px] font-semibold text-amber-900">{zoom}x zoom</div>

        <label className="flex w-full items-center justify-between gap-2 text-[11px] font-medium text-gray-600">
          <span>Zoom level</span>
          <select
            value={zoom}
            onChange={(e) => setZoom(Number(e.target.value))}
            className="rounded-md border border-amber-300 bg-white px-1.5 py-0.5 text-[11px] font-semibold text-amber-900 outline-none focus:border-amber-500"
          >
            {ZOOM_LEVELS.map((level) => (
              <option key={level} value={level}>
                {level}x
              </option>
            ))}
          </select>
        </label>

        <label className="w-full text-[11px] font-medium text-gray-600">
          <span className="flex items-center justify-between">
            <span>Magnifier size</span>
            <span className="tabular-nums text-amber-900">{magnifierSize}px</span>
          </span>
          <input
            type="range"
            min={MAGNIFIER_SIZE_LIMITS.min}
            max={MAGNIFIER_SIZE_LIMITS.max}
            step={2}
            value={magnifierSize}
            onChange={(e) => setMagnifierSize(Number(e.target.value))}
            className="mt-1 w-full accent-amber-600"
          />
        </label>

        <label className="w-full text-[11px] font-medium text-gray-600">
          <span className="flex items-center justify-between">
            <span>Highlight size</span>
            <span className="tabular-nums text-amber-900">{highlightSize}px</span>
          </span>
          <input
            type="range"
            min={HIGHLIGHT_SIZE_LIMITS.min}
            max={HIGHLIGHT_SIZE_LIMITS.max}
            step={1}
            value={highlightSize}
            onChange={(e) => setHighlightSize(Number(e.target.value))}
            className="mt-1 w-full accent-amber-600"
          />
        </label>

        <div className="flex w-full gap-2">
          <button
            type="button"
            onClick={resetZoom}
            className="flex flex-1 items-center justify-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-[11px] font-semibold text-amber-900 transition-colors hover:bg-amber-100"
            title="Reset zoom to 2x"
          >
            <RotateCcw className="h-3 w-3" /> Reset
          </button>
          <button
            type="button"
            onClick={clearSelection}
            disabled={!selection}
            className="flex-1 rounded-md border border-gray-300 bg-gray-50 px-2 py-1 text-[11px] font-semibold text-gray-700 transition-colors hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50"
            title="Clear selection"
          >
            Clear
          </button>
          <button
            type="button"
            onClick={() => setEnabled(false)}
            className="flex-1 rounded-md border border-red-300 bg-red-50 px-2 py-1 text-[11px] font-semibold text-red-700 transition-colors hover:bg-red-100"
            title="Disable magnifier"
          >
            Off
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
