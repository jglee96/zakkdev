import "server-only";

export const TOOL_RESULT_MAX_JSON_CHARS = 14_000;

const TRUNCATION_NOTE =
  "도구 결과가 길어 일부만 모델에 전달했습니다. 필요하면 검색 기간·공시 건수를 줄여 다시 조회하세요.";

function jsonByteLength(value: unknown): number {
  return JSON.stringify(value).length;
}

function shrinkArrayField(
  base: Record<string, unknown>,
  field: string,
  maxChars: number,
): Record<string, unknown> | null {
  const arr = base[field];
  if (!Array.isArray(arr) || arr.length === 0) {
    return null;
  }

  let kept = [...arr];
  const total = arr.length;
  while (kept.length >= 1 && jsonByteLength({ ...base, [field]: kept }) > maxChars) {
    if (kept.length === 1) {
      break;
    }
    kept = kept.slice(0, Math.ceil(kept.length / 2));
  }

  const next = {
    ...base,
    _truncated: true,
    _truncationNote: TRUNCATION_NOTE,
    [field]: kept,
    [`${field}Omitted`]: total - kept.length,
    [`${field}Total`]: total,
  };

  return jsonByteLength(next) <= maxChars ? next : null;
}

/** Shrink large OpenDART-style tool payloads before they become the next LLM turn. */
export function truncateToolResultForLlm(
  result: unknown,
  maxChars = TOOL_RESULT_MAX_JSON_CHARS,
): unknown {
  if (jsonByteLength(result) <= maxChars) {
    return result;
  }

  if (result && typeof result === "object" && !Array.isArray(result)) {
    const base = { ...(result as Record<string, unknown>) };
    for (const field of ["items", "filings", "theses", "evidence", "accounts"]) {
      const shrunk = shrinkArrayField(base, field, maxChars);
      if (shrunk) {
        return shrunk;
      }
    }
  }

  const preview = JSON.stringify(result).slice(0, Math.max(500, maxChars - 400));
  return {
    _truncated: true,
    _truncationNote: TRUNCATION_NOTE,
    preview,
  };
}

export function formatToolResultForLlm(
  result: unknown,
  maxChars = TOOL_RESULT_MAX_JSON_CHARS,
): string {
  return JSON.stringify(truncateToolResultForLlm(result, maxChars));
}