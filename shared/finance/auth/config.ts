import "server-only";

export const SESSION_SECONDS = 8 * 60 * 60;
export const OWNER_ID = "finance-owner";

export class AuthConfigurationError extends Error {
  readonly field: string;

  constructor(field: string) {
    super("Finance authentication is not configured");
    this.name = "AuthConfigurationError";
    this.field = field;
  }
}

export type AuthConfig = {
  /** Primary configured app origin (FINANCE_APP_ORIGIN when set, else first allowed origin). */
  origin: string;
  /** Origins permitted for CSRF / Origin header checks (includes preview deployment URLs). */
  allowedOrigins: readonly string[];
  secure: boolean;
  cookieName: string;
  passwordHash: string;
  signingKey: Uint8Array;
};

function isLocalHostname(hostname: string): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

function parseConfiguredAppOrigin(
  raw: string | undefined,
  allowHttpLocal: boolean,
): string | null {
  if (!raw?.trim()) {
    return null;
  }
  try {
    const url = new URL(raw.trim());
    const local = isLocalHostname(url.hostname);
    const httpLocalAllowed = local && url.protocol === "http:" && allowHttpLocal;
    if (
      raw.trim() !== url.origin ||
      url.username ||
      url.password ||
      (url.protocol !== "https:" && !httpLocalAllowed)
    ) {
      throw new AuthConfigurationError("FINANCE_APP_ORIGIN");
    }
    return url.origin;
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      throw error;
    }
    throw new AuthConfigurationError("FINANCE_APP_ORIGIN");
  }
}

/** Vercel sets hostnames without scheme; ignore invalid values (no throw). */
export function vercelHostToHttpsOrigin(hostOrUrl: string | undefined): string | null {
  if (!hostOrUrl?.trim()) {
    return null;
  }
  const trimmed = hostOrUrl.trim();
  const withoutScheme = trimmed.replace(/^https?:\/\//i, "");
  if (withoutScheme.includes("/")) {
    return null;
  }
  const host = withoutScheme.trim();
  if (!host || host.includes("@") || host.includes(" ") || !/^[a-zA-Z0-9.-]+$/.test(host)) {
    return null;
  }
  try {
    const url = new URL(`https://${host}`);
    if (url.protocol !== "https:" || url.username || url.password) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function parseSigningKey(env: Partial<NodeJS.ProcessEnv>): Uint8Array {
  const encodedKey = env.FINANCE_SESSION_SECRET || "";
  if (!/^[A-Za-z0-9_-]{43,172}$/.test(encodedKey)) {
    throw new AuthConfigurationError("FINANCE_SESSION_SECRET");
  }
  const base64 = encodedKey.replace(/-/g, "+").replace(/_/g, "/");
  const signingKey = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  if (signingKey.length < 32) {
    throw new AuthConfigurationError("FINANCE_SESSION_SECRET");
  }
  return signingKey;
}

function parsePasswordHash(env: Partial<NodeJS.ProcessEnv>): string {
  const passwordHash = env.FINANCE_PASSWORD_HASH || "";
  const hash = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$[A-Za-z0-9+/]{16,86}\$[A-Za-z0-9+/]{32,86}$/.exec(
    passwordHash,
  );
  if (!hash || +hash[1] < 19456 || +hash[1] > 65536 || +hash[2] < 2 || +hash[2] > 6 || +hash[3] < 1 || +hash[3] > 4) {
    throw new AuthConfigurationError("FINANCE_PASSWORD_HASH");
  }
  return passwordHash;
}

export function getAuthConfig(env: Partial<NodeJS.ProcessEnv> = process.env): AuthConfig {
  const dynamodbLocal =
    Boolean(env.FINANCE_DYNAMODB_ENDPOINT) &&
    isLocalHostname(new URL(env.FINANCE_DYNAMODB_ENDPOINT!).hostname);
  const allowHttpLocal = env.NODE_ENV !== "production" || dynamodbLocal;
  const vercelEnv = env.VERCEL_ENV;

  const appOrigin = parseConfiguredAppOrigin(env.FINANCE_APP_ORIGIN, allowHttpLocal);

  const allowed = new Set<string>();
  if (appOrigin) {
    allowed.add(appOrigin);
  }

  if (vercelEnv === "preview") {
    const fromUrl = vercelHostToHttpsOrigin(env.VERCEL_URL);
    const fromBranch = vercelHostToHttpsOrigin(env.VERCEL_BRANCH_URL);
    if (fromUrl) {
      allowed.add(fromUrl);
    }
    if (fromBranch) {
      allowed.add(fromBranch);
    }
  }

  if (vercelEnv === "production") {
    if (!appOrigin) {
      throw new AuthConfigurationError("FINANCE_APP_ORIGIN");
    }
  } else if (vercelEnv === "preview") {
    if (allowed.size === 0) {
      throw new AuthConfigurationError("FINANCE_APP_ORIGIN");
    }
  } else if (!vercelEnv) {
    if (!appOrigin) {
      throw new AuthConfigurationError("FINANCE_APP_ORIGIN");
    }
  } else if (!appOrigin) {
    throw new AuthConfigurationError("FINANCE_APP_ORIGIN");
  }

  const primaryOrigin = appOrigin ?? [...allowed][0];
  if (!primaryOrigin) {
    throw new AuthConfigurationError("FINANCE_APP_ORIGIN");
  }

  const signingKey = parseSigningKey(env);
  const passwordHash = parsePasswordHash(env);
  const secure = primaryOrigin.startsWith("https://");

  return {
    origin: primaryOrigin,
    allowedOrigins: [...allowed],
    secure,
    cookieName: secure ? "__Host-finance-session" : "finance-session-local",
    passwordHash,
    signingKey,
  };
}