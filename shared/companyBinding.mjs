// Shared license/company binding logic.
//
// Pure ESM, no Node or Electron dependencies - imported by the React client
// (company settings) and unit-tested from Node. The license payload's
// companyName is soft-bound to company_details.name: it prefills an empty
// company name and warns on material mismatch, but never overwrites saved
// details or blocks legitimate corrections.

const LEGAL_SUFFIXES = new Set([
  'pvt', 'private', 'ltd', 'limited', 'llp', 'llc', 'inc', 'incorporated',
  'corp', 'corporation', 'company', 'co', 'traders', 'trading', 'enterprises',
  'enterprise', 'industries', 'industry', 'sons', 'son', 'and', '&'
]);

export function normalizeCompanyName(name) {
  if (typeof name !== 'string') return '';
  return name
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(pvt|ltd|llp|llc|inc|corp)\b\.?/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Material comparison: normalized token sets must match, ignoring order and
// trailing legal-form words. "Shyam Sons" vs "Shyam Sons Pvt Ltd" match;
// "Shyam Gold" vs "Shyam Silvers" do not.
export function companyNamesMatch(a, b) {
  const tokensA = normalizeCompanyName(a).split(' ').filter(Boolean);
  const tokensB = normalizeCompanyName(b).split(' ').filter(Boolean);
  if (tokensA.length === 0 || tokensB.length === 0) return false;

  const stripLegal = (tokens) => {
    const out = [...tokens];
    while (out.length > 1 && LEGAL_SUFFIXES.has(out[out.length - 1])) out.pop();
    return out;
  };
  const coreA = stripLegal(tokensA);
  const coreB = stripLegal(tokensB);
  if (coreA.length === 0 || coreB.length === 0) return false;

  const setA = new Set(coreA);
  const setB = new Set(coreB);
  if (setA.size !== setB.size) return false;
  for (const t of setA) if (!setB.has(t)) return false;
  return true;
}

// Decide how the license company name relates to saved company details.
// Returns one of:
//   'unlicensed' - no license company name available (dev mode / not activated)
//   'empty'      - no company name saved yet -> safe to prefill from license
//   'match'      - saved name matches license -> nothing to do
//   'warn'       - saved name differs materially -> show non-blocking warning
export function evaluateCompanyBinding({ licenseCompanyName, existingName } = {}) {
  const licenseName = typeof licenseCompanyName === 'string' ? licenseCompanyName.trim() : '';
  if (!licenseName) return { state: 'unlicensed', licenseCompanyName: null, existingName: existingName || '' };

  const existing = typeof existingName === 'string' ? existingName.trim() : '';
  if (!existing) {
    return { state: 'empty', licenseCompanyName: licenseName, existingName: '', prefillName: licenseName };
  }
  if (companyNamesMatch(licenseName, existing)) {
    return { state: 'match', licenseCompanyName: licenseName, existingName: existing };
  }
  return {
    state: 'warn',
    licenseCompanyName: licenseName,
    existingName: existing,
    message:
      `This installation is licensed to "${licenseName}", but the saved company name is ` +
      `"${existing}". Please verify the company details are correct.`
  };
}
