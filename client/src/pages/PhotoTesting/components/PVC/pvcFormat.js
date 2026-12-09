export const formatDate = (dateString) => {
  if (!dateString) return 'N/A';
  try {
    return new Date(dateString)
      .toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: '2-digit' })
      .replace(/\//g, '-');
  } catch {
    return 'N/A';
  }
};

export const formatWeight = (value) => {
  if (value == null || value === '') return '-';
  const num = parseFloat(value);
  return Number.isNaN(num) ? '-' : num.toFixed(3);
};

// Fixed value: there is no XRF accuracy field in the Photo Testing form data.
export const getXrfText = () => 'XRF Accuracy +/-0.25%';
