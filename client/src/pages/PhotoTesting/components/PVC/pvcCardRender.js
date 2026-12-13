import {
  formatCompanyAddress,
  resolvePrintCompany,
} from '../../../../lib/companyBranding';
import { PVC_W, PVC_H, PVC_HEADER, PVC_LEFT, PVC_PHOTO, pctToPx } from './pvcLayout';
import { formatDate, formatWeight, getXrfText } from './pvcFormat';

export { PVC_W, PVC_H, PVC_ASPECT } from './pvcLayout';

// Export resolution + JPEG quality. Scale 2 → 2032×1276 px (≈600 DPI at 86×54 mm).
const EXPORT_SCALE = 2;
const EXPORT_QUALITY = 1;

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load image'));
    img.src = src;
  });
}

// ── HEADER (logo · company · subtitle · address) ──────────────────────────
function renderHeader(ctx, logoImg, company) {
  const L = PVC_HEADER;
  const companyAddress = formatCompanyAddress(company);

  if (logoImg) {
    const logo = pctToPx(L.logo.left, L.logo.top);
    const logoW = (L.logo.width / 100) * PVC_W;
    const logoH = (L.logo.height / 100) * PVC_H;
    const lr = logoImg.width / logoImg.height || 1;
    let dw = logoW;
    let dh = logoH;
    if (dw / dh > lr) dw = dh * lr;
    else dh = dw / lr;
    ctx.drawImage(logoImg, logo.x, logo.y, dw, dh);
  }

  // Company name uses the same horizontal gold gradient as the Photo Testing header.
  const companyPos = pctToPx(L.company.left, L.company.top);
  ctx.font = `700 ${L.company.size}px Poppins, sans-serif`;
  const companyW = ctx.measureText(company.name).width;
  const companyGradient = ctx.createLinearGradient(companyPos.x, 0, companyPos.x + companyW, 0);
  companyGradient.addColorStop(0, L.company.gradient[0]);
  companyGradient.addColorStop(0.5, L.company.gradient[1]);
  companyGradient.addColorStop(1, L.company.gradient[2]);
  ctx.fillStyle = companyGradient;
  ctx.fillText(company.name, companyPos.x, companyPos.y);

  if (company.tagline) {
    ctx.fillStyle = L.subtitle.color;
    ctx.font = `700 ${L.subtitle.size}px Poppins, sans-serif`;
    ctx.fillText(company.tagline, pctToPx(L.subtitle.left, L.subtitle.top).x, pctToPx(L.subtitle.left, L.subtitle.top).y);
  }

  if (companyAddress) {
    ctx.fillStyle = L.address.color;
    ctx.font = `700 ${L.address.size}px Poppins, sans-serif`;
    ctx.fillText(companyAddress, pctToPx(L.address.left, L.address.top).x, pctToPx(L.address.left, L.address.top).y);
  }
}

// ── LEFT (data rows) ──────────────────────────────────────────────────────
function renderLeftDetails(ctx, formData) {
  const fd = formData || {};
  const L = PVC_LEFT;

  const labelX = pctToPx(L.labelX, L.top).x;
  const colonX = pctToPx(L.colonX, L.top).x;
  const valueX = pctToPx(L.valueX, L.top).x;
  const rowH = (PVC_H * L.rowHeightPct) / 100;
  let rowY = pctToPx(L.left, L.top).y;

  const rows = [
    { label: 'T.No', value: fd.tokenNo || fd.token_no || 'N/A', size: L.sizes.default, color: L.colors.value },
    { label: 'Date', value: formatDate(fd.date), size: L.sizes.default, color: L.colors.value },
    { label: 'Name', value: fd.name || 'N/A', size: L.sizes.default, color: L.colors.value },
    { label: 'Product', value: fd.sample || fd.product || 'N/A', size: L.sizes.default, color: L.colors.value },
    { label: 'Weight', value: formatWeight(fd.weight), size: L.sizes.default, color: L.colors.value },
    { label: 'GOLD', value: fd.goldFineness || fd.gold_fineness || '0.00', size: L.sizes.gold, color: L.colors.gold },
    { label: 'Karat', value: fd.karat || '0.00', size: L.sizes.karat, color: L.colors.karat },
    { label: 'Remark', value: fd.remarks || fd.remark || '-', size: L.sizes.remark, color: L.colors.remark },
  ];

  rows.forEach((r) => {
    const isGold = r.label === 'GOLD';
    const isRed = r.label === 'Karat' || r.label === 'Remark';
    const labelColor = isGold ? L.colors.gold : isRed ? r.color : L.colors.label;
    const labelSize = isGold ? L.sizes.gold : L.sizes.default;
    const weight = isGold ? L.weights.gold : L.weights.default;

    ctx.fillStyle = labelColor;
    ctx.font = `${weight} ${labelSize}px Poppins, sans-serif`;
    ctx.fillText(r.label, labelX, rowY);
    ctx.fillText(':', colonX, rowY);

    ctx.fillStyle = r.color;
    ctx.font = `${weight} ${r.size}px Poppins, sans-serif`;
    ctx.fillText(String(r.value), valueX, rowY);
    rowY += rowH;
  });
}

// ── PHOTO (right area + XRF caption) ──────────────────────────────────────
async function renderPhoto(ctx, formData, photoDataUrl, photoTransform) {
  const P = PVC_PHOTO;
  const origin = pctToPx(P.left, P.top);
  const photoX = origin.x;
  const photoY = origin.y;
  const photoMaxW = (P.width / 100) * PVC_W;
  const photoMaxH = (P.height / 100) * PVC_H;

  if (photoDataUrl) {
    try {
      const img = await loadImage(photoDataUrl);
      const { userScale = 1, panX = 0, panY = 0 } = photoTransform || {};
      const ir = img.width / img.height;
      const pr = photoMaxW / photoMaxH;
      let baseW;
      let baseH;
      if (ir > pr) {
        baseW = photoMaxW;
        baseH = photoMaxW / ir;
      } else {
        baseH = photoMaxH;
        baseW = photoMaxH * ir;
      }
      const drawW = baseW * userScale;
      const drawH = baseH * userScale;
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
      // ignore unreadable photo
    }
  }

  ctx.fillStyle = P.xrfColor;
  ctx.font = `700 ${P.xrfSize}px Poppins, sans-serif`;
  ctx.textAlign = 'center';
  ctx.fillText(getXrfText(formData), photoX + photoMaxW / 2, photoY + photoMaxH + P.xrfGap);
  ctx.textAlign = 'left';
}

/**
 * Render full PVC card (matches reference layout) to JPEG blob.
 * Logical layout is 1016×638; exported at EXPORT_SCALE for print quality.
 */
export async function renderPvcCardToBlob(photoDataUrl, formData, photoTransform, company = null) {
  const printCompany = resolvePrintCompany(company);
  const canvas = document.createElement('canvas');
  canvas.width = PVC_W * EXPORT_SCALE;
  canvas.height = PVC_H * EXPORT_SCALE;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not create canvas context');
  ctx.scale(EXPORT_SCALE, EXPORT_SCALE);

  // Make sure Poppins is ready before measuring/drawing text on the canvas.
  if (typeof document !== 'undefined' && document.fonts) {
    try {
      await Promise.all([
        document.fonts.load('700 80px Poppins'),
        document.fonts.load('700 76px Poppins'),
        document.fonts.load('700 52px Poppins'),
        document.fonts.load('700 46px Poppins'),
        document.fonts.load('700 38px Poppins'),
        document.fonts.load('700 36px Poppins'),
        document.fonts.load('700 33px Poppins'),
        document.fonts.load('500 33px Poppins'),
        document.fonts.load('700 29px Poppins'),
        document.fonts.load('700 26px Poppins'),
        document.fonts.load('700 21px Poppins'),
        document.fonts.ready,
      ]);
    } catch {
      // fall through with the fallback font
    }
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, PVC_W, PVC_H);
  ctx.textBaseline = 'top';

  let logoImg = null;
  try {
    logoImg = await loadImage(printCompany.logo);
  } catch {
    logoImg = null;
  }

  renderHeader(ctx, logoImg, printCompany);
  renderLeftDetails(ctx, formData);
  await renderPhoto(ctx, formData, photoDataUrl, photoTransform);

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Failed to export JPEG'))),
      'image/jpeg',
      EXPORT_QUALITY
    );
  });
}
