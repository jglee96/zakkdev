import "server-only";

export const REPORT_CODE_LABELS: Record<string, string> = {
  "11011": "사업보고서(연간)",
  "11012": "반기보고서",
  "11013": "1분기보고서",
  "11014": "3분기보고서",
};

export const REPORT_CODE_PERIOD_HINT: Record<string, string> = {
  "11011":
    "연간: thstrm_amount는 당해연도, frmtrm_amount는 전년도(동일 기간)입니다.",
  "11012":
    "반기: thstrm_amount는 당기 반기, thstrm_add_amount는 당기 누적(있을 때)입니다.",
  "11013":
    "1분기: thstrm_amount는 1분기 단기, thstrm_add_amount는 당기 누적(1~3월)입니다. 분기 단일 지표는 thstrm_amount를 우선하세요.",
  "11014":
    "3분기: thstrm_amount는 3분기 단기, thstrm_add_amount는 9개월 누적일 수 있습니다. 분기·누적을 혼동하지 마세요.",
};

export type ParsedFinancialRow = {
  accountName: string;
  currentPeriod?: number;
  currentCumulative?: number;
  previousPeriod?: number;
  previousCumulative?: number;
  unit: string;
};

export function findAccountAmount(
  rows: ParsedFinancialRow[],
  accountMatchers: RegExp[],
): ParsedFinancialRow | undefined {
  return rows.find((row) =>
    accountMatchers.some((re) => re.test(row.accountName)),
  );
}

export function buildFinancialSanityWarnings(
  reportCode: string,
  rows: ParsedFinancialRow[],
): string[] {
  const warnings: string[] = [];
  const op = findAccountAmount(rows, [/영업이익/]);
  const net = findAccountAmount(rows, [/당기순이익|분기순이익|반기순이익/]);

  if (op?.currentPeriod !== undefined && op.previousPeriod !== undefined) {
    if (op.currentPeriod > op.previousPeriod * 3 && reportCode === "11013") {
      warnings.push(
        "1분기 영업이익(thstrm_amount)이 전년 동기 대비 비정상적으로 큽니다. 누적(thstrm_add_amount)과 혼동했는지 확인하세요.",
      );
    }
  }

  if (
    op?.currentCumulative !== undefined &&
    op?.currentPeriod !== undefined &&
    op.currentCumulative < op.currentPeriod
  ) {
    warnings.push(
      "누적(thstrm_add_amount)이 당기(thstrm_amount)보다 작습니다. 필드 매핑을 확인하세요.",
    );
  }

  if (
    op?.currentPeriod !== undefined &&
    net?.currentPeriod !== undefined &&
    op.currentPeriod > 0 &&
    net.currentPeriod > op.currentPeriod * 2
  ) {
    warnings.push(
      "당기순이익이 영업이익보다 과도하게 큽니다. 단위(원) 및 연결/별도 구분을 확인하세요.",
    );
  }

  if (
    op?.currentCumulative !== undefined &&
    op?.currentPeriod !== undefined &&
    reportCode === "11014" &&
    op.currentCumulative < op.currentPeriod * 0.5
  ) {
    warnings.push(
      "3분기 보고서에서 누적 영업이익이 분기값보다 현저히 작습니다. reprt_code·누적 필드를 다시 확인하세요.",
    );
  }

  return warnings;
}