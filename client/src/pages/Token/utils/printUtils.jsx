import loadImage from 'blueimp-load-image';
import {
  escapeHtml,
  formatCompanyAddress,
  formatCompanyPhone,
  resolvePrintCompany,
} from '../../../lib/companyBranding';
import { PRINT_FONT_FACE_CSS } from '../../../lib/printFonts';

export const preloadImages = (imagePaths) => {
  return Promise.all(
    imagePaths.map(path => 
      new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve({ path, img });
        img.onerror = reject;
        img.src = path;
      })
    )
  );
};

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

const formatTimeToAMPM = (time24) => {
  if (!time24) return '';
  const [hours, minutes] = String(time24).split(':');
  const hour = parseInt(hours, 10);
  if (Number.isNaN(hour)) return '';
  const ampm = hour >= 12 ? 'PM' : 'AM';
  const hour12 = hour % 12 || 12;
  return `${hour12}:${minutes} ${ampm}`;
};

export const generatePrintContent = (tokenData, logoBase64, company) => {
  const { tokenNo, date, time, name, test, weight, sample, amount } = tokenData;
  const formattedTime = formatTimeToAMPM(time);
  const safeWeight = parseFloat(weight);
  const safeAmount = parseFloat(amount);
  const printCompany = resolvePrintCompany(company);
  const companyAddress = formatCompanyAddress(printCompany);
  const companyPhone = formatCompanyPhone(printCompany);

  return `
    <html>
      <head>
        <title>${escapeHtml(`Token Receipt - ${printCompany.name}`)}</title>
        <meta charset="utf-8" />
        <style>
          ${PRINT_FONT_FACE_CSS}
          @page {
            size: 80mm auto;
            margin: 0 8mm 0 0;
          }
          body { 
            font-family: 'Poppins', 'Segoe UI', Arial, sans-serif;
            max-width: 300px; 
            margin: 0 auto; 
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
          .content { 
            margin-bottom: 1px;
            border-bottom: 1px dotted black;
            font-weight: 500; 
          }
          .row { 
            display: flex; 
            justify-content: space-between; 
            font-size: 12px; 
          }
          .row span:first-child { 
            font-weight: medium;
            text-transform: uppercase;
            padding-left: 5px;
          }
          .row span:last-child {
            text-align: center;
            width: 50%;
          }
          .date-time {
            display: flex;
            justify-content: end;
            font-size: 12px;
            margin-bottom: 1px;
            border-bottom: 1px dotted black;
            padding-bottom: 1px;
          }
          .date-time span {
            margin-right: 15px;
          }
          .thank-you {
            text-align: center;
            font-size: 16px;
            margin-top: 1px;
            font-style: italic;
            font-family: 'Allura', 'Brush Script MT', 'Segoe Script', cursive;
            font-weight: 600;
          }
        </style>
      </head>
      <body>
        <div class="header">
          <div class="header-text">
            <div class="logo-container">
              ${logoBase64 ? `<img src="${escapeHtml(logoBase64)}" alt="${escapeHtml(`${printCompany.name} Logo`)}" class="logo" />` : ''}
              <h1 class="header-title">${escapeHtml(printCompany.name)}</h1>
            </div>
            ${printCompany.tagline ? `<p class="header-subtitle company-tagline">${escapeHtml(printCompany.tagline)}</p>` : ''}
            ${companyAddress ? `<p class="header-subtitle">${escapeHtml(companyAddress)}</p>` : ''}
            ${companyPhone ? `<p class="header-subtitle">${escapeHtml(companyPhone)}</p>` : ''}
          </div>        
        </div>
        <div class="date-time">
          <span>${escapeHtml(date)}</span>
          <span>${escapeHtml(formattedTime)}</span>
        </div>
        <div class="content">
          <div class="row">
            <span>Token No</span>
            <span>${escapeHtml(tokenNo)}</span>
          </div>
          <div class="row">
            <span>Name</span>
            <span>${escapeHtml(name)}</span>
          </div>
          <div class="row">
            <span>Test</span>
            <span>${escapeHtml(test)}</span>
          </div>
          <div class="row">
            <span>Weight</span>
            <span>${Number.isNaN(safeWeight) ? '' : safeWeight.toFixed(3)} g</span>
          </div>
          <div class="row">
            <span>Sample</span>
            <span>${escapeHtml(sample)}</span>
          </div>
          <div class="row">
            <span>Amount</span>
            <span>&#8377;${escapeHtml(Number.isNaN(safeAmount) ? amount : safeAmount.toFixed(2))}</span>
          </div>
        </div>
        <div class="thank-you">
          Thank You.... Visit Again....
        </div>
      </body>
    </html>
  `;
};
