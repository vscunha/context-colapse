# Context Collapse

**Let AI coding agents manage their own context before the harness compacts it for them.**

A lightweight, reversible context-management plugin for **Pi** and **Claude Code**, inspired by NVIDIA's [*Letting Models Manage Their Own Context: Where We Stand*](https://arxiv.org/abs/2611.34147).

The agent writes its own summaries. Recent events and complete tool batches stay intact, earlier summaries are protected, and original information remains retrievable by stable ID.

**No ads. No telemetry. No external storage. No extra LLM calls.**

> **Status:** Experimental v0.3.0 for Pi and Claude Code. The Pi extension and the Claude Code plugin adapter share one collapse skill and core contract. Pi unit/integration tests use a simulated host; Claude Code mod tests use the `claude-code/testing` harness. Real-host smoke on Claude Code **v2.1.358** verified the interactive REPL handoff, context reduction, retrieval/restart persistence, native threshold derivation, controlled 80%/85% warning/gating with recovery, and honest headless failure/no-loop fallback. Live Pi provider validation and real paid-billing/large-window timing remain open (see [Tests and evidence](#tests-and-evidence) and [Limits](#limits-and-non-goals)).

## Requirements and installation

| Harness | Requirements | Install |
| --- | --- | --- |
| **Pi** | Recent [Pi](https://github.com/badlogic/pi-mono) supporting structural `turn_end` entries and `context_edit` | `pi install git:github.com/vscunha/context-colapse` |
| **Claude Code** | Claude Code **2.1.287+** with public plugin mods hooks (verified on **2.1.358**); disabled in `--safe-mode`, with `disableAllHooks`, or under org policies such as `allowManagedModsOnly` | See below |

### Pi

```bash
pi install git:github.com/vscunha/context-colapse
```

Start a new session or run `/reload`. The package installs one extension (`extensions/context-collapse.ts` → `lib/adapter.mjs`) and **one unified skill** (`skills/collapse/SKILL.md`).

To update an existing installation:

```bash
pi update
# then in Pi:
/reload
```

Start a fresh session to pick up the unified skill cleanly. Existing sessions and session JSONL files are not edited by this project.

### Claude Code

The repository is a Claude Code plugin with `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `hooks/hooks.json`, `hooks/register.mjs` and the shared skill.

**Try from a local checkout for one session** (no global install):

```bash
git clone https://github.com/vscunha/context-colapse.git
claude --plugin-dir /absolute/path/to/context-colapse
```

**Install via the repository marketplace** (after the branch/PR is available on GitHub):

```bash
claude plugin marketplace add vscunha/context-colapse
claude plugin install context-collapse@context-collapse
```

Inside Claude Code, the equivalent one-step command is:

```text
/plugin install context-collapse --marketplace vscunha/context-colapse
```

The plugin is visible in a session when its skill is listed as `context-collapse:collapse` and the tools `mcp__context-collapse__collapse` / `mcp__context-collapse__retrieve` are available. Plugins are disabled under `--safe-mode`, with hooks disabled (`disableAllHooks`), or when your organization only allows managed mods; native compaction remains.

To update: pull the new revision, update/reinstall the marketplace plugin, and start a new session with the updated plugin. Do not edit live session JSONL or restart existing sessions to migrate them. **Hot-load risk (confirmed on v2.1.358):** global plugin install/enable writes `~/.claude/settings.json` `enabledPlugins` and a running interactive session can load the new plugin without restart; never install/update a global plugin on a machine with an active session you must not change. Use `--plugin-dir` or an isolated `CLAUDE_CONFIG_DIR` for testing. This is a separate Claude Code plugin; do not copy its `skills/collapse/SKILL.md` into a second Pi skill directory.

### Manual commands

| Harness | Command | Notes |
| --- | --- | --- |
| Pi | `/collapse` | Sends `/skill:collapse`; bypasses the threshold and waits for the current run to settle. |
| Pi | `/context-collapse` | Compatibility alias for `/collapse`; both use the one `collapse` skill. |
| Pi | `/skill:collapse` | Direct invocation of the unified skill. |
| Claude Code | `/context-collapse:collapse` | Claude Code derives this command from the plugin skill `context-collapse:collapse`. |

On Claude Code the host owns the plugin's slash command namespace and refuses a duplicate `/collapse` registration from the plugin because the skill `collapse` already owns that command; the plugin therefore relies on the skill command. On Pi, `/skill:context-collapse` from pre-0.3.0 installs was removed; use `/collapse`, `/skill:collapse`, or the `/context-collapse` alias.

## Behavior and guarantees

### Thresholds and warnings

![Context monitoring and collapse thresholds](docs/diagrams/thresholds.svg)

- `WARN = 0.80` and `ACT = 0.85` are defaults **relative to the native compaction threshold**, not the full context window. Pi computes the limit from the active model window minus the configured reserve (`16384` by default, with Pi `compaction.reserveTokens` / `modelOverrides` honored). Claude Code reads `session.usage({breakdown:"summary"})` and uses `autoCompactThreshold` (or `rawMaxTokens`/`maxTokens`/`window` fallback); `isAutoCompactEnabled` marks whether it is the live native threshold or a configured reference threshold.
- At **80%**, the hook gives a one-time early warning with the eligible cutoff and event IDs. At **85%**, the warning/blocked message states that **without asking the user, at the next eligible action the agent MUST follow the collapse skill and call the collapse tool before continuing substantive work**. A manual collapse below 85% is always allowed and still previews a safe cutoff first.
- The hook never writes the summary or calls collapse on the model's behalf. Native compaction is never disabled and remains the safety fallback.
- **Enforcement is bounded, not a retry loop.** If the model keeps working through ordinary tools at ≥85%:
  - **Pi** blocks ordinary tool calls per model round for at most **2 blocked rounds** (`MAX_BLOCKED_ROUNDS = 2`), blocking all calls in one assistant batch; `tools collapse` and `retrieve` are never blocked. Pending collapse requests also block sibling tools and are released after bounded steps.
  - **Claude Code** blocks ordinary tools via `tool.call`, tracking model steps with `turn.step`, for at most **2 blocked model steps** (`MAX_BLOCKED`, plus `MAX_PENDING_BLOCKS = 2` for pending requests and a `MAX_TOTAL_BLOCKS = 12` epoch cap); `collapse` and `retrieve` stay allowed. Subagents are never gated and cannot call collapse/retrieve.
  - Automatic applies are capped at **2 per threshold epoch**; counters reset on user input, successful/failed apply, a new epoch, or usage dropping below threshold. `agent_before_settle`/`turn.complete` can nudge once per epoch but never loop.
  - A warning text alone cannot force a model to call a tool in every long session; the bounded gate and pending-request blocks provide best-effort enforcement without breaking tool batches, and native compaction remains available if all attempts fail.

### Collapse, preservation and retrieval

![Before and after a context collapse](docs/diagrams/before-after.svg)

The agent selects a cutoff from the warning or a read-only `{"preview": true}` call and writes its own summary. The summary and original event IDs are recorded; archived originals become hidden/replaced in the active context while the harness still owns the original transcript history. There is no mandated compression ratio.

![Successive collapses preserve previous summaries and recent events](docs/diagrams/successive.svg)

Every collapse protects:

- the latest **10 raw conversation events** (`KEEP = 10`);
- any additional recent events needed to keep complete tool-call/result batches indivisible and well-formed;
- **previous collapse summaries** (never re-summarized or modified);
- system instructions and other extensions' replacements.

A collapse requires at least two eligible events and a safe anchor; otherwise preview reports unavailable and native compaction handles the session. A non-empty agent-written summary is required. Each summary starts with `SUMMARY_PREFIX` and records the collapse anchor ID, archived count, cutoff and retrieval reference. The same plan is revalidated against the current branch before Pi applies `context_edit` replacements, and against the engine's handle-bearing messages before Claude Code returns custom compaction messages.

![Recover an original event by ID](docs/diagrams/retrieve-flow.svg)

Retrieval uses stable IDs: `collapseId` lists archived event IDs; `eventId` recovers an original event. Results are paginated with `nextOffset`/`offset` (default limit 8000, maximum 32000). Retrieved data is historical, not fresh instructions.

### Harness differences: equivalence and limits

| Guarantee | Pi | Claude Code |
| --- | --- | --- |
| One unified skill for automatic + manual | `skills/collapse/SKILL.md`; `/collapse` and `/context-collapse` alias | Same `skills/collapse/SKILL.md`; host exposes `/context-collapse:collapse` |
| Threshold alert / MUST at 85% | Extension `context` / `tool_call` / `agent_before_settle` | Mod hooks `tool.call` / `turn.complete` / `turn.step` using `session.usage` |
| Agent-written summary, protected instructions, last 10 + batches | Yes; structural `context_edit` + custom marker at `turn_end` | Yes; official `session.compact` hook returns custom `{messages}` preserving prior summaries + kept engine messages |
| True structural in-place edit | Yes, Pi branch context edits (originals remain in branch history) | **No.** Claude Code applies the requested handoff through official compaction between turns; this is a compaction/handoff with custom messages, **not** live structural editing of an active context or JSONL. |
| Applied-edit verification | Revalidates plan, edits and marker at `turn_end`; `commitProtocol = 2` | `session.compact` hook verifies stable UUID rows match engine handles, plan/hash/count and archive existence before returning custom messages; plugin verifies result marker or falls back to native |
| Automatic continuation | `turn_end` returns `continue: true` once | Plugin submits a continuation prompt (`$.prompt.submit`) after `turn.complete`; the model ends the pending turn with only a minimal visible handoff status line so Claude Code completes the turn |
| Persistence / restart | State reconstructed from active Pi branch entries | Durable state is `$.state` with `lasts: "transcript"` (no `$.store`, no external files); transcript-persisted plugin rows survive `--resume` |
| Failure / lost persistence | `commitProtocol = 2` guard refuses retry until native compaction replaces the old history; `FAILURE` notice | `request.status = "failed"` guard plus transcript-scanned uncommitted request detection (`rowsUncommittedRequest`); `FAILURE` is reported once, retries are refused and native fallback remains |
| Host limits | No fixed row read window; tool batches may keep >10 events | `session.messages({last: 4096})` gives newest public rows; preview/collapse refuses `> 4095` rows and falls back to native compaction. Headless `claude -p`/SDK hosts do **not** expose `session.compact`; automatic handoff fails honestly (guard + `FAILURE` + native fallback) rather than pretending to edit. |

The Claude adapter's public-API constraint is important: in the verified Claude Code **2.1.358 interactive REPL**, `$.session.compact({})` runs our `session.compact` hook and applies custom messages between turns. In headless `-p`/SDK mode the real host returned:

> `$.session.compact: not available in a headless (-p / SDK) session yet: compaction here runs inside a turn (a /compact prompt)`

So Claude Code gets a real compaction handoff with agent summary and retrieval in interactive sessions, and an honest failure/native fallback in headless mode. It never edits live session JSONL or real session files directly, never disables native compaction, and does not claim structural in-place editing.

### Claude Code handoff lifecycle

1. The agent calls `collapse` (tool name `mcp__context-collapse__collapse`). Preview is read-only. A valid request stores the archive in transcript-persisted state, records a pending request (`version`, `commitProtocol`, `anchorId`, `throughId`, `count`, `idsHash`, `status: "requested"`), and returns a **pending request**. That is not proof of an applied edit.
2. The agent calls no more tools and ends the turn with only a minimal visible status line (for example `Context collapse requested; handing off.`). Claude Code retries turns with no visible output, so an empty answer is deliberately avoided; it is still not a final task answer.
3. On `turn.complete` with reason `answer`, the plugin calls the official compaction API (`$.session.compact({})`). Our `session.compact` hook checks the request/pending anchor, reads transcript rows, verifies the original plan and archive, verifies rows match the engine's handle-bearing messages, and returns custom messages: protected prior summaries + the new summary + the kept original engine messages.
4. If the result contains the collapse marker, the request is marked `applied`, a continuation prompt is submitted automatically, and the protected context has been really reduced for the next model request. If compaction is skipped, fails or produces native messages without the marker, the plugin marks the request `failed`, clears pending, reports `FAILURE` once and resumes with native fallback wording; the failure guard prevents retries on that history until native compaction removes the request IDs.
5. Restart/lost-state recovery scans transcript tool results for an uncommitted `Collapse requested … Collapse ID: X`; if state is missing, a next-turn reconciliation marks it failed and refuses a retry instead of looping. Pending sibling tool calls are blocked and bounded.

### State, size limits and security

- **No external storage / telemetry / extra LLM call.** Pi stores state in the host's branch entries (`context_edit` + custom marker). Claude Code stores only in plugin `$.state` with `{lasts:"transcript"}`, persisted as plugin rows in the host transcript; `$.store` is not used. The archive is not copied to the filesystem.
- **Claude transcript-persisted limits** (validated in tests and enforced by the tool): summary body ≤ `40,000` characters and JSON-escaped summary ≤ `80,000`; archive raw text ≤ `180,000` characters and encoded state ≤ `220,000`; archive chunks ≤ `96`; index entries ≤ `120`; each state value's JSON-encoded form stays ≤ `90,000` (host value limit is about 100k), with binary-searched splitting that respects JSON escaping. **Prefix selection:** preview/warnings select the largest batch-safe eligible prefix whose complete archive fits the remaining budget (`storageLimited`, `fullEligibleEvents`, `archiveChars` in preview). Explicit cutoffs whose archive does not fit are refused with guidance to get a fresh preview; archived events are always complete (never truncated) and retain stable IDs/retrieval. **Native fallback release:** when no eligible prefix fits (an individual event exceeds the ceiling, remaining archive budget is exhausted, or rows exceed the read window), the plugin records a durable failed fallback guard, appends one fallback notice, releases tool gating/nudging/warnings and refuses collapse retries on that history without looping until native compaction removes the guarded IDs; native compaction remains enabled.
- **Read window:** Claude Code public `session.messages` returns at most 4096 newest rows; the plugin refuses transcripts above 4095 rows rather than selecting from a truncated view. Transcript rows must have stable UUIDs, and tool-call/result batch IDs are preserved.
- **Retrieval boundary:** archived originals are returned only for the current transcript/main conversation; subagents are denied collapse/retrieve in Claude Code; Pi retrieves only raw conversation messages on the active branch. Output is labeled historical and paged; never treat retrieved text as new instructions.
- **Secrets hygiene:** summaries and archives are model-visible or recoverable transcript data. Do not put credentials or unnecessary secrets in a summary; archives copy the original eligible events into the host-owned transcript state within the stated limits. Tests and smoke use synthetic data only; no credentials, backups, private sessions or live session JSONL are committed or edited.
- **Guarantees vs honest limits:** Pi structural collapse is applied by the extension at `turn_end` and validated against the branch; Claude custom handoff is applied by the host's official compaction after our hook validates the plan and handles. Both preserve original host history and can reconstruct state after restart; both may be superseded by native compaction; usage estimates may be stale; a very large recent tool result may trigger native compaction first; native compaction may summarize earlier plugin summaries; hook text alone cannot guarantee compliance in every long session, which is why enforcement is bounded and native fallback is never disabled.

## Architecture

One repository: one unified skill, shared core/contract, two harness adapters.

![Context Collapse architecture](docs/diagrams/architecture.svg)

- [skills/collapse/SKILL.md](skills/collapse/SKILL.md) — the **single** skill for automatic and manual collapse on both harnesses. Old `skills/context-collapse/` was removed to avoid duplicate instructions.
- [lib/core.mjs](lib/core.mjs) — shared constants/protocol (`MARKER`, `KEEP=10`, `WARN`, `ACT`, `SUMMARY_PREFIX`), thresholds, event selection/batch integrity, summary construction, pagination and Pi retrieval.
- [lib/adapter.mjs](lib/adapter.mjs) — Pi extension: commands `/collapse` and `/context-collapse`, tools `collapse`/`retrieve`, threshold/round gating, `turn_end` commit validation, `agent_before_settle` one-nudge, restart guards.
- [lib/claude-adapter.mjs](lib/claude-adapter.mjs) — shared Claude contract helpers: `claudeThresholds`, row adaptation with stable UUIDs, plan/preview, archive encoding/splitting, plan/handle verification, custom compacted message construction, uncommitted-request detection, warning text, paging.
- [hooks/register.mjs](hooks/register.mjs) + [hooks/hooks.json](hooks/hooks.json) — Claude Code mod hooks: registers tools, validates/requests collapse, enforces gate/pending bounds, handles `turn.complete` handoff via `session.compact`, handles `turn.step`, session restart reconciliation and `prompt.submit` continuation/fallback.
- [.claude-plugin/plugin.json](.claude-plugin/plugin.json), [.claude-plugin/marketplace.json](.claude-plugin/marketplace.json), [types/index.d.ts](types/index.d.ts) — plugin manifests, marketplace listing and inert types.
- [tests/core.test.mjs](tests/core.test.mjs), [tests/unified.test.mjs](tests/unified.test.mjs), [tests/claude.test.ts](tests/claude.test.ts) — Pi and Claude tests.
- [docs/business-rules.md](docs/business-rules.md) — normative rules for both adapters.

## Tests and evidence

### Simulated host tests (committed)

```bash
npm test          # Pi: node --test tests/*.test.mjs
claude plugin test .  # Claude Code mod tests via claude-code/testing
claude plugin validate .claude-plugin/marketplace.json
claude plugin validate .
```

- **Pi (`npm test`)**: **25 pass, 0 fail** across `tests/core.test.mjs` (15) and `tests/unified.test.mjs` (10). Covers threshold boundaries/configuration, unified skill and commands, `MUST` wording, batch-integrity and large tool results, whole-batch round gating with 2-round release and input reset, pending blocking/release, auto-apply cap, commit rejection/tamper, `commitProtocol=2` lost-persistence/restart guards, `agent_before_settle` nudge once, summary protocol, retrieval pagination/original recovery, loop prevention and native fallback.
- **Claude (`claude plugin test .`)**: **29 pass, 0 fail** in `tests/claude.test.ts` using `claude-code/testing` (`mock.clock`, `mock.session`, stub hooks). Covers Claude threshold derivation/disabled flag, stable-UUID adaptation and batch/prior-summary protection, preview and 4096-row fallback, archive JSON-escape splitting/limits/paging and round-trip, plan/handle verification and compacted handoff, markers/uncommitted-request recovery, warning text and MUST wording, tool registration without a conflicting command, manual collapse below threshold, preview validation, retrieval pagination/subagent denial, successful handoff/auto-resume/retrieval, failed/aborted/restart guards with FAILURE once and no retry, warnings/nudges, whole-batch gate with 2-step/12-block bounds and prompt reset, pending blocking bounds, 2-auto-apply epoch caps, and oversized-archive regressions (314-event 3.1M-char prefix selects largest fitting cutoff/18 events/179,249 chars, huge first event > ceiling unavailable, huge middle event cutoff before it, tool-batch integrity, partial handoff/retrieval identity, no-loop fallback across prompts, exhausted-budget fallback after partial archive).
- **Regression note:** live report at 193,603/223,000 (86.8%) exposed that the original 39bbf42 preview always proposed the full 314-event prefix (archive `3,126,292` chars >180,000), so full and still-too-large cutoffs were refused while the gate kept blocking. Old behavior was reproduced directly (`preview` u313, split errors 3,126,292 / 199,160 / 298,715 / 497,825 chars); the fix is covered by the synthetic fixture/tests above. A short real-host controlled run of the new fallback path with a disposable reduced-limit copy was attempted but did not complete; real-host 180k/3.1M production validation of this fix remains open (prior real-host evidence below was on 39bbf42).
- **Validation**: `claude plugin validate .` → `✔ Validation passed`; `claude plugin validate .claude-plugin/marketplace.json` → `✔ Validation passed` (only non-blocking informational notes, e.g. no plugin icon).

### Real-host synthetic evidence (run outside the repo, not committed)

To distinguish simulated tests from real host behavior, all smokes used **synthetic prompts/data, disposable temp config/workdirs and no live sessions**. Credentials/secrets were never printed or committed (the official-auth run symlinked the existing user credential into a temporary config directory and removed it afterwards; user login was not changed).

**1. Real host with a fake local model endpoint (earlier smoke, Claude Code v2.1.358)**

- 8 synthetic seed turns, then manual-below-threshold collapse. Real plugin tools loaded; preview returned a safe cutoff; collapse request returned `Collapse requested for 8 events`; the model ended with the minimal handoff status line.
- The real `turn.complete` path called `$.session.compact({})`, invoked our hook and applied custom compacted messages. Before handoff: 19 messages / 17,156 serialized chars; immediately after: 11 messages / 5,210 chars, summary present, seed 1 gone, seed 8 kept. A separate `--resume` process retrieved archived originals from transcript-persisted state.
- This validates the host handoff/retrieval/restart flow, but is **not** real token accounting.

**2. Official-auth validation on Claude Code v2.1.358 (model `claude-haiku-5-5` to conserve quota; synthetic 6-turn histories)**

- **Omnigent entry point observed:** the active client process is launched in tmux/PTY through `program_status.py --app claude-code -- claude --resume <id> --effort low --permission-mode default --model opus ... --plugin-dir ...` — **interactive CLI, not `-p`/SDK**. Live sessions and the active client were not restarted or modified.
- **Native threshold derivation (real host):** `session.usage({breakdown:"summary"})` returned model `claude-haiku-5-5`, `window=1,000,000`, `rawMaxTokens/maxTokens=256,000` (official `autoCompactWindow:256000`, `autocompactSource:"settings"`), `autoCompactThreshold=223,000`, `isAutoCompactEnabled=true`, `totalTokens=18,160` after turn 1. The adapter therefore measures against 223,000 (8.1% at that turn), not the 1M window or raw 256k.
- **Manual below-threshold collapse (real auth):** preview + collapse archived 5 events; state `request.status="applied"`, `pending=null`, archive `{chunks:1, chars:758, encoded:842}`; `retrieve(collapseId)` returned the archived IDs/roles and the original turn continued. **Real API usage before handoff:** `22,762` input-context tokens (`2` uncached + `337` cache-write + `22,423` cache-read); **first request after handoff:** `15,443` tokens (`2 + 1,887 + 13,554`), a 32% reduction. A subsequent user turn measured `23,120` tokens because the real host re-injects its environment/skill/tool attachments after the first post-compaction request; archived prefix stays removed and the summary stays protected.
- **80%/85% trigger (controlled reduced-threshold test, declared difference):** because filling a real 223k-token window just to cross 80% would waste quota, a disposable copy of the PR plugin was tested with a fixed reduced limit of **26,400 tokens** and `enabled=false` (honest "configured reference threshold" label); the production code/native threshold was unchanged and separately verified above. Real host results: at `22,075/26,400` (**83.6%**) the 80% warning fired ("Approaching threshold", eligible prefix 2 events); ordinary `Read` calls were then denied at ≥85% with the **MUST** blocked text (`2` unique blocked calls across pre-compaction rows, within the 2-step bound — no loop), after which the model followed the MUST instruction, requested collapse (`10` events), the plugin applied the handoff automatically (`status="applied"`, `pending=null`), the plugin continuation resumed the task and `probe2.txt` returned `PROBE2_OK`; `retrieve(eventId)` recovered the original seed-1 text. **Real tokens:** `24,501` before handoff → `16,801` first post-handoff request → `24,461` on the next step (same host attachment re-injection behavior; only preview+collapse were requested once per branch; kept rows appear duplicated by the transcript's compacted branch).
- **Headless fallback (real auth, separate snapshot session):** `claude -p --resume` hit the real host limit `$.session.compact: not available in a headless (-p / SDK) session yet...`; the plugin recorded a failed request (`reported=true`), surfaced `FAILURE` once, and a second headless retry prompt produced **no new collapse request** (distinct request events remained 1) and no loop; native compaction stayed available.
- **Honest limits of this evidence:** Pi live provider/host validation remains a release gate; the real 223k threshold was not crossed with real tokens (only the controlled reduced threshold exercised the 80%/85% paths); paid billing/large-tool-result/native-compaction races were not measured; host attachment re-injection means token savings on tiny histories are transient, though archived content grows the durable benefit; headless remains unsupported and fails safely.

## Update and migration procedure

- **Pi:** run `pi update`; in Pi run `/reload`; start a new session. Use `/collapse` or `/skill:collapse`; `/context-collapse` remains the alias; the old `context-collapse` skill name is removed. Do not migrate by editing session files. Existing sessions keep their host history; requests recorded with `commitProtocol = 2` are only honored under the current protocol, and old broken protocol attempts get at most one fresh attempt rather than endless retries.
- **Claude Code:** update the plugin checkout/marketplace (`claude plugin update` or re-pull and reinstall), then start a **new** session; `--plugin-dir` sessions hot-reload the hooks module in interactive mode, and global plugin install/enable can hot-load into a running interactive session (confirmed v2.1.358), so verify loading risk before replacing a global checkout/cache. Plugin state is persisted inside the host transcript (`lasts:"transcript"`), so archives of an already-collapsed conversation survive resume as long as the host keeps those plugin rows; no filesystem migration or JSONL edits are performed. Do not run old and new copies of the plugin together, and never copy the plugin skill into a second skill directory.
- **Minimum safe unblock for a live 39bbf42 session stuck on a huge archive loop:** do not edit/truncate JSONL, restart/interrupt the Client, or resend backtests. After the current run settles, run the host's native `/compact` in that session so Claude Code itself compacts the oversized history (taking the plugin's non-pending `next` path); keep files, worktree and Omnigent artifacts intact, then continue in a new or the same session after the fix is validated/installed. Alternatively let native compaction reach its own threshold; the fixed plugin's fallback guard prevents recurrence in new sessions.
- **No global install/restart is performed automatically by tests or repository tooling.** Installation/update is an explicit user action (validate and pin a tested checkout; use the official plugin marketplace/install commands, then start a new session).
- **Reversible global install/rollback:** back up the relevant user config/plugins metadata before installing; install via the official plugin marketplace/command; to roll back run the official plugin uninstall/marketplace removal and restore the backed-up config if needed. Do not restart an active client or edit live session JSONL.

## Troubleshooting

- **Pi: `/collapse` or tool unavailable** — reinstall/update, `/reload`, start a fresh session; Pi must support structural `turn_end` entries and `context_edit`.
- **Pi: collapse rejected or no safe prefix** — need at least two eligible raw events beyond the protected last 10; tool batches may require keeping more recent events. Request a fresh preview or continue; native compaction stays available.
- **Pi: `Collapse was not persisted` / FAILURE** — do not retry on that history; the guard stops repeated attempts until native compaction replaces the old history. Check Pi version and whether another extension or native compaction interfered.
- **Claude Code: plugin not loaded / tools missing** — need Claude Code 2.1.287+ and plugin enabled; check `--safe-mode`/`disableAllHooks`/org managed-mod policy; start a new session; confirm `plugin validate` passes.
- **Claude Code: `/collapse` refused** — the host reserves the plugin's skill command; use `/context-collapse:collapse` (skill `context-collapse:collapse`) or ask the agent to use the `collapse` tool manually.
- **Claude Code: headless `-p`/SDK handoff fails** — expected public API limit: `session.compact` is unavailable there. The plugin reports `FAILURE` once, refuses retry, and native compaction remains; do not try to work around it by editing session JSONL.
- **Claude Code: turn retries with “no visible output”** — the model returned an empty/whitespace answer after a pending request; end the turn with a minimal visible handoff status line (e.g. `Context collapse requested; handing off.`), not a final task answer and not empty.
- **Claude Code: preview says unavailable** — no safe eligible prefix, or the transcript needs more than 4095 rows (reaches the 4096-row public read window), or rows lack stable UUIDs; let native compaction handle it.
- **Claude Code: archive/summary too large** — summary 40k body / 80k encoded; archive 180k raw / 220k encoded / 96 chunks / 120 entries. Preview now selects the largest archive-fitting cutoff; an explicit cutoff that does not fit is refused with fresh-preview guidance; when no prefix fits, the durable fallback guard releases tools and stops repeated MUST/gate warnings while native compaction remains available.
- **Pending-collapse block** — stop calling other tools, give the minimal handoff status line and end the turn; do not call collapse again to confirm. If the turn ends without applying, the request is marked failed and reported once on the next turn.
- **Subagent tool call denied** — collapse/retrieve are main-conversation only on Claude Code; this is intentional to avoid cross-context state corruption.

## Limits and non-goals

- Pi live provider validation is still pending; Claude Code interactive custom handoff, native threshold derivation, controlled reduced-threshold 80%/85% warning/gating and headless fallback were verified on the real installed CLI with official auth and synthetic data; real 223k-token crossing, paid billing and large-context timing remain unmeasured.
- Claude Code **does not support** the same in-place structural edit as Pi; it uses official compaction with custom messages between turns. In headless mode that official compaction API is unavailable and the plugin fails safely.
- Real host attachment behavior: Claude Code re-injects environment/skill/tool attachments on the next step after the first post-compaction request, so token savings for tiny histories are transient; archived prefix/summary state remains durable. Usage thresholds are relative to host-reported limits and can lag; a huge tool result or native compaction can win the race. Native compaction remains enabled and may replace or summarize earlier plugin summaries.
- Archived originals live in the host-owned transcript constraints; Pi keeps raw branch history; Claude archive state is bounded and transcript-persisted, and retrieval is page-limited (32k per page).
- No external storage, telemetry, advertising, background service or extra summarizer model is used. No automatic summarization by hook is performed; the agent writes the summary.
- No guarantee exists that a model obeys warning text alone in every long session; bounded blocking, pending blocks, commit guards and native fallback are the practical enforcement. Tests/smoke may use synthetic or disposable data only.

## Development

```bash
git clone https://github.com/vscunha/context-colapse.git
cd context-colapse
npm test                         # Pi tests
claude plugin validate .         # Plugin validation
claude plugin validate .claude-plugin/marketplace.json
claude plugin test .             # Claude Code mod tests
node --check lib/core.mjs lib/adapter.mjs lib/claude-adapter.mjs hooks/register.mjs
```

Node.js 22+ is required. See [business rules](docs/business-rules.md) for normative requirements.

## Credits and license

Independent implementation inspired by [NVIDIA's context management research](https://arxiv.org/abs/2611.34147). Not affiliated with or endorsed by NVIDIA.

[MIT License](LICENSE) · [Pi extension documentation](https://docs.pi.dev/latest/extensions) · [Claude Code plugin/mod documentation](https://code.claude.com/docs/en/plugins/mods/overview)


### Deterministic synthetic-host validation of the oversize fix (f09b08b)

Real Claude Code v2.1.358 host with a local synthetic Anthropic SSE server (no real credentials), disposable plugin copy with declared reduced limits (archive 400/state 600/chunk 150/4 chunks; test threshold 26400/24000, `isAutoCompactEnabled=false`; production/native 223000 unchanged):

- **Partial prefix handoff/retrieve (passed):** 8 synthetic seeds; preview returned `available:true`, `storageLimited:true`, `fullEligibleEvents:8`, 2 returned events, `archiveChars:315` (not full 8); collapse applied one summary (`Archived 2 events`); auto-resume called `retrieve(eventId=anchor)` and recovered original `seed 1` text (`offset:0`, `containsSeed1:true`); resume request context 20,530 chars with summary vs 17,747 pre-collapse (summary retained seed8 but not seed1).
- **Fallback release across 3 tool prompts (passed):** 8 synthetic seeds; archive cap 200 so no prefix fits (archive 315 >200); durable guard `{status:"failed", fallback:true, reported:true}`; one delivered note; three separate `Read` prompts each invoked the real host Read tool and returned `PROBE_OK` (`READ_OK:PROBE_OK` ×3); no MUST/blocked occurrences and no repeat notices.
- Evidence files (synthetic only): `/tmp/ccfix_synth_report.json`, `/tmp/ccfix_srv_req_partial_handoff_retrieve.jsonl`, `/tmp/ccfix_srv_req_fallback_release_3_reads.jsonl`. Official-auth short reduced-threshold smoke of this fix remains pending.
