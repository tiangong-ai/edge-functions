---
docType: architecture
scope: repo
status: current
authoritative: true
owner: edge-function
language: en
whenToUse: 'When changing Supabase Edge Functions, support scripts, or deployment packaging.'
whenToUpdate: 'When function topology, shared utilities, deployment targets, or runtime assumptions change.'
checkPaths:
  - supabase/functions/**
  - supabase/config.toml
  - Dockerfile
  - package.json
lastReviewedAt: 2026-12-31
lastReviewedCommit: 6af68eb113a2ea930b9a27900aa52ad82910caba
---

# Edge Function Architecture

## Overview

The repository packages Supabase Edge Functions for TianGong AI search and generation APIs. Local development is driven by the Supabase CLI through `npm start`, which serves functions with `supabase/.env.local`.

## Key Paths

- `supabase/functions/_shared/**`: shared function utilities, including `_shared/search_helpers.ts` for strict `filter`/`datefilter` validation, OpenSearch/Pinecone filter construction, guarded adjacent-chunk `mget` expansion with per-document error propagation, and safe tag parsing across search endpoints (including `sci_search`).
- `supabase/functions/*_search/**`: search endpoints, including ESG, science, KB course, education, reports, standards, patents, textbooks, Green Deal, internal content, and BigQuery-backed search.
- `supabase/functions/info_extract/**`: information extraction endpoint.
- `supabase/functions/question_generation/**`: question generation endpoint.
- `supabase/functions/kg_generate/**`: knowledge graph generation endpoint.
- `supabase/config.toml`: local Supabase project configuration.
- `scripts/eval_search_quality.ts`: search quality evaluation helper.
- `scripts/eval_query_rewrite_models.ts`: non-production query rewrite model evaluation helper for comparing OpenAI chat model candidates against the `gpt-4.1-mini` baseline.
- `scripts/query_rewrite_smoke.ts`: six fixed live opt-in rewrite probes through the production helpers, without a model matrix or judge.
- `scripts/query_rewrite_test.ts`: offline request contracts for shared text-model selection, rewrite-specific options, and independent embeddings.
- `Dockerfile`: unvalidated container packaging; it currently references missing `supabase/functions/main` and `supabase/functions/import_map.json`.

## Runtime Shape

The repo uses Node.js tooling for local commands, Deno for Supabase function runtime behavior, and the Supabase CLI for serving and deployment. Function environment values are derived from `.env.example` and `supabase/.env.example`; real local and production secrets must not be committed.

Query rewriting and all structured text generation share `OPENAI_CHAT_MODEL`; configure it as `gpt-6-luna` to select Luna for both. The multilingual and English rewrite helpers fix reasoning to `none` and verbosity to `low`, transported as Responses `reasoning.effort`/`text.verbosity` or Chat `reasoning_effort`/`verbosity`, and explicitly retain `temperature=0`. The shared layer sends temperature only when supplied: general generation uses model defaults for reasoning and sampling, avoiding Luna's rejection of temperature with its default reasoning mode. Embeddings retain `OPENAI_EMBEDDING_MODEL`. Existing default/report/regulatory schemas and sanitize behavior remain intact. Rewrite prompts explicitly retain supplied identifiers and editions in both semantic and lexical fields; unknown abbreviations are not expanded. No shared output-token cap is introduced.

An unset, empty, or whitespace-only `OPENAI_CHAT_MODEL` selects the shared default, `gpt-6-luna`, in both structured entrypoints. The direct helper also trims model names. A request failure propagates through the existing error path without automatic model failover. Alternative models require explicit configuration and validation across generation and rewrite callers, including none/low compatibility.

`course_search` performs Bearer API-key authorization inside the function through the `verify_kb_api_key` RPC before parsing request JSON, mapping recognized 401/403 rejection codes to generic messages and returning sanitized HTTP 503/500 errors (and error-class-only logs) without exposing internal upstream URLs on RPC or runtime failures. When `UPSTASH_REDIS_URL` and `UPSTASH_REDIS_TOKEN` are configured, successful authorization contexts are cached for up to 15 minutes, capped by token expiry; Redis failures fall back to live RPC verification. It shares `_shared/http_utils.ts` request parsing/bounds (`topK` in `1..100`, `extK` in `0..20`) and `_shared/search_helpers.ts` guarded adjacent-chunk `mget` expansion (`fetchExtendedOpenSearchDocs`) plus per-field OpenSearch `terms`/`range` filter clauses, keeping `collectionScope` as an independent mandatory `tags` clause across search and adjacent-chunk expansion so caller filters can only narrow results. Its aggregated `documents` response keeps `content` and `source` and also returns the originating KB `document_id` plus source metadata `tags`, so callers do not need to reverse-engineer record IDs or discard document labels.

## Legacy email authorization cache

`_shared/email_auth_cache.ts` implements a small positive cache for `esg_search`, `sci_search`, `report_search`, normal `edu_search`, `standard_search`, `textbook_search`, `patent_search`, `green_deal_search`, `internal_search`, and `bigquery_search`. Each function owns its own module-scope instance; no cross-worker sharing is implied. Parsing still produces the original email, and existing `logInsert(email, ...)` calls and the log document's `email` field are unchanged. BigQuery's already-commented log call stays commented.

The accepted authorization policy is intentionally email-based: once Redis contains that email, its existence authorizes the request without rechecking the supplied password. This change does not claim credential-bound authentication or migrate API keys. The synchronous hot path reads only an email/deadline map. Positive deadlines are fixed at Redis-request start plus 10,000 ms and never slide on hits. The map holds at most 1,024 FIFO entries. Up to 128 distinct pending Redis reads are tracked for same-email coalescing; overflow follows the original direct-read path. False/error results are not cached. Every coalesced caller checks the original deadline before accepting a positive observation; delayed positive results beyond that deadline fail instead of creating a fresh lease.

Successful password validation creates a missing Redis marker with `SET email value NX EX 3600`. A successful NX no-op preserves the existing marker/value/expiry and can seed the same bounded local lease. The EDU metadata-login path uses this non-renewing write too, while retaining its actual user-session creation. Only real login in the request sets `first_login`; cached authorization does not replace session-dependent metadata logins in SCI, ESG or Standard. These downstream logins and existing business logging remain separate costs.

`EMAIL_AUTH_L1_ENABLED=false` is read when the function instance is initialized. It bypasses both local storage and Redis-read coalescing without removing NX expiry preservation. Redeploy for a deterministic switch; do not assume already-running instances reread environment configuration. Requests missing an `email` identity are rejected with HTTP 401 before consulting Redis or Supabase Auth, and Redis read/write errors in callers log and degrade to live Supabase Auth rather than failing with unhandled 500 errors. This feature does not modify MCP's GET/user-ID cache or scoped `course_search` Bearer caching. Other applications writing the same Redis email key can independently affect its lifetime; the ten-second guarantee is relative to the Redis observation made by this helper, not a promise to control external writers.

## Integration Points

- MCP server calls these edge functions through configured Supabase deployment URLs.
- KB and unstructure repositories produce or maintain data that these functions query, but this repo only owns the API execution surface.

The isolated Crossref qualification harness imports the sibling `knowledge-base` collector and copies sources from `agent-skills`, falling back independently to the legacy `TianGong-AI-KB` and `skills` workspace directory names. This source discovery does not change deployed Edge Function dependencies or configuration.

The shared logger accepts `OPENSEARCH_LOG_INDEX_NAME`; unset or blank values retain `function_log`. Isolated qualification can direct synthetic logs to a separate index without changing production defaults or document fields. It caches and reuses the OpenSearch client by `(OPENSEARCH_REGION, OPENSEARCH_DOMAIN)` so repeated invocations avoid recreating clients while still honoring dynamic environment switches. Each `logInsert` call assigns one random UUID before invoking the SDK, so transport retries address the same document after a committed write loses its acknowledgement. Independent calls retain distinct IDs even when all five document fields match. The write remains asynchronous; supported Edge runtimes register its caught promise with `EdgeRuntime.waitUntil`, and errors log only their class name. This provides per-call retry idempotence, not HTTP-request deduplication or guaranteed delivery. Successful logging still requires bounded read-back evidence.

All 14 search and generation endpoints respond to `OPTIONS` with `corsHeaders`, reject non-`POST` methods with HTTP 405 + CORS, share `_shared/http_utils.ts` for uniform `corsHeaders` JSON responses and bounded request validation (`query`/`context`, `topK` in `1..100`, `extK` in `0..20`), and use `_shared/supabase_auth.ts` stateless request-scoped Supabase clients (`persistSession: false`, `autoRefreshToken: false`, per-user `Bearer` tokens for metadata queries) so concurrent requests within an isolate never share or overwrite session state. The 11 search endpoints validate `x-api-key` payloads in `_shared/decode_api_key.ts` as non-blank string `email` and non-empty string `password` credentials (while the three generation endpoints authenticate explicit `email`/`password` headers). Filter handling follows each endpoint's contract: `sci_search`, `esg_search`, `standard_search`, `patent_search`, `textbook_search`, `report_search`, `green_deal_search`, and `internal_search` enforce strict array-valued `filter` (and numeric `datefilter` on the first five) via `_shared/search_helpers.ts` (HTTP 400 on malformed shapes while omitting empty arrays); `course_search` accepts string or string-array `filter` values and numeric/numeric-string `datefilter` bounds with per-field OpenSearch clauses; `edu_search` tolerantly extracts `filter.course` for ordinary search; `bigquery_search` executes a parameterized BigQuery query bounded by `@searchQuery`, `@maxResults`, and the fixed `_PARTITIONTIME` partition predicate, returning the query rows and propagating backend failures; and the three generation endpoints validate `query`/`context` without search filters.
