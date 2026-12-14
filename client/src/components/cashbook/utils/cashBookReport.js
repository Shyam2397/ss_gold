import {
  escapeHtml,
  formatCompanyAddress,
  formatCompanyPhone,
  resolvePrintCompany,
} from '../../../lib/companyBranding';
import { getPrintLogo } from '../../../lib/printLogo';
import { exportToExcel } from '../../../utils/excelExport';
import { formatAmount } from '../../../utils/format';

const toNumber = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
};

const formatCurrency = (value) => `₹ ${formatAmount(value)}`;

const formatReportDate = (value) => {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
};

const formatPeriod = (period) => {
  const start = formatReportDate(period?.start);
  const end = formatReportDate(period?.end);
  if (start && end) return start === end ? start : `${start} - ${end}`;
  return start || end || 'Current period';
};

const getParticularsText = (particulars) => {
  if (typeof particulars === 'object' && particulars !== null) {
    return [
      particulars.test,
      particulars.tokenNo ? `#${particulars.tokenNo}` : '',
      particulars.name,
    ].filter(Boolean).join(' • ');
  }
  return particulars || '';
};

const getAdjustmentTotals = (transactions) => (
  (transactions || []).reduce((totals, transaction) => {
    if (!transaction.isAdjustment) return totals;
    if (transaction.type === 'Income') totals.additions += toNumber(transaction.credit);
    if (transaction.type === 'Expense') totals.deductions += toNumber(transaction.debit);
    return totals;
  }, { additions: 0, deductions: 0 })
);

const buildTransactionRows = (transactions, openingBalance) => {
  let runningBalance = toNumber(openingBalance);
  return (transactions || []).map((transaction) => {
    if (transaction.type === 'Income') runningBalance += toNumber(transaction.credit);
    if (transaction.type === 'Expense') runningBalance -= toNumber(transaction.debit);
    return { ...transaction, runningBalance };
  });
};

const buildPrintHtml = ({ transactions, cashInfo, period, company, logo }) => {
  const printCompany = resolvePrintCompany(company);
  const companyAddress = formatCompanyAddress(printCompany);
  const companyPhone = formatCompanyPhone(printCompany);
  const info = cashInfo || {};
  const rows = buildTransactionRows(transactions, info.openingBalance);
  const adjustments = getAdjustmentTotals(transactions);
  const periodLabel = formatPeriod(period);

  const logoHtml = logo
    ? `<img class="logo" src="${escapeHtml(logo)}" alt="${escapeHtml(printCompany.name)} logo" />`
    : '';
  const companyHeading = printCompany.tagline || printCompany.name;
  const addressHtml = companyAddress
    ? `<p class="contact-line">${escapeHtml(companyAddress)}</p>`
    : '';
  const phoneHtml = companyPhone
    ? `<p class="contact-line">${escapeHtml(companyPhone)}</p>`
    : '';
  const contactHtml = `
    <div class="company-contact">
      <p class="company-heading">${escapeHtml(companyHeading)}</p>
      ${addressHtml}
      ${phoneHtml}
    </div>
  `;
  const reportDate = formatReportDate(new Date());

  const summaryRows = [
    ['Opening Balance', info.openingBalance],
    ['Total Income', info.totalIncome],
    ['Total Expenses', info.totalExpense],
    ['Net Change', info.netChange],
    ['Closing Balance', info.closingBalance],
    ['Opening Pending', info.openingPending],
    ['Current Pending', info.totalPending],
    ['Outstanding Pending', info.totalOutstandingPending],
    ['Cash Adjustment Additions', adjustments.additions],
    ['Cash Adjustment Deductions', adjustments.deductions],
  ].map(([label, value]) => `
    <div class="summary-card">
      <span>${escapeHtml(label)}</span>
      <strong>${escapeHtml(formatCurrency(value))}</strong>
    </div>
  `).join('');

  const transactionRows = rows.length
    ? rows.map((row) => `
      <tr class="${row.isAdjustment ? 'adjustment' : ''}">
        <td class="center">${escapeHtml(formatReportDate(row.date))}</td>
        <td>${escapeHtml(getParticularsText(row.particulars))}</td>
        <td class="center">${escapeHtml(row.paymentStatus || row.type || '')}</td>
        <td class="amount">${escapeHtml(formatCurrency(row.debit))}</td>
        <td class="amount">${escapeHtml(formatCurrency(row.credit))}</td>
        <td class="amount">${escapeHtml(formatCurrency(row.runningBalance))}</td>
      </tr>
    `).join('')
    : '<tr><td class="empty" colspan="6">No transactions in this period.</td></tr>';

  return `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8" />
        <title>${escapeHtml(`Cash Book - ${printCompany.name}`)}</title>
        <style>
          @page { size: A4 portrait; margin: 10mm; }
          * { box-sizing: border-box; }
          body {
            margin: 0;
            color: #1f2937;
            font-family: Arial, Helvetica, sans-serif;
            font-size: 10.5px;
            background: #ffffff;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }
          .report-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 18px;
            border-bottom: 2px solid #FFD700;
            padding-bottom: 9px;
          }
          .brand-block {
            display: flex;
            align-items: center;
            gap: 10px;
            min-width: 0;
          }
          .brand-copy { min-width: 0; }
          .logo {
            flex: 0 0 auto;
            height: 78px;
            width: auto;
            max-width: 120px;
            object-fit: contain;
            image-rendering: auto;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          .company-name {
            color: #FFD700;
            font-size: 40pt;
            font-weight: 700;
            line-height: 1.02;
            margin-top: 6px;
            overflow-wrap: anywhere;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          .company-contact {
            flex: 0 1 46%;
            font-size: 10pt;
            font-weight: 600;
            line-height: 1.25;
            min-width: 0;
            text-align: left;
          }
          .company-heading {
            color: #FF0000;
            font-size: 16pt;
            font-weight: 600;
            line-height: 1.1;
            margin: 0 0 2px;
            overflow-wrap: anywhere;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          .contact-line {
            color: #32CD32;
            font-size: 9pt;
            font-weight: 600;
            line-height: 1.25;
            margin: 0;
            overflow-wrap: anywhere;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
          .report-title-row {
            display: flex;
            align-items: flex-end;
            justify-content: space-between;
            gap: 16px;
            margin: 14px 0 8px;
          }
          .report-title-row h1 {
            margin: 0;
            color: #78350f;
            font-size: 19px;
            letter-spacing: 0.05em;
            text-transform: uppercase;
          }
          .report-meta {
            display: flex;
            border: 1px solid #ead8b4;
            border-radius: 6px;
            background: #fffdf5;
            margin-bottom: 14px;
            overflow: hidden;
          }
          .meta-item {
            border-right: 1px solid #ead8b4;
            flex: 1 1 0;
            min-width: 0;
            padding: 7px 10px;
          }
          .meta-item:last-child { border-right: 0; }
          .meta-item span {
            color: #92400e;
            display: block;
            font-size: 8px;
            font-weight: 700;
            letter-spacing: 0.08em;
            text-transform: uppercase;
          }
          .meta-item strong {
            color: #1f2937;
            display: block;
            font-size: 11.5px;
            margin-top: 2px;
            overflow-wrap: anywhere;
          }
          .summary {
            display: grid;
            grid-template-columns: repeat(5, minmax(0, 1fr));
            gap: 8px;
            margin-bottom: 14px;
          }
          .summary-card {
            border: 1px solid #fde68a;
            border-radius: 6px;
            background: #fffbeb;
            padding: 8px 10px;
          }
          .summary-card span {
            display: block;
            color: #92400e;
            font-size: 9px;
            letter-spacing: 0.06em;
            text-transform: uppercase;
          }
          .summary-card strong {
            display: block;
            color: #111827;
            font-size: 13px;
            margin-top: 3px;
          }
          table {
            width: 100%;
            border-collapse: collapse;
            table-layout: fixed;
          }
          th {
            background: #f59e0b;
            color: #ffffff;
            font-size: 10px;
            letter-spacing: 0.04em;
            padding: 7px 8px;
            text-align: left;
            text-transform: uppercase;
          }
          td {
            border-bottom: 1px solid #f3e8d1;
            padding: 6px 8px;
            vertical-align: top;
            word-break: break-word;
          }
          tbody tr:nth-child(even) td { background: #fffdf5; }
          .amount {
            font-variant-numeric: tabular-nums;
            text-align: right;
            white-space: nowrap;
          }
          .center { text-align: center; }
          .balance-row td {
            background: #fffbeb !important;
            border-bottom: 1px solid #f59e0b;
            border-top: 1px solid #f59e0b;
            color: #78350f;
            font-weight: 700;
          }
          .adjustment td { background: #f0fdf4 !important; }
          .empty {
            color: #78716c;
            padding: 18px;
            text-align: center;
          }
          .footer {
            color: #78716c;
            display: flex;
            font-size: 9px;
            justify-content: space-between;
            margin-top: 14px;
          }
          @media print {
            thead { display: table-header-group; }
            tr { page-break-inside: avoid; }
          }
        </style>
      </head>
      <body>
        <header class="report-header">
          <div class="brand-block">
            ${logoHtml}
            <div class="brand-copy">
              <div class="company-name">${escapeHtml(printCompany.name)}</div>
            </div>
          </div>
          ${contactHtml}
        </header>

        <div class="report-title-row">
          <h1>Cash Book</h1>
        </div>

        <div class="report-meta">
          <div class="meta-item">
            <span>Date</span>
            <strong>${escapeHtml(reportDate)}</strong>
          </div>
          <div class="meta-item">
            <span>Account Name</span>
            <strong>Cash Book</strong>
          </div>
          <div class="meta-item">
            <span>Period</span>
            <strong>${escapeHtml(periodLabel)}</strong>
          </div>
        </div>

        <section class="summary">${summaryRows}</section>

        <table>
          <colgroup>
            <col style="width: 12%" />
            <col style="width: 34%" />
            <col style="width: 10%" />
            <col style="width: 14%" />
            <col style="width: 14%" />
            <col style="width: 16%" />
          </colgroup>
          <thead>
            <tr>
              <th class="center">Date</th>
              <th>Particulars</th>
              <th class="center">Type</th>
              <th class="amount">Debit</th>
              <th class="amount">Credit</th>
              <th class="amount">Balance</th>
            </tr>
          </thead>
          <tbody>
            <tr class="balance-row">
              <td></td>
              <td>Opening Balance</td>
              <td></td>
              <td></td>
              <td></td>
              <td class="amount">${escapeHtml(formatCurrency(info.openingBalance))}</td>
            </tr>
            ${transactionRows}
            <tr class="balance-row">
              <td></td>
              <td>Closing Balance</td>
              <td></td>
              <td></td>
              <td></td>
              <td class="amount">${escapeHtml(formatCurrency(info.closingBalance))}</td>
            </tr>
          </tbody>
        </table>

        <footer class="footer">
          <span>${escapeHtml(printCompany.name)}</span>
          <span>Cash Book report</span>
        </footer>
      </body>
    </html>
  `;
};

export const printCashBookReport = async ({ transactions, cashInfo, period, company }) => {
  const printWindow = window.open('', '_blank', 'width=1200,height=800');
  if (!printWindow) {
    throw new Error('Unable to open the print window. Please allow popups for this app and try again.');
  }

  const printCompany = resolvePrintCompany(company);

  try {
    const logo = await getPrintLogo(printCompany.logo);
    if (printWindow.closed) {
      throw new Error('The print window was closed before the report could be prepared.');
    }

    const html = buildPrintHtml({
      transactions,
      cashInfo,
      period,
      company: printCompany,
      logo,
    });

    printWindow.document.open();
    printWindow.document.write(html);
    printWindow.document.close();

    const triggerPrint = () => {
      if (printWindow.closed) return;
      try {
        printWindow.focus();
        printWindow.print();
        setTimeout(() => {
          if (!printWindow.closed) printWindow.close();
        }, 500);
      } catch (error) {
        console.error('Failed to open the cash book print dialog:', error);
        if (!printWindow.closed) printWindow.close();
        alert('Unable to open the print dialog. Please try again.');
      }
    };

    if (printWindow.document.readyState === 'complete') {
      setTimeout(triggerPrint, 200);
    } else {
      printWindow.addEventListener('load', () => setTimeout(triggerPrint, 200), { once: true });
    }
  } catch (error) {
    if (!printWindow.closed) printWindow.close();
    throw error;
  }
};

const buildExcelRows = ({ transactions, cashInfo, period }) => {
  const info = cashInfo || {};
  const adjustments = getAdjustmentTotals(transactions);
  const rows = [
    {
      Date: period?.start || undefined,
      Particulars: 'Opening Balance',
      Type: undefined,
      'Debit Amount': undefined,
      'Credit Amount': undefined,
      'Balance Amount': toNumber(info.openingBalance),
    },
  ];

  let runningBalance = toNumber(info.openingBalance);
  (transactions || []).forEach((transaction) => {
    if (transaction.type === 'Income') runningBalance += toNumber(transaction.credit);
    if (transaction.type === 'Expense') runningBalance -= toNumber(transaction.debit);

    rows.push({
      Date: transaction.date,
      Particulars: getParticularsText(transaction.particulars),
      Type: transaction.paymentStatus || transaction.type || '',
      'Debit Amount': toNumber(transaction.debit),
      'Credit Amount': toNumber(transaction.credit),
      'Balance Amount': runningBalance,
    });
  });

  rows.push(
    {
      Date: period?.end || undefined,
      Particulars: 'Closing Balance',
      Type: undefined,
      'Debit Amount': undefined,
      'Credit Amount': undefined,
      'Balance Amount': toNumber(info.closingBalance),
    },
    {
      Date: undefined,
      Particulars: 'Total Income',
      Type: undefined,
      'Debit Amount': undefined,
      'Credit Amount': toNumber(info.totalIncome),
      'Balance Amount': undefined,
    },
    {
      Date: undefined,
      Particulars: 'Total Expenses',
      Type: undefined,
      'Debit Amount': toNumber(info.totalExpense),
      'Credit Amount': undefined,
      'Balance Amount': undefined,
    },
    {
      Date: undefined,
      Particulars: 'Net Change',
      Type: undefined,
      'Debit Amount': undefined,
      'Credit Amount': undefined,
      'Balance Amount': toNumber(info.netChange),
    },
    {
      Date: undefined,
      Particulars: 'Opening Pending',
      Type: undefined,
      'Debit Amount': undefined,
      'Credit Amount': undefined,
      'Balance Amount': toNumber(info.openingPending),
    },
    {
      Date: undefined,
      Particulars: 'Current Pending',
      Type: undefined,
      'Debit Amount': undefined,
      'Credit Amount': undefined,
      'Balance Amount': toNumber(info.totalPending),
    },
    {
      Date: undefined,
      Particulars: 'Outstanding Pending',
      Type: undefined,
      'Debit Amount': undefined,
      'Credit Amount': undefined,
      'Balance Amount': toNumber(info.totalOutstandingPending),
    },
    {
      Date: undefined,
      Particulars: 'Cash Adjustment Additions',
      Type: undefined,
      'Debit Amount': undefined,
      'Credit Amount': adjustments.additions,
      'Balance Amount': undefined,
    },
    {
      Date: undefined,
      Particulars: 'Cash Adjustment Deductions',
      Type: undefined,
      'Debit Amount': adjustments.deductions,
      'Credit Amount': undefined,
      'Balance Amount': undefined,
    }
  );

  return rows;
};

export const exportCashBookToExcel = async ({ transactions, cashInfo, period }) => {
  const rows = buildExcelRows({ transactions, cashInfo, period });
  const start = period?.start || new Date().toISOString().slice(0, 10);
  const end = period?.end || start;
  return exportToExcel(rows, 'Cash Book', `cashbook_${start}_to_${end}.xlsx`);
};
