import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { randomUUID } from "node:crypto";
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  createBot,
  createMessage,
  deleteBot,
  getRecentMessages,
  getBotConversationHistory,
  runAgent,
  createMockLLMClient,
  type LLMResponse,
  type AgentRuntimeConfig,
  RepositoryError,
} from "../../shared/finance/agent";

let client: DynamoDBDocumentClient;
let rawClient: DynamoDBClient;
const dataTableName = `FinanceBotIsolation-${randomUUID()}`;

const repoConfig = {
  tableName: dataTableName,
  client: null as unknown as DynamoDBDocumentClient,
};

function mockAgentRuntime(
  mock: ReturnType<typeof createMockLLMClient>,
  extra?: Partial<AgentRuntimeConfig>,
): AgentRuntimeConfig {
  return {
    llmConfig: {
      apiKey: "mock",
      baseURL: "mock",
      model: "mock/model",
      maxRetries: 0,
      timeoutMs: 20000,
    },
    llmClient: mock.client,
    repoConfig,
    callLLMFn: mock.callLLM,
    ...extra,
  };
}

before(async () => {
  rawClient = new DynamoDBClient({
    region: "ap-northeast-2",
    endpoint: process.env.FINANCE_DYNAMODB_ENDPOINT || "http://127.0.0.1:8000",
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
  });

  await rawClient.send(
    new CreateTableCommand({
      TableName: dataTableName,
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
      AttributeDefinitions: [
        { AttributeName: "pk", AttributeType: "S" },
        { AttributeName: "sk", AttributeType: "S" },
      ],
      BillingMode: "PAY_PER_REQUEST",
    }),
  );

  client = DynamoDBDocumentClient.from(rawClient, {
    marshallOptions: { removeUndefinedValues: true },
  });
  repoConfig.client = client;
});

after(async () => {
  await rawClient.send(new DeleteTableCommand({ TableName: dataTableName })).catch(() => undefined);
  rawClient.destroy();
});

const ownerA = "owner-a";
const ownerB = "owner-b";

test("getRecentMessages filters by ownerId", async () => {
  const bot = await createBot(repoConfig, ownerA, { template: "kr-stock", name: "KR" });

  await createMessage(repoConfig, ownerA, { botId: bot.id, role: "user", content: "owned by A" });
  await createMessage(repoConfig, ownerB, {
    botId: bot.id,
    role: "user",
    content: "wrong owner",
  });

  const scoped = await getRecentMessages(repoConfig, bot.id, 20, ownerA);
  assert.ok(scoped.every((m) => m.ownerId === ownerA));
  assert.ok(!scoped.some((m) => m.content === "wrong owner"));
});

test("getBotConversationHistory does not include another bot's partition bleed", async () => {
  const botA = await createBot(repoConfig, ownerA, { template: "kr-stock", name: "A" });
  const botB = await createBot(repoConfig, ownerA, { template: "kr-stock", name: "B" });

  await createMessage(repoConfig, ownerA, { botId: botA.id, role: "user", content: "only A" });
  await createMessage(repoConfig, ownerA, { botId: botB.id, role: "user", content: "only B" });

  const historyA = await getBotConversationHistory(repoConfig, botA.id, 20, ownerA);
  assert.ok(!historyA.some((h) => h.content === "only B"));
  assert.ok(historyA.some((h) => h.content === "only A"));
});

test("sync chat blocks invoke_bot (no nested agent run)", async () => {
  const mainBot = await createBot(repoConfig, ownerA, { template: "main", name: "Main" });
  const child = await createBot(repoConfig, ownerA, { template: "kr-stock", name: "Child" });

  const mockResponses: LLMResponse[] = [
    {
      content: null,
      toolCalls: [
        {
          id: "call-1",
          name: "invoke_bot",
          arguments: JSON.stringify({ botId: child.id, message: "nested" }),
        },
      ],
      usage: { inputTokens: 50, outputTokens: 10 },
      model: "mock",
    },
    {
      content: "done after blocked invoke",
      toolCalls: [],
      usage: { inputTokens: 50, outputTokens: 10 },
      model: "mock",
    },
  ];

  const mock = createMockLLMClient(mockResponses);
  const runtimeConfig = mockAgentRuntime(mock, { allowNestedAgentRuns: false });

  const result = await runAgent(mainBot, "child 호출", runtimeConfig);
  assert.equal(result.status, "completed");
  assert.equal(result.botId, mainBot.id);

  const childHistory = await getBotConversationHistory(repoConfig, child.id, 10, ownerA);
  assert.equal(childHistory.length, 0);
});

test("deleteBot rejects main template", async () => {
  const mainBot = await createBot(repoConfig, ownerA, { template: "main", name: "Main" });
  await assert.rejects(
    () => deleteBot(repoConfig, ownerA, mainBot.id),
    (err: unknown) => err instanceof RepositoryError && err.code === "validation",
  );
});