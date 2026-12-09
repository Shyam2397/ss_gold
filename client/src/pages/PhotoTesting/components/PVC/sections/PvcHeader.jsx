import logo from '../../../../../assets/logo.png';
import { PVC_HEADER } from '../pvcLayout';

// HEADER area: logo · company name · subtitle · address
export default function PvcHeader({ scale }) {
  const L = PVC_HEADER;
  const fsz = (n) => `${Math.max(6, n * scale)}px`;

  return (
    <>
      <img
        src={logo}
        alt="SS GOLD"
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
        {L.company.text}
      </div>
      <div
        className="absolute font-bold"
        style={{ left: `${L.subtitle.left}%`, top: `${L.subtitle.top}%`, color: L.subtitle.color, fontSize: fsz(L.subtitle.size) }}
      >
        {L.subtitle.text}
      </div>
      <div
        className="absolute font-bold"
        style={{ left: `${L.address.left}%`, top: `${L.address.top}%`, color: L.address.color, fontSize: fsz(L.address.size) }}
      >
        {L.address.text}
      </div>
    </>
  );
}
