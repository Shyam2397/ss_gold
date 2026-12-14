const FORMULA_PATTERN = /^\s*[=+\-@]/;
const CONTROL_PATTERN = /^[\t\r]/;

const guardFormula = (value) => {
  if (FORMULA_PATTERN.test(value) || CONTROL_PATTERN.test(value)) {
    return `'${value}`;
  }
  return value;
};

export const escapeCsvCell = (value) => {
  if (value === null || value === undefined) return '""';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);

  const text = guardFormula(String(value));
  return `"${text.replace(/"/g, '""')}"`;
};

export const buildCsv = (headers, rows) => {
  const csvRows = [headers, ...rows].map((row) => row.map(escapeCsvCell).join(','));
  return `\uFEFF${csvRows.join('\r\n')}\r\n`;
};

export const downloadCsv = (content, filename) => {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 0);
};
