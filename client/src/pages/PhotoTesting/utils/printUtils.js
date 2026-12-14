import {
  FALLBACK_COMPANY_LOGO,
  escapeHtml,
  formatCompanyAddress,
  resolvePrintCompany,
} from '../../../lib/companyBranding';
import { ARROW_W, ARROW_H, ARROW_VIEWBOX, ARROW_COLOR, ARROW_PATH } from './arrowGeometry';
import { magnifierToDataURL, mapArrowsToImage } from '../components/JewelleryMagnifier/magnifierRender';

export const printPhotoData = (formData, company = null) => {
  const printWindow = window.open('', '_blank', 'width=900,height=700,left=100,top=100');

  if (!printWindow) {
    alert('Unable to open the print window. Please allow pop-ups for this app and try again.');
    return;
  }

  const printCompany = resolvePrintCompany(company);
  const companyAddress = formatCompanyAddress(printCompany);
  const printDate = formData.date
    ? new Date(formData.date)
        .toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: '2-digit' })
        .replace(/\//g, '-')
    : 'N/A';

  // Red pointer arrows overlaid on the sample photo (positions are fractions
  // of the photo area, matching the on-screen preview).
  const arrowList = Array.isArray(formData.arrows) ? formData.arrows : [];

  // Build the circular magnifier from the already-loaded image element. The
  // selection is normalized to the photo, so no DB/template change is needed and
  // the uploaded file is never mutated. The photo itself stays untouched (no
  // spot mark); the loupe is overlaid on top of it. Any existing arrows inside
  // the selected area are re-drawn inside the loupe with the same transform.
  const spot = formData.spot;
  let magnifierSrc = null;
  if (formData.photoUrl && spot && spot.selection && spot.image && spot.natural) {
    try {
      const imageArrows = mapArrowsToImage({
        arrows: arrowList,
        areaW: spot.previewArea?.w || 0,
        areaH: spot.previewArea?.h || 0,
        natural: spot.natural,
        previewScale: spot.previewScale,
      });
      magnifierSrc = magnifierToDataURL({
        image: spot.image,
        natural: spot.natural,
        selection: spot.selection,
        zoom: spot.zoom,
        previewScale: spot.previewScale,
        displaySize: spot.magnifierSize || 160,
        drawSize: 600,
        arrows: imageArrows,
      });
    } catch (error) {
      console.error('Error building magnifier print data:', error);
      magnifierSrc = null;
    }
  }
  const hasSpot = Boolean(magnifierSrc);
  const arrowsHtml = formData.photoUrl
    ? arrowList
        .map(
          (a) => `
        <div style="position:absolute;left:${a.x * 100}%;top:${a.y * 100}%;width:${ARROW_W}px;height:${ARROW_H}px;transform:translate(-50%,-50%) rotate(${a.angle}deg);z-index:5;pointer-events:none;-webkit-print-color-adjust:exact !important;print-color-adjust:exact !important;">
          <svg width="${ARROW_W}" height="${ARROW_H}" viewBox="${ARROW_VIEWBOX}" style="shape-rendering:geometricPrecision;">
            <path d="${ARROW_PATH}" fill="${ARROW_COLOR}" shape-rendering="geometricPrecision"/>
          </svg>
        </div>`
        )
        .join('')
    : '';

  const content = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="UTF-8" />
        <title>${escapeHtml(`${printCompany.name} - Print`)}</title>
        <link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&family=Allura&display=swap" rel="stylesheet">
        <style>
        @import url('https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&family=Allura&display=swap');
          @page {
            size: 6in 4in;
            margin: 0;
            padding: 0;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          
          /* Ensure high quality rendering for print */
          * {
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          html {
            width: 6in;
            height: 4in;
            margin: 0;
            padding: 0;
          }
          body {
            width: 6in;
            height: 4in;
            margin: 0;
            padding: 12.4px;
            background: white;
            font-family: 'Poppins', sans-serif;
            box-sizing: border-box;
            overflow: hidden;
            page-break-after: avoid;
            break-after: avoid;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          .photo-printarea {
            width: 100%;
            height: 100%;
            display: flex;
            justify-content: center;
            align-items: center;
            box-shadow: inset 0 0 0 1.4px #FFD700;
            box-sizing: border-box;
            padding: 4px; /* Match UI p-[4px] */
          }
          .photo-wrapper {
            display: flex;
            justify-content: center;
            align-items: center;
            width: 100%;
            height: 100%;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          
          /* Optimize images for high-quality print rendering */
          .photo-wrapper img {
            image-rendering: auto;
            image-rendering: high-quality;
            max-width: 100%;
            max-height: 100%;
            object-fit: contain;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          .left-wrapper {
            width: 50%;
            height: 100%;
            min-width: 0;
            display: flex;
            flex-direction: column;
            box-sizing: border-box;
            padding-left: 4px;
            overflow: hidden;
          }
          .header {
            display: flex;
            flex-direction: row;
            align-items: center;
            min-width: 0;
            height: 65px;
            padding: 0;
            margin: 0;
            overflow: hidden;
          }
          .header img {
            flex: 0 0 auto;
            width: 80px;
            height: 80px;
            object-fit: contain;
            margin-top: -10px;
            margin-left: -10px;
          }
          .header-copy {
            flex: 1 1 auto;
            min-width: 0;
            overflow: hidden;
          }
          .header h1 {
            max-width: 100%;
            font-size: 42px;
            font-weight: bold;
            margin-left: 8px;
            margin:0;
            margin-top: -5px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            background: linear-gradient(90deg, rgba(214,164,6,1) 0%, #ffd700 50%, rgba(214,164,6,1) 100%);
            -webkit-background-clip: text;
            -webkit-text-fill-color: transparent;
            color: transparent;
          }
          .header h2 {
            max-width: 100%;
            font-size: 15px;
            font-weight: bold;
            color: #dc2626;
            line-height: 1.1;
            margin: -15px 0 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            text-align: right;
          }
          .address {
            max-height: 27px;
            overflow: hidden;
            font-size: 11px;
            font-weight: 500;
            color: #16a34a;
            line-height: 1.2;
            margin: 0;
          }
          .address p {
            margin: 0;
            overflow-wrap: anywhere;
          }

          .form-fields {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            min-width: 0;
            padding-top: 6px;
          }
          .form-fields .f-field {
            display: flex;
            align-items: center;
            min-width: 0;
            margin: 0;
            overflow: hidden;
          }
          .form-fields .f-field span {
              font-size: 11px;
              font-weight: 600;
              color: #1e40af;
              width: 60px;
              margin:0;
          }
          .f-field span:nth-child(2) {
              width: 2px;
              margin-left:5px;
              padding-right:8px;
          }

          .field{
            display: flex;
            align-items: center;
            min-width: 0;
            margin: 0;
            font-size: 11px;
            font-weight: 600;
            color: #1e40af;
            padding-top: 6px;
            overflow: hidden;
          }
          .field span{
            width: 60px;
          }
          .field span:nth-child(2) {
            width:2px ;
            margin-left:5px;
            padding-right:8px;
          }
          .field span:nth-child(3) {
            width: auto;
          }
          .form-fields .f-field span:last-child,
          .field span:last-child {
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
          }

          .results-table {
            margin-top: 8px;
            border: 2px solid #ffd700;
            border-collapse: collapse;
            width: 264px;
          }
          .results-table th {
            background:  #00A800;
            color: #FFEF00;
            font-size: 16px;
            font-weight: bold;
            padding: 6px;
            border: 1px solid #ffd700;
            text-align: center;
          }
          .results-table td {
            background:  #00A800;
            color: #FFEF00;
            font-size: 18px;
            font-weight: bold;
            padding: 6px;
            border: 1px solid #ffd700;
            text-align: center;
          }
          
          .additional-result{
            margin-top : 2px; 
          }
          .additional-columns{
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            min-width: 0;
            padding-top: 2px;
          }
          .remark {
            display: inline-block;
            max-width: 100%;
            color: #dc2626;
            font-weight: bold;
            vertical-align: bottom;
          }
          .right-wrapper {
            position: relative;
            width: 50%;
            height: 100%;
            display: flex;
            flex-direction: column;
            justify-content: flex-start;
            align-items: center;
            padding: 5px;
            box-sizing: border-box;
            background-color: white;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          
          /* Pure white background for no-image state */
          .right-wrapper .no-image {
            width: 100%;
            height: 100%;
            background-color: white !important;
            border: none !important;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }

          .footer {
            color: #dc2626;
            font-weight: 500;
            font-size: 10px;
            text-align: center;
            margin-top: auto;
            height: 20px; /* Match UI footer space calc(100%-20px) */
            display: flex;
            align-items: center;
            justify-content: center;
          }
          
          /* Circular magnifier overlaid on the right of the photo. Sits above
             the pointer arrows (z-index 5) so nothing shows through it. */
          .spot-inset {
            position: absolute;
            right: 8px;
            top: 20%;
            transform: translateY(-50%);
            width: 33%;
            aspect-ratio: 1 / 1;
            display: flex;
            align-items: center;
            justify-content: center;
            overflow: hidden;
            border-radius: 50%;
            border: 2.5px solid #FFD700;
            background-color: white;
            box-sizing: border-box;
            z-index: 9999;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          .spot-inset img {
            width: 100%;
            height: 100%;
            max-width: 100%;
            max-height: 100%;
            object-fit: contain;
            display: block;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }

          /* High-DPI print optimization - smooth, high-quality rescaling */
          @media print and (min-resolution: 300dpi) {
            .right-wrapper img {
              image-rendering: auto !important;
              image-rendering: high-quality !important;
              -ms-interpolation-mode: bicubic !important;
              filter: none !important;
              transform: translateZ(0) !important;
            }
          }
          
          /* Keep smooth (non-pixelated) rescaling in all browsers */
          @media print {
            .right-wrapper img {
              image-rendering: auto !important;
              image-rendering: high-quality !important;
              -ms-interpolation-mode: bicubic !important;
              backface-visibility: hidden !important;
              -webkit-backface-visibility: hidden !important;
              transform: translate3d(0,0,0) !important;
              will-change: auto !important;
            }
            
            /* Ensure pure white background when no image */
            .right-wrapper {
              background-color: white !important;
              -webkit-print-color-adjust: exact !important;
              print-color-adjust: exact !important;
            }

            /* The loupe must always paint above the pointer arrows (z-index:5),
               even if a browser promotes the arrow/composited layers. */
            .spot-inset {
              z-index: 9999 !important;
            }
            .spot-inset img {
              transform: none !important;
              backface-visibility: visible !important;
              -webkit-backface-visibility: visible !important;
            }
          }
        </style>
      </head>
      <body>
        <div class="photo-printarea">
            <div class="photo-wrapper">
              <div class="left-wrapper">
                <div class="header">
                  <img class="company-logo" data-fallback-logo="${escapeHtml(FALLBACK_COMPANY_LOGO)}" src="${escapeHtml(printCompany.logo)}" alt="${escapeHtml(`${printCompany.name} Logo`)}" />
                  <div class="header-copy">
                    <h1>${escapeHtml(printCompany.name)}</h1>
                    ${printCompany.tagline ? `<h2>${escapeHtml(printCompany.tagline)}</h2>` : ''}
                  </div>
                </div>

                <div class="address">
                  ${companyAddress ? `<p>${escapeHtml(companyAddress)}</p>` : ''}
                </div>

                <div class="form-fields">
                  <div class="f-field"><span>Token No</span> <span> : </span> <span>${escapeHtml(formData.tokenNo || 'N/A')}</span></div>
                  <div class="f-field"><span>Date</span> <span> : </span> <span>${escapeHtml(printDate)}</span></div>
                </div>
                <div class="field"><span>Name</span> <span> : </span> <span>${escapeHtml(formData.name || 'N/A')}</span></div>
                <div class="field"><span>Sample</span> <span> : </span> <span>${escapeHtml(formData.sample || 'N/A')}</span></div>
                <div class="field"><span>Weight</span> <span> : </span> <span>${formData.weight != null && String(formData.weight).trim() !== '' && !Number.isNaN(parseFloat(formData.weight)) ? parseFloat(formData.weight).toFixed(3) : '-'}</span></div>

                <table class="results-table">
                <thead>
                  <tr><th>GOLD %</th><th>KARAT</th></tr>
                </thead>
                <tbody>
                  <tr>
                    <td>${escapeHtml(formData.goldFineness || '0.00')}</td>
                    <td>${escapeHtml(formData.karat || '0.00')}</td>
                  </tr>
                </tbody>
              </table>

              <div class="additional-result">
                <div class="additional-columns">
                  <div class="field"><span>Silver</span> <span> : </span> <span>${escapeHtml(formData.silver || '-')}</span></div>
                  <div></div>
                </div>
                <div class="additional-columns">
                  <div class="field"><span>Copper</span> <span> : </span> <span>${escapeHtml(formData.copper || '-')}</span></div>
                  <div class="field"><span>Cadmium</span> <span> : </span> <span>${escapeHtml(formData.cadmium || '-')}</span></div>
                </div>
                <div class="additional-columns">
                  <div class="field"><span>Zinc</span> <span> : </span> <span>${escapeHtml(formData.zinc || '-')}</span></div>
                  <div class="field"><span>Remark</span> <span> : </span> <span class="remark">${escapeHtml(formData.remarks || '-')}</span></div>
                </div>
              </div>

              </div>

              <div class="right-wrapper">
                <div style="
                  flex-grow: 1;
                  max-height: calc(100% - 20px);
                  width: 100%;
                  display: flex;
                  flex-direction: column;
                  align-items: center;
                  justify-content: center;
                ">
                  ${formData.photoUrl ? `
                    <div style="
                      position: relative;
                      isolation: isolate;
                      width: 100%;
                      height: 100%;
                      display: flex;
                      justify-content: center;
                      align-items: center;
                      overflow: hidden;
                      background-color: white;
                      -webkit-print-color-adjust: exact !important;
                      print-color-adjust: exact !important;
                    ">
                      <img 
                        src="${formData.photoUrl}" 
                        alt="Uploaded Photo" 
                        style="
                          width: calc(100% * ${formData.photoScale || 1});
                          height: calc(100% * ${formData.photoScale || 1});
                          flex: 0 0 auto;
                          max-width: none;
                          max-height: none;
                          object-fit: contain;
                          image-rendering: auto;
                          -webkit-print-color-adjust: exact !important;
                          print-color-adjust: exact !important;
                          color-adjust: exact !important;
                          background-color: white;
                        "
                      />
                      ${arrowsHtml}
                    </div>
                  ` : `
                    <div style="
                      width: 100%;
                      height: 100%;
                      display: flex;
                      justify-content: center;
                      align-items: center;
                      background-color: white;
                      border: none;
                      -webkit-print-color-adjust: exact !important;
                      print-color-adjust: exact !important;
                    ">
                      <!-- Pure white background when no image -->
                    </div>
                  `}
                </div>
                <div class="footer">Result are only for skin of the sample.</div>
                ${hasSpot ? `
                  <div class="spot-inset">
                    <img src="${magnifierSrc}" alt="Magnified spot" />
                  </div>
                ` : ''}
              </div>
            </div>
        </div>
      </body>
    </html>
  `;

  // Write content to print window with error handling
  try {
    printWindow.document.open();
    printWindow.document.write(content);
    printWindow.document.close();
  } catch (error) {
    console.error('Error writing to print window:', error);
    // Fallback: Try alternative method
    try {
      printWindow.document.body.innerHTML = content.match(/<body[^>]*>([\s\S]*)<\/body>/i)[1];
    } catch (fallbackError) {
      console.error('Fallback method also failed:', fallbackError);
      alert('Unable to open print dialog. Please try again.');
      printWindow.close();
      return;
    }
  }
  
  // Simplified print dialog management
  printWindow.addEventListener('load', () => {
    if (process.env.NODE_ENV === 'development') {
      console.log('Print window loaded');
    }

    let printStarted = false;

    // Fonts can change the measured layout, so settle them before fitting/printing
    // - capped so a hung request can never block the print.
    const waitForFonts = () => {
      const ready = printWindow.document.fonts && printWindow.document.fonts.ready;
      if (!ready) return Promise.resolve();
      return Promise.race([
        ready.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1500))
      ]);
    };

    // Guarantee the whole card lands on one 6in x 4in page: if the content is
    // taller/wider than the sheet, scale it down to fit (never scale up). Scaling
    // about the centre keeps the whole card centred on the sheet.
    const fitToPage = () => {
      const area = printWindow.document.querySelector('.photo-printarea');
      if (!area) return;
      area.style.transform = '';
      area.style.transformOrigin = 'center center';
      const scale = Math.min(
        1,
        area.clientWidth / area.scrollWidth,
        area.clientHeight / area.scrollHeight
      );
      if (scale < 0.999) {
        area.style.transform = `scale(${scale})`;
      }
    };

    // Logo reliability: if the saved logo failed (or finishes failing while
    // loading), swap in the bundled SS GOLD logo and wait -- bounded --
    // before printing. Hide the image only if the fallback also fails, so
    // the printout never shows a broken-image icon.
    let logoEnsurePromise = null;
    const ensureLogoLoaded = () => {
      if (logoEnsurePromise) return logoEnsurePromise;
      logoEnsurePromise = (async () => {
        const logoImg = printWindow.document.querySelector('img.company-logo');
        if (!logoImg) return;
        const fallbackLogo = logoImg.dataset.fallbackLogo || '';
        const isUsable = () => logoImg.complete && logoImg.naturalWidth > 0;
        const waitForSettle = () => new Promise((resolve) => {
          if (logoImg.complete) { resolve(); return; }
          let timer;
          const onSettle = () => {
            clearTimeout(timer);
            logoImg.removeEventListener('load', onSettle);
            logoImg.removeEventListener('error', onSettle);
            resolve();
          };
          timer = setTimeout(onSettle, 1500);
          logoImg.addEventListener('load', onSettle);
          logoImg.addEventListener('error', onSettle);
        });
        if (isUsable()) return;
        await waitForSettle();
        if (isUsable()) return;
        if (fallbackLogo && logoImg.getAttribute('src') !== fallbackLogo) {
          logoImg.src = fallbackLogo;
          await waitForSettle();
          if (isUsable()) return;
        }
        logoImg.style.display = 'none';
      })();
      return logoEnsurePromise;
    };

    const prepareAndPrint = async () => {
      if (printStarted) return;
      printStarted = true;
      await ensureLogoLoaded();
      await waitForFonts();
      fitToPage();
      initiatePrint();
    };

    // Wait for images to load with simplified logic
    const images = printWindow.document.querySelectorAll('img');
    const totalImages = images.length;
    
    if (totalImages === 0) {
      if (process.env.NODE_ENV === 'development') {
        console.log('No images - printing immediately (pure white background)');
      }
      prepareAndPrint();
    } else {
      if (process.env.NODE_ENV === 'development') {
        console.log(`Waiting for ${totalImages} images to load`);
      }
      
      let loadedCount = 0;
      const imagePromises = Array.from(images).map(img => {
        return new Promise((resolve) => {
          if (img.complete && img.naturalWidth > 0) {
            resolve();
          } else {
            const onLoad = () => {
              img.removeEventListener('load', onLoad);
              img.removeEventListener('error', onError);
              resolve();
            };
            const onError = () => {
              if (process.env.NODE_ENV === 'development') {
                console.warn('Image failed to load - continuing with print');
              }
              img.removeEventListener('load', onLoad);
              img.removeEventListener('error', onError);
              resolve();
            };
            img.addEventListener('load', onLoad);
            img.addEventListener('error', onError);
          }
        });
      });
      
      // Wait for all images with timeout fallback
      Promise.allSettled(imagePromises).then(() => {
        if (process.env.NODE_ENV === 'development') {
          console.log('All images processed');
        }
        prepareAndPrint();
      });
      
      // Fallback timeout to prevent hanging
      setTimeout(() => {
        if (process.env.NODE_ENV === 'development') {
          console.log('Timeout reached - proceeding with print');
        }
        prepareAndPrint();
      }, 3000);
    }
    
    function initiatePrint() {
      try {
        // Force redraw and focus
        printWindow.document.body.offsetHeight;
        printWindow.focus();
        
        // Simple print trigger with minimal delay
        setTimeout(() => {
          printWindow.print();
          
          // Close window after print dialog
          setTimeout(() => {
            printWindow.close();
          }, 100);
        }, 100);
        
      } catch (error) {
        console.error('Error during printing:', error);
        printWindow.close();
      }
    }
  });
};
