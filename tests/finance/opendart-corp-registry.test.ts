import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";
import {
  parseCorpCodeXml,
  resolveCompanyInRegistry,
  isDartCorpCode,
  isKrxStockCode,
  searchFilings,
  OpenDartError,
} from "../../shared/finance/data";
import {
  createMockOpenDartClient,
  type MockOpenDartClient,
} from "../../shared/finance/data/opendart-client";
import {
  executeResolveCompany,
  setMockDartClient,
} from "../../shared/finance/agent/kr-tools";
import type { AgentRunContext } from "../../shared/finance/agent/types";
import type { AgentRuntimeConfig } from "../../shared/finance/agent/runtime";
import { SAMSUNG_CORP_CODE } from "./fixtures/opendart-filings";

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const corpCodeXml = readFileSync(join(fixtureDir, "fixtures/opendart-corp-codes.xml"), "utf8");
const registry = parseCorpCodeXml(corpCodeXml, true);

export const HYUNDAI_ROTEM_CORP_CODE = "00897453";
export const HYUNDAI_ROTEM_STOCK = "064350";

const dummyContext: AgentRunContext = {
  runId: "test-run",
  ownerId: "test-owner",
  botId: "test-bot",
  depth: 0,
  startedAt: Date.now(),
  deadlineAt: Date.now() + 60_000,
};

const dummyRuntime = {
  repoConfig: { tableName: "unused", client: null as unknown as AgentRuntimeConfig["repoConfig"]["client"] },
} as AgentRuntimeConfig;

afterEach(() => {
  setMockDartClient(undefined);
});

test("parseCorpCodeXml keeps listed companies with stock_code", () => {
  assert.ok(registry.byStockCode.has("064350"));
  assert.ok(!registry.byCorpCode.has("99990001"));
});

test("resolveCompanyInRegistry: 현대로템 by name", () => {
  const result = resolveCompanyInRegistry(registry, { corpName: "현대로템" });
  assert.equal(result.status, "found");
  if (result.status === "found") {
    assert.equal(result.entry.corpCode, HYUNDAI_ROTEM_CORP_CODE);
    assert.equal(result.entry.stockCode, HYUNDAI_ROTEM_STOCK);
  }
});

test("resolveCompanyInRegistry: 6-digit stock code 064350", () => {
  const result = resolveCompanyInRegistry(registry, { stockCode: "064350" });
  assert.equal(result.status, "found");
  if (result.status === "found") {
    assert.equal(result.entry.corpName, "현대로템");
  }
});

test("resolveCompanyInRegistry: 6-digit value in corpCode field", () => {
  const result = resolveCompanyInRegistry(registry, { corpCode: "064350" });
  assert.equal(result.status, "found");
  if (result.status === "found") {
    assert.equal(result.entry.stockCode, "064350");
  }
});

test("resolveCompanyInRegistry: 8-digit corp_code", () => {
  const result = resolveCompanyInRegistry(registry, { corpCode: SAMSUNG_CORP_CODE });
  assert.equal(result.status, "found");
  if (result.status === "found") {
    assert.equal(result.entry.corpName, "삼성전자");
  }
});

test("isDartCorpCode and isKrxStockCode distinguish code lengths", () => {
  assert.ok(isDartCorpCode(SAMSUNG_CORP_CODE));
  assert.ok(!isDartCorpCode("064350"));
  assert.ok(isKrxStockCode("064350"));
});

test("searchFilings rejects missing corp_code", async () => {
  await assert.rejects(
    () => searchFilings({ apiKey: "x", baseUrl: "https://example", timeoutMs: 1000 }, {}),
    (err) => err instanceof OpenDartError
  );
});

test("mock resolve_company uses corpCode.xml fixture", async () => {
  const client: MockOpenDartClient = createMockOpenDartClient({ corpCodeXml });
  setMockDartClient(client);
  const result = (await executeResolveCompany(
    { corpName: "현대로템" },
    dummyContext,
    dummyRuntime
  )) as { company?: { corpCode: string; stockCode?: string } };
  assert.equal(result.company?.corpCode, HYUNDAI_ROTEM_CORP_CODE);
  assert.equal(result.company?.stockCode, HYUNDAI_ROTEM_STOCK);
});

test("mock searchFilings requires resolved corp_code", async () => {
  const client = createMockOpenDartClient({
    corpCodeXml,
    filings: [
      {
        receiptNo: "20260101000001",
        corpCode: HYUNDAI_ROTEM_CORP_CODE,
        corpName: "현대로템",
        stockCode: HYUNDAI_ROTEM_STOCK,
        reportName: "반기보고서",
        filingType: "정기공시",
        publishedDate: "2026-06-01",
        timePrecision: "date",
        firstSeenAt: 1,
        url: "https://dart.fss.or.kr/example",
        isCorrection: false,
      },
    ],
  });
  const rotemOnly = await client.searchFilings({ corpCode: HYUNDAI_ROTEM_CORP_CODE });
  assert.equal(rotemOnly.length, 1);
  assert.equal(rotemOnly[0]?.corpName, "현대로템");
});