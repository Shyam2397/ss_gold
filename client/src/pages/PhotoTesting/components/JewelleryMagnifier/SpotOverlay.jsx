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
  const cursorRef = useRef(null);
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

  // The OS "crosshair" cursor is a thin system glyph that is not reliably
  // visible in the packaged app, so we also render an explicit pointer that
  // tracks the cursor. Style is mutated directly (no React re-render per move)
  // and the element is pointer-events-none, so it never interferes with clicks.
  const handlePointerMove = (event) => {
    const el = ref.current;
    const cursor = cursorRef.current;
    if (!el || !cursor) return;
    const rect = el.getBoundingClientRect();
    cursor.style.transform = `translate(${event.clientX - rect.left}px, ${event.clientY - rect.top}px) translate(-50%, -50%)`;
    cursor.style.opacity = '1';
  };

  const handlePointerLeave = () => {
    if (cursorRef.current) cursorRef.current.style.opacity = '0';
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
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        title="Click a jewellery spot to magnify"
      />
      {/* Custom pointer: sibling of the click layer so it stacks above the
          arrows (z-20) and highlight (z-30); never intercepts input. */}
      <div
        ref={cursorRef}
        aria-hidden="true"
        className="pointer-events-none absolute left-0 top-0 z-40 opacity-0"
        style={{ transform: 'translate(-100px, -100px)' }}
      >
        <svg width="26" height="26" viewBox="0 0 26 26" style={{ display: 'block' }}>
          <g fill="none" stroke="#111827" strokeWidth="4" strokeLinecap="round">
            <circle cx="13" cy="13" r="8" />
            <path d="M13 1v6M13 19v6M1 13h6M19 13h6" />
          </g>
          <g fill="none" stroke="#FFD700" strokeWidth="2" strokeLinecap="round">
            <circle cx="13" cy="13" r="8" />
            <path d="M13 1v6M13 19v6M1 13h6M19 13h6" />
          </g>
          <circle cx="13" cy="13" r="1.6" fill="#FFD700" stroke="#111827" strokeWidth="1" />
        </svg>
      </div>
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
