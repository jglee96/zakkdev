import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function synthTemplate(entry: string, context: Record<string, unknown>, stackId: string) {
  const output = mkdtempSync(join(tmpdir(), `finance-policy-${stackId}-`));
  const command = spawnSync("node_modules/.bin/tsx", [entry], {
    encoding: "utf8",
    env: {
      ...process.env,
      CDK_OUTDIR: output,
      AWS_REGION: "ap-northeast-2",
      CDK_CONTEXT_JSON: JSON.stringify(context),
    },
  });
  assert.equal(command.status, 0, command.stderr || command.stdout);
  const template = JSON.parse(readFileSync(join(output, `${stackId}.template.json`), "utf8"));
  rmSync(output, { recursive: true, force: true });
  return template;
}

function collectIamPolicyNames(template: { Resources: Record<string, { Type: string; Properties?: Record<string, unknown> }> }) {
  const names: string[] = [];
  for (const resource of Object.values(template.Resources)) {
    if (resource.Type !== "AWS::IAM::Policy") continue;
    const policyName = resource.Properties?.PolicyName;
    if (typeof policyName === "string") {
      names.push(policyName);
    }
  }
  return names;
}

test("runtime IAM policy names are unique across finance stacks on the shared Vercel role", () => {
  const role = "finance-vercel-runtime";
  const templates = [
    synthTemplate("infra/finance-auth.ts", { runtimeRoleName: role }, "FinanceAuth"),
    synthTemplate("infra/finance-budget.ts", { runtimeRoleName: role }, "FinanceBudget"),
    synthTemplate("infra/finance-worker.ts", { vercelRuntimeRoleName: role }, "FinanceWorker"),
  ];

  const allNames = templates.flatMap(collectIamPolicyNames).filter((name) => name.includes("Runtime") || name.includes("Vercel"));
  const unique = new Set(allNames);
  assert.equal(
    unique.size,
    allNames.length,
    `duplicate runtime/Vercel policy names: ${allNames.join(", ")}`,
  );
  assert.ok(allNames.includes("FinanceAuthRuntimePolicy"));
  assert.ok(allNames.includes("FinanceBudgetRuntimePolicy"));
  assert.ok(allNames.includes("FinanceWorkerVercelSchedulerPolicy"));
  assert.ok(allNames.includes("FinanceWorkerVercelDataPolicy"));
});