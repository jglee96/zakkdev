import "server-only";
import { randomUUID } from "node:crypto";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { Bot, AgentRunContext, AgentRunResult, CreateBotInput, UpdateBotInput, BotTemplate } from "./types";
import {
  MAX_RECURSION_DEPTH,
  SYNC_DEADLINE_MS,
  SYNC_LLM_TIMEOUT_USER_MESSAGE,
} from "./types";
import { callLLM, createLLMClient, createLLMConfig, LLMProviderError, type LLMConfig, type LLMCallOptions, type LLMResponse } from "./llm-provider";
import { getToolsForBot, parseToolArguments, isToolAllowed } from "./tool-registry";
import { getEffectiveAllowedTools } from "./effective-tools";
import { SYNC_CHAT_KR_ANALYSIS_POLICY } from "./sync-chat-policy";
import { getTemplateDefinition, isValidTemplate } from "./templates";
import {
  createBot,
  getBot,
  getRepositoryConfig,
  listBots,
  updateBot,
  createMessage,
  getBotConversationHistory,
  type RepositoryConfig,
} from "./repositories";
import { STRUCTURED_FINISH_INSTRUCTION } from "../chat/instructions";
import { finalizeAssistantResponse, finalizeFromRespondTool } from "../chat/finalize-response";
import { createSourceRegistry, type SourceRegistry } from "../chat/source-registry";
import { RESPOND_TOOL_NAME } from "../chat/respond-tool";
import type { ValidatedAssistantMessage } from "../chat/types";
import {
  type UsageTracker,
  createUsageTracker,
  recordAgentStep,
  recordAgentCall,
} from "./usage-tracker";
import { resolveSyncCallTimeoutMs } from "./sync-timeouts";
import { formatToolResultForLlm } from "./tool-result-payload";
import { logFinanceLlmCall } from "./llm-call-log";
import type OpenAI from "openai";

export type AgentRuntimeConfig = {
  readonly llmConfig: LLMConfig;
  readonly llmClient: OpenAI;
  readonly repoConfig: RepositoryConfig;
  readonly callLLMFn: typeof callLLM;
  /** When false (default for /api/finance/chat), invoke_bot cannot start nested agent runs. */
  readonly allowNestedAgentRuns?: boolean;
};

function trackLlmResponse(tracker: UsageTracker, response: LLMResponse): UsageTracker {
  return recordAgentCall(
    tracker,
    response.usage.inputTokens,
    response.usage.outputTokens,
    response.usage.reportedCostUsd ?? 0,
  );
}

type SyncLlmCallMeta = {
  runId: string;
  ownerId: string;
  botId: string;
  phase: "agent" | "finalize" | "repair";
};

async function callSyncLlm(
  runtime: AgentRuntimeConfig,
  meta: SyncLlmCallMeta,
  deadlineAt: number,
  options: LLMCallOptions,
): Promise<LLMResponse> {
  const started = Date.now();
  const timeoutMs = resolveSyncCallTimeoutMs(runtime.llmConfig.timeoutMs, deadlineAt, started);
  if (timeoutMs <= 0) {
    throw new LLMProviderError("Insufficient time for LLM call", "timeout");
  }

  try {
    const response = await runtime.callLLMFn(
      runtime.llmClient,
      { ...runtime.llmConfig, timeoutMs },
      options,
    );
    logFinanceLlmCall({
      runId: meta.runId,
      ownerId: meta.ownerId,
      botId: meta.botId,
      model: response.model || runtime.llmConfig.model,
      phase: meta.phase,
      latencyMs: Date.now() - started,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      outcome: "ok",
    });
    return response;
  } catch (error) {
    const outcome =
      error instanceof LLMProviderError && error.code === "timeout" ? "timeout" : "error";
    logFinanceLlmCall({
      runId: meta.runId,
      ownerId: meta.ownerId,
      botId: meta.botId,
      model: runtime.llmConfig.model,
      phase: meta.phase,
      latencyMs: Date.now() - started,
      outcome,
    });
    throw error;
  }
}

export type ToolExecutor = (
  name: string,
  args: Record<string, unknown>,
  context: AgentRunContext,
  runtime: AgentRuntimeConfig
) => Promise<unknown>;

export function createAgentRuntimeConfig(env: Partial<NodeJS.ProcessEnv> = process.env): AgentRuntimeConfig {
  const llmConfig = createLLMConfig(env);
  const llmClient = createLLMClient(llmConfig);
  const repoConfig = getRepositoryConfig(env);

  return {
    llmConfig,
    llmClient,
    repoConfig,
    callLLMFn: callLLM,
  };
}

export async function runAgent(
  bot: Bot,
  userMessage: string,
  runtime: AgentRuntimeConfig,
  parentContext?: AgentRunContext,
  toolExecutor?: ToolExecutor
): Promise<AgentRunResult> {
  const runId = randomUUID();
  const startedAt = Date.now();
  const depth = parentContext ? parentContext.depth + 1 : 0;

  if (depth > MAX_RECURSION_DEPTH) {
    return {
      runId,
      botId: bot.id,
      status: "error",
      error: `Maximum recursion depth (${MAX_RECURSION_DEPTH}) exceeded`,
      usage: { steps: 0, calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
      durationMs: Date.now() - startedAt,
    };
  }

  const deadlineAt = parentContext?.deadlineAt || startedAt + SYNC_DEADLINE_MS;
  const context: AgentRunContext = {
    runId,
    ownerId: bot.ownerId,
    botId: bot.id,
    parentRunId: parentContext?.runId,
    depth,
    startedAt,
    deadlineAt,
  };

  let tracker = createUsageTracker(runId, bot.ownerId);
  let totalInputTokens = 0;
  let totalOutputTokens = 0;

  try {
    const templateDef = getTemplateDefinition(bot.template);
    const effectiveTools = getEffectiveAllowedTools(bot, runtime);
    const syncPolicy =
      runtime.allowNestedAgentRuns === false ? `\n\n${SYNC_CHAT_KR_ANALYSIS_POLICY}` : "";
    const systemPrompt = `${templateDef.defaultInstructions}\n\n${bot.instructions}${syncPolicy}\n\n${STRUCTURED_FINISH_INSTRUCTION}`;
    const sourceRegistry = createSourceRegistry();

    const history = await getBotConversationHistory(
      runtime.repoConfig,
      bot.id,
      20,
      bot.ownerId,
    );
    const messages: ChatCompletionMessageParam[] = [
      { role: "system", content: systemPrompt },
      ...(history as ChatCompletionMessageParam[]),
      { role: "user", content: userMessage },
    ];

    await createMessage(runtime.repoConfig, bot.ownerId, {
      botId: bot.id,
      role: "user",
      content: userMessage,
    });

    const tools = getToolsForBot(effectiveTools);
    const baseExecutor = toolExecutor || createDefaultToolExecutor();
    const executor: ToolExecutor = async (name, args, ctx, rt) => {
      if (name === RESPOND_TOOL_NAME) {
        return { ok: true };
      }
      const result = await baseExecutor(name, args, ctx, rt);
      sourceRegistry.ingestToolResult(name, result, startedAt);
      if (name === "save_insight" && Array.isArray(args.evidence)) {
        sourceRegistry.ingestToolResult(name, { evidence: args.evidence }, startedAt);
      }
      return result;
    };

    while (true) {
      const now = Date.now();
      if (now >= deadlineAt) {
        return {
          runId,
          botId: bot.id,
          status: "timeout",
          error: "Run deadline exceeded",
          usage: { steps: tracker.usage.steps, calls: tracker.usage.calls, inputTokens: totalInputTokens, outputTokens: totalOutputTokens, costUsd: tracker.usage.costUsd },
          durationMs: now - startedAt,
        };
      }

      tracker = recordAgentStep(tracker);

      let response: LLMResponse;
      try {
        response = await callSyncLlm(
          runtime,
          { runId, ownerId: bot.ownerId, botId: bot.id, phase: "agent" },
          deadlineAt,
          {
            messages,
            tools: tools.length > 0 ? tools : undefined,
          },
        );
      } catch (error) {
        if (error instanceof LLMProviderError && error.code === "timeout") {
          return {
            runId,
            botId: bot.id,
            status: "timeout",
            error: SYNC_LLM_TIMEOUT_USER_MESSAGE,
            usage: { steps: tracker.usage.steps, calls: tracker.usage.calls, inputTokens: totalInputTokens, outputTokens: totalOutputTokens, costUsd: tracker.usage.costUsd },
            durationMs: Date.now() - startedAt,
          };
        }
        throw error;
      }

      tracker = trackLlmResponse(tracker, response);
      totalInputTokens += response.usage.inputTokens;
      totalOutputTokens += response.usage.outputTokens;

      messages.push({
        role: "assistant",
        content: response.content,
        tool_calls: response.toolCalls.length > 0 ? response.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function" as const,
          function: { name: tc.name, arguments: tc.arguments },
        })) : undefined,
      });

      if (response.toolCalls.length === 0) {
        const finalizeTimeoutMs = resolveSyncCallTimeoutMs(
          runtime.llmConfig.timeoutMs,
          deadlineAt,
          Date.now(),
        );
        const finalizeStarted = Date.now();
        let finalized;
        try {
          finalized = await finalizeAssistantResponse({
            client: runtime.llmClient,
            llmConfig: { ...runtime.llmConfig, timeoutMs: Math.max(1000, finalizeTimeoutMs) },
            sourceRegistry,
            draftMarkdown: response.content || "",
          });
        } catch (error) {
          if (error instanceof LLMProviderError && error.code === "timeout") {
            logFinanceLlmCall({
              runId,
              ownerId: bot.ownerId,
              botId: bot.id,
              model: runtime.llmConfig.model,
              phase: "finalize",
              latencyMs: Date.now() - finalizeStarted,
              outcome: "timeout",
            });
            return {
              runId,
              botId: bot.id,
              status: "timeout",
              error: SYNC_LLM_TIMEOUT_USER_MESSAGE,
              usage: {
                steps: tracker.usage.steps,
                calls: tracker.usage.calls,
                inputTokens: totalInputTokens,
                outputTokens: totalOutputTokens,
                costUsd: tracker.usage.costUsd,
              },
              durationMs: Date.now() - startedAt,
            };
          }
          throw error;
        }
        logFinanceLlmCall({
          runId,
          ownerId: bot.ownerId,
          botId: bot.id,
          model: runtime.llmConfig.model,
          phase: finalized.repairAttempted ? "repair" : "finalize",
          latencyMs: Date.now() - finalizeStarted,
          inputTokens: finalized.repairUsage?.inputTokens,
          outputTokens: finalized.repairUsage?.outputTokens,
          outcome: "ok",
        });
        if (finalized.repairAttempted && finalized.repairUsage) {
          tracker = recordAgentCall(
            tracker,
            finalized.repairUsage.inputTokens,
            finalized.repairUsage.outputTokens,
          );
          totalInputTokens += finalized.repairUsage.inputTokens;
          totalOutputTokens += finalized.repairUsage.outputTokens;
        }

        return await completeStructuredRun({
          runId,
          bot,
          startedAt,
          tracker,
          totalInputTokens,
          totalOutputTokens,
          runtime,
          parentContext,
          message: finalized.message,
        });
      }

      await createMessage(runtime.repoConfig, bot.ownerId, {
        botId: bot.id,
        role: "assistant",
        content: response.content,
        toolCalls: response.toolCalls,
      });

      const toolCalls = response.toolCalls;

      for (const toolCall of toolCalls) {
        if (toolCall.name === RESPOND_TOOL_NAME) {
          const args = parseToolArguments(toolCall.arguments);
          let finalMessage = await finalizeFromRespondTool(args, sourceRegistry);
          if (!finalMessage) {
            const repairTimeoutMs = resolveSyncCallTimeoutMs(
              runtime.llmConfig.timeoutMs,
              deadlineAt,
              Date.now(),
            );
            const repairStarted = Date.now();
            const finalized = await finalizeAssistantResponse({
              client: runtime.llmClient,
              llmConfig: { ...runtime.llmConfig, timeoutMs: Math.max(1000, repairTimeoutMs) },
              sourceRegistry,
              draftMarkdown: JSON.stringify(args),
            });
            logFinanceLlmCall({
              runId,
              ownerId: bot.ownerId,
              botId: bot.id,
              model: runtime.llmConfig.model,
              phase: "repair",
              latencyMs: Date.now() - repairStarted,
              inputTokens: finalized.repairUsage?.inputTokens,
              outputTokens: finalized.repairUsage?.outputTokens,
              outcome: "ok",
            });
            if (finalized.repairAttempted && finalized.repairUsage) {
              tracker = recordAgentCall(
                tracker,
                finalized.repairUsage.inputTokens,
                finalized.repairUsage.outputTokens,
              );
              totalInputTokens += finalized.repairUsage.inputTokens;
              totalOutputTokens += finalized.repairUsage.outputTokens;
            }
            finalMessage = finalized.message;
          }

          return await completeStructuredRun({
            runId,
            bot,
            startedAt,
            tracker,
            totalInputTokens,
            totalOutputTokens,
            runtime,
            parentContext,
            message: finalMessage,
          });
        }
      }

      const parallelCalls = toolCalls.filter((tc) => tc.name !== RESPOND_TOOL_NAME);
      const parallelResults = await Promise.all(
        parallelCalls.map(async (toolCall) => {
          if (!isToolAllowed(toolCall.name, effectiveTools)) {
            return {
              toolCall,
              resultStr: JSON.stringify({ error: `Tool ${toolCall.name} is not allowed for this bot` }),
            };
          }

          const args = parseToolArguments(toolCall.arguments);
          let result: unknown;
          try {
            result = await executor(toolCall.name, args, context, runtime);
          } catch (error) {
            result = { error: error instanceof Error ? error.message : "Tool execution failed" };
          }

          return {
            toolCall,
            resultStr: formatToolResultForLlm(result),
          };
        }),
      );

      for (const { toolCall, resultStr } of parallelResults) {
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: resultStr,
        });
      }
    }
  } catch (error) {
    return {
      runId,
      botId: bot.id,
      status: "error",
      error: error instanceof Error ? error.message : "Unknown error",
      usage: { steps: tracker.usage.steps, calls: tracker.usage.calls, inputTokens: totalInputTokens, outputTokens: totalOutputTokens, costUsd: tracker.usage.costUsd },
      durationMs: Date.now() - startedAt,
    };
  }
}

async function completeStructuredRun(params: {
  runId: string;
  bot: Bot;
  startedAt: number;
  tracker: UsageTracker;
  totalInputTokens: number;
  totalOutputTokens: number;
  runtime: AgentRuntimeConfig;
  parentContext?: AgentRunContext;
  message: ValidatedAssistantMessage;
}): Promise<AgentRunResult> {
  const {
    runId,
    bot,
    startedAt,
    tracker,
    totalInputTokens,
    totalOutputTokens,
    runtime,
    parentContext,
    message,
  } = params;

  await createMessage(runtime.repoConfig, bot.ownerId, {
    botId: bot.id,
    role: "assistant",
    content: message.bodyMarkdown,
    sources: message.sources,
    blocks: message.blocks,
    datePrecision: message.datePrecision,
    structuredFallback: message.structuredFallback,
  });

  return {
    runId,
    botId: bot.id,
    status: "completed",
    response: message.bodyMarkdown,
    bodyMarkdown: message.bodyMarkdown,
    blocks: message.blocks,
    sources: message.sources,
    datePrecision: message.datePrecision,
    structuredFallback: message.structuredFallback,
    usage: {
      steps: tracker.usage.steps,
      calls: tracker.usage.calls,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      costUsd: tracker.usage.costUsd,
    },
    durationMs: Date.now() - startedAt,
  };
}

function createDefaultToolExecutor(): ToolExecutor {
  const { createKRToolExecutor } = require("./kr-tools");
  const { createRoutineToolExecutor } = require("./routine-tools");
  const krToolExecutor = createKRToolExecutor();
  const routineToolExecutor = createRoutineToolExecutor();

  return async (name, args, context, runtime) => {
    switch (name) {
      case "create_bot":
        return executeCreateBot(args, context, runtime);
      case "list_bots":
        return executeListBots(args, context, runtime);
      case "update_bot":
        return executeUpdateBot(args, context, runtime);
      case "invoke_bot":
        return executeInvokeBot(args, context, runtime);
      case "list_reports":
        return { reports: [], message: "보고서 기능은 P3에서 구현됩니다." };
      case "resolve_company":
      case "search_dart_filings":
      case "get_filing_detail":
      case "get_financials":
      case "find_relevant_theses":
      case "save_insight":
        return krToolExecutor(name, args, context, runtime);
      case "create_routine":
      case "list_routines":
      case "pause_routine":
      case "resume_routine":
      case "delete_routine":
        return routineToolExecutor(name, args, context, runtime);
      case "search_sec_filings":
        return { message: "SEC EDGAR 연동은 후속 버전에서 구현됩니다.", args };
      default:
        return { error: `Unknown tool: ${name}` };
    }
  };
}

async function executeCreateBot(
  args: Record<string, unknown>,
  context: AgentRunContext,
  runtime: AgentRuntimeConfig
): Promise<unknown> {
  const template = args.template as string;
  const name = args.name as string;
  const instructions = args.instructions as string | undefined;

  if (!template || !name) {
    return { error: "template과 name은 필수입니다." };
  }

  if (!isValidTemplate(template)) {
    return { error: `잘못된 템플릿입니다: ${template}. kr-stock, us-stock, index-futures 중 하나를 선택하세요.` };
  }

  try {
    const input: CreateBotInput = { template: template as BotTemplate, name, instructions };
    const bot = await createBot(runtime.repoConfig, context.ownerId, input);
    return {
      success: true,
      bot: {
        id: bot.id,
        name: bot.name,
        template: bot.template,
        status: bot.status,
        allowedTools: bot.allowedTools,
      },
      message: `'${bot.name}' 봇이 생성되었습니다.`,
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "봇 생성에 실패했습니다." };
  }
}

async function executeListBots(
  args: Record<string, unknown>,
  context: AgentRunContext,
  runtime: AgentRuntimeConfig
): Promise<unknown> {
  const status = (args.status as string) || "active";

  try {
    const bots = await listBots(runtime.repoConfig, context.ownerId, status === "all" ? "all" : status as "active" | "paused" | "archived");
    return {
      bots: bots.map((bot) => ({
        id: bot.id,
        name: bot.name,
        template: bot.template,
        status: bot.status,
        createdAt: bot.createdAt,
      })),
      count: bots.length,
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "봇 목록 조회에 실패했습니다." };
  }
}

async function executeUpdateBot(
  args: Record<string, unknown>,
  context: AgentRunContext,
  runtime: AgentRuntimeConfig
): Promise<unknown> {
  const botId = args.botId as string;
  if (!botId) {
    return { error: "botId는 필수입니다." };
  }

  const input: UpdateBotInput = {};
  if (typeof args.name === "string") input.name = args.name;
  if (typeof args.instructions === "string") input.instructions = args.instructions;
  if (typeof args.status === "string" && ["active", "paused", "archived"].includes(args.status)) {
    input.status = args.status as "active" | "paused" | "archived";
  }

  if (Object.keys(input).length === 0) {
    return { error: "수정할 항목이 없습니다." };
  }

  try {
    const bot = await updateBot(runtime.repoConfig, context.ownerId, botId, input);
    return {
      success: true,
      bot: {
        id: bot.id,
        name: bot.name,
        status: bot.status,
      },
      message: `'${bot.name}' 봇이 수정되었습니다.`,
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "봇 수정에 실패했습니다." };
  }
}

async function executeInvokeBot(
  args: Record<string, unknown>,
  context: AgentRunContext,
  runtime: AgentRuntimeConfig
): Promise<unknown> {
  const botId = args.botId as string;
  const message = args.message as string;

  if (!botId || !message) {
    return { error: "botId와 message는 필수입니다." };
  }

  if (runtime.allowNestedAgentRuns === false) {
    return {
      error:
        "동기 채팅에서는 다른 봇(invoke_bot)을 실행할 수 없습니다. 이 봇의 도구(resolve_company, search_dart_filings 등)를 직접 사용하세요.",
      code: "nested_agent_blocked",
    };
  }

  if (context.depth >= MAX_RECURSION_DEPTH) {
    return { error: `최대 재귀 깊이(${MAX_RECURSION_DEPTH})를 초과했습니다.` };
  }

  try {
    const targetBot = await getBot(runtime.repoConfig, context.ownerId, botId);
    if (!targetBot) {
      return { error: "봇을 찾을 수 없습니다." };
    }

    if (targetBot.status !== "active") {
      return { error: `봇이 활성 상태가 아닙니다: ${targetBot.status}` };
    }

    const result = await runAgent(targetBot, message, runtime, context);

    return {
      botId: targetBot.id,
      botName: targetBot.name,
      status: result.status,
      response: result.response,
      error: result.error,
      usage: result.usage,
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "봇 호출에 실패했습니다." };
  }
}

export type WorkerAgentResult = AgentRunResult & {
  checkpoint?: {
    stepIndex: number;
    messagesSnapshot: string;
    budgetReservationId?: string;
  };
};

export async function runAgentForWorker(
  bot: Bot,
  instruction: string,
  runtime: AgentRuntimeConfig,
  deadlineAt: number,
  checkpoint?: {
    stepIndex: number;
    messagesSnapshot: string;
    budgetReservationId?: string;
  }
): Promise<WorkerAgentResult> {
  const runId = randomUUID();
  const startedAt = Date.now();
  const WORKER_CALL_TIMEOUT_MS = 40000;

  const context: AgentRunContext = {
    runId,
    ownerId: bot.ownerId,
    botId: bot.id,
    depth: 0,
    startedAt,
    deadlineAt,
  };

  let tracker = createUsageTracker(runId, bot.ownerId);
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let step = checkpoint?.stepIndex ?? 0;

  try {
    const templateDef = getTemplateDefinition(bot.template);
    const systemPrompt = `${templateDef.defaultInstructions}\n\n${bot.instructions}\n\n${STRUCTURED_FINISH_INSTRUCTION}`;
    const sourceRegistry = createSourceRegistry();

    let messages: ChatCompletionMessageParam[];

    if (checkpoint?.messagesSnapshot) {
      try {
        messages = JSON.parse(checkpoint.messagesSnapshot);
      } catch {
        messages = [
          { role: "system", content: systemPrompt },
          { role: "user", content: instruction },
        ];
        step = 0;
      }
    } else {
      messages = [
        { role: "system", content: systemPrompt },
        { role: "user", content: instruction },
      ];
    }

    const tools = getToolsForBot(bot.allowedTools);
    const baseExecutor = createDefaultToolExecutor();
    const executor: ToolExecutor = async (name, args, ctx, rt) => {
      if (name === RESPOND_TOOL_NAME) {
        return { ok: true };
      }
      const result = await baseExecutor(name, args, ctx, rt);
      sourceRegistry.ingestToolResult(name, result, startedAt);
      if (name === "save_insight" && Array.isArray(args.evidence)) {
        sourceRegistry.ingestToolResult(name, { evidence: args.evidence }, startedAt);
      }
      return result;
    };

    while (true) {
      const now = Date.now();
      const timeRemaining = deadlineAt - now;

      if (timeRemaining < 5000) {
        const checkpointData = {
          stepIndex: step,
          messagesSnapshot: JSON.stringify(messages),
        };
        return {
          runId,
          botId: bot.id,
          status: "timeout",
          error: "Worker deadline approaching, checkpoint saved",
          usage: { steps: tracker.usage.steps, calls: tracker.usage.calls, inputTokens: totalInputTokens, outputTokens: totalOutputTokens, costUsd: tracker.usage.costUsd },
          durationMs: now - startedAt,
          checkpoint: checkpointData,
        };
      }

      tracker = recordAgentStep(tracker);
      step += 1;

      let response: LLMResponse;
      const workerCallStarted = Date.now();
      try {
        const timeoutMs = Math.min(WORKER_CALL_TIMEOUT_MS, timeRemaining - 5000);
        if (timeoutMs <= 0) {
          throw new LLMProviderError("Insufficient time for LLM call", "timeout");
        }

        response = await runtime.callLLMFn(runtime.llmClient, { ...runtime.llmConfig, timeoutMs }, {
          messages,
          tools: tools.length > 0 ? tools : undefined,
        });
        logFinanceLlmCall({
          runId,
          ownerId: bot.ownerId,
          botId: bot.id,
          model: response.model || runtime.llmConfig.model,
          phase: "agent",
          latencyMs: Date.now() - workerCallStarted,
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          outcome: "ok",
        });
      } catch (error) {
        if (error instanceof LLMProviderError && error.code === "timeout") {
          logFinanceLlmCall({
            runId,
            ownerId: bot.ownerId,
            botId: bot.id,
            model: runtime.llmConfig.model,
            phase: "agent",
            latencyMs: Date.now() - workerCallStarted,
            outcome: "timeout",
          });
        }
        if (error instanceof LLMProviderError && error.code === "timeout") {
          const checkpointData = {
            stepIndex: step,
            messagesSnapshot: JSON.stringify(messages),
          };
          return {
            runId,
            botId: bot.id,
            status: "timeout",
            error: SYNC_LLM_TIMEOUT_USER_MESSAGE,
            usage: { steps: tracker.usage.steps, calls: tracker.usage.calls, inputTokens: totalInputTokens, outputTokens: totalOutputTokens, costUsd: tracker.usage.costUsd },
            durationMs: Date.now() - startedAt,
            checkpoint: checkpointData,
          };
        }
        throw error;
      }

      tracker = trackLlmResponse(tracker, response);
      totalInputTokens += response.usage.inputTokens;
      totalOutputTokens += response.usage.outputTokens;

      messages.push({
        role: "assistant",
        content: response.content,
        tool_calls: response.toolCalls.length > 0 ? response.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function" as const,
          function: { name: tc.name, arguments: tc.arguments },
        })) : undefined,
      });

      if (response.toolCalls.length === 0) {
        const timeoutMs = Math.min(WORKER_CALL_TIMEOUT_MS, timeRemaining - 5000);
        const finalized = await finalizeAssistantResponse({
          client: runtime.llmClient,
          llmConfig: { ...runtime.llmConfig, timeoutMs: Math.max(1000, timeoutMs) },
          sourceRegistry,
          draftMarkdown: response.content || "",
        });
        if (finalized.repairAttempted && finalized.repairUsage) {
          tracker = recordAgentCall(
            tracker,
            finalized.repairUsage.inputTokens,
            finalized.repairUsage.outputTokens,
          );
          totalInputTokens += finalized.repairUsage.inputTokens;
          totalOutputTokens += finalized.repairUsage.outputTokens;
        }

        const message = finalized.message;
        return {
          runId,
          botId: bot.id,
          status: "completed",
          response: message.bodyMarkdown,
          bodyMarkdown: message.bodyMarkdown,
          blocks: message.blocks,
          sources: message.sources,
          datePrecision: message.datePrecision,
          structuredFallback: message.structuredFallback,
          usage: { steps: tracker.usage.steps, calls: tracker.usage.calls, inputTokens: totalInputTokens, outputTokens: totalOutputTokens, costUsd: tracker.usage.costUsd },
          durationMs: Date.now() - startedAt,
        };
      }

      for (const toolCall of response.toolCalls) {
        if (toolCall.name === RESPOND_TOOL_NAME) {
          const args = parseToolArguments(toolCall.arguments);
          let finalMessage = await finalizeFromRespondTool(args, sourceRegistry);
          if (!finalMessage) {
            const timeoutMs = Math.min(WORKER_CALL_TIMEOUT_MS, timeRemaining - 5000);
            const finalized = await finalizeAssistantResponse({
              client: runtime.llmClient,
              llmConfig: { ...runtime.llmConfig, timeoutMs: Math.max(1000, timeoutMs) },
              sourceRegistry,
              draftMarkdown: JSON.stringify(args),
            });
            if (finalized.repairAttempted && finalized.repairUsage) {
              tracker = recordAgentCall(
                tracker,
                finalized.repairUsage.inputTokens,
                finalized.repairUsage.outputTokens,
              );
              totalInputTokens += finalized.repairUsage.inputTokens;
              totalOutputTokens += finalized.repairUsage.outputTokens;
            }
            finalMessage = finalized.message;
          }

          return {
            runId,
            botId: bot.id,
            status: "completed",
            response: finalMessage.bodyMarkdown,
            bodyMarkdown: finalMessage.bodyMarkdown,
            blocks: finalMessage.blocks,
            sources: finalMessage.sources,
            datePrecision: finalMessage.datePrecision,
            structuredFallback: finalMessage.structuredFallback,
            usage: { steps: tracker.usage.steps, calls: tracker.usage.calls, inputTokens: totalInputTokens, outputTokens: totalOutputTokens, costUsd: tracker.usage.costUsd },
            durationMs: Date.now() - startedAt,
          };
        }

        if (!isToolAllowed(toolCall.name, bot.allowedTools)) {
          messages.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({ error: `Tool ${toolCall.name} is not allowed for this bot` }),
          });
          continue;
        }

        const args = parseToolArguments(toolCall.arguments);
        let result: unknown;

        try {
          result = await executor(toolCall.name, args, context, runtime);
        } catch (error) {
          result = { error: error instanceof Error ? error.message : "Tool execution failed" };
        }

        const resultStr = formatToolResultForLlm(result);
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: resultStr,
        });
      }
    }
  } catch (error) {
    return {
      runId,
      botId: bot.id,
      status: "error",
      error: error instanceof Error ? error.message : "Unknown error",
      usage: { steps: tracker.usage.steps, calls: tracker.usage.calls, inputTokens: totalInputTokens, outputTokens: totalOutputTokens, costUsd: tracker.usage.costUsd },
      durationMs: Date.now() - startedAt,
    };
  }
}
