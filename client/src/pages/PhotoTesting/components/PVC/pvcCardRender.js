import logoUrl from '../../../../assets/logo.png';

export const PVC_W = 1016;
export const PVC_H = 638;
export const PVC_ASPECT = 86 / 54;

// Reference-based helpers (percent of card)
const px = (pctW, pctH) => ({
  x: (pctW / 100) * PVC_W,
  y: (pctH / 100) * PVC_H,
});

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load image'));
    img.src = src;
  });
}

const fitText = (ctx, text, maxWidth, baseSize, minSize = 18, fontWeight = '700', fontFamily = 'Arial') => {
  let size = baseSize;
  const str = String(text ?? '');
  while (size > minSize) {
    ctx.font = `${fontWeight} ${size}px ${fontFamily}, sans-serif`;
    if (ctx.measureText(str).width <= maxWidth) return size;
    size -= 1;
  }
  ctx.font = `${fontWeight} ${minSize}px ${fontFamily}, sans-serif`;
  return minSize;
};

/**
 * Render full PVC card (matches reference layout) to JPEG blob at 1016x638.
 */
export async function renderPvcCardToBlob(photoDataUrl, formData, photoTransform) {
  const fd = formData || {};
  const canvas = document.createElement('canvas');
  canvas.width = PVC_W;
  canvas.height = PVC_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not create canvas context');

  // Background
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, PVC_W, PVC_H);

  // Top-left origin for all text so percent positions are the block's top edge
  ctx.textBaseline = 'top';

  // Logo
  let logoImg = null;
  try {
    logoImg = await loadImage(logoUrl);
  } catch {
    logoImg = null;
  }

  // Header positions (percent)
  const logoX = px(3, 3).x;
  const logoY = px(3, 3).y;
  const logoW = PVC_W * 0.14;
  const logoH = PVC_H * 0.17;

  if (logoImg) {
    // preserve aspect
    const lr = logoImg.width / logoImg.height || 1;
    let dw = logoW;
    let dh = logoH;
    if (dw / dh > lr) dw = dh * lr;
    else dh = dw / lr;
    ctx.drawImage(logoImg, logoX, logoY, dw, dh);
  }

  // SS GOLD
  ctx.fillStyle = '#D6A406'; // gold-like
  ctx.font = '700 52px Arial, sans-serif';
  ctx.fillText('SS GOLD', px(17, 5).x, px(17, 5).y);

  // Computer X-ray Testing
  ctx.fillStyle = '#D60000';
  ctx.font = '700 32px Arial, sans-serif';
  ctx.fillText('Computer X-ray Testing', px(51, 10).x, px(51, 10).y);

  // Address
  ctx.fillStyle = '#159B32';
  ctx.font = '700 36px Arial, sans-serif';
  ctx.fillText('59, Main Bazaar, Nilakottai - 624 208', px(17, 17).x, px(17, 17).y);

  // Left details: 47% width, start X 3%, Y 26%
  const leftStartX = px(3, 26).x;
  const labelX = px(3, 26).x;
  const colonX = px(18, 26).x;
  const valueX = px(19.5, 26).x;
  const rowH = PVC_H * 0.083;
  let rowY = px(3, 26).y;

  const rows = [
    { label: 'T.No', value: fd.tokenNo || fd.token_no || 'N/A', color: '#476AD2', size: 33 },
    { label: 'Date', value: formatDate(fd.date), color: '#476AD2', size: 33 },
    { label: 'Name', value: fd.name || 'N/A', color: '#476AD2', size: 33 },
    { label: 'Product', value: fd.sample || fd.product || 'N/A', color: '#476AD2', size: 33 },
    { label: 'Weight', value: formatWeight(fd.weight), color: '#476AD2', size: 33 },
    { label: 'GOLD', value: fd.goldFineness || fd.gold_fineness || '0.00', color: '#FFD800', size: 38 },
    { label: 'Karat', value: fd.karat || '0.00', color: '#D60000', size: 36 },
    { label: 'Remark', value: fd.remarks || fd.remark || '-', color: '#D60000', size: 36 },
  ];

  const valueMaxW = PVC_W * 0.47 - (valueX - leftStartX) - 8;

  rows.forEach((r) => {
    // label
    ctx.fillStyle = '#476AD2';
    ctx.font = '700 33px Arial, sans-serif';
    ctx.fillText(r.label, labelX, rowY);
    // colon
    ctx.fillText(':', colonX, rowY);
    // value
    const size = fitText(ctx, r.value, valueMaxW, r.size, 18, '700', 'Arial');
    ctx.fillStyle = r.color;
    ctx.font = `700 ${size}px Arial, sans-serif`;
    ctx.fillText(String(r.value), valueX, rowY);
    rowY += rowH;
  });

  // Right side photo: X 52.5%, Y 24%, max 42% x 65%
  const photoX = px(52.5, 24).x;
  const photoY = px(52.5, 24).y;
  const photoMaxW = PVC_W * 0.42;
  const photoMaxH = PVC_H * 0.65;

  if (photoDataUrl) {
    try {
      const img = await loadImage(photoDataUrl);
      const { userScale = 1, panX = 0, panY = 0 } = photoTransform || {};
      // contain within photoMaxW x photoMaxH
      const ir = img.width / img.height;
      const pr = photoMaxW / photoMaxH;
      let baseW, baseH;
      if (ir > pr) {
        baseW = photoMaxW;
        baseH = photoMaxW / ir;
      } else {
        baseH = photoMaxH;
        baseW = photoMaxH * ir;
      }
      const drawW = baseW * userScale;
      const drawH = baseH * userScale;
      // center in the photo box area
      const boxCenterX = photoX + photoMaxW / 2;
      const boxCenterY = photoY + photoMaxH / 2;
      const dx = boxCenterX - drawW / 2 + (panX || 0);
      const dy = boxCenterY - drawH / 2 + (panY || 0);

      ctx.save();
      ctx.beginPath();
      ctx.rect(photoX, photoY, photoMaxW, photoMaxH);
      ctx.clip();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, dx, dy, drawW, drawH);
      ctx.restore();
    } catch {
      // ignore
    }
  }

  // XRF Accuracy text under the photo, right aligned
  const xrfText = `XRF Accuracy +/-${fd.xrfAccuracy || fd.xrf_accuracy || '0.25'}%`;
  ctx.fillStyle = '#D60000';
  ctx.font = '700 31px Arial, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(xrfText, photoX + photoMaxW, photoY + photoMaxH + 8);
  ctx.textAlign = 'left';

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Failed to export JPEG'))),
      'image/jpeg',
      0.95
    );
  });
}

function formatDate(dateString) {
  if (!dateString) return 'N/A';
  try {
    return new Date(dateString).toLocaleDateString('en-GB', {
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
    }).replace(/\//g, '-');
  } catch {
    return 'N/A';
  }
}

function formatWeight(value) {
  if (value == null || value === '') return '-';
  const num = parseFloat(value);
  return Number.isNaN(num) ? '-' : num.toFixed(3);
}
