# Context Collapse

**Let AI coding agents manage their own context before the harness compacts it for them.**

A lightweight, reversible context management plugin inspired by NVIDIA's [*Letting Models Manage Their Own Context: Where We Stand*](https://arxiv.org/abs/2611.34147).

The agent writes its own summaries. Recent events stay intact, and original information remains accessible.

**No ads. No telemetry. No external storage. No extra LLM calls.**

> **Status:** Experimental v0.2.3 for Pi. Unit tests use a simulated host; live integration is still pending.

## Installation

```bash
pi install git:github.com/vscunha/context-colapse
```

Requires a recent [Pi](https://github.com/badlogic/pi-mono) version supporting structural entries in `turn_end` and `context_edit`. Start a new session or use `/reload`. Both skills and the extension are included.

## Manual collapse

Type `/collapse` (or `/skill:collapse`) at any context usage level to request a collapse now. The agent writes the summary using the same protection rules; if there is not enough eligible history, nothing is collapsed.

For an existing installation, run `pi update` in the terminal and then `/reload` in Pi.

## How it works

### 1. Monitor context usage

The hook measures usage relative to the model's **native compaction threshold** (context window minus reserve tokens), not its full context window.

![Context monitoring and collapse thresholds](docs/diagrams/thresholds.svg)

At 80%, the hook warns the agent. At 85%, the agent should collapse eligible history itself, then resume the current task without user interaction. The hook never invokes the tool on its behalf; native compaction remains available as a fallback. If Pi does not persist a requested collapse, the extension stops requesting more on that history until native compaction, rather than burning tokens in a retry loop.

### 2. Collapse older events

The agent writes a summary of eligible older events. The plugin replaces them in the active context without deleting the originals from Pi's session history.

![Before and after a context collapse](docs/diagrams/before-after.svg)

The model chooses the summary content and length. There is no fixed compression ratio.

### 3. Preserve recent work

Each collapse creates a separate summary. Earlier summaries, system instructions and the latest **10 raw conversation events** are protected. Complete tool-call batches are kept intact.

![Successive collapses preserve previous summaries and recent events](docs/diagrams/successive.svg)

### 4. Retrieve original information

Summaries reference stable event IDs. The agent can recover exact details when needed, without rebuilding the entire context.

![Recover an original event by ID](docs/diagrams/retrieve-flow.svg)

## Agent tools

| Tool | Purpose |
| --- | --- |
| `collapse` | Preview eligible events or submit a cutoff ID and agent-written summary. |
| `retrieve` | List archived event IDs by collapse ID, or read an original event by ID. |

<details>
<summary>Example tool arguments</summary>

```json
{"preview": true}
```

```json
{"throughEventId": "event-id-from-warning", "summary": "Build passes. Next: fix the failing integration test."}
```

```json
{"collapseId": "summary-anchor-id"}
```

```json
{"eventId": "original-event-id"}
```

Long retrievals are paginated using `nextOffset` and `offset`.

</details>

## Architecture

One package, two skills, two agent tools, and Pi's own session history.

![Context Collapse plugin architecture](docs/diagrams/architecture.svg)

The [automatic skill](skills/context-collapse/SKILL.md) guides the model; the [manual skill](skills/collapse/SKILL.md) bypasses the usage threshold on request. The [extension](lib/adapter.mjs) monitors usage and applies context edits after the tool-call batch and requests the next model step. The [core](lib/core.mjs) handles event selection and retrieval.

## Supported harnesses

| Harness | Status |
| --- | --- |
| Pi | Experimental |
| Claude Code | Planned next |
| Other agents | Not implemented |

## Development

```bash
git clone https://github.com/vscunha/context-colapse.git
cd context-colapse
npm test
pi install .
```

Node.js 22+ is required. See the [business rules](docs/business-rules.md) for technical requirements.

**Current limits:** Usage estimates may be stale. A large tool result may trigger native compaction first. Native compaction may also summarize earlier plugin summaries. Actual context savings, session recovery, and compatibility with real Pi providers and other extensions still require live validation.

## Credits and license

Independent implementation inspired by [NVIDIA's context management research](https://arxiv.org/abs/2611.34147). Not affiliated with or endorsed by NVIDIA.

[MIT License](LICENSE) · [Pi extension documentation](https://docs.pi.dev/latest/extensions)
