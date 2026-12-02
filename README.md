# Context Collapse

A small Pi package for agent-driven, reversible context collapse. Inspired by NVIDIA's *Letting Models Manage Their Own Context: Where We Stand* ([paper](https://arxiv.org/abs/2611.34147)). This is an independent implementation, not a copy of NVIDIA's source or an endorsement by NVIDIA. No ads, telemetry, external service, embeddings or additional summarizer calls.

**Status:** experimental 0.1.0. The implementation targets the documented Pi `turn_end` structural-entry API. Unit tests use a mock host; a real Pi/provider integration test is required before claiming production compatibility.

## Install

With a recent Pi that supports `turn_end` structural entries and `context_edit`:

```sh
pi install git:github.com/vscunha/context-colapse
```

For a local clone, use `pi install ./context-colapse`. Use `pi -e ./context-colapse` to try the package for a single invocation. New sessions or `/reload` may be required. See [Pi package docs](https://docs.pi.dev/latest/packages).

## Behavior

The native threshold is `contextWindow - reserveTokens`, including the current model's override. The monitor uses Pi's context-usage estimate, not an independent tokenizer. Warnings start at 80% of that threshold; at 85% the agent is advised to collapse. The monitor does not execute a collapse. If native compaction is disabled, its configured threshold is only a reference. If usage or the threshold is unavailable, the monitor stays silent.

The agent invokes `collapse` with its own summary and the eligible cutoff ID. On the completed turn boundary, Pi receives append-only edits: one old eligible message becomes a summary; other selected events are omitted from model context, not deleted from session history. The summary anchor is preferably an old user message, or a plain assistant message if necessary. Its original role is retained by Pi. Prior collapse summaries and other edited messages are protected. The most recent ten raw conversation events are protected, with complete tool-call batches retained when necessary. System messages, metadata, extension custom messages, and native summaries are not eligible. Each subsequent collapse adds an independent summary.

The `retrieve` tool reads originals from the active branch by stable Pi IDs, or lists IDs from a collapse. It returns JSON in pages (8,000 UTF-16 code units by default). It does not change the historical projection. No separate database or log is created. The warning is ephemeral; successful edits and their index are persisted by Pi. Abandoned branches are not accessed by retrieval.

## Test

```sh
npm test
```

For live validation, use a disposable session, a small-context model or a suitable project-level `compaction.reserveTokens`, and produce enough ordinary tool results to cross the warning point gradually. Verify that the model sees the warning, invokes collapse with a summary, and Pi writes `context_edit` and the custom marker. Inspect the next request's context (with sensitive data protected) and the footer. Repeat, retrieve an archived event, then resume the session and verify both summaries and retrieval. Verify the last ten raw events and complete tool batches remain. Test a native compaction fallback separately. Do not use real secrets in a smoke test.

## Limits

- The hook cannot guarantee an intervention if one large response crosses Pi's native threshold before another model request. Pi may compact first. No native settings are changed.
- Prior summaries accumulate by design. Pi's own compaction can summarize them if the fallback runs. The guarantee applies to plugin collapses, not native compaction.
- Context usage may be approximate or temporarily stale. The monitor does not guarantee exact savings or prefill-cache reuse.
- Pi owns validation and persistence of boundary entries; interrupted writes and interactions with other context-editing extensions require real integration testing. A same-boundary edit targeting our selected events is rejected when visible.
- This release targets Pi only. Claude Code support is a separate adapter to be implemented later. No claims of compatibility with legacy Pi versions, Copilot or Codex.

See [business rules](docs/business-rules.md), [Pi extensions](https://docs.pi.dev/latest/extensions), [session format](https://docs.pi.dev/latest/session-format) and [compaction](https://docs.pi.dev/latest/compaction). MIT.
