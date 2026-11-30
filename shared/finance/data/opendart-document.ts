import "server-only";
import { unzipSync } from "fflate";
import type { OpenDartConfig } from "./opendart-client";
import { OpenDartError } from "./opendart-client";

const MAX_DOCUMENT_TEXT_CHARS = 12_000;

function stripXmlToText(xml: string): string {
  const noTags = xml
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
  if (noTags.length <= MAX_DOCUMENT_TEXT_CHARS) {
    return noTags;
  }
  return `${noTags.slice(0, MAX_DOCUMENT_TEXT_CHARS)}…(이하 생략)`;
}

function pickLargestXmlEntry(files: Record<string, Uint8Array>): string | null {
  let bestName: string | null = null;
  let bestSize = 0;
  for (const [name, data] of Object.entries(files)) {
    if (!name.toLowerCase().endsWith(".xml") && !name.toLowerCase().endsWith(".html")) {
      continue;
    }
    if (data.byteLength > bestSize) {
      bestSize = data.byteLength;
      bestName = name;
    }
  }
  if (!bestName) {
    return null;
  }
  return new TextDecoder("utf-8").decode(files[bestName]!);
}

export async function fetchDartDocumentText(
  config: OpenDartConfig,
  receiptNo: string,
): Promise<string | null> {
  const url = new URL(`${config.baseUrl}/document.xml`);
  url.searchParams.set("crtfc_key", config.apiKey);
  url.searchParams.set("rcept_no", receiptNo);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    const response = await fetch(url.toString(), {
      method: "GET",
      signal: controller.signal,
      headers: { "User-Agent": "ZakkdevFinance/1.0" },
    });

    clearTimeout(timeoutId);

    const buffer = await response.arrayBuffer();
    if (buffer.byteLength === 0) {
      return null;
    }

    const head = new TextDecoder("utf-8", { fatal: false }).decode(
      buffer.slice(0, Math.min(256, buffer.byteLength)),
    );
    if (head.trimStart().startsWith("{")) {
      try {
        const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer))) as {
          status?: string;
          message?: string;
        };
        if (json.status && json.status !== "000") {
          throw new OpenDartError(json.message || `document.xml status ${json.status}`, "api_error");
        }
      } catch (error) {
        if (error instanceof OpenDartError) {
          throw error;
        }
        return null;
      }
    }

    if (!response.ok) {
      throw new OpenDartError(`document.xml HTTP ${response.status}`, "api_error");
    }

    const unzipped = unzipSync(new Uint8Array(buffer));
    const raw = pickLargestXmlEntry(unzipped);
    if (!raw) {
      return null;
    }
    return stripXmlToText(raw);
  } catch (error) {
    clearTimeout(timeoutId);
    if (error instanceof OpenDartError) {
      throw error;
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw new OpenDartError("document.xml timed out", "timeout");
    }
    return null;
  }
}