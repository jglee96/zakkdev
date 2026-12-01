# 금융 Multi-Agent PoC — 구현 현황 (living plan)

> **Status**: implemented on `main` (baseline **[PR #50](https://github.com/jglee96/zakkdev/pull/50)** → merge commit `2d855e5`, 2026-10-12) · **This doc PR**: [#49](https://github.com/jglee96/zakkdev/pull/49) (draft, docs-only)  
> **Scope**: 개인용 `/finance`; 실제 주문·매수·매도 없음  
> **Related issues**: [#44](https://github.com/jglee96/zakkdev/issues/44) P0 · [#45](https://github.com/jglee96/zakkdev/issues/45) P1 · [#46](https://github.com/jglee96/zakkdev/issues/46) P2 · [#47](https://github.com/jglee96/zakkdev/issues/47) P3 · [#48](https://github.com/jglee96/zakkdev/issues/48) P4

원안(2026-10-08)은 **설계 제안**이었고, **#50 머지 이후 `main`에 실행 코드가 들어갔습니다.** 본 문서는 저장소의 **현재 코드**를 기준으로 무엇이 달라졌는지 정리합니다. 운영·배포 절차는 [`docs/finance-deploy.md`](./finance-deploy.md), 인증은 [`docs/finance-auth.md`](./finance-auth.md), UI 토큰은 [`docs/finance-design-tokens.md`](./finance-design-tokens.md), Mock 기반 측정치는 [`docs/finance-agent-proposal-metrics.md`](./finance-agent-proposal-metrics.md)를 보조로 참고하세요.

---

## 0. 코드베이스 스냅샷 (`main`)

| 영역 | 구현 위치 (대표) |
|------|------------------|
| 라우팅 | `app/(site)/*` (블로그/AI), `app/finance/*`, `app/api/finance/*` |
| 인증 | `shared/finance/auth/*`, `middleware.ts`, `app/api/finance/auth/*` |
| 에이전트 | `shared/finance/agent/*` (runtime, tools, repositories, templates) |
| 구조화 응답 | `shared/finance/chat/*` |
| OpenDART / 메모리 | `shared/finance/data/*`, `shared/finance/agent/kr-tools.ts` |
| 루틴·스케줄 | `shared/finance/routine/*`, `shared/finance/schedule/*` |
| Worker / Run | `shared/finance/worker/*`, `infra/lambda/finance-worker/*` |
| CDK | `infra/finance-{auth,budget,worker,github-oidc,vercel-oidc}.ts` |
| UI | `features/finance-auth/*` (Mantine 8 + Zustand) |
| CI (인프라) | `.github/workflows/finance-infra.yml` |

- 기존 **`/ai` 블로그 어시스턴트**는 유지; 금융은 경로·세션·Dynamo 테이블이 분리.
- Public 저장소: **API 키·해시·세션 시크릿은 Git에 넣지 않음** (`.env.local` / Vercel / Secrets Manager).

---

## 1. 아키텍처 (as-built)

```mermaid
flowchart TD
  U[Browser /finance] --> V[Vercel Next.js]
  V --> API[app/api/finance/*]
  API --> Auth[Password + signed session cookie]
  API --> RT[shared/finance/agent/runtime runAgent]
  RT --> OR[OpenRouter via openai SDK]
  API --> DDB[(DynamoDB FINANCE_DATA_TABLE)]
  API --> SCH[EventBridge Scheduler]
  SCH --> SQS[SQS worker queue]
  SQS --> W[Lambda finance-worker]
  W --> RT2[runAgentForWorker]
  RT2 --> OR
  W --> DDB
  RT --> DART[OpenDART corp list / list / fnltt / document.xml]
```

- **동기 채팅**: `POST /api/finance/chat` → `runAgent` (Vercel, `maxDuration` 60s; Hobby 상한 — [`docs/finance-deploy.md`](./finance-deploy.md)).
- **비동기 루틴**: Scheduler → SQS → Lambda → `runAgentForWorker` (lease, fencing, checkpoint, report persist).
- **단일 데이터 테이블**: 봇·메시지·가설(Source/Thesis)·루틴·Run (CDK `finance-worker`).

---

## 2. 인증·Origin (P0) — **Done** (일부 **Changed**)

| 원안 | 현재 |
|------|------|
| 단일 소유자 비밀번호 + Argon2id | **Done** — `FINANCE_PASSWORD_HASH`, `pnpm finance:credentials` |
| 서명 세션 쿠키 | **Done** — `FINANCE_SESSION_SECRET`, 8h 세션 (`shared/finance/auth/session.ts`) |
| GitHub OAuth | **Not done** (MVP 제외 유지) |
| Origin 검증 | **Done** — `FINANCE_APP_ORIGIN`; Preview에서 미설정 시 `VERCEL_URL` / `VERCEL_BRANCH_URL` 추가 허용 (`shared/finance/auth/config.ts`, `tests/finance/auth-preview-origin.test.ts`) |
| 로그인 rate limit | **Done** — DynamoDB `FINANCE_AUTH_TABLE` (`infra/finance-auth.ts`, `shared/finance/auth/rate-limit.ts`) |
| 앱 측 모델 allowlist·비용·예산 상한 | **Changed → 제거** — 채팅/워커 런타임은 `createAgentRuntimeConfig()` + `usage-tracker`로 **토큰·(선택) provider costUsd만 기록**. Run/일일 한도·모델 allowlist는 **OpenRouter 키 설정**으로 운영. `shared/finance/cost/*`·`FinanceBudget` 스택은 **레거시/선택** (배포 가이드 §2). |

---

## 3. Agent Runtime · 봇 (P1) — **Done** (지속 **Changed**)

| 기능 | 상태 | 코드 |
|------|------|------|
| Main + specialist 템플릿 (`main`, `kr-stock`, `us-stock`, `index-futures`) | Done | `shared/finance/agent/templates.ts` |
| Tool calling loop + 구조화 `respond` | Done | `runtime.ts`, `shared/finance/chat/*` |
| 봇 CRUD (생성·목록·수정·**삭제**) | Done | `repositories.ts`, `DELETE /api/finance/bots/[botId]`, UI |
| Main이 specialist 생성 (`create_bot`) | Done | `routine-tools` / main tools |
| Worker에서 `invoke_bot` 중첩 | Done | Worker는 `invoke_bot` 유지 |
| **동기 채팅 격리** | Changed (post-#50) | `allowNestedAgentRuns: false` on chat (`app/api/finance/chat/route.ts`); `effective-tools.ts`가 main에서 **`invoke_bot` 제외** + KR 조회 도구 직접 노출 |
| LLM 컨텍스트 축소 | Changed | `conversation-llm.ts` (botId 스코프, 최근 10턴, tool payload 잘림) |
| Tool 메시지 persistence | Changed | 동기 루프에서 `role: tool` Dynamo 저장 중단; API/UI에서 tool 행 숨김 |
| 병렬 tool 실행 | Changed | 독립 tool call `Promise.all` (`runtime.ts`) |
| 전망 정책 | Changed | `sync-chat-policy.ts`, 템플릿/`STRUCTURED_FINISH` — 근거 기반 시사점 허용, 목표가·매매 권유 금지, 짧은 면책 |

---

## 4. OpenDART · Research memory (P2) — **Done** (US·뉴스 **Not done**)

| 기능 | 상태 | 비고 |
|------|------|------|
| `corpCode.xml` 상장사 레지스트리 + `resolve_company` | Done | `opendart-corp-registry.ts` |
| `search_dart_filings` (corp_code 필수) | Done | 전체 시장 오조회 방지 |
| **Outlook 공시 순위** | Changed | `searchFilingsForOutlook` — `A`/`I`/`B` 병렬, 지분·임원 소유 소음 필터 (`opendart-filing-rank.ts`) |
| `get_filing_detail` | Changed | `document.xml` ZIP 파싱 (`opendart-document.ts`); 캐시된 `Source` 메타 fallback |
| `get_financials` | Changed | `thstrm`/`thstrm_add`, **CFS→OFS** fallback, `financials-normalize.ts` sanity hints |
| Thesis / evidence / `save_insight` | Done | `thesis-repository.ts`, `kr-tools.ts` |
| SEC EDGAR / US tools | **Not done** | `us-stock` 템플릿·tool 스텁만 존재 |
| S3 원문 아카이브 | **Not done** | 계획상 optional, 미구현 |

---

## 5. Scheduler · Worker · 복원력 (P3) — **Done**

| 기능 | 상태 | 코드/테스트 |
|------|------|-------------|
| EventBridge Scheduler + SQS + Lambda | Done | `infra/finance-worker.ts`, `shared/finance/worker/handler.ts` |
| Routine version · tombstone | Done | `routine/repository.ts`, orchestrator |
| Lease / fencing / atomic completion | Done | `worker/run-repository.ts`, integration `worker.integration.test.ts` |
| DLQ · partial batch · redrive | Done | CDK + integration tests (Dynamo Local 필요 시 skip) |
| Reconciliation | Done | `shared/finance/reconciliation` |
| GitHub Actions | Done | PR: typecheck, lint, unit, CDK synth, optional diff; **push `main`**: production approval deploy (`.github/workflows/finance-infra.yml`) |
| Vercel/GitHub OIDC | Done | `infra/finance-{vercel,github}-oidc.ts` |

---

## 6. UI · E2E (P4) — **Done**

| 기능 | 상태 | 비고 |
|------|------|------|
| `/finance` shell (sidebar, chat, runs, routines) | Done | `features/finance-auth/ui/finance-shell.tsx` |
| 구조화 메시지·출처 카드 | Done | `structured-chat-cards.tsx`, `chat-message-content.tsx` |
| 블로그 디자인 토큰 정렬 | Done | `docs/finance-design-tokens.md`, `finance-ui.module.css` |
| 봇 생성/삭제 UX | Changed | 스토어 낙관적 반영 (`addBot` / `removeBot`) |
| Playwright / UI E2E | Done | `tests/finance/finance-ui.e2e.ts`, `tests/finance/finance-ui.e2e.ts` 등 (metrics 문서 참고) |

---

## 7. 단계별 이슈 요약 (P0–P4)

| 단계 | 이슈 | 판정 | 한 줄 근거 |
|------|------|------|------------|
| P0 | #44 | **Done** (Changed) | 인증·CDK 최소·OIDC CI; **앱 비용/모델 상한은 OpenRouter로 이관** |
| P1 | #45 | **Done** (Changed) | Runtime·Main/specialist·동기 격리·전망 정책 |
| P2 | #46 | **Done** (Changed) | OpenDART+E2E quality 개선; **US/SEC 미구현** |
| P3 | #47 | **Done** | Scheduler/SQS/Worker/DLQ/reconciliation + GHA |
| P4 | #48 | **Done** | UI + E2E + metrics doc |

**#50** (`feat/finance-auth` → `2d855e5`)가 위 구현의 **머지 기준선**입니다. #50 이후 `main`에 대한 추가 개선(격리·DART·UI)은 별도 PR에서 진행될 수 있으며, 본 문서 갱신 시점의 **측정·코드 참조는 `main` 트리**를 따릅니다.

---

## 8. 원안 대비 주요 변경 (why)

1. **비용·모델**: Dynamo 예산 예약 + Run 상한 대신 **OpenRouter 키 한도** + usage 로깅만 앱에 유지 (운영 단순화).
2. **동기 채팅**: `invoke_bot` 중첩이 타임아웃·토큰 폭증을 유발 → 채팅에서 차단, Main에 **직접 KR tool** 부여.
3. **LLM 컨텍스트**: tool JSON 전체 재주입 제거·턴 수 제한.
4. **공시 목록**: 단일 `list.json` 20건 → **유형별 조회 + 소음 필터**.
5. **레이아웃**: `app/(site)` route group + `app/finance` 전용 layout (768px 제약 완화).

---

## 9. 검증·측정 (저장소에 기록된 것만)

| 스위트 | 명령 | 기록된 결과 |
|--------|------|-------------|
| 단위 | `pnpm test:finance` | **207 pass** (2026-10-12, `main` 동기화 브랜치 로컬) |
| 통합 | `pnpm test:finance:integration` | **28 pass**, 59 skip (Dynamo Local·AWS 미설정 시 skip) |
| 제안용 상세 | — | [`docs/finance-agent-proposal-metrics.md`](./finance-agent-proposal-metrics.md) (2026-10-12: unit 148, integration 82 — **이후 테스트 추가로 단위 수 증가**) |

**미측정·문서에 넣지 않음**: 프로덕션 OpenRouter/DART 실키 비용, p50/p95 지연, 인간 라벨 정확도, 실 AWS 장애 주입.

로컬 최소 검증: `pnpm typecheck`, `pnpm lint`, `pnpm test:finance` ([`docs/finance-deploy.md`](./finance-deploy.md) §6).

---

## 10. 배포 요약

| 표면 | 방식 |
|------|------|
| **앱** | Vercel — `main` → Production; Preview는 별도 `FINANCE_APP_ORIGIN` 권장 |
| **AWS** | CDK 스택 수동 bootstrap 후, `infra/**` 변경 시 GHA deploy (`production` environment 승인) |
| **시크릿** | Vercel: chat용 `OPENROUTER_API_KEY`, `OPENDART_API_KEY`; Worker: Secrets Manager JSON `apiKey` |

상세: [`docs/finance-deploy.md`](./finance-deploy.md).

---

## 11. Next (계획만, 미구현)

우선순위는 제품 판단에 따르며 **코드·이슈 번호는 아직 없음**.

1. **미국 주식** — SEC EDGAR 공시 + **XBRL** 재무 (`us-stock` 템플릿 실연동).
2. **매크로** — FRED 시계열 (금리·물가 등) tool + 차트/요약 카드.
3. **시세 (글로벌)** — Twelve Data 또는 FMP 등 **무료 티어** 가격 소스 (일봉·지표).
4. **뉴스** — OpenRouter **web search** (또는 동급)로 헤드라인·출처 링크; 재배포·저작권 정책 준수.
5. **국내 시세** — KRX / 금융위 **일별 시가** + **ECOS** (한국은행) 거시 지표.

---

## 12. 원문 MVP 시나리오 대비

| # | 시나리오 | 상태 |
|---|----------|------|
| 1 | Main이 `create_bot`으로 specialist 생성 | Done |
| 2 | 재방문 시 대화·가설 맥락 | Done (메시지·thesis; dedupe·LLM trim 적용) |
| 3 | OpenDART 근거·날짜 정밀도·가설 비교 | Done (Mock+통합 검증; 실키 대량 벤치마크 없음) |
| 4 | `create_routine` + AWS 스케줄 실행 | Done (production에서 Scheduler 필수) |
| 5 | Run/비용/출처 UI | Done (비용은 기록·표시; **앱 상한 없음**) |

---

**면책**: 본 문서는 구현 현황 설명이며 투자 권유가 아닙니다. 운영 시크릿·해시는 절대 커밋하지 마세요.