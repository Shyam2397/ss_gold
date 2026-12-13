import { formatCompanyAddress } from '../../../../../lib/companyBranding';
import { PVC_HEADER } from '../pvcLayout';

// HEADER area: logo · company name · subtitle · address
export default function PvcHeader({ scale, company }) {
  const L = PVC_HEADER;
  const fsz = (n) => `${Math.max(6, n * scale)}px`;
  const companyAddress = formatCompanyAddress(company);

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
        className="absolute font-bold leading-none"
        style={{
          left: `${L.company.left}%`,
          top: `${L.company.top}%`,
          fontSize: fsz(L.company.size),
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
          className="absolute font-bold"
          style={{ left: `${L.subtitle.left}%`, top: `${L.subtitle.top}%`, color: L.subtitle.color, fontSize: fsz(L.subtitle.size) }}
        >
          {company.tagline}
        </div>
      ) : null}
      {companyAddress ? (
        <div
          className="absolute font-bold"
          style={{ left: `${L.address.left}%`, top: `${L.address.top}%`, color: L.address.color, fontSize: fsz(L.address.size) }}
        >
          {companyAddress}
        </div>
      ) : null}
    </>
  );
}
