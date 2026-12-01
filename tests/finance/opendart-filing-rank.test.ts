import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isNoiseFilingReportName,
  rankFilingsForOutlook,
} from "../../shared/finance/data/opendart-filing-rank";
import type { Filing } from "../../shared/finance/data/types";
import { SAMSUNG_CORP_CODE, SAMSUNG_CORP_NAME } from "./fixtures/opendart-filings";

function filing(reportName: string, receiptNo: string): Filing {
  return {
    receiptNo,
    corpCode: SAMSUNG_CORP_CODE,
    corpName: SAMSUNG_CORP_NAME,
    reportName,
    filingType: "정기공시",
    publishedDate: "2026-10-01",
    timePrecision: "date",
    firstSeenAt: 1,
    url: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptNo}`,
    isCorrection: false,
  };
}

test("ownership reports are treated as noise", () => {
  assert.ok(isNoiseFilingReportName("주요사항보고서(임원ㆍ주요주주 소유보고)"));
});

test("rankFilingsForOutlook prefers quarterly and earnings over noise", () => {
  const ranked = rankFilingsForOutlook(
    [
      filing("주요사항보고서(임원ㆍ주요주주 소유보고)", "1"),
      filing("분기보고서 (2026.09)", "2"),
      filing("[공정공시] 잠정실적", "3"),
      filing("주요사항보고서(배당결정)", "4"),
    ],
    10,
  );
  assert.equal(ranked.length, 3);
  assert.ok(!ranked.some((r) => r.reportName.includes("임원")));
  assert.ok(ranked.some((r) => r.reportName.includes("잠정") || r.reportName.includes("분기")));
});