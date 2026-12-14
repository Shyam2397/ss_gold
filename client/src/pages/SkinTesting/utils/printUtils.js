import { formatDateForDisplay, formatTimeForDisplay } from './validation';
import {
  escapeHtml,
  formatCompanyAddress,
  formatCompanyPhone,
  resolvePrintCompany,
} from '../../../lib/companyBranding';

const preloadImage = (imgSrc) =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = imgSrc;
  });

const convertImageToBase64 = async (imgSrc) => {
  try {
    const img = await preloadImage(imgSrc);
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    } else {
      const fallbackCtx = canvas.getContext('2d');
      fallbackCtx.drawImage(img, 0, 0);
    }
    return canvas.toDataURL('image/png', 1.0);
  } catch (error) {
    console.warn('Failed to convert logo to base64, will fall back to raw URL:', error);
    return imgSrc;
  }
};

// Cache by source so a logo saved in Settings replaces the old one instead of
// reusing the first decoded image for the rest of the session.
const base64LogoCache = new Map();
const getBase64Logo = async (logoSource) => {
  if (!logoSource) return null;
  if (base64LogoCache.has(logoSource)) {
    return base64LogoCache.get(logoSource);
  }

  const pending = convertImageToBase64(logoSource);
  base64LogoCache.set(logoSource, pending);
  try {
    const data = await pending;
    base64LogoCache.set(logoSource, data);
    return data;
  } catch (error) {
    base64LogoCache.delete(logoSource);
    throw error;
  }
};

export const generatePrintContent = (data, logoSrc = null, valuesOnly = false, company = null) => {
  const printCompany = resolvePrintCompany(company);
  const logoSource = logoSrc || printCompany.logo;
  const companyHeading = printCompany.tagline || printCompany.name;
  const companyAddress = formatCompanyAddress(printCompany);
  const companyPhone = formatCompanyPhone(printCompany);
  const companyDescription = [printCompany.name, printCompany.tagline, companyAddress, companyPhone]
    .filter(Boolean)
    .join(', ');
  const goldFineness = parseFloat(data.gold_fineness) || 0;
  const silverValue = parseFloat(data.silver) || 0;
  const useSilver = goldFineness === 0 && silverValue > 0;

  const finenessValue = useSilver ? silverValue : goldFineness;
  const karatValue = finenessValue > 0 ? (finenessValue / 4.1667).toFixed(2) : '';

  const finenessLabel = useSilver ? 'SILVER FINENESS %' : 'GOLD FINENESS %';
  const finenessDisplay = finenessValue > 0 ? finenessValue.toFixed(2) + ' %' : '-';
  const karatDisplay = karatValue ? karatValue + ' K' : '-';

  const vo = valuesOnly;

  const hidden = 'visibility: hidden !important;';
  const visible = 'visibility: visible !important;';

  const headerBorderBottom = vo
    ? 'border-bottom: none;'
    : 'border-bottom: 2px solid #FFD700;';
  const logoStyle = vo ? hidden : 'color: #c09823;';
  const logoSpanStyle = vo
    ? 'visibility: hidden; color: transparent;'
    : 'color: #FFD700;';
  const companyInfoStyle = vo ? hidden : '';
  const companyInfoP1Color = vo ? hidden : 'color: #FF0000;';
  const companyInfoP23Color = vo ? hidden : 'color: #32CD32;';
  const goldInfoBarBg = vo
    ? 'background-color: transparent; color: #000; border: none;'
    : 'background-color: #FFD700; color: #FF0000; border-top: 3px solid #FFD700; border-bottom: 3px solid #FFD700;';
  const goldInfoBarLabelStyle = vo ? hidden : '';
  const goldInfoBarValueStyle = vo
    ? `${visible} color: #FF0000 !important; margin-top: 1mm;`
    : '';
  const remarksColor = vo
    ? `${visible} color: #ff0000 !important;`
    : 'color: #ff0000;';
  const remarksBorder = vo
    ? 'border-bottom: none;'
    : 'border-bottom: 2px solid #FFD700;';
  const remarksLabelStyle = vo ? hidden : '';
  const remarksAuthTextStyle = vo ? hidden : '';
  const sepStyle = vo ? hidden : 'color: #333;';
  const labelStyle = vo ? hidden : '';
  const bodyColor = vo ? 'color: #000;' : 'color: #111;';
  const elementsTableStyle = vo ? 'color: #000;' : 'color: #222;';
  const elementsTableColonStyle = vo ? hidden : 'color: #333;';
  const elementsTableLabelStyle = vo ? hidden : '';
  const elementsTableValueStyle = vo ? visible : '';
  const footerStyle = vo ? hidden : 'color: #222;';
  const mainInfoValueStyle = vo ? visible : '';
  const remarksValueStyle = vo ? visible : '';
  const infoGridPaddingTop = vo ? 'padding-top: 1mm;' : '';
  const goldInfoBarMarginTop = vo ? 'margin-top: 1mm;' : '';
  const elementsTableMarginTop = vo ? 'margin-top: 1mm;' : '';

  return `
    <html>
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>${escapeHtml(printCompany.name)} Print Layout</title>
      <link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&family=Allura&display=swap" rel="stylesheet">
      <style>
        @import url('https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&family=Allura&display=swap');

        html {
          color-scheme: light only;
          forced-color-adjust: none;
          -webkit-print-color-adjust: exact !important;
          print-color-adjust: exact !important;
          color-adjust: exact !important;
          background: #ffffff;
          color: #000000;
          font-display: swap;
          -webkit-font-smoothing: antialiased;
          -moz-osx-font-smoothing: grayscale;
          text-rendering: optimizeLegibility;
          shape-rendering: geometricPrecision;
          image-rendering: auto;
        }
        
        :root {
          color-scheme: light only;
        }
        
        @page {
          size: A4 portrait;
          size: 210mm 297mm;
          margin: 0;
          padding: 0;
        }
        
        * {
          -webkit-print-color-adjust: exact !important;
          print-color-adjust: exact !important;
          color-adjust: exact !important;
          forced-color-adjust: none;
        }
        
        body {
          margin: 0;
          padding: 0;
          font-family: 'Poppins', 'Segoe UI', Tahoma, Arial, sans-serif;
          font-size: 10pt;
          ${bodyColor}
          box-sizing: border-box;
          width: 210mm;
          height: 99mm;
          background: #ffffff;
          color: #111111;
          -webkit-print-color-adjust: exact !important;
          print-color-adjust: exact !important;
          color-adjust: exact !important;
          forced-color-adjust: none;
          -webkit-font-smoothing: antialiased;
          text-rendering: optimizeLegibility;
          image-rendering: auto;
        }
        
        .container {
          display: flex;
          flex-direction: column;
          height: 100%;
          border: 1px solid transparent;
          padding: 2mm 6mm;
        }

        .header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 6mm;
          ${headerBorderBottom}
          padding: 0 41px;
        
        }
        
        .logo {
          display: flex;
          align-items: center;
          min-width: 0;
          max-width: 46%;
          font-weight: bold;
          font-size: 40pt;
          ${logoStyle}
          user-select: none;
          white-space: nowrap;
          overflow: hidden;
          -webkit-print-color-adjust: exact !important;
          print-color-adjust: exact !important;
          forced-color-adjust: none;
        }
        .logo img {
          flex: 0 0 auto;
          ${vo ? hidden : ''}
          image-rendering: auto;
          -webkit-print-color-adjust: exact !important;
          print-color-adjust: exact !important;
        }
        .logo span {
          min-width: 0;
          margin-top: 6px;
          color: #c09823;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .company-info {
          flex: 0 1 50%;
          min-width: 0;
          text-align: left;
          font-weight: 600;
          font-size: 10pt;
          user-select: none;
          overflow-wrap: anywhere;
          white-space: normal;
          ${companyInfoStyle}
        }
        
        .company-info p:first-child {
          ${companyInfoP1Color}
          font-weight: 600;
          font-size: 16pt;
          line-height: 1.15;
          margin-bottom: 0;
          overflow-wrap: anywhere;
        }
        
        .company-info p:nth-child(2),
        .company-info p:nth-child(3) {
          ${companyInfoP23Color}
          font-weight: 600;
          font-size: 9pt;
          line-height: 1.2;
          margin: 0;
          overflow-wrap: anywhere;
          user-select: text;
        }

        .main-info {
          padding: 0 53px;
          font-size: 9.5pt;
        }
        
        .info-grid {
          display: grid;
          grid-template-columns: repeat(2, 1fr);
          gap: 1px 16px;
          margin: 0 auto;
          width: 100%;
          ${infoGridPaddingTop}
        }
        
        .grid-item {
          display: flex;
          align-items: center;
          gap: 4px;
          min-width: 0;
          overflow: hidden;
        }
        .dual {
          display: flex;
          align-items: center;
          justify-content: space-between;
          width: 25%;
        }
        
        .main-info label {
          font-weight: 600;
          user-select: text;
          white-space: nowrap;
          ${labelStyle}
        }
        
        .main-info .value {
          font-weight: 600;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          min-width: 0;
          margin-left: 6px;
          ${mainInfoValueStyle}
        }
        
        .main-info .sep {
          ${sepStyle}
          white-space: nowrap;
          font-weight: 600;
        }

        .padding-left {
          padding-left: 16px;
        }

        .gold-info-bar {
          ${goldInfoBarBg}
          font-weight: 900;
          font-size: 13pt;
          border-radius: 3px;
          display: flex;
          flex-direction: row;
          justify-content: space-around;
          align-items: center;
          text-align: center;
          user-select: text;
          margin-bottom: 4px;
          padding: 6px 50px;
          ${goldInfoBarMarginTop}
          -webkit-print-color-adjust: exact !important;
          print-color-adjust: exact !important;
          color-adjust: exact !important;
        }
        .gold-info-bar > span {
          flex: 1;
          display: flex;
          align-items: center;
          justify-content: center;
          line-height: 1;
        }
        .gold-info-bar .bar-value {
          font-size: 20pt;
          line-height: 1;
          ${goldInfoBarValueStyle}
        }
        .gold-info-bar > span:nth-child(1),
        .gold-info-bar > span:nth-child(3) {
          ${goldInfoBarLabelStyle}
        }
        .gold-info-bar.silver-mode {
          padding: 6px 40px;
        }
        .elements-table {
          display: grid;
          grid-template-columns: repeat(4, max-content 8px auto 16px);
          gap: 6px 12px;
          font-size: 9.5pt;
          font-weight: 600;
          ${elementsTableStyle}
          margin-bottom: 4px;
          user-select: text;
          padding: 0 53px;
          ${elementsTableMarginTop}
        }
        
        .elements-table .label {
          justify-self: start;
          text-align: left;
          ${elementsTableLabelStyle}
        }

        .elements-table .colon {
          justify-self: start;
          ${elementsTableColonStyle}
        }
        
        .elements-table .value {
          justify-self: center;
          font-weight: 600;
          font-size: 10pt;
          ${elementsTableValueStyle}
        }

        .remarks-authorized {
          display: grid;
          grid-template-columns: repeat(4, 1fr);
          gap: 8px;
          text-align: left;
          font-weight: 600;
          font-size: 9pt;
          user-select: none;
          padding: 2px 53px;
          ${remarksBorder}
          -webkit-print-color-adjust: exact !important;
          print-color-adjust: exact !important;
          color-adjust: exact !important;
        }
        
        .remarks-authorized div:nth-child(2) {
          ${remarksColor}
          display: -webkit-box;
          -webkit-box-orient: vertical;
          -webkit-line-clamp: 2;
          overflow: hidden;
          overflow-wrap: anywhere;
          line-height: 1.2;
          text-transform: capitalize;
        }
        .remarks-authorized div:nth-child(1),
        .remarks-authorized div:nth-child(3),
        .remarks-authorized div:nth-child(4) {
          ${remarksLabelStyle}
        }

        .footer-message {
          font-family: 'Allura', 'Brush Script MT', 'Segoe Script', cursive;
          font-size: 14pt;
          font-weight: 600;
          text-align: center;
          margin-top: 2px;
          user-select: none;
          ${footerStyle}
          -webkit-print-color-adjust: exact !important;
          print-color-adjust: exact !important;
          forced-color-adjust: none;
        }
      </style>
    </head>
    <body>
      <div class="container" role="document" aria-label="${escapeHtml(printCompany.name)} certificate layout">
        <header class="header">
          <div class="logo" aria-label="${escapeHtml(printCompany.name)} Logo">
            <img src="${escapeHtml(logoSource)}" alt="${escapeHtml(printCompany.name)} Logo" style="height: 78px;" />
            <span style="${logoSpanStyle}">${escapeHtml(printCompany.name)}</span>
          </div>
          <div class="company-info" aria-label="Company details: ${escapeHtml(companyDescription)}">
            <p>${escapeHtml(companyHeading)}</p>
            <p>${escapeHtml(companyAddress)}</p>
            <p>${escapeHtml(companyPhone)}</p>
          </div>
        </header>

        <section class="main-info" aria-label="Basic certificate information">
          <div class="info-grid">
            <div class="grid-item">
              <div class="dual">
                <label for="tokenNo">Token No</label>
                <span class="sep">:</span>
              </div>
              <span id="tokenNo" class="value">${escapeHtml(data.tokenNo || data.tokenno || '-')}</span>
            </div>
            <div class="grid-item padding-left">
              <div class="dual">
              <label for="date">Date</label>
              <span class="sep">:</span>
              </div>
              <span id="date" class="value">${escapeHtml(formatDateForDisplay(data.date))}</span>
            </div>
            <div class="grid-item">
              <div class="dual">
              <label for="name">Name</label>
              <span class="sep">:</span>
              </div>
              <span id="name" class="value">${escapeHtml(data.name || '-')}</span>
            </div> 
            <div class="grid-item padding-left">
              <div class="dual">
              <label for="time">Time</label>
              <span class="sep">:</span>
              </div>
              <span id="time" class="value">${escapeHtml(formatTimeForDisplay(data.time))}</span>
            </div>
             <div class="grid-item">
              <div class="dual">
              <label for="sample">Sample</label>
              <span class="sep">:</span>
              </div>
              <span id="sample" class="value">${escapeHtml(data.sample || '-')}</span>
            </div>
            <div class="grid-item padding-left">
              <div class="dual">
              <label for="weight">Weight</label>
              <span class="sep">:</span>
              </div>
              <span id="weight" class="value">${data.weight ? parseFloat(data.weight).toFixed(3) + ' g' : '-'}</span>
            </div>
            <div class="grid-item"></div>
            <div class="grid-item"></div>
          </div>
        </section>

        <section class="gold-info-bar${useSilver ? ' silver-mode' : ''}" aria-label="Gold fineness and karat details">
          <span>${finenessLabel}</span>
          <span class="bar-value">${finenessDisplay}</span>
          <span>KARAT Ct</span>
          <span class="bar-value">${karatDisplay}</span>
        </section>

        <section class="elements-table" aria-label="Elemental composition values">
          <div class="label">${useSilver ? 'Gold' : 'Silver'}</div><div class="colon">:</div><div class="value">${useSilver ? (data.gold_fineness && parseFloat(data.gold_fineness) !== 0 ? parseFloat(data.gold_fineness).toFixed(2) : '-') : (data.silver && parseFloat(data.silver) !== 0 ? parseFloat(data.silver).toFixed(2) : '-')}</div><div></div>
          <div class="label">Nickel</div><div class="colon">:</div><div class="value">${data.nickel && parseFloat(data.nickel) !== 0 ? parseFloat(data.nickel).toFixed(2) : '-'}</div><div></div>
          <div class="label">Osmium</div><div class="colon">:</div><div class="value">${data.osmium && parseFloat(data.osmium) !== 0 ? parseFloat(data.osmium).toFixed(2) : '-'}</div><div></div>
          <div class="label">Titanium</div><div class="colon">:</div><div class="value">${data.titanium && parseFloat(data.titanium) !== 0 ? parseFloat(data.titanium).toFixed(2) : '-'}</div><div></div>
          
          <div class="label">Copper</div><div class="colon">:</div><div class="value">${data.copper && parseFloat(data.copper) !== 0 ? parseFloat(data.copper).toFixed(2) : '-'}</div><div></div>
          <div class="label">Tungsten</div><div class="colon">:</div><div class="value">${data.tungsten && parseFloat(data.tungsten) !== 0 ? parseFloat(data.tungsten).toFixed(2) : '-'}</div><div></div>
          <div class="label">Rhodium</div><div class="colon">:</div><div class="value">${data.rhodium && parseFloat(data.rhodium) !== 0 ? parseFloat(data.rhodium).toFixed(2) : '-'}</div><div></div>
          <div class="label">Palladium</div><div class="colon">:</div><div class="value">${data.palladium && parseFloat(data.palladium) !== 0 ? parseFloat(data.palladium).toFixed(2) : '-'}</div><div></div>
          
          <div class="label">Zinc</div><div class="colon">:</div><div class="value">${data.zinc && parseFloat(data.zinc) !== 0 ? parseFloat(data.zinc).toFixed(2) : '-'}</div><div></div>
          <div class="label">Iridium</div><div class="colon">:</div><div class="value">${data.iridium && parseFloat(data.iridium) !== 0 ? parseFloat(data.iridium).toFixed(2) : '-'}</div><div></div>
          <div class="label">Rhenium</div><div class="colon">:</div><div class="value">${data.rhenium && parseFloat(data.rhenium) !== 0 ? parseFloat(data.rhenium).toFixed(2) : '-'}</div><div></div>
          <div class="label">Platinum</div><div class="colon">:</div><div class="value">${data.platinum && parseFloat(data.platinum) !== 0 ? parseFloat(data.platinum).toFixed(2) : '-'}</div><div></div>
          
          <div class="label">Cadmium</div><div class="colon">:</div><div class="value">${data.cadmium && parseFloat(data.cadmium) !== 0 ? parseFloat(data.cadmium).toFixed(2) : '-'}</div><div></div>
          <div class="label">Ruthenium</div><div class="colon">:</div><div class="value">${data.ruthenium && parseFloat(data.ruthenium) !== 0 ? parseFloat(data.ruthenium).toFixed(2) : '-'}</div><div></div>
          <div class="label">Indium</div><div class="colon">:</div><div class="value">${data.indium && parseFloat(data.indium) !== 0 ? parseFloat(data.indium).toFixed(2) : '-'}</div><div></div>
          <div class="label">Others</div><div class="colon">:</div><div class="value">${data.others && parseFloat(data.others) !== 0 ? parseFloat(data.others).toFixed(2) : '-'}</div><div></div>
        </section>

        <section class="remarks-authorized" aria-label="Remarks and authorization">
          <div>REMARKS</div>
          <div>${data.remarks ? escapeHtml(data.remarks.charAt(0).toUpperCase() + data.remarks.slice(1)) : '-'}</div>
          <div>Authorized By</div>
          <div>${escapeHtml(printCompany.name)}</div>
        </section>

        <footer class="footer-message" aria-label="Thank you message">
          Thank You .... Visit Again....
        </footer>
      </div>
    </body>
    </html>
  `;
};

/**
 * printData()
 * Entry point called by the SkinTesting page whenever the user clicks Print.
 *
 * Routing logic:
 *   • Electron environment → silentPrintSkinTest()
 *       Sends the HTML to the main process which:
 *         1. Renders it to a high-quality A4 PDF via webContents.printToPDF()
 *            (printBackground: true, A4, no extra margins)
 *         2. Saves the PDF to a temp file
 *         3. Forwards it directly to the selected printer via pdf-to-printer
 *            (silent – no system dialog, 600 DPI+, colour)
 *         4. Cleans up the temp file automatically
 *   • Browser / web environment → legacy popup + window.print() fallback
 *
 * @param {object}  data        - Skin-test record data object
 * @param {boolean} valuesOnly  - When true, hides labels and shows only values
 * @param {object}  company     - Saved company details snapshot
 */
export const printData = async (data, valuesOnly = false, company = null) => {
  const isElectronEnv =
    typeof window !== 'undefined' &&
    window.electron &&
    window.electron.isElectron;

  const printCompany = resolvePrintCompany(company);

  // Always resolve the logo to base64 in Electron so the hidden render window
  // can display it without cross-origin restrictions.
  const logoSrc = isElectronEnv ? await getBase64Logo(printCompany.logo) : printCompany.logo;

  // Build the full HTML certificate string (unchanged core logic)
  const content = generatePrintContent(data, logoSrc, valuesOnly, printCompany);

  // ── Electron path: silent PDF-based print ──────────────────────────────────
  if (isElectronEnv && typeof window.electron.silentPrintSkinTest === 'function') {
    try {
      // Delegate to main process: generatePDF → printSilent pipeline.
      // printerName and copies are omitted here so the main process reads them
      // from saved printer settings (Settings page).
      const result = await window.electron.silentPrintSkinTest(content);

      if (result && result.success) {
        console.log('[SkinTest-Print] Silent print completed successfully.');
      } else {
        // Log the failure but do NOT fall back to a dialog – a failed silent
        // print should surface as a console error, not an unexpected popup.
        console.error(
          '[SkinTest-Print] Silent print failed:',
          result?.error || 'Unknown error'
        );
      }
    } catch (err) {
      console.error('[SkinTest-Print] Unexpected error during silent print:', err);
    }
    // Always return after attempting Electron path – never open a popup window
    return;
  }

  // ── Browser / web fallback: legacy popup + window.print() ─────────────────
  // This path is only reached when running outside of Electron (e.g. during
  // development in a regular browser). Core behaviour is unchanged.
  const printWindow = window.open('', '_blank', 'width=900,height=600,left=100,top=100');

  if (!printWindow) {
    console.error('[SkinTest-Print] Failed to open print window (popup blocked?).');
    return;
  }

  printWindow.document.write(content);
  printWindow.document.close();

  printWindow.onload = () => {
    setTimeout(() => {
      printWindow.print();
      printWindow.close();
    }, 250);
  };
};
