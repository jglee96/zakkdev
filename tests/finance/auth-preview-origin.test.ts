import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { hash } from "@node-rs/argon2";
import {
  AuthConfigurationError,
  getAuthConfig,
  vercelHostToHttpsOrigin,
} from "../../shared/finance/auth/config";
import { hasTrustedOrigin } from "../../shared/finance/auth/http";

const PASSWORD = "test-only-long-password";

async function baseEnv(overrides: Partial<NodeJS.ProcessEnv> = {}): Promise<NodeJS.ProcessEnv> {
  return {
    NODE_ENV: "production",
    FINANCE_PASSWORD_HASH: await hash(PASSWORD, { memoryCost: 19456, timeCost: 2, parallelism: 1 }),
    FINANCE_SESSION_SECRET: randomBytes(32).toString("base64url"),
    ...overrides,
  };
}

test("vercelHostToHttpsOrigin rejects invalid hosts", () => {
  assert.equal(vercelHostToHttpsOrigin(""), null);
  assert.equal(vercelHostToHttpsOrigin("not a host"), null);
  assert.equal(vercelHostToHttpsOrigin("user@evil.com"), null);
  assert.equal(vercelHostToHttpsOrigin("https://ok.vercel.app/extra"), null);
});

test("preview allows VERCEL_URL only without FINANCE_APP_ORIGIN", async () => {
  const cfg = getAuthConfig(
    await baseEnv({
      VERCEL_ENV: "preview",
      VERCEL: "1",
      VERCEL_URL: "zakkdev-git-branch-team.vercel.app",
    }),
  );
  assert.deepEqual(cfg.allowedOrigins, ["https://zakkdev-git-branch-team.vercel.app"]);
  assert.equal(cfg.secure, true);
});

test("preview allows VERCEL_BRANCH_URL and merges with FINANCE_APP_ORIGIN", async () => {
  const cfg = getAuthConfig(
    await baseEnv({
      VERCEL_ENV: "preview",
      VERCEL: "1",
      FINANCE_APP_ORIGIN: "https://zakklee.dev",
      VERCEL_URL: "zakkdev-preview.vercel.app",
      VERCEL_BRANCH_URL: "zakkdev-git-feat.vercel.app",
    }),
  );
  assert.equal(cfg.allowedOrigins.length, 3);
  assert.ok(cfg.allowedOrigins.includes("https://zakklee.dev"));
  assert.ok(cfg.allowedOrigins.includes("https://zakkdev-preview.vercel.app"));
  assert.ok(cfg.allowedOrigins.includes("https://zakkdev-git-feat.vercel.app"));
  assert.equal(cfg.origin, "https://zakklee.dev");
});

test("hasTrustedOrigin accepts any configured allowed origin", async () => {
  const cfg = getAuthConfig(
    await baseEnv({
      VERCEL_ENV: "preview",
      VERCEL: "1",
      VERCEL_URL: "preview-only.vercel.app",
    }),
  );
  const request = new Request("https://preview-only.vercel.app/api/finance/auth/login", {
    method: "POST",
    headers: { Origin: "https://preview-only.vercel.app" },
  });
  assert.equal(hasTrustedOrigin(request, cfg), true);
});

test("production without FINANCE_APP_ORIGIN fails", async () => {
  const env = await baseEnv({ VERCEL_ENV: "production", VERCEL: "1" });
  assert.throws(() => getAuthConfig(env), AuthConfigurationError);
});

test("production does not trust VERCEL_URL origin even when set", async () => {
  const cfg = getAuthConfig(
    await baseEnv({
      VERCEL_ENV: "production",
      VERCEL: "1",
      FINANCE_APP_ORIGIN: "https://zakklee.dev",
      VERCEL_URL: "zakkdev-preview.vercel.app",
    }),
  );
  assert.deepEqual(cfg.allowedOrigins, ["https://zakklee.dev"]);
  const request = new Request("https://zakklee.dev/api/finance/auth/login", {
    method: "POST",
    headers: { Origin: "https://zakkdev-preview.vercel.app" },
  });
  assert.equal(hasTrustedOrigin(request, cfg), false);
});

test("non-Vercel requires FINANCE_APP_ORIGIN unchanged", async () => {
  const missing = await baseEnv({});
  assert.throws(() => getAuthConfig(missing), (error) => {
    assert.ok(error instanceof AuthConfigurationError);
    assert.equal(error.field, "FINANCE_APP_ORIGIN");
    return true;
  });
  const cfg = getAuthConfig(
    await baseEnv({
      FINANCE_APP_ORIGIN: "https://finance.example.com",
    }),
  );
  assert.deepEqual(cfg.allowedOrigins, ["https://finance.example.com"]);
});

test("preview ignores invalid VERCEL_URL when branch URL is valid", async () => {
  const cfg = getAuthConfig(
    await baseEnv({
      VERCEL_ENV: "preview",
      VERCEL: "1",
      VERCEL_URL: "not a valid host",
      VERCEL_BRANCH_URL: "valid-branch.vercel.app",
    }),
  );
  assert.deepEqual(cfg.allowedOrigins, ["https://valid-branch.vercel.app"]);
});