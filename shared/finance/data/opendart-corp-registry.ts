import "server-only";
import { unzipSync } from "fflate";
import type { OpenDartConfig } from "./opendart-client";
import { OpenDartError } from "./opendart-client";

export type DartCorpEntry = {
  readonly corpCode: string;
  readonly corpName: string;
  readonly stockCode?: string;
};

export type DartCorpRegistry = {
  readonly entries: readonly DartCorpEntry[];
  readonly byCorpCode: ReadonlyMap<string, DartCorpEntry>;
  readonly byStockCode: ReadonlyMap<string, DartCorpEntry>;
};

export type CorpResolveResult =
  | { status: "found"; entry: DartCorpEntry }
  | { status: "ambiguous"; query: string; candidates: DartCorpEntry[] }
  | { status: "not_found"; query: string };

const CORP_REGISTRY_TTL_MS = 24 * 60 * 60 * 1000;

let cachedRegistry: { loadedAt: number; registry: DartCorpRegistry } | undefined;

export function normalizeCorpName(name: string): string {
  return name
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\(주\)|㈜|주식회사/g, "")
    .trim()
    .toLowerCase();
}

export function isDartCorpCode(value: string): boolean {
  return /^\d{8}$/.test(value.trim());
}

export function isKrxStockCode(value: string): boolean {
  return /^\d{6}$/.test(value.trim());
}

function extractXmlTag(block: string, tag: string): string | undefined {
  const match = block.match(new RegExp(`<${tag}>([^<]*)</${tag}>`, "i"));
  const value = match?.[1]?.trim();
  return value && value.length > 0 ? value : undefined;
}

/** Parse OpenDART corpCode.xml body (listed companies filtered when stock_code present). */
export function parseCorpCodeXml(xml: string, listedOnly = true): DartCorpRegistry {
  const entries: DartCorpEntry[] = [];
  const byCorpCode = new Map<string, DartCorpEntry>();
  const byStockCode = new Map<string, DartCorpEntry>();

  const blocks = xml.split(/<list>/i).slice(1);
  for (const raw of blocks) {
    const block = raw.split(/<\/list>/i)[0] ?? raw;
    const corpCode = extractXmlTag(block, "corp_code");
    const corpName = extractXmlTag(block, "corp_name");
    if (!corpCode || !corpName) {
      continue;
    }
    const stockRaw = extractXmlTag(block, "stock_code");
    const stockCode = stockRaw?.replace(/\s/g, "");
    if (listedOnly && (!stockCode || stockCode.length !== 6)) {
      continue;
    }
    const entry: DartCorpEntry = { corpCode, corpName, stockCode: stockCode || undefined };
    entries.push(entry);
    byCorpCode.set(corpCode, entry);
    if (stockCode) {
      byStockCode.set(stockCode, entry);
    }
  }

  return { entries, byCorpCode, byStockCode };
}

export function clearCorpRegistryCache(): void {
  cachedRegistry = undefined;
}

export async function fetchCorpRegistry(
  config: OpenDartConfig,
  options?: { forceRefresh?: boolean; xmlOverride?: string }
): Promise<DartCorpRegistry> {
  if (options?.xmlOverride) {
    return parseCorpCodeXml(options.xmlOverride, true);
  }

  const now = Date.now();
  if (!options?.forceRefresh && cachedRegistry && now - cachedRegistry.loadedAt < CORP_REGISTRY_TTL_MS) {
    return cachedRegistry.registry;
  }

  const url = new URL(`${config.baseUrl}/corpCode.xml`);
  url.searchParams.set("crtfc_key", config.apiKey);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    const response = await fetch(url.toString(), {
      method: "GET",
      signal: controller.signal,
      headers: { "User-Agent": "ZakkdevFinance/1.0" },
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      throw new OpenDartError(`corpCode.xml returned ${response.status}`, "api_error");
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    const unzipped = unzipSync(new Uint8Array(buffer));
    const xmlName = Object.keys(unzipped).find((k) => k.toLowerCase().endsWith(".xml"));
    if (!xmlName) {
      throw new OpenDartError("corpCode.zip did not contain XML", "parse_error");
    }
    const xml = new TextDecoder("utf-8").decode(unzipped[xmlName]!);
    const registry = parseCorpCodeXml(xml, true);
    cachedRegistry = { loadedAt: now, registry };
    return registry;
  } catch (error) {
    clearTimeout(timeoutId);
    if (error instanceof OpenDartError) {
      throw error;
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw new OpenDartError("corpCode.xml request timed out", "timeout");
    }
    throw new OpenDartError(
      error instanceof Error ? error.message : "Failed to load corpCode.xml",
      "api_error"
    );
  }
}

export function resolveCompanyInRegistry(
  registry: DartCorpRegistry,
  query: { corpName?: string; corpCode?: string; stockCode?: string }
): CorpResolveResult {
  const corpCodeInput = query.corpCode?.trim();
  if (corpCodeInput && isDartCorpCode(corpCodeInput)) {
    const entry = registry.byCorpCode.get(corpCodeInput);
    return entry
      ? { status: "found", entry }
      : { status: "not_found", query: corpCodeInput };
  }

  const stockInput = query.stockCode?.trim() || (corpCodeInput && isKrxStockCode(corpCodeInput) ? corpCodeInput : undefined);
  if (stockInput) {
    const padded = stockInput.padStart(6, "0");
    const entry = registry.byStockCode.get(padded) ?? registry.byStockCode.get(stockInput);
    return entry
      ? { status: "found", entry }
      : { status: "not_found", query: stockInput };
  }

  const nameInput = query.corpName?.trim();
  if (!nameInput) {
    return { status: "not_found", query: "" };
  }

  if (isDartCorpCode(nameInput)) {
    const entry = registry.byCorpCode.get(nameInput);
    return entry ? { status: "found", entry } : { status: "not_found", query: nameInput };
  }
  if (isKrxStockCode(nameInput)) {
    const padded = nameInput.padStart(6, "0");
    const entry = registry.byStockCode.get(padded);
    return entry ? { status: "found", entry } : { status: "not_found", query: nameInput };
  }

  const normalized = normalizeCorpName(nameInput);
  const exact = registry.entries.filter((e) => normalizeCorpName(e.corpName) === normalized);
  if (exact.length === 1) {
    return { status: "found", entry: exact[0]! };
  }
  if (exact.length > 1) {
    return { status: "ambiguous", query: nameInput, candidates: exact.slice(0, 10) };
  }

  const partial = registry.entries.filter((e) => {
    const n = normalizeCorpName(e.corpName);
    return n.includes(normalized) || normalized.includes(n);
  });
  if (partial.length === 1) {
    return { status: "found", entry: partial[0]! };
  }
  if (partial.length > 1) {
    return { status: "ambiguous", query: nameInput, candidates: partial.slice(0, 10) };
  }

  return { status: "not_found", query: nameInput };
}

export async function resolveDartCompany(
  config: OpenDartConfig,
  query: { corpName?: string; corpCode?: string; stockCode?: string },
  options?: { xmlOverride?: string }
): Promise<CorpResolveResult> {
  const registry = await fetchCorpRegistry(config, { xmlOverride: options?.xmlOverride });
  return resolveCompanyInRegistry(registry, query);
}