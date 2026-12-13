import FallbackLogo from '../assets/logo.png';

export const FALLBACK_COMPANY_NAME = 'SS GOLD';
export const FALLBACK_COMPANY_LOGO = FallbackLogo;

export const FALLBACK_COMPANY = {
  name: FALLBACK_COMPANY_NAME,
  logo: FALLBACK_COMPANY_LOGO,
  tagline: '',
};

export const DEFAULT_COMPANY_DETAILS = {
  name: '',
  tagline: '',
  address: '',
  city: '',
  state: '',
  pincode: '',
  phone: '',
  alternatePhone: '',
  email: '',
  website: '',
  gstin: '',
  logo: '',
};

const cleanText = (value) => (typeof value === 'string' ? value.trim() : '');

export const normalizeCompanyDetails = (details) => ({
  ...DEFAULT_COMPANY_DETAILS,
  ...(details || {}),
});

export const resolveCompanyBranding = (details) => ({
  name: cleanText(details?.name) || FALLBACK_COMPANY_NAME,
  logo: cleanText(details?.logo) || FALLBACK_COMPANY_LOGO,
  tagline: cleanText(details?.tagline),
});

export const hasValidCompanyDetails = (details) => Boolean(cleanText(details?.name));

export const resolvePrintCompany = (details) => ({
  ...DEFAULT_COMPANY_DETAILS,
  ...(details || {}),
  name: cleanText(details?.name) || FALLBACK_COMPANY_NAME,
  tagline: cleanText(details?.tagline),
  address: cleanText(details?.address),
  city: cleanText(details?.city),
  state: cleanText(details?.state),
  pincode: cleanText(details?.pincode),
  phone: cleanText(details?.phone),
  alternatePhone: cleanText(details?.alternatePhone),
  email: cleanText(details?.email),
  website: cleanText(details?.website),
  gstin: cleanText(details?.gstin),
  logo: cleanText(details?.logo) || FALLBACK_COMPANY_LOGO,
});

export const companyAddressLines = (details) => {
  const addressLines = cleanText(details?.address)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const locality = [cleanText(details?.city), cleanText(details?.state)].filter(Boolean).join(', ');
  const pincode = cleanText(details?.pincode);
  const pinLine = [locality, pincode].filter(Boolean).join(' - ');

  return [...addressLines, pinLine].filter(Boolean);
};

export const formatCompanyAddress = (details) => companyAddressLines(details).join(', ');

export const formatCompanyPhone = (details) => {
  const phone = cleanText(details?.phone) || cleanText(details?.alternatePhone);
  return phone ? `Ph.No: ${phone}` : '';
};

export const escapeHtml = (value) => {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
};
