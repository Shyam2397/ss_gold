import { PVC_PHOTO } from '../pvcLayout';

// RIGHT area: photo box (drag/zoom) + XRF accuracy caption
export default function PvcPhoto({ photoUrl, pan, userScale, handlers, xrfText, scale }) {
  const P = PVC_PHOTO;
  const fsz = (n) => `${Math.max(6, n * scale)}px`;

  return (
    <div className="absolute" style={{ left: `${P.left}%`, top: `${P.top}%`, width: `${P.width}%`, height: `${P.height}%` }}>
      <div
        className="relative h-full w-full overflow-hidden bg-white"
        {...handlers}
        style={{ touchAction: 'none', cursor: photoUrl ? 'grab' : 'default' }}
      >
        {!photoUrl ? (
          <div className="flex h-full w-full items-center justify-center text-xs text-slate-400">No photo</div>
        ) : (
          <img
            src={photoUrl}
            alt="PVC preview"
            draggable={false}
            className="max-w-none select-none"
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'contain',
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${userScale})`,
              transformOrigin: 'center center',
            }}
          />
        )}
      </div>
      <div
        className="absolute inset-x-0 overflow-hidden whitespace-nowrap text-center font-bold"
        title={xrfText}
        style={{
          top: '100%',
          marginTop: `${P.xrfGap * scale}px`,
          fontSize: fsz(P.xrfSize),
          lineHeight: 1.2,
          color: P.xrfColor,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {xrfText}
      </div>
    </div>
  );
}
