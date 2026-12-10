import { useEffect, useRef, useState } from 'react';

/**
 * Transparent click layer over the sample photo. Clicking selects a normalized
 * (0..1) point on the *image content* (ignoring object-contain letterboxing) and
 * renders a circular highlight at that exact spot. The click layer sits below the
 * draggable arrows (z-20) so dragging an arrow never moves the selection, while
 * the highlight itself is painted in a higher layer (z-30) so the circle is drawn
 * above the arrows.
 */
export default function SpotOverlay({
  enabled,
  natural,
  photoScale = 1,
  selection,
  highlightSize,
  onSelect,
}) {
  const ref = useRef(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    let observer;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      observer.observe(el);
    } else {
      window.addEventListener('resize', measure);
    }
    return () => {
      if (observer) observer.disconnect();
      else window.removeEventListener('resize', measure);
    };
  }, [enabled, natural]);

  if (!enabled || !natural) return null;

  // Displayed content rect (object-contain) inside the photo area. The <img> is
  // sized photoScale × the area and centered, so the content is centered too.
  const contentFor = (areaW, areaH) => {
    const ir = natural.w / natural.h;
    const elW = areaW * photoScale;
    const elH = areaH * photoScale;
    if (elW / elH > ir) return { w: elH * ir, h: elH };
    return { w: elW, h: elW / ir };
  };

  const handleClick = (event) => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const content = contentFor(rect.width, rect.height);
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const nx = 0.5 + (event.clientX - cx) / content.w;
    const ny = 0.5 + (event.clientY - cy) / content.h;
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return;
    onSelect(nx, ny);
  };

  let spot = null;
  if (selection && size.w && size.h) {
    const content = contentFor(size.w, size.h);
    spot = {
      left: size.w / 2 - content.w / 2 + selection.x * content.w,
      top: size.h / 2 - content.h / 2 + selection.y * content.h,
    };
  }

  return (
    <>
      {/* Click-capture layer stays below the arrows so arrows remain draggable. */}
      <div
        ref={ref}
        data-no-refocus="true"
        className="absolute inset-0 z-10 cursor-crosshair"
        onClick={handleClick}
        title="Click a jewellery spot to magnify"
      />
      {/* Highlight is a separate, non-interactive layer above the arrows (z-20)
          so the circle is always drawn over them. */}
      {spot && (
        <div className="pointer-events-none absolute inset-0 z-30">
          <div
            className="absolute rounded-full"
            style={{
              left: spot.left,
              top: spot.top,
              width: highlightSize,
              height: highlightSize,
              transform: 'translate(-50%, -50%)',
              border: '2.5px solid #FFD700',
              background: 'rgba(255, 215, 0, 0.14)',
              boxShadow: '0 0 0 2px rgba(0, 0, 0, 0.35), 0 0 12px rgba(255, 215, 0, 0.85)',
            }}
          >
            <span
              className="absolute left-1/2 top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#FFD700]"
              style={{ boxShadow: '0 0 4px rgba(0,0,0,0.5)' }}
            />
          </div>
        </div>
      )}
    </>
  );
}
