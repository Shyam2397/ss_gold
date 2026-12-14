const ELLIPSIS = '…';
const FONT_FAMILY = 'Poppins, sans-serif';

// Fixed-size card text: shrink to fit first, then truncate with an ellipsis.
// Keeping this pure makes the PVC layout measurable without a real canvas.
export function fitCanvasText(ctx, text, maxWidth, { size = 12, weight = 700, minSize = Math.max(10, size * 0.65) } = {}) {
  const value = String(text ?? '');
  if (!value || !maxWidth || maxWidth <= 0) {
    return { text: value, fontSize: size, width: 0 };
  }

  let fontSize = size;
  const applyFont = () => {
    ctx.font = `${weight} ${fontSize}px ${FONT_FAMILY}`;
  };

  applyFont();
  let width = ctx.measureText(value).width;

  while (width > maxWidth && fontSize > minSize) {
    fontSize = Math.max(minSize, fontSize - 1);
    applyFont();
    width = ctx.measureText(value).width;
  }

  let output = value;
  if (width > maxWidth) {
    while (output.length > 1 && ctx.measureText(`${output}${ELLIPSIS}`).width > maxWidth) {
      output = output.slice(0, -1);
    }
    output = `${output.trimEnd()}${ELLIPSIS}`;
    applyFont();
    width = ctx.measureText(output).width;
  }

  return { text: output, fontSize, width };
}
