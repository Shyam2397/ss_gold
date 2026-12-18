// Validation for values bound to PostgreSQL DATE / TIME parameters.
//
// Display-formatted strings like 'DD-MM-YYYY' are ambiguous: PostgreSQL reads
// them according to the session DateStyle (MDY vs DMY), so the same payload
// stores a different calendar day - or fails outright with 22008 when the
// first component exceeds 12. Database-bound values must be ISO 'YYYY-MM-DD',
// which every DateStyle parses identically.

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_VALUE = /^([01]?\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?$/;

function isValidISODate(value) {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE.exec(value.trim());
  if (!match) return false;
  const [, y, m, d] = match;
  // Round-trip through UTC so '2026-02-30' is rejected, not silently rolled over.
  const dt = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return (
    dt.getUTCFullYear() === Number(y) &&
    dt.getUTCMonth() === Number(m) - 1 &&
    dt.getUTCDate() === Number(d)
  );
}

function isValidTime(value) {
  return typeof value === 'string' && TIME_VALUE.test(value.trim());
}

// Returns an error message when the value is missing (required) or not in a
// Postgres-safe format; null when acceptable. Empty string counts as missing.
function checkDateParam(value, { required = true, field = 'date' } = {}) {
  if (value == null || String(value).trim() === '') {
    return required ? `${field} is required` : null;
  }
  return isValidISODate(value)
    ? null
    : `Invalid ${field} "${value}" - expected YYYY-MM-DD`;
}

function checkTimeParam(value, { required = true, field = 'time' } = {}) {
  if (value == null || String(value).trim() === '') {
    return required ? `${field} is required` : null;
  }
  return isValidTime(value)
    ? null
    : `Invalid ${field} "${value}" - expected HH:mm`;
}

module.exports = { isValidISODate, isValidTime, checkDateParam, checkTimeParam };
