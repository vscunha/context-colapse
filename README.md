# Context Collapse

**Let AI coding agents manage their own context — before the harness compacts it for them.**

Context Collapse is a lightweight, open-source plugin that lets an agent summarize older parts of its conversation while keeping recent events intact and original information accessible on demand.

The agent writes its own summaries. The plugin handles the mechanics.

Inspired by NVIDIA's research, [*Letting Models Manage Their Own Context: Where We Stand*](https://arxiv.org/abs/2611.34147).

> **Status:** Experimental v0.1.0 for Pi. The implementation includes unit tests with a simulated Pi host. Live integration with Pi and a real model still needs to be validated.

## Quick start

Install the package in a recent version of [Pi](https://github.com/badlogic/pi-mono) that supports structural entries in the `turn_end` hook and `context_edit`:

```bash
pi install git:github.com/vscunha/context-colapse
```

Start a new session, or reload Pi with `/reload` if needed. The package includes the extension and its skill. There is no separate service to configure.

The agent receives warnings as context usage grows and can use the `collapse` and `retrieve` tools. No manual summary is required from the user.

## Why Context Collapse?

Long-running coding agents accumulate a lot of context: source code, tool results, build logs, failed experiments, decisions and user instructions.

When a harness reaches its compaction threshold, it may summarize the conversation automatically. This can make it harder for the agent to recover exact details or follow the most recent steps of its work.

Context Collapse takes a different approach: the agent decides when to collapse older events and what to preserve in the summary. The original events remain in the session history.

| | Typical automatic compaction | Context Collapse |
| --- | --- | --- |
| Timing | Controlled by the harness | Agent-driven, with early warnings |
| Summary | Produced by the harness's compaction process | Written by the working agent |
| Recent events | Depends on the harness | Latest 10 raw events protected |
| Earlier summaries | May be summarized again | Kept separate during plugin collapses |
| Original details | Recovery depends on the harness | Explicit retrieval by stable event ID |
| Native compaction | Default behavior | Remains available as a fallback |

The goal is not to replace the harness's memory system. It is to give the agent a small set of tools to manage its own active context.

## How it works

### 1. Monitor the context

The plugin measures usage against the **native compaction threshold**, not the model's full context window.

```text
native_threshold = context_window - reserve_tokens
warning_point    = native_threshold × 0.80
collapse_point   = native_threshold × 0.85
```

The thresholds use the current model and its effective reserve configuration, so they adapt when the model changes.

```mermaid
flowchart TD
    A["Agent continues working"] --> B{"Estimated usage"}
    B -->|"Below 80%"| C["No warning"]
    B -->|"80% to below 85%"| D["Warn: approaching collapse point"]
    B -->|"85% or above"| E["Advise agent to collapse at a safe point"]
    C --> A
    D --> A
    E --> F{"Agent decides"}
    F -->|"Continue"| A
    F -->|"Collapse"| G["Agent writes summary and calls collapse"]
    G --> H["Apply edits at completed turn boundary"]
    H --> A
    B -.->|"Native threshold reached first"| I["Pi's native compaction"]
    I --> A
```

For example, with a 200,000-token model window and a 16,384-token reserve:

| Milestone | Share of native threshold | Approx. tokens |
| --- | ---: | ---: |
| First warning | 80% | 146,893 |
| Recommended collapse | 85% | 156,074 |
| Native compaction threshold | 100% | 183,616 |

The warning hook **never calls collapse automatically**. It reports the estimated usage, the distance to the recommended collapse point and the eligible event cutoff. The agent decides whether to act.

These are project defaults, not a required compression ratio. If native compaction is disabled, the configured threshold is used only as a reference.

### 2. Collapse older events

Imagine a conversation with 20 events. The agent can summarize events 1–10 and keep events 11–20 unchanged.

```mermaid
flowchart TD
    subgraph BEFORE["Before collapse — active context"]
        direction LR
        A["Events 1–10"] --- B["Events 11–20"]
    end
    A -->|"Agent writes a summary"| S
    A -.->|"Originals stay in session history"| H
    B -->|"Preserved unchanged"| R
    subgraph AFTER["After collapse — active context"]
        direction LR
        S["Summary 1<br/>References to events 1–10"] --- R["Events 11–20"]
    end
    H[("Original events 1–10")]
    S -.->|"retrieve by ID"| H
    classDef archived fill:#64748b,color:#fff,stroke:#475569
    classDef recent fill:#166534,color:#fff,stroke:#14532d
    class A,S,H archived
    class B,R recent
```

The summary is created by the agent itself, using the information it considers important for continuing the task. There is no fixed target summary size or compression ratio.

The plugin replaces one old message with the summary and hides the other selected messages from the active context. It does not delete the original events.

### 3. Keep earlier summaries and recent work intact

As the session grows, each additional collapse creates a new, independent summary. Previous summaries are not collapsed again by this plugin.

```mermaid
flowchart TD
    subgraph INITIAL["Initial context"]
        direction LR
        A1["Events 1–10"] --- A2["Events 11–20"]
    end
    subgraph FIRST["First collapse"]
        direction LR
        B1["Summary 1<br/>Events 1–10"] --- B2["Events 11–20"]
    end
    subgraph GROWTH["Ten more events arrive"]
        direction LR
        C1["Summary 1"] --- C2["Events 11–20"] --- C3["Events 21–30"]
    end
    subgraph SECOND["Second collapse"]
        direction LR
        D1["Summary 1<br/>Events 1–10"] --- D2["Summary 2<br/>Events 11–20"] --- D3["Events 21–30"]
    end
    A1 --> B1
    A2 --> B2
    B1 --> C1
    B2 --> C2
    C1 --> D1
    C2 --> D2
    C3 --> D3
    classDef summary fill:#64748b,color:#fff,stroke:#475569
    classDef recent fill:#166534,color:#fff,stroke:#14532d
    class B1,C1,D1,D2 summary
    class A2,B2,C3,D3 recent
```

Each collapse protects:

- The latest **10 raw conversation events** (or more, when necessary to keep complete tool-call batches).
- All previous collapse summaries.
- System instructions, extension notices and session metadata.
- Messages already edited by another mechanism.

Event numbers in these diagrams are illustrative. The implementation uses stable Pi session entry IDs rather than renumbering events.

### 4. Retrieve original information when needed

A summary is not expected to preserve every line of every log. Instead, it contains references to the archived events.

```mermaid
flowchart LR
    A["Active context<br/>Summary + stable references"] --> B["Agent needs an exact detail"]
    B --> C["retrieve"]
    C --> D[("Pi session history<br/>Original events + collapse index")]
    D --> E["Return requested original content"]
    E --> F["Agent continues working"]
    classDef summary fill:#64748b,color:#fff,stroke:#475569
    class A,D summary
```

The agent can retrieve the list of original event IDs for a collapse, inspect a particular event, or read long events in pages. Retrieval is scoped to the active session branch.

There is no vector database, embedding model, external memory service or separate history store.

## The two tools

These examples show the arguments supplied by the agent, not shell commands.

**`collapse`** — Submit an agent-written summary and the eligible cutoff ID reported by the warning.

```json
{
  "throughEventId": "event-id-from-warning",
  "summary": "The build passes. The remaining task is to fix the failing integration test in tests/api.test.ts. The previous retry strategy was rejected because it masked the underlying error."
}
```

The request is revalidated and applied at a completed turn boundary. The tool does not invoke a second model.

**`retrieve`** — List the original events belonging to a collapse:

```json
{
  "collapseId": "summary-anchor-id"
}
```

Or recover a specific event:

```json
{
  "eventId": "original-event-id"
}
```

Long responses are paginated. Pass the returned `nextOffset` as `offset` to read the next page. The default page size is 8,000 UTF-16 code units. Retrieval does not automatically restore the entire archived conversation.

## Architecture

One package, one skill, one monitoring hook and two agent tools.

```mermaid
flowchart TD
    A["Pi coding agent"]
    S["Skill<br/>When and how to collapse"]
    W["Context hook<br/>Usage warnings"]
    C["collapse<br/>Agent-written summary"]
    R["retrieve<br/>Original event access"]
    E["turn_end hook<br/>Validate and persist edits"]
    H[("Pi session history<br/>Original events + edits + index")]
    S --> A
    W --> A
    A --> C
    A --> R
    C --> E
    E --> H
    R --> H
    H --> R
    R --> A
    H --> W
```

| Component | Responsibility |
| --- | --- |
| [Skill](skills/context-collapse/SKILL.md) | Teaches the agent when to collapse, how to write useful summaries and when to retrieve originals. |
| [Extension entry point](extensions/context-collapse.ts) | Registers the package with Pi. |
| [Pi adapter](lib/adapter.mjs) | Reads context usage, emits warnings, exposes tools and applies edits at the turn boundary. |
| [Core](lib/core.mjs) | Calculates thresholds, selects eligible events, protects tool-call batches and retrieves originals. |
| Pi session history | Persists the original events, context edits and collapse indexes. |

Pi remains responsible for storing and reconstructing the session. The plugin does not write directly to the JSONL file.

## Design principles

- **Agent-driven:** the working model decides when to collapse and writes the summary.
- **Reversible:** the original event content remains accessible through stable IDs.
- **Minimal:** no additional LLM request, embeddings, database or background service.
- **Local:** the plugin introduces no telemetry, advertising or external runtime calls. The agent continues to use its configured model provider as usual.
- **Conservative:** preserve recent work and previous summaries; keep the native compaction fallback available.

## Supported harnesses

| Harness | Status |
| --- | --- |
| Pi | Experimental implementation |
| Claude Code | Planned next |
| Other coding agents | Not implemented |

The long-term goal is to make the same approach available across different agent harnesses. Each adapter must respect the context-management capabilities of its host; support for one harness does not imply support for another.

## Development and testing

Node.js 22 or newer is required by this package.

```bash
git clone https://github.com/vscunha/context-colapse.git
cd context-colapse
npm test
```

Install the local checkout in Pi with `pi install .`. Start a new session or reload Pi after changes.

The unit tests cover threshold calculations, consecutive collapses, tool-call boundaries, event exclusions, retrieval and pagination, session reconstruction, warnings and turn-boundary edits. They use a simulated Pi host.

### Live integration checklist

Use a disposable session without sensitive data and a small-context model or a suitable project-level `compaction.reserveTokens` setting. Generate enough ordinary tool results to approach the threshold gradually.

- [ ] Verify warnings arrive before native compaction.
- [ ] Verify the agent can call collapse and Pi persists the edits and index.
- [ ] Confirm the next model request is smaller and Pi recognizes the reduced usage.
- [ ] Perform a second collapse and verify the first summary is preserved.
- [ ] Verify the latest ten raw events and complete tool-call batches remain intact.
- [ ] Retrieve original content, then resume the session and repeat retrieval.
- [ ] Test native compaction as a fallback.

These are release gates, not claims that live tests have already passed.

## Current limitations

- A single large tool result may cross Pi's native threshold before the agent gets another opportunity to collapse.
- Usage estimates may be stale or approximate; token savings and prompt-cache behavior are not guaranteed.
- Previous summaries accumulate by design. Native Pi compaction may summarize them if it runs. The preservation rules apply to plugin collapses, not native compaction.
- Compatibility with other context-editing extensions, interrupted writes and real providers still needs live validation.
- This version targets recent Pi APIs only; older Pi versions and other harnesses are not supported yet.

## References and license

- NVIDIA research: [Letting Models Manage Their Own Context: Where We Stand](https://arxiv.org/abs/2611.34147).
- Pi documentation: [Extensions](https://docs.pi.dev/latest/extensions), [Packages](https://docs.pi.dev/latest/packages), [Session format](https://docs.pi.dev/latest/session-format), [Compaction](https://docs.pi.dev/latest/compaction).
- [Business rules](docs/business-rules.md) — detailed implementation requirements.

Context Collapse is an independent implementation inspired by the research, not a copy of NVIDIA's source code or an NVIDIA-endorsed project.

Released under the [MIT License](LICENSE).
