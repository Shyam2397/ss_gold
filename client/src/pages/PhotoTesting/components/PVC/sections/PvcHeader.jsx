import { formatCompanyAddress } from '../../../../../lib/companyBranding';
import { PVC_HEADER } from '../pvcLayout';

// HEADER area: logo · company name · subtitle · address
export default function PvcHeader({ scale, company }) {
  const L = PVC_HEADER;
  const fsz = (n) => `${Math.max(6, n * scale)}px`;
  const companyAddress = formatCompanyAddress(company);
  const companyMaxPct = company.tagline
    ? L.subtitle.left - L.company.left - 1.5
    : 100 - L.company.left - 2;
  const subtitleMaxPct = 100 - L.subtitle.left - 2;
  const addressMaxPct = 100 - L.address.left - 2;

  return (
    <>
      <img
        src={company.logo}
        alt={company.name}
        className="absolute object-contain object-left-top"
        style={{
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
          fontSize: fsz(L.company.size),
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
        {company.name}
      </div>
      {company.tagline ? (
        <div
          className="absolute overflow-hidden font-bold"
          title={company.tagline}
          style={{
            left: `${L.subtitle.left}%`,
            top: `${L.subtitle.top}%`,
            width: `${subtitleMaxPct}%`,
            color: L.subtitle.color,
            fontSize: fsz(L.subtitle.size),
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {company.tagline}
        </div>
      ) : null}
      {companyAddress ? (
        <div
          className="absolute overflow-hidden font-bold"
          title={companyAddress}
          style={{
            left: `${L.address.left}%`,
            top: `${L.address.top}%`,
            width: `${addressMaxPct}%`,
            color: L.address.color,
            fontSize: fsz(L.address.size),
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {companyAddress}
        </div>
      ) : null}
    </>
  );
}
