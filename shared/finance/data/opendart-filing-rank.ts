import "server-only";
import type { Filing } from "./types";

export const OUTLOOK_PUBLICATION_TYPES = ["A", "I", "B"] as const;

const NOISE_REPORT_PATTERNS: RegExp[] = [
  /임원\s*·\s*주요주주|임원.*주요주주/i,
  /주요주주\s*소유|소유\s*보고|소유상황/i,
  /대량보유\s*및\s*변동|특정증권\s*등\s*소유/i,
  /지분\s*변동|지분공시/i,
];

const HIGHLIGHT_REPORT_PATTERNS: RegExp[] = [
  /분기보고서|반기보고서|사업보고서/i,
  /잠정\s*실적|공정\s*공시|연결\s*잠정/i,
  /배당|자기주식|주요사항보고|합병|유상증자|무상증자/i,
];

export function isNoiseFilingReportName(reportName: string): boolean {
  return NOISE_REPORT_PATTERNS.some((re) => re.test(reportName));
}

export function outlookFilingPriority(reportName: string): number {
  if (isNoiseFilingReportName(reportName)) {
    return -100;
  }
  for (let i = 0; i < HIGHLIGHT_REPORT_PATTERNS.length; i++) {
    if (HIGHLIGHT_REPORT_PATTERNS[i]!.test(reportName)) {
      return 100 - i;
    }
  }
  return 0;
}

export function dedupeFilingsByReceipt(filings: Filing[]): Filing[] {
  const map = new Map<string, Filing>();
  for (const f of filings) {
    map.set(f.receiptNo, f);
  }
  return [...map.values()];
}

export function rankFilingsForOutlook(filings: Filing[], limit: number): Filing[] {
  return dedupeFilingsByReceipt(filings)
    .filter((f) => !isNoiseFilingReportName(f.reportName))
    .sort((a, b) => {
      const prio = outlookFilingPriority(b.reportName) - outlookFilingPriority(a.reportName);
      if (prio !== 0) {
        return prio;
      }
      return b.publishedDate.localeCompare(a.publishedDate);
    })
    .slice(0, limit);
}

export function compactFilingSummary(filings: Filing[]) {
  return filings.map((f) => ({
    receiptNo: f.receiptNo,
    reportName: f.reportName,
    filingType: f.filingType,
    publishedDate: f.publishedDate,
    url: f.url,
    isCorrection: f.isCorrection,
  }));
}