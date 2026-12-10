import {
  ARROW_W,
  ARROW_H,
  ARROW_VIEWBOX,
  ARROW_COLOR,
  ARROW_PATH,
} from '../../utils/arrowGeometry';

/**
 * Shared canvas rendering for the Jewellery Spot magnifier.
 *
 * Used by the on-screen circular magnifier AND by the print/export pipeline so
 * both draw from the same source pixels with identical geometry. Nothing here
 * mutates the uploaded photo.
 */

// Arrow glyph dimensions taken from the single source of truth (viewBox units).
const [ARROW_VB_W, ARROW_VB_H] = ARROW_VIEWBOX.split(' ').slice(2).map(Number);

/** Displayed scale (CSS px per natural px) of the object-contain preview. */
export function computePreviewScale({ areaW, areaH, photoScale = 1, natural }) {
  if (!areaW || !areaH || !natural || !natural.w || !natural.h) return 1;
  const ir = natural.w / natural.h;
  const elW = areaW * photoScale;
  const elH = areaH * photoScale;
  const contentW = elW / elH > ir ? elH * ir : elW;
  const scale = contentW / natural.w;
  return scale > 0 ? scale : 1;
}

/**
 * Convert arrows stored as fractions (0..1) of the photo *container* into
 * fractions (0..1) of the *image content*. This accounts for object-contain
 * letterboxing and the preview scale, so the magnifier can place each arrow at
 * the same point it occupies over the real photo. No arrow is added or removed.
 */
export function mapArrowsToImage({ arrows = [], areaW, areaH, natural, previewScale = 1 }) {
  if (!arrows.length || !areaW || !areaH || !natural || !natural.w || !natural.h) {
    return [];
  }
  const ps = previewScale > 0 ? previewScale : 1;
  const contentW = natural.w * ps;
  const contentH = natural.h * ps;
  const left = (areaW - contentW) / 2;
  const top = (areaH - contentH) / 2;
  return arrows.map((arrow) => ({
    x: (arrow.x * areaW - left) / contentW,
    y: (arrow.y * areaH - top) / contentH,
    angle: arrow.angle || 0,
  }));
}

/**
 * Draw the magnified spot into `ctx`. The context is expected to be in
 * `drawSize` units (callers apply any device-pixel-ratio transform first).
 *
 * - `displaySize` is how big the circle appears on screen; it defines how much
 *   of the image is shown (region = displaySize / (previewScale * zoom)).
 * - `drawSize` is the output resolution; larger = crisper print.
 * - `arrows` are optional { x, y, angle } in image-content coordinates (see
 *   `mapArrowsToImage`). They are transformed with the exact same region/zoom as
 *   the photo, so any arrow inside the selected area appears inside the circle
 *   at its correct position and orientation.
 */
export function drawMagnifier(
  ctx,
  {
    image,
    natural,
    selection,
    zoom = 2,
    previewScale = 1,
    displaySize = 160,
    drawSize = 160,
    arrows = [],
  }
) {
  const size = drawSize;
  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
  ctx.clip();
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, size, size);

  if (image && natural && selection) {
    const ps = previewScale > 0 ? previewScale : 1;
    const maxRegion = Math.max(natural.w, natural.h);
    const region = Math.min(displaySize / (ps * zoom), maxRegion);
    const sx = selection.x * natural.w - region / 2;
    const sy = selection.y * natural.h - region / 2;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, sx, sy, region, region, 0, 0, size, size);

    // Re-draw the existing pointer arrows that fall inside the magnified region,
    // using the same natural-pixel -> circle transform as the photo. Only arrows
    // physically inside the circle survive the clip.
    if (arrows.length && typeof Path2D !== 'undefined') {
      const previewToOut = size / (ps * region);
      // Match the browser's default SVG "xMidYMid meet": fit the viewBox inside
      // a box of the arrow's on-screen size and centre the glyph in that box.
      const boxW = ARROW_W * previewToOut;
      const boxH = ARROW_H * previewToOut;
      const k = Math.min(boxW / ARROW_VB_W, boxH / ARROW_VB_H);
      if (k > 0) {
        const arrowPath = new Path2D(ARROW_PATH);
        for (const arrow of arrows) {
          const outX = ((arrow.x * natural.w - sx) / region) * size;
          const outY = ((arrow.y * natural.h - sy) / region) * size;
          ctx.save();
          ctx.translate(outX, outY);
          ctx.rotate(((arrow.angle || 0) * Math.PI) / 180);
          ctx.scale(k, k);
          ctx.translate(-ARROW_VB_W / 2, -ARROW_VB_H / 2);
          ctx.fillStyle = ARROW_COLOR;
          ctx.fill(arrowPath);
          ctx.restore();
        }
      }
    }

    const t = size * 0.045;
    ctx.strokeStyle = 'rgba(255, 215, 0, 0.9)';
    ctx.lineWidth = Math.max(1, size * 0.008);
    ctx.beginPath();
    ctx.moveTo(size / 2 - t, size / 2);
    ctx.lineTo(size / 2 + t, size / 2);
    ctx.moveTo(size / 2, size / 2 - t);
    ctx.lineTo(size / 2, size / 2 + t);
    ctx.stroke();
  }

  ctx.restore();
}

/** High-resolution PNG data URL of the circular magnified spot. */
export function magnifierToDataURL(opts) {
  if (typeof document === 'undefined') return null;
  const drawSize = Math.max(160, Math.round(opts.drawSize || 600));
  const canvas = document.createElement('canvas');
  canvas.width = drawSize;
  canvas.height = drawSize;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  drawMagnifier(ctx, { ...opts, drawSize });
  return canvas.toDataURL('image/png');
}

/**
 * Full original photo with the circular spot highlight baked in, at print
 * resolution (longest side capped). Returns a JPEG data URL.
 */
export function originalWithHighlightToDataURL({
  image,
  natural,
  selection,
  previewScale = 1,
  highlightSize = 34,
  maxSide = 1800,
}) {
  if (typeof document === 'undefined' || !image || !natural || !natural.w || !natural.h) {
    return null;
  }
  const k = Math.min(1, maxSide / Math.max(natural.w, natural.h));
  const w = Math.max(1, Math.round(natural.w * k));
  const h = Math.max(1, Math.round(natural.h * k));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, w, h);

  if (selection) {
    const ps = previewScale > 0 ? previewScale : 1;
    const naturalDiameter = Math.min(
      highlightSize / ps,
      Math.min(natural.w, natural.h) * 0.3
    );
    const r = Math.max(2, (naturalDiameter / 2) * k);
    const cx = selection.x * w;
    const cy = selection.y * h;
    const ring = Math.max(2, w * 0.016);

    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255, 215, 0, 0.16)';
    ctx.fill();

    // Dark halo for contrast on light jewellery, then the gold ring.
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.lineWidth = ring * 1.7;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.35)';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.lineWidth = ring;
    ctx.strokeStyle = '#FFD700';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(1, ring * 0.9), 0, Math.PI * 2);
    ctx.fillStyle = '#FFD700';
    ctx.fill();
  }

  return canvas.toDataURL('image/jpeg', 0.92);
}
