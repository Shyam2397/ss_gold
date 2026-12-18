import { useCallback, useEffect, useMemo, useState } from 'react';

export const ZOOM_LEVELS = [2, 3, 4, 5, 6, 8, 10];
export const DEFAULT_ZOOM = 2;
export const DEFAULT_MAGNIFIER_SIZE = 160;
export const DEFAULT_HIGHLIGHT_SIZE = 34;
export const MAGNIFIER_SIZE_LIMITS = { min: 90, max: 260 };
export const HIGHLIGHT_SIZE_LIMITS = { min: 14, max: 80 };

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

/**
 * Owns the jewellery spot-highlight + circular magnifier state for a photo.
 * Selection is stored as normalized (0..1) image coordinates so it stays
 * accurate across photo scaling and never mutates the underlying image.
 */
export function useJewelleryMagnifier(photoUrl) {
  const [enabled, setEnabled] = useState(false);
  const [selection, setSelection] = useState(null);
  const [zoom, setZoom] = useState(DEFAULT_ZOOM);
  const [magnifierSize, setMagnifierSize] = useState(DEFAULT_MAGNIFIER_SIZE);
  const [highlightSize, setHighlightSize] = useState(DEFAULT_HIGHLIGHT_SIZE);
  const [magnifierPos, setMagnifierPos] = useState(null);
  const [image, setImage] = useState(null);
  // CSS px per natural px of the on-screen preview. Kept here so the print
  // pipeline can reproduce the exact region the user sees.
  const [previewScale, setPreviewScale] = useState(1);
  // Layout size (unscaled CSS px) of the on-screen photo area. Needed to map the
  // container-relative arrows into image space for the printed magnifier.
  const [previewArea, setPreviewArea] = useState({ w: 0, h: 0 });

  // Load the (already displayed) photo into an off-DOM image element so the
  // magnifier can sample real pixels without touching the uploaded file.
  useEffect(() => {
    // The magnifier is strictly manual: any photo change (upload, replace,
    // remove, Studio re-encode) returns it to OFF. It only re-opens via the
    // toggle button.
    setEnabled(false);
    if (!photoUrl) {
      setImage(null);
      setSelection(null);
      setMagnifierPos(null);
      setPreviewScale(1);
      setPreviewArea({ w: 0, h: 0 });
      return undefined;
    }
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (cancelled) return;
      setImage(img);
      setSelection(null);
    };
    img.onerror = () => {
      if (!cancelled) setImage(null);
    };
    img.src = photoUrl;
    return () => {
      cancelled = true;
    };
  }, [photoUrl]);

  const natural = useMemo(() => {
    if (!image) return null;
    const w = image.naturalWidth || image.width;
    const h = image.naturalHeight || image.height;
    return w > 0 && h > 0 ? { w, h } : null;
  }, [image]);

  const selectSpot = useCallback((nx, ny) => {
    setSelection({ x: clamp(nx, 0, 1), y: clamp(ny, 0, 1) });
  }, []);

  const clearSelection = useCallback(() => setSelection(null), []);
  const resetZoom = useCallback(() => setZoom(DEFAULT_ZOOM), []);
  const toggleEnabled = useCallback(() => setEnabled((value) => !value), []);

  return {
    enabled,
    setEnabled,
    toggleEnabled,
    selection,
    selectSpot,
    clearSelection,
    zoom,
    setZoom,
    resetZoom,
    magnifierSize,
    setMagnifierSize,
    highlightSize,
    setHighlightSize,
    magnifierPos,
    setMagnifierPos,
    previewScale,
    setPreviewScale,
    previewArea,
    setPreviewArea,
    image,
    natural,
  };
}
