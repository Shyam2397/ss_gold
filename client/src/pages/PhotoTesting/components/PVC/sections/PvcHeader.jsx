import { useEffect, useMemo, useState } from 'react';
import { FALLBACK_COMPANY_LOGO, formatCompanyAddress } from '../../../../../lib/companyBranding';
import { PVC_HEADER, PVC_HEADER_TEXT, PVC_W } from '../pvcLayout';
import { fitCanvasText } from '../pvcTextFit';

// Offscreen canvas used only for text measurement, so the preview applies the
// exact same shrink-then-ellipsis fitting as the JPEG export.
let measureCtx = null;
const getMeasureCtx = () => {
  if (!measureCtx && typeof document !== 'undefined') {
    measureCtx = document.createElement('canvas').getContext('2d');
  }
  return measureCtx;
};

// HEADER area: logo · company name · subtitle · address
export default function PvcHeader({ scale, company }) {
  const L = PVC_HEADER;
  const T = PVC_HEADER_TEXT;
  const fsz = (n) => `${Math.max(6, n * scale)}px`;
  const companyAddress = formatCompanyAddress(company);

  // If the saved logo fails to load, fall back to the bundled SS GOLD logo
  // (matching the exported card). Hide the image only if that also fails.
  const [logoSrc, setLogoSrc] = useState(company.logo);
  const [logoFailed, setLogoFailed] = useState(false);
  useEffect(() => {
    setLogoSrc(company.logo);
    setLogoFailed(false);
  }, [company.logo]);
  const handleLogoError = () => {
    if (logoSrc !== FALLBACK_COMPANY_LOGO) setLogoSrc(FALLBACK_COMPANY_LOGO);
    else setLogoFailed(true);
  };

  const fits = useMemo(() => {
    const ctx = getMeasureCtx();
    if (!ctx) return null;
    return {
      company: fitCanvasText(ctx, company.name, (T.companyMaxPct(Boolean(company.tagline)) / 100) * PVC_W, {
        size: L.company.size,
        weight: 700,
        minSize: T.companyMinSize,
      }),
      subtitle: company.tagline
        ? fitCanvasText(ctx, company.tagline, (T.subtitleMaxPct / 100) * PVC_W, {
            size: L.subtitle.size,
            weight: 700,
          })
        : null,
      address: companyAddress
        ? fitCanvasText(ctx, companyAddress, (T.addressMaxPct / 100) * PVC_W, {
            size: L.address.size,
            weight: 700,
          })
        : null,
    };
  }, [company.name, company.tagline, companyAddress]);

  const companyMaxPct = T.companyMaxPct(Boolean(company.tagline));

  return (
    <>
      <img
        src={logoSrc}
        alt={company.name}
        onError={handleLogoError}
        className="absolute object-contain object-left-top"
        style={{
          display: logoFailed ? 'none' : undefined,
          left: `${L.logo.left}%`,
          top: `${L.logo.top}%`,
          width: `${L.logo.width}%`,
          height: `${L.logo.height}%`,
        }}
      />
      <div
        className="absolute overflow-hidden font-bold leading-none"
        title={company.name}
        style={{
          left: `${L.company.left}%`,
          top: `${L.company.top}%`,
          width: `${companyMaxPct}%`,
          fontSize: fsz(fits?.company.fontSize ?? L.company.size),
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          background: `linear-gradient(90deg, ${L.company.gradient[0]} 0%, ${L.company.gradient[1]} 50%, ${L.company.gradient[2]} 100%)`,
          WebkitBackgroundClip: 'text',
          backgroundClip: 'text',
          WebkitTextFillColor: 'transparent',
          color: 'transparent',
        }}
      >
        {fits?.company.text ?? company.name}
      </div>
      {company.tagline ? (
        <div
          className="absolute overflow-hidden font-bold"
          title={company.tagline}
          style={{
            left: `${L.subtitle.left}%`,
            top: `${L.subtitle.top}%`,
            width: `${T.subtitleMaxPct}%`,
            color: L.subtitle.color,
            fontSize: fsz(fits?.subtitle?.fontSize ?? L.subtitle.size),
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {fits?.subtitle?.text ?? company.tagline}
        </div>
      ) : null}
      {companyAddress ? (
        <div
          className="absolute overflow-hidden font-bold"
          title={companyAddress}
          style={{
            left: `${L.address.left}%`,
            top: `${L.address.top}%`,
            width: `${T.addressMaxPct}%`,
            color: L.address.color,
            fontSize: fsz(fits?.address?.fontSize ?? L.address.size),
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {fits?.address?.text ?? companyAddress}
        </div>
      ) : null}
    </>
  );
}
