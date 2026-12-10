---
name: Secure Zod migration
description: Keep Zod 4 generated schemas, API consumers, and MCP tool schemas compatible during security upgrades.
---

Generated OpenAPI schemas and API code that consumes them must use Zod 4 together. Do not route the API package through the Zod 3 compatibility export: Zod types become incompatible across that boundary.

**Why:** Newer Orval output uses Zod 4-only APIs and its schemas must pass directly into API parsing and command helpers. Zod 3-era hand-written MCP schema traversal also does not support transformed schemas.

**How to apply:** Keep generated schemas and their consumers on Zod 4. For MCP input definitions, use Zod 4's JSON-schema exporter with `io: "input"` and unrepresentable transforms emitted as permissive nodes, while runtime Zod validation remains authoritative.
