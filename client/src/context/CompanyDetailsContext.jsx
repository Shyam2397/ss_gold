import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { getApi } from '../services/api';
import {
  DEFAULT_COMPANY_DETAILS,
  FALLBACK_COMPANY,
  normalizeCompanyDetails,
  resolveCompanyBranding,
} from '../lib/companyBranding';

const CompanyDetailsContext = createContext({});

export const DEFAULT_BRANDING = FALLBACK_COMPANY;

export const CompanyDetailsProvider = ({ children }) => {
  const [companyDetails, setCompanyDetails] = useState(DEFAULT_COMPANY_DETAILS);

  useEffect(() => {
    document.title = resolveCompanyBranding(companyDetails).name;
  }, [companyDetails]);

  const updateCompanyDetails = useCallback((details) => {
    setCompanyDetails((prev) => normalizeCompanyDetails({ ...prev, ...details }));
  }, []);

  useEffect(() => {
    let cancelled = false;

    const loadCompanyDetails = async () => {
      try {
        const api = await getApi();
        const response = await api.get('/api/company-details');
        if (cancelled) return;
        setCompanyDetails((prev) => normalizeCompanyDetails({ ...prev, ...response.data }));
      } catch (error) {
        console.warn('Failed to load company details from server, using local copy:', error);
        try {
          const savedDetails = window.localStorage.getItem('companyDetails');
          if (cancelled) return;
          if (savedDetails) {
            setCompanyDetails((prev) => normalizeCompanyDetails({
              ...prev,
              ...JSON.parse(savedDetails),
            }));
          }
        } catch (localError) {
          console.error('Failed to load company details:', localError);
        }
      }
    };

    loadCompanyDetails();

    return () => {
      cancelled = true;
    };
  }, []);

  const value = useMemo(
    () => ({ companyDetails, updateCompanyDetails }),
    [companyDetails, updateCompanyDetails]
  );

  return (
    <CompanyDetailsContext.Provider value={value}>
      {children}
    </CompanyDetailsContext.Provider>
  );
};

export const useCompanyDetails = () => useContext(CompanyDetailsContext);