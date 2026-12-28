# Agam — MCP v2 Host & Zero-Leak Agent Harness

**Agam** (*inner / private*) is a self-hosted, local-first, model-agnostic **Model Context Protocol (MCP) v2 Host** and **Zero-Leak Private Document Workbench**, powered by a custom TypeScript Agent Harness and a Live Execution Trace Inspector UI.

Instead of hiding orchestration behind black-box SDK binaries or leaking sensitive documents to cloud APIs, Agam runs a transparent, event-emitting TypeScript runtime locally on your machine. Bring your own local models (LM Studio, Ollama, or any OpenAI-compatible local server) and optional cloud BYOK keys, plug in MCP v2 servers, require explicit human-in-the-loop (HITL) approval for mutating tools, and lock any session into **Zero-Leak Mode**—enforcing at the transport layer that private data never leaves `localhost`.

---

## Core Engineering Pillars

- **Custom Multi-Step Agent Runtime (`@agam/runtime`):** Pure Node.js/TypeScript `AsyncGenerator<RuntimeEvent>` loop built from scratch—no LangChain, LlamaIndex, or black-box agent binaries.
- **MCP TypeScript SDK v2 Host (`@agam/mcp`):** Built on `@modelcontextprotocol/client` & `@modelcontextprotocol/server` supporting `stdio` and `Streamable HTTP` transports, deterministic tool sorting, Standard Schema (Zod v4), and Multi Round-Trip Requests (MRTR / `InputRequiredResult`).
- **Transport-Level Zero-Leak Mode:** Hard-blocks outbound non-loopback HTTP requests (`ZeroLeakViolationError`), strips `network`-tagged MCP servers from the active toolset, enforces one-way session privacy locks, and tracks `externalBytesSent` (`0 bytes sent externally`).
- **Cache-Aware Context Compaction:** Protects local/cloud KV prefix caches with byte-static prefixes, automatic disk spillover (`> 8 KB` to `.agam/tmp/<callId>.log`), and threshold-based checkpoint compaction.
- **Live Execution Waterfall UI (`@agam/web`):** Real-time split-pane workbench streaming every LLM step, MCP tool call, HITL/MRTR approval card, compaction event, and raw JSON payload over SSE.

---

## Architecture & Workspace Boundaries

Agam is structured as a **pnpm monorepo** with strict dependency boundaries:

```mermaid
flowchart TD
    Web["@agam/web (Vite + React + TanStack)"] -->|"/api/* + SSE + AppType (type-only)"| Server["@agam/server (Hono + SQLite)"]
    Server --> Runtime["@agam/runtime (AgentRunner, ZeroLeakGuard, ModelRouter, ContextManager)"]
    Server --> MCP["@agam/mcp (McpHostManager + localDocsServer)"]
    Runtime --> MCP
    Eval["scripts/eval.ts (Headless Eval Suite)"] --> Runtime
    Web -.-> Shared["@agam/shared (Zod v4 Schemas & Types)"]
    Server --> Shared
    Runtime --> Shared
    MCP --> Shared
```

| Package | Path | Responsibility | Boundary Guarantee |
| :--- | :--- | :--- | :--- |
| `@agam/shared` | `packages/shared` | TypeScript contracts & Zod v4 schemas (`RuntimeEvent`, `RunBudget`, `PrivacyMode`, configs) | Zero Node-only imports; safe in browser & Node |
| `@agam/runtime` | `packages/runtime` | `ZeroLeakGuard`, `ModelRouter`, `AgentRunner`, `ContextManager` | Zero Hono or React imports; runnable directly from CLI & evals |
| `@agam/mcp` | `packages/mcp` | MCP v2 `McpHostManager` (`stdio` & `Streamable HTTP`) + built-in `localDocsServer` | Depends only on `@agam/shared` & MCP SDK v2 |
| `@agam/server` | `apps/server` | Hono HTTP + SSE server, SQLite persistence, HITL pause/resume, static SPA serving | Wires runtime, MCP host, DB, and HTTP endpoints |
| `@agam/web` | `apps/web` | Vite + React + Tailwind + TanStack Router / Query / Virtual split-pane inspector | Never imports Node, SQLite, or MCP modules |

---

## Configuration

### 1. Model Profiles & Budgets (`agam.config.json`)
Configure multiple named **local** (`localProfiles`) and **cloud** (`cloudProfiles`) model profiles, default privacy mode (`zero_leak` | `hybrid` | `cloud`), context thresholds, and default run budgets:

- Local profiles support **LM Studio** (default `http://localhost:1235/v1`), **Ollama** (`http://localhost:11434/v1`), or any custom OpenAI-compatible local server (`/v1/chat/completions` or `/v1/responses`).
- Cloud BYOK profiles read API keys strictly from environment variables (e.g., `OPENAI_API_KEY`, `GEMINI_API_KEY`) and are never hardcoded in config files.

### 2. MCP v2 Server Registry (`mcp.config.json`)
Declares `stdio` and `streamable_http` MCP servers with two Agam-specific safety controls:
- **`locality` (`"local_only" | "network"`):** In `zero_leak` mode, any `"network"` server is stripped from the active tool registry and blocked at dispatch time.
- **`toolSafetyOverrides` (`"read_only" | "mutating"`):** Tools default to `"mutating"` (pausing for HITL approval) unless explicitly marked `"read_only"`.

---

## Getting Started

### Prerequisites
- **Node.js** `>= 24.0.0`
- **pnpm** `>= 10`
- A local OpenAI-compatible model server such as **LM Studio** or **Ollama** (for `zero_leak` / `hybrid` runs)

### Install & Verify
```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

### Run the Workbench UI
- **Development (Hono API + Vite with `/api` proxy):**
  ```bash
  pnpm dev
  # Open http://localhost:5173
  ```
- **Production (single `localhost:3001` port serving both API and UI):**
  ```bash
  pnpm build && pnpm start
  # Open http://localhost:3001
  ```

---

## Implementation Progress

Agam is being built incrementally in 10 verifiable milestones:

- [x] **Step 1:** Monorepo scaffold & `@agam/shared` Zod v4 contracts (`agam.config.json`, `mcp.config.json`)
- [x] **Step 2:** Transport-level `ZeroLeakGuard` (one-way privacy lock, loopback-only `fetch`, locality filtering, egress byte counter)
- [x] **Step 3:** `ModelRouter` & BYOK streaming adapters (LM Studio, Ollama, cloud OpenAI-compatible, `hybrid` cascade routing)
- [x] **Step 4:** Core `AgentRunner` `AsyncGenerator<RuntimeEvent>` loop, budget enforcement, malformed-arg self-correction & CLI runner
- [x] **Step 5:** Minimal Hono SSE server (`@agam/server`) & simple Split-Pane Workbench + Live Execution Waterfall UI (`@agam/web`)
- [ ] **Step 6:** Built-in `localDocsServer` MCP v2 server (PDF/Markdown read tools + mutating `write_markdown_summary`)
- [ ] **Step 7:** Multi-transport `McpHostManager` (`stdio`, `Streamable HTTP`, deterministic tool sorting, MRTR `InputRequiredResult`) + UI MCP status pills
- [ ] **Step 8:** Cache-aware `ContextManager` (static prefix, `> 8 KB` disk spillover, threshold compaction)
- [ ] **Step 9:** SQLite persistence, durable HITL pause/resume (`POST /api/runs/:id/approve`), local PDF/MD upload & TanStack Router Trace Replay
- [ ] **Step 10:** 25–30 case automated evaluation suite (`scripts/eval.ts`), failure-mode documentation & benchmark scorecard
