import { generatePrintContent as generateTokenPrintContent } from "../../Token/utils/printUtils";
import { generatePrintContent as generateSkinTestPrintContent } from "../../SkinTesting/utils/printUtils";
import { resolvePrintCompany } from "../../../lib/companyBranding";

const SAMPLE_TOKEN = {
  tokenNo: "T001",
  date: "2025-01-01",
  time: "10:00",
  name: "Test Customer",
  test: "Skin Testing",
  weight: "10.000",
  sample: "Ring",
  amount: "100",
};

const SAMPLE_SKIN_TEST = {
  tokenNo: "T001",
  date: "2025-01-01",
  time: "10:00",
  name: "Test Customer",
  sample: "Ring",
  weight: 10,
  gold_fineness: 91.6,
  karat: 21.98,
  remarks: "Test print",
  copper: 5.2,
  silver: 2.8,
  zinc: 0.4,
};

export const buildTokenTestHtml = (company) => {
  const printCompany = resolvePrintCompany(company);
  return generateTokenPrintContent(SAMPLE_TOKEN, printCompany.logo, printCompany);
};

export const buildSkinTestTestHtml = (company) => {
  const printCompany = resolvePrintCompany(company);
  return generateSkinTestPrintContent(
    SAMPLE_SKIN_TEST,
    printCompany.logo,
    false,
    printCompany
  );
};
