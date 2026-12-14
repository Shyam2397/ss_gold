import loadImage from 'blueimp-load-image';

const printLogoCache = new Map();

const convertImageToDataUrl = (source) => new Promise((resolve, reject) => {
  loadImage(
    source,
    (canvas) => {
      if (!canvas) {
        reject(new Error('Logo conversion failed'));
        return;
      }
      resolve(canvas.toDataURL('image/png'));
    },
    {
      maxWidth: 1000,
      maxHeight: 1000,
      canvas: true,
      orientation: true,
    }
  );
});

export const getPrintLogo = (source) => {
  if (!source) return Promise.resolve(null);
  if (printLogoCache.has(source)) return printLogoCache.get(source);

  if (source.startsWith('data:')) {
    printLogoCache.set(source, Promise.resolve(source));
    return printLogoCache.get(source);
  }

  const pending = convertImageToDataUrl(source).catch((error) => {
    printLogoCache.delete(source);
    console.warn('Failed to prepare print logo:', error);
    return null;
  });

  printLogoCache.set(source, pending);
  return pending;
};
