# Finance deploy guide (AWS + Vercel)

Code-only reference for deploying finance auth, data, scheduled routines, and the SQS worker. **Do not commit credentials.** Run deploy commands with an operator AWS profile; store secrets in SSM Parameter Store (SecureString) and Vercel env UI.

## Architecture

- **Vercel** — Next.js app (`/finance`), session auth, chat API, routine CRUD with EventBridge Scheduler.
- **DynamoDB** — Single table `FINANCE_DATA_TABLE` (bots, messages, routines, runs).
- **EventBridge Scheduler** — One schedule per active routine → SQS worker queue.
- **Lambda worker** — Consumes SQS, runs agent, writes run `reportData`.

## 1. Prerequisites

- AWS account, region `ap-northeast-2` (or your chosen region).
- CDK CLI via `pnpm infra:finance-*`.
- Vercel project with HTTPS origin matching `FINANCE_APP_ORIGIN`.

## 1b. One-time bootstrap (OIDC + CI)

### AWS CDK bootstrap (operator, once per account/region)

```bash
export AWS_REGION=ap-northeast-2
pnpm infra:finance-auth bootstrap
```

### GitHub Actions → AWS (no long-lived keys)

1. Deploy the GitHub OIDC stack **once** with an admin AWS profile (or import an existing provider):

```bash
pnpm infra:finance-github-oidc deploy -c githubRepository=jglee96/zakkdev
# If token.actions.githubusercontent.com provider already exists:
# -c existingGithubOidcProviderArn=arn:aws:iam::ACCOUNT:oidc-provider/token.actions.githubusercontent.com
```

2. In GitHub **repository variables** (Settings → Secrets and variables → Actions → Variables), set:

| Variable | Example / source |
|----------|------------------|
| `AWS_REGION` | `ap-northeast-2` |
| `FINANCE_GITHUB_DEPLOY_ROLE_ARN` | `FinanceGithubOidc` output `GithubDeployRoleArn` |
| `FINANCE_GITHUB_DIFF_ROLE_ARN` | output `GithubDiffRoleArn` |
| `FINANCE_VERCEL_RUNTIME_ROLE_NAME` | `finance-vercel-runtime` (must match CDK) |
| `FINANCE_VERCEL_TEAM_SLUG` | Vercel team URL slug |
| `FINANCE_VERCEL_PROJECT_NAME` | Vercel project name (e.g. `zakkdev`) |
| `FINANCE_BUDGET_TABLE_ARN` | optional IAM for legacy `FinanceBudget` stack (not required for chat/worker LLM runs) |
| `FINANCE_DATA_TABLE_NAME` | optional fixed DynamoDB table name |
| `FINANCE_VERCEL_ENVIRONMENTS` | optional; e.g. `production,preview` for Vercel OIDC |
| `FINANCE_WORKER_RESERVED_CONCURRENCY` | optional; omit on new accounts (see §2b) |

3. Enable GitHub **environment** `production` with required reviewers (workflow deploy job uses it).

After the first manual bootstrap, pushes to `main` that touch `infra/**` run `.github/workflows/finance-infra.yml` deploy. PRs run typecheck, tests, `cdk synth`, and optional `cdk diff` (when `FINANCE_GITHUB_DIFF_ROLE_ARN` is set).

### Vercel → AWS (OIDC, recommended)

1. Deploy the Vercel OIDC stack (creates `oidc.vercel.com/<teamSlug>` provider + runtime role):

```bash
pnpm infra:finance-vercel-oidc deploy \
  -c vercelTeamSlug=YOUR_TEAM_SLUG \
  -c vercelProjectName=zakkdev \
  -c vercelRuntimeRoleName=finance-vercel-runtime \
  -c vercelEnvironments=production,preview
```

`vercelEnvironments` controls which Vercel OIDC `sub` claims may assume the runtime role (comma-separated). Default is `production` only. Include `preview` if Preview deployments should call DynamoDB / Scheduler (set `AWS_ROLE_ARN` on Preview env too).

2. In Vercel project env (Production; and Preview if listed above), set:

| Variable | Value |
|----------|--------|
| `AWS_ROLE_ARN` | `FinanceVercelOidc` output `VercelRuntimeRoleArn` |
| `AWS_REGION` | same as stacks |

The app uses `shared/finance/aws/credentials.ts`: on Vercel with `AWS_ROLE_ARN`, it calls `@vercel/functions/oidc` `awsCredentialsProvider`; otherwise it uses the AWS SDK default chain (env keys, instance role, SSO).

**Fallback (static keys):** set `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (and `AWS_SESSION_TOKEN` if needed) on Vercel instead of `AWS_ROLE_ARN`. No code changes required; rotate keys manually.

**Moving off Vercel:** deploy the Next.js app elsewhere and keep using the default credential chain (keys or instance role). Only change `shared/finance/aws/credentials.ts` if the new host has a different OIDC helper.

## 2. CDK stacks (order)

```bash
export AWS_REGION=ap-northeast-2

# OIDC (once; see §1b)
pnpm infra:finance-github-oidc deploy -c githubRepository=jglee96/zakkdev
pnpm infra:finance-vercel-oidc deploy \
  -c vercelTeamSlug=YOUR_TEAM_SLUG \
  -c vercelProjectName=zakkdev \
  -c vercelRuntimeRoleName=finance-vercel-runtime \
  -c vercelEnvironments=production,preview

# Login rate limits
pnpm infra:finance-auth synth
pnpm infra:finance-auth deploy -c runtimeRoleName=finance-vercel-runtime

# Legacy daily budget table (optional — agent runtime no longer reads it; spending caps use OpenRouter key settings)
pnpm infra:finance-budget deploy -c runtimeRoleName=finance-vercel-runtime

# Worker queue, single data table, scheduler roles, bundled worker Lambda
pnpm infra:finance-worker deploy \
  -c vercelRuntimeRoleName=finance-vercel-runtime \
  -c budgetTableArn=arn:aws:dynamodb:REGION:ACCOUNT:table/FinanceBudget-... \
  -c financeDataTableName=zakkdev-finance-data   # optional fixed name
# Optional after account concurrency quota grows (see §2b):
#   -c workerReservedConcurrency=5
```

Capture **outputs** from `finance-worker` deploy (see section 4).

## 2b. Fresh AWS accounts and deploy pitfalls

### Lambda concurrent execution (default **10** in new accounts)

AWS requires **at least 10 unreserved** concurrent executions per region. The worker stack **does not** set reserved concurrency unless you pass `-c workerReservedConcurrency=N`. Do **not** set reserved concurrency until your account limit is well above `N + 10` (e.g. quota 100+ before using `workerReservedConcurrency=5`).

### IAM runtime policies on one Vercel role

`finance-auth`, `finance-budget`, and `finance-worker` each attach **separate** inline policies to the same `finance-vercel-runtime` role (`FinanceAuthRuntimePolicy`, `FinanceBudgetRuntimePolicy`, `FinanceWorkerVercelSchedulerPolicy`, `FinanceWorkerVercelDataPolicy`). Names are unique so stacks can deploy independently.

### SQS queue names

Worker, worker DLQ, and scheduler delivery DLQ use **CloudFormation-generated physical names** (no fixed `queueName`). The app and Vercel only need ARNs/URLs from stack **outputs** (`FINANCE_SCHEDULER_TARGET_*`, etc.), not predictable queue names. Queues still use `RemovalPolicy.RETAIN` for data safety.

If an **older** deploy left orphaned queues with fixed names (`finance-worker-queue`, `finance-worker-dlq`, `finance-scheduler-delivery-dlq`), delete them in the SQS console before re-deploying, or leave them and rely on new generated names from a clean stack.

### Failed stack rollback

After a failed `FinanceWorker` create, RETAIN may leave orphan resources. Delete the failed stack in CloudFormation, remove any orphaned SQS queues (or retained queues from a previous attempt), then deploy again.

## 3. Secrets (SSM Parameter Store)

The **worker Lambda** does not store API keys in plain environment variables. CDK (`infra/finance-worker.ts`) passes **SecureString parameter names** to the function as `OPENROUTER_PARAM_NAME` and `OPENDART_PARAM_NAME` and grants `ssm:GetParameter` on them. At cold start, `infra/lambda/finance-worker/load-runtime-secrets.ts` reads each parameter (`WithDecryption`) and sets `OPENROUTER_API_KEY` / `OPENDART_API_KEY` in `process.env`.

Standard-tier SecureString parameters are free (Secrets Manager costs $0.40/secret/month). They use the AWS-managed `aws/ssm` KMS key, whose key policy already allows decrypt through SSM, so no extra KMS permission is needed.

| Parameter (CDK default) | Lambda env | After load |
|-------------------------|------------|------------|
| `/finance/openrouter-api-key` | `OPENROUTER_PARAM_NAME` | `OPENROUTER_API_KEY` |
| `/finance/opendart-api-key` | `OPENDART_PARAM_NAME` | `OPENDART_API_KEY` |

- **Name** — Override with `-c openRouterParamName=...` / `-c openDartParamName=...`.
- **Value** — The raw API key (plain string, no JSON).
- Same region as the worker stack (`AWS_REGION`, e.g. `ap-northeast-2`). The parameters must exist before the worker cold-starts.

**Vercel chat** does not read SSM for these keys. Set **`OPENROUTER_API_KEY`** and **`OPENDART_API_KEY`** in the Vercel project (mark both **Sensitive**). **Local dev** uses the same variable names in **`.env.local`** (covered by `.gitignore` via `.env*.local` — never commit keys).

### Create or rotate (CLI)

Typing the key at a hidden prompt keeps it out of shell history:

```bash
export AWS_REGION=ap-northeast-2

read -s -p "OpenRouter API key: " KEY; echo
aws ssm put-parameter --region "$AWS_REGION" --name /finance/openrouter-api-key \
  --type SecureString --overwrite --value "$KEY"
unset KEY

read -s -p "OpenDART API key: " KEY; echo
aws ssm put-parameter --region "$AWS_REGION" --name /finance/opendart-api-key \
  --type SecureString --overwrite --value "$KEY"
unset KEY
```

Verify without printing the value:

```bash
aws ssm describe-parameters --region "$AWS_REGION" \
  --parameter-filters Key=Name,Option=BeginsWith,Values=/finance/ \
  --query 'Parameters[].[Name,Type,Tier,LastModifiedDate]' --output table
```

Rotation only takes effect on the next Lambda cold start (the key is cached per container).

### Console

**Systems Manager → Parameter Store → Create parameter**: name exactly as above, tier **Standard**, type **SecureString**, KMS key `alias/aws/ssm`, value = the API key.

### Chat vs worker (summary)

| Runtime | OpenRouter / OpenDART |
|---------|------------------------|
| Worker Lambda | SSM SecureString → in-memory `OPENROUTER_API_KEY` / `OPENDART_API_KEY` |
| Vercel (chat API) | Project env: `OPENROUTER_API_KEY`, `OPENDART_API_KEY` (**Sensitive**) |
| Local (`pnpm dev`) | `.env.local` with the same names; file is gitignored |

## 4. Vercel environment variables

### Auth (required)

| Variable | Source |
|----------|--------|
| `FINANCE_PASSWORD_HASH` | Argon2 PHC hash (`pnpm finance:credentials`) |
| `FINANCE_SESSION_SECRET` | Random 32+ bytes base64url |
| `FINANCE_APP_ORIGIN` | **Production:** exact HTTPS origin (e.g. `https://zakklee.dev`). **Vercel Preview:** optional — if unset, `https://${VERCEL_URL}` and `https://${VERCEL_BRANCH_URL}` are allowed when present. |
| `FINANCE_AUTH_TABLE` | `FinanceAuth` stack output `AuthTableName` |
| `AWS_REGION` | Same as tables |
| `AWS_ROLE_ARN` | Vercel OIDC runtime role ARN (recommended on Vercel) |

### Data (required for bots/chat/routines)

| Variable | Source |
|----------|--------|
| `FINANCE_DATA_TABLE` | `FinanceWorker` output `FinanceDataTableName` |

### Chat API duration (Vercel Hobby)

`app/api/finance/chat/route.ts` sets `maxDuration = 60`. On **Vercel Hobby**, Serverless Functions must use **1–60 seconds** unless **Fluid Compute** is enabled on the project (then higher `maxDuration` values are allowed). The agent run deadline (`SYNC_DEADLINE_MS`, currently **55s**) stays under that cap; each LLM call still uses **45s** by default (`SYNC_CALL_TIMEOUT_MS`) or `FINANCE_LLM_TIMEOUT_MS`, bounded by the remaining deadline.

### Scheduler (production)

| Variable | Source |
|----------|--------|
| `FINANCE_SCHEDULER_MODE` | `aws` |
| `FINANCE_SCHEDULER_GROUP_NAME` | Output `SchedulerGroupName` (`finance-routines`) |
| `FINANCE_SCHEDULER_TARGET_QUEUE_ARN` | Output `VercelSchedulerTargetQueueArn` |
| `FINANCE_SCHEDULER_TARGET_DLQ_ARN` | Output `VercelSchedulerTargetDlqArn` |
| `FINANCE_SCHEDULER_ROLE_ARN` | Output `SchedulerRoleArn` |

Vercel runtime role must have scheduler IAM (attached by worker stack when `vercelRuntimeRoleName` context is set).

### Local / dev (no AWS Scheduler)

| Variable | Value |
|----------|--------|
| `FINANCE_DYNAMODB_ENDPOINT` | `http://127.0.0.1:8000` |
| `FINANCE_SCHEDULER_MODE` | `fake` (in-memory schedules) or `off` (DB-only pending routines) |

`auto` mode (non-production only): uses `fake` when `FINANCE_DYNAMODB_ENDPOINT` is set; uses `aws` when **all three** scheduler ARNs (queue, DLQ, role) are set; otherwise `off`.

On **Vercel production** (`VERCEL_ENV=production`), routine mutations **fail with HTTP 503** unless `FINANCE_SCHEDULER_MODE=aws` and queue, DLQ, and role ARNs are configured — silent `off`/`fake`/`noop` is blocked.

### Chat / worker LLM

See **section 3** for SSM Parameter Store setup. Vercel chat needs both keys in project env (Sensitive); the worker loads them from SSM at Lambda cold start.

| Variable | Where |
|----------|--------|
| `OPENROUTER_API_KEY` | Vercel (chat), or `.env.local` locally |
| `OPENDART_API_KEY` | Vercel (chat), or `.env.local` locally |
| `OPENROUTER_PARAM_NAME` / `OPENDART_PARAM_NAME` | Set by CDK on worker Lambda only |

## 5. Scheduler behavior

- **Create routine** — `createRoutineWithScheduler`: Dynamo row + schedule; rolls back row if schedule create fails.
- **Update / pause / resume** — Updates Dynamo first, then schedule state/expression.
- **Delete** — Tombstones routine in Dynamo, best-effort schedule delete.
- **Reconciliation** — `shared/finance/reconciliation` can repair drift (orphan schedules, pending without schedule).

## 6. Verification (no deploy)

```bash
pnpm typecheck
pnpm lint
pnpm test:finance
TEST_TYPE=integration pnpm test:finance:integration
pnpm infra:finance-github-oidc synth -c githubRepository=jglee96/zakkdev
pnpm infra:finance-vercel-oidc synth -c vercelTeamSlug=ci-team -c vercelProjectName=zakkdev
pnpm infra:finance-worker synth
pnpm test:finance   # includes CDK assertion tests
```

## 7. Post-deploy smoke

1. Log in to `/finance`.
2. Create a routine; confirm status `active` and `schedulerName` in API response.
3. Confirm schedule in AWS Scheduler group `finance-routines`.
4. (Optional) Trigger queue message or wait for cron; confirm run row in `FINANCE_DATA_TABLE`.
