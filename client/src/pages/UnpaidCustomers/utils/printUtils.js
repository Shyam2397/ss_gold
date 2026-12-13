// The silent-print path hands this HTML to the Electron main process, which loads
// it via a `data:` URL. That document has no base path, so an asset-path logo
// would be silently missing. Convert the saved logo to base64 and cache by source
// so a logo changed in Settings replaces the old one without a restart.
//
// A logo failure must never block the receipt; the statement prints without it.
import loadImage from 'blueimp-load-image';
import {
  escapeHtml,
  formatCompanyAddress,
  formatCompanyPhone,
  resolvePrintCompany,
} from '../../../lib/companyBranding';

export const convertImageToBase64 = (imagePath) => {
  return new Promise((resolve, reject) => {
    loadImage(
      imagePath,
      (canvas) => {
        resolve(canvas.toDataURL('image/png'));
      },
      {
        maxWidth: 1000,
        maxHeight: 1000,
        canvas: true,
        orientation: true
      }
    );
  });
};

const printLogoCache = new Map();

const prepareStatementLogo = async (logoSource) => {
  if (!logoSource) return null;
  try {
    return (await convertImageToBase64(logoSource)) || null;
  } catch (err) {
    console.error('Logo could not be prepared, printing without it:', err);
    return null;
  }
};

const getStatementLogo = (logoSource) => {
  if (!logoSource) return Promise.resolve(null);
  if (printLogoCache.has(logoSource)) {
    return Promise.resolve(printLogoCache.get(logoSource));
  }
  return prepareStatementLogo(logoSource).then((base64) => {
    printLogoCache.set(logoSource, base64);
    return base64;
  });
};

// Format date for display as dd-mm-yy
const formatDate = (dateString) => {
  if (!dateString) return '';
  
  // Handle different date string formats
  let date;
  if (typeof dateString === 'string') {
    // Try parsing ISO date string
    if (dateString.includes('T')) {
      date = new Date(dateString);
    } 
    // Handle dd-mm-yyyy or dd/mm/yyyy formats
    else if (dateString.includes('-') || dateString.includes('/')) {
      const [day, month, year] = dateString.split(/[-/]/);
      // Note: Month is 0-indexed in JavaScript Date
      date = new Date(year, month - 1, day);
    }
    // Handle timestamp
    else if (!isNaN(dateString)) {
      date = new Date(parseInt(dateString));
    } else {
      // Fallback to default parsing
      date = new Date(dateString);
    }
  } else if (dateString instanceof Date) {
    date = dateString;
  } else {
    return '';
  }

  // Validate the date
  if (isNaN(date.getTime())) {
    console.warn('Invalid date:', dateString);
    return '';
  }

  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const year = String(date.getFullYear()).slice(-2);
  return `${day}-${month}-${year}`;
};

// Abbreviate test names
const formatTestName = (testName) => {
  if (!testName) return '';
  const lowerTest = testName.toLowerCase();
  if (lowerTest.includes('skin')) return 'skin Test';
  if (lowerTest.includes('photo')) return 'photo Test';
  return testName;
};

// Generate print content for customer statement
export const generateCustomerStatementContent = (customerData, company = null, logo = null) => {
  const { customerName, customerPhone, code, totalAmount, entries = [] } = customerData;
  const printCompany = resolvePrintCompany(company);
  const companyAddress = formatCompanyAddress(printCompany);
  const companyPhone = formatCompanyPhone(printCompany);

  // Format currency
  const formatCurrency = (amount) => {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).format(amount);
  };

  // Generate rows for each entry
  const entryRows = entries.map(entry => `
    <tr>
      <td class="token">${escapeHtml(entry.tokenNo || '')}</td>
      <td class="date">${escapeHtml(formatDate(entry.date))}</td>
      <td class="test">${escapeHtml(formatTestName(entry.test) || '')}</td>
      <td class="amount">${entry.amount ? `₹${escapeHtml(entry.amount)}` : ''}</td>
    </tr>
  `).join('');

  return `
    <!DOCTYPE html>
    <html>
      <head>
        <title>${escapeHtml(`Customer Statement - ${printCompany.name}`)}</title>
        <style>
          @page { 
            size: 80mm auto; 
            margin: 0;
            padding: 0 10mm 0 0;
          }
          body { 
            font-family: Arial, sans-serif;
            width: 72mm; /* Standard width for 80mm printers */
            margin: 0 auto;
            padding: 1mm;
            font-size: 12px;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .header { 
            text-align: center; 
            margin: 0 0 2px 0;
            border-bottom: 1px solid black; 
            padding-bottom: 2px; 
            display: flex;
            align-items: center;
            justify-content: center;
          }
          .logo-container {
            display: flex;
            align-items: center;
            justify-content: center;
          }
          .logo {
            width: 30px;
            height: 30px;
            margin-right: 5px;
            object-fit: contain;
            filter: grayscale(100%) contrast(120%) brightness(0%);
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
            margin-top: -4px;
          }
          .header-text {
            display: flex;
            flex-direction: column;
            justify-content: center;
          }
          .header-title {
            font-size: 20px;
            margin: 0 0 2px 0;
            line-height: 1.1;
            vertical-align: middle;
          }
          .header-subtitle {
            font-size: 12px;
            margin: 0;
            line-height: 1.2;
          }
          .header-subtitle.company-tagline {
            font-size: 14px;
            font-weight: bold;
          }
          .customer-info {
            border-bottom: 1px dashed #000;
            font-size: 12px;
            font-weight: bold;
          }
          .info-row {
            display: flex;
            margin: 1mm 0;
          }
          .secondary-info {
            display: flex;
            justify-content: space-between;
            width: 100%;
            } 
          table {
            width: 100%;
            border-collapse: collapse;
            margin: 0;
            font-size: 12px;
            table-layout: fixed;
          }
          th {
            text-align: left;
            border-bottom: 1px solid #000;
            padding: 3px 0;
            font-weight: bold;
          }
          td {
            padding: 3px 0;
            vertical-align: top;
          }
          .token { 
            width: 15%;
          }
          .date { 
            width: 20%;
          }
          .test { 
            width: 25%;
          }
          .amount { 
            width: 20%;
            text-align: right;
            white-space: nowrap;
          }
          .total-row {
            font-weight: bold;
            border-top: 1px solid #000;
            margin-top: 2px;
            padding-top: 3px;
            text-align: right;
            font-size: 12px;
          }
          .total-amount {
            font-weight: bold;
            font-size: 14px;
          }
          .footer {
            text-align: center;
            margin-top: 3px;
            padding-top: 3px;
            border-top: 1px dashed #000;
            font-style: italic;
            font-size: 10px;
          }
          @media print {
            body {
              padding: 0;
            }
            .no-print {
              display: none !important;
            }
          }
        </style>
      </head>
      <body>
        <div class="header">
          <div class="header-text">
            <div class="logo-container">
                ${logo ? `<img src="${escapeHtml(logo)}" alt="${escapeHtml(`${printCompany.name} Logo`)}" class="logo"/>` : ''}
                <h1 class="header-title">${escapeHtml(printCompany.name)}</h1>
            </div>
            ${printCompany.tagline ? `<p class="header-subtitle company-tagline">${escapeHtml(printCompany.tagline)}</p>` : ''}
            ${companyAddress ? `<p class="header-subtitle">${escapeHtml(companyAddress)}</p>` : ''}
            ${companyPhone ? `<p class="header-subtitle">${escapeHtml(companyPhone)}</p>` : ''}
          </div>        
        </div>
        
        <div class="customer-info">
          <div class="info-row">
            <span>${escapeHtml(customerName || 'N/A')}</span>
          </div>
          <div class="info-row">
            <div class="secondary-info">
              <span>${escapeHtml(code || 'N/A')}</span>
              <span>${escapeHtml(customerPhone || 'N/A')}</span>
            </div>
          </div>
        </div>

        <table>
          <thead>
            <tr>
              <th>Token</th>
              <th>Date</th>
              <th>Test</th>
              <th class="amount">Amount</th>
            </tr>
          </thead>
          <tbody>
            ${entryRows}
          </tbody>
        </table>

        <div class="total-row">
          Total Outstanding:  <span class="total-amount">${formatCurrency(totalAmount)}</span>
        </div>

        <div class="footer">
          Thank you for your business
        </div>
      </body>
    </html>
  `;
};

// Helper function to format time to AM/PM
const formatTimeToAMPM = (time24) => {
  if (!time24) return '';
  const [hours, minutes] = time24.split(':');
  const hour = parseInt(hours, 10);
  const ampm = hour >= 12 ? 'PM' : 'AM';
  const hour12 = hour % 12 || 12;
  return `${hour12}:${minutes} ${ampm}`;
};

// Browser-dialog fallback. Still used when running outside Electron, and as the
// safety net when the silent print fails, so the operator always gets a receipt.
const printViaDialog = (printContent) => {
  const printWindow = window.open('', '', 'width=800,height=400');
  if (!printWindow) {
    throw new Error('Popup was blocked. Please allow popups for this site.');
  }

  printWindow.document.write(printContent);
  printWindow.document.close();

  // Print after a short delay to ensure content is loaded
  setTimeout(() => {
    printWindow.print();
    printWindow.close();
  }, 250);
};

/**
 * Prints the 80mm customer statement.
 *
 * Prefers the Electron thermal printer so no dialog appears and no popup blocker
 * is involved. Falls back to the browser dialog if the silent print fails, so a
 * printer error never leaves the operator without a way to get the statement.
 *
 * @returns {Promise<{ confirmed: boolean, reason?: string }>} `confirmed` is true
 *   only when the spooler took the job; the dialog path cannot be confirmed
 *   because the operator may cancel it.
 */
export const printCustomerStatement = async (customerData, company = null) => {
  // Inline the saved logo before generating the markup - a `data:` URL print
  // cannot resolve a file path, so an un-inlined logo prints a blank header.
  const printCompany = resolvePrintCompany(company);
  const logo = await getStatementLogo(printCompany.logo);

  const printContent = generateCustomerStatementContent(customerData, printCompany, logo);

  const isElectronEnv = window.electron && window.electron.isElectron;

  if (isElectronEnv) {
    try {
      const result = await window.electron.silentPrintCustomerStatement(printContent);
      if (!result.success) {
        throw new Error(result.error || 'Silent print failed');
      }
      return { confirmed: true };
    } catch (error) {
      // Do not surface this - fall through so a printer hiccup still produces a
      // receipt via the dialog.
      console.error('Customer statement silent print failed, using dialog:', error);
    }
  }

  printViaDialog(printContent);
  return { confirmed: false, reason: 'dialog' };
};
