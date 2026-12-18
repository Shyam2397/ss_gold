export const PVC_W = 1016;
export const PVC_H = 638;
export const PVC_ASPECT = 86 / 54;

// Poppins is loaded globally in index.css (Google Fonts import).
export const PVC_FONT = "'Poppins', sans-serif";

// Single source of truth for the PVC card design (all values in % of card).
// Split into the three working areas: HEADER, LEFT (data), PHOTO (right).
// Outer edge margins were reduced from 3% to 2%.

export const PVC_COLORS = {
  company: '#D6A406',
  subtitle: '#FF0000',
  address: '#32CD32',
  label: '#476AD2',
  value: '#476AD2',
  goldValue: '#FFD800',
  karatValue: '#FF0000',
  remarkValue: '#FF0000',
  xrf: '#FF0000',
};

export const pctToPx = (pctW, pctH = 0) => ({
  x: (pctW / 100) * PVC_W,
  y: (pctH / 100) * PVC_H,
});

// ── HEADER (logo · company · subtitle · address) ──────────────────────────
export const PVC_HEADER = {
  logo: { left: 0, top: 1, width: 18 , height: 22 },
  company: {
    left: 17,
    top: 4,
    size: 80,
    color: PVC_COLORS.company,
    gradient: ['#D6A406', '#FFD700', '#D6A406'],
  },
  subtitle: { left: 51, top: 8, size: 38, color: PVC_COLORS.subtitle },
  address: { left: 17, top: 15, size: 29, color: PVC_COLORS.address },
};

// Header text width limits (% of card width) shared by the preview and the
// JPEG export so both fit text identically. The company name stops 0.5% before
// the subtitle column; tagline/address keep a 2% right-edge margin.
export const PVC_HEADER_TEXT = {
  companyMaxPct: (hasTagline) =>
    hasTagline
      ? PVC_HEADER.subtitle.left - PVC_HEADER.company.left - 0.5
      : 100 - PVC_HEADER.company.left - 2,
  subtitleMaxPct: 100 - PVC_HEADER.subtitle.left - 2,
  addressMaxPct: 100 - PVC_HEADER.address.left - 2,
  companyMinSize: 40,
};

// ── LEFT (data rows) ──────────────────────────────────────────────────────
// labelX / colonX / valueX are absolute card percentages, so columns line up
// in both the preview and the exported canvas.
export const PVC_LEFT = {
  left: 2,
  top: 25,
  width: 48,
  labelX: 2,
  colonX: 15.2,
  valueX: 17,
  rowHeightPct: 9.5,
  sizes: { default: 33, gold: 46, karat: 33, remark: 33 },
  weights: { default: 500, gold: 700 },
  colors: {
    label: PVC_COLORS.label,
    value: PVC_COLORS.value,
    gold: PVC_COLORS.goldValue,
    karat: PVC_COLORS.karatValue,
    remark: PVC_COLORS.remarkValue,
  },
};

// ── PHOTO (right area + XRF caption) ──────────────────────────────────────
export const PVC_PHOTO = {
  left: 52,
  top: 22,
  width: 44,
  height: 72,
  xrfGap: 8,
  xrfSize: 21,
  xrfColor: PVC_COLORS.xrf,
};
