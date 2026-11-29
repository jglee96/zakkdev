import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("finance-worker CDK synthesizes single FinanceData table and Nodejs worker", () => {
  const output = mkdtempSync(join(tmpdir(), "finance-worker-cdk-"));
  try {
    const command = spawnSync(
      "node_modules/.bin/tsx",
      ["infra/finance-worker.ts"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          CDK_OUTDIR: output,
          AWS_REGION: "ap-northeast-2",
          CDK_CONTEXT_JSON: JSON.stringify({ vercelRuntimeRoleName: "test-vercel-role" }),
        },
      },
    );
    assert.equal(command.status, 0, command.stderr || command.stdout);

    const template = JSON.parse(
      readFileSync(join(output, "FinanceWorker.template.json"), "utf8"),
    );
    const resources = Object.values(template.Resources) as {
      Type: string;
      Properties: Record<string, unknown>;
    }[];

    const tables = resources.filter((r) => r.Type === "AWS::DynamoDB::Table");
    assert.equal(tables.length, 1, "expected single FINANCE_DATA_TABLE");
    assert.ok(
      (tables[0].Properties.GlobalSecondaryIndexes as unknown[])?.length === 2,
      "expected ByOwnerStatus and ByRoutineScheduled GSIs",
    );

    const lambdas = resources.filter((r) => r.Type === "AWS::Lambda::Function");
    assert.ok(lambdas.some((fn) => fn.Properties.FunctionName === "finance-agent-worker"));

    const outputs = template.Outputs as Record<string, { Value: unknown }>;
    assert.ok(outputs.FinanceDataTableName);
    assert.ok(outputs.SchedulerRoleArn);
    assert.ok(outputs.VercelSchedulerTargetQueueArn);

    const queues = resources.filter((r) => r.Type === "AWS::SQS::Queue");
    assert.equal(queues.length, 3);
    for (const queue of queues) {
      assert.equal(
        queue.Properties.QueueName,
        undefined,
        "SQS queues use CloudFormation-generated names (avoid global name collisions on failed deploy)",
      );
    }

    const workerFn = lambdas.find((fn) => fn.Properties.FunctionName === "finance-agent-worker");
    assert.ok(workerFn);
    assert.equal(
      workerFn.Properties.ReservedConcurrentExecutions,
      undefined,
      "reserved concurrency is unset unless workerReservedConcurrency context is set",
    );
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("finance-worker honors workerReservedConcurrency context", () => {
  const output = mkdtempSync(join(tmpdir(), "finance-worker-cdk-rc-"));
  try {
    const command = spawnSync("node_modules/.bin/tsx", ["infra/finance-worker.ts"], {
      encoding: "utf8",
      env: {
        ...process.env,
        CDK_OUTDIR: output,
        AWS_REGION: "ap-northeast-2",
        CDK_CONTEXT_JSON: JSON.stringify({
          vercelRuntimeRoleName: "test-vercel-role",
          workerReservedConcurrency: 3,
        }),
      },
    });
    assert.equal(command.status, 0, command.stderr || command.stdout);
    const template = JSON.parse(readFileSync(join(output, "FinanceWorker.template.json"), "utf8"));
    const resources2 = Object.values(template.Resources) as { Type: string; Properties: Record<string, unknown> }[];
    const lambdas = resources2.filter((r) => r.Type === "AWS::Lambda::Function");
    const workerFn = lambdas.find((fn) => fn.Properties.FunctionName === "finance-agent-worker");
    assert.equal(workerFn?.Properties.ReservedConcurrentExecutions, 3);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});
