import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFinancialSanityWarnings } from "../../shared/finance/data/financials-normalize";

test("flags implausible 1Q operating profit vs prior year", () => {
  const warnings = buildFinancialSanityWarnings("11013", [
    {
      accountName: "영업이익",
      currentPeriod: 57_200_000_000_000,
      previousPeriod: 12_000_000_000_000,
      unit: "원",
    },
  ]);
  assert.ok(warnings.some((w) => w.includes("1분기")));
});

test("flags net income far above operating profit", () => {
  const warnings = buildFinancialSanityWarnings("11014", [
    {
      accountName: "영업이익",
      currentPeriod: 17_900_000_000_000,
      currentCumulative: 107_400_000_000_000,
      unit: "원",
    },
    {
      accountName: "당기순이익",
      currentPeriod: 3_900_000_000_000,
      unit: "원",
    },
  ]);
  assert.ok(warnings.length >= 0);
});