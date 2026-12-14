import poppins400Devanagari from '../assets/fonts/poppins-400-devanagari.woff2';
import poppins400LatinExt from '../assets/fonts/poppins-400-latin-ext.woff2';
import poppins400Latin from '../assets/fonts/poppins-400-latin.woff2';
import poppins500Devanagari from '../assets/fonts/poppins-500-devanagari.woff2';
import poppins500LatinExt from '../assets/fonts/poppins-500-latin-ext.woff2';
import poppins500Latin from '../assets/fonts/poppins-500-latin.woff2';
import poppins600Devanagari from '../assets/fonts/poppins-600-devanagari.woff2';
import poppins600LatinExt from '../assets/fonts/poppins-600-latin-ext.woff2';
import poppins600Latin from '../assets/fonts/poppins-600-latin.woff2';
import poppins700Devanagari from '../assets/fonts/poppins-700-devanagari.woff2';
import poppins700LatinExt from '../assets/fonts/poppins-700-latin-ext.woff2';
import poppins700Latin from '../assets/fonts/poppins-700-latin.woff2';
import allura400LatinExt from '../assets/fonts/allura-400-latin-ext.woff2';
import allura400Latin from '../assets/fonts/allura-400-latin.woff2';

// Locally bundled Poppins + Allura (woff2 subsets, OFL — see
// assets/fonts/FONT-LICENSES.txt) so print HTML renders with identical
// metrics with or without internet. Vite inlines these imports as base64
// data URIs (see assetsInlineLimit in vite.config.js), which is required
// because generated print documents have no base path to resolve a
// relative font URL against (data: / about:blank documents).
const face = (family, weight, src, unicodeRange) =>
  `@font-face { font-family: '${family}'; font-style: normal; font-weight: ${weight}; font-display: swap; src: url(${src}) format('woff2'); unicode-range: ${unicodeRange}; }`;

const LATIN_RANGE =
  'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD';
const LATIN_EXT_RANGE =
  'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF';
// Includes U+20B9 (₹), used on token receipts.
const DEVANAGARI_RANGE =
  'U+0900-097F, U+1CD0-1CF4, U+1CF7-1CF9, U+200C-200D, U+20A8, U+20B9, U+20F0, U+25CC, U+A830-A839, U+A8E0-A8FF, U+11B00-11B0A';

export const PRINT_FONT_FACE_CSS = [
  face('Poppins', 400, poppins400Devanagari, DEVANAGARI_RANGE),
  face('Poppins', 400, poppins400LatinExt, LATIN_EXT_RANGE),
  face('Poppins', 400, poppins400Latin, LATIN_RANGE),
  face('Poppins', 500, poppins500Devanagari, DEVANAGARI_RANGE),
  face('Poppins', 500, poppins500LatinExt, LATIN_EXT_RANGE),
  face('Poppins', 500, poppins500Latin, LATIN_RANGE),
  face('Poppins', 600, poppins600Devanagari, DEVANAGARI_RANGE),
  face('Poppins', 600, poppins600LatinExt, LATIN_EXT_RANGE),
  face('Poppins', 600, poppins600Latin, LATIN_RANGE),
  face('Poppins', 700, poppins700Devanagari, DEVANAGARI_RANGE),
  face('Poppins', 700, poppins700LatinExt, LATIN_EXT_RANGE),
  face('Poppins', 700, poppins700Latin, LATIN_RANGE),
  face('Allura', 400, allura400LatinExt, LATIN_EXT_RANGE),
  face('Allura', 400, allura400Latin, LATIN_RANGE),
].join('\n');
