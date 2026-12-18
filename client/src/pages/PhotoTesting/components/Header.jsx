import { useEffect, useState } from 'react';
import { useCompanyDetails } from '../../../context/CompanyDetailsContext';
import { FALLBACK_COMPANY_LOGO, resolvePrintCompany } from '../../../lib/companyBranding';

const Header = () => {
  const { companyDetails } = useCompanyDetails();
  const company = resolvePrintCompany(companyDetails);

  // If the saved logo fails to load, fall back to the bundled SS GOLD logo.
  // Hide the image only if that also fails, so no broken-image icon shows.
  const [logoSrc, setLogoSrc] = useState(company.logo);
  const [logoFailed, setLogoFailed] = useState(false);
  useEffect(() => {
    setLogoSrc(company.logo);
    setLogoFailed(false);
  }, [company.logo]);
  const handleLogoError = () => {
    if (logoSrc !== FALLBACK_COMPANY_LOGO) setLogoSrc(FALLBACK_COMPANY_LOGO);
    else setLogoFailed(true);
  };

  return (
    <div className="flex items-center h-[65px]">
      <img
        src={logoSrc}
        alt={`${company.name} Logo`}
        onError={handleLogoError}
        style={logoFailed ? { display: 'none' } : undefined}
        className="w-[80px] h-[80px] object-contain -mt-[10px] -ml-[10px]"
      />
      <div className="ml-2 min-w-0 overflow-hidden">
        <h1
          className="text-[42px] font-bold leading-none truncate"
          style={{
            background: 'linear-gradient(90deg, rgba(214,164,6,1) 0%, rgba(255,215,0,1) 50%, rgba(214,164,6,1) 100%)',
            WebkitBackgroundClip: 'text',
            WebkitTextFillColor: 'transparent',
            color: 'transparent'
          }}
        >
          {company.name}
        </h1>
        {company.tagline ? (
          <h2 className="text-[15px] font-bold text-red-600 -mt-[5px] text-left truncate">{company.tagline}</h2>
        ) : null}
      </div>
    </div>
  );
};

export default Header;
