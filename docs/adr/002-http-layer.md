# ADR-002: Fastify and Zod for the HTTP layer, OpenAPI generated from schemas

**Status:** Accepted (direction approved by Liz, 2026-12-19; her own-words decision below is still to be written). **Date:** 2026-12-19.

## Context

The API must validate every input, enforce idempotency and tenant context, and publish accurate OpenAPI documentation for developers. Business rules must not be buried in route handlers where they are hard to test and hard to explain.

## Options considered

| Option | For | Against |
|---|---|---|
| A. NestJS | Familiar structure, built-in DI | Decorators and DI hide control flow; heavier to explain; not in the approved stack |
| B. **Fastify + Zod (type provider) + generated OpenAPI** | Schemas are the single source for validation, types and docs; fast; explicit control flow | Less built-in structure, so we set conventions |
| C. Hono or Express | Lightweight | Weaker schema/OpenAPI story (Express); less mature plugin set for our needs (Hono) |

## Decision

Option B.

- Each route declares Zod schemas for params, query, body and response; OpenAPI is generated from them, never hand-written.
- Routes are thin adapters: parse, authenticate (ADR-013), open a tenant-scoped transaction (ADR-005), call a function in a core package, map the result to a response. No business rules in handlers.
- Cross-cutting behavior is Fastify hooks/plugins: request ID and correlation ID, authentication, idempotency-key handling for mutating endpoints, rate limits, request-size limits, redacted structured logging.
- Errors use the closed set defined in the provider contracts (`PolicyDenied`, `StaleApproval`, `UncertainOutcome`, and so on), mapped to stable HTTP statuses and a machine-readable error body.
- Webhooks receive the **raw body** (needed for signature verification) before any JSON parsing.

## Consequences

- Positive: one definition drives validation, TypeScript types, and docs; the OpenAPI file in the repo can never drift silently.
- Cost: we write the conventions (plugin order, error mapping) that a framework like NestJS would impose.

## Validating tests

- CI regenerates the OpenAPI document and fails if it differs from the committed file.
- Every endpoint has a negative test: malformed body, missing idempotency key on a mutating call, wrong tenant, oversized body.
- Webhook route test: a body altered by one byte after signing is rejected (proves the raw body is used).

## Decision (Liz, in her own words)

_To be written after review._
