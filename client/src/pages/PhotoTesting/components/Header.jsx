import { useCompanyDetails } from '../../../context/CompanyDetailsContext';
import { resolvePrintCompany } from '../../../lib/companyBranding';

const Header = () => {
  const { companyDetails } = useCompanyDetails();
  const company = resolvePrintCompany(companyDetails);

  return (
    <div className="flex items-center h-[65px]">
      <img src={company.logo} alt={`${company.name} Logo`} className="w-[80px] h-[80px] object-contain -mt-[10px] -ml-[10px]" />
      <div className="ml-2">
        <h1
          className="text-[42px] font-bold leading-none"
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
          <h2 className="text-[15px] font-bold text-red-600 -mt-[5px] text-left">{company.tagline}</h2>
        ) : null}
      </div>
    </div>
  );
};

export default Header;
