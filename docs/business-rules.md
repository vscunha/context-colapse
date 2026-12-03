# Business rules — context-collapse (Pi)

- BR-01: one installable Pi package containing one extension and two skills. No runtime network, telemetry, advertising, separate storage, or separate summarizer call.
- BR-02: calculate the threshold from the current model window and effective model-specific reserve; warn at 80% of that threshold and advise action at 85%. The early-warning value is a project default, not prescribed by the paper. No automatic tool invocation; retain native fallback.
- BR-03: only raw, visible user, assistant and tool-result events on the active branch may be selected. System, metadata, custom messages, edited messages and previous summaries are not candidates. Preserve the last ten raw events and any additional events required for indivisible tool batches.
- BR-04: the agent authors a summary, selecting the eligible prefix cutoff from the warning or a read-only preview. No mandated target compression ratio. Commit via Pi's completed turn boundary, revalidate the plan and reject conflicting proposed edits. Use one stable original message as the summary anchor and omit the other selected entries. Preserve original history.
- BR-05: each collapse produces its own summary and durable list of original IDs. The next collapse does not summarize earlier summaries. Native fallback may change their visibility.
- BR-06: retrieve raw conversation events and collapse indexes by stable ID from the current branch. Page long outputs; do not rebuild the full context by default.
- BR-07: preserve original entries and branch-local metadata in Pi's own session history. No direct JSONL writes. Reconstruct state from the active branch on demand.
- BR-08: tests cover limits, boundary safety, repeated collapse, prior summaries, restoration, pagination and invalid input. Live host/provider validation is a release gate. Future harness adapters are outside 0.2.0.

- BR-09: user-only `/skill:collapse` and its `/collapse` alias bypass the usage threshold. The alias waits for the current run to settle, then expands the manual skill. A read-only preview returns a safe cutoff and event IDs at any usage level. The same collapse implementation and all protections apply; if no safe prefix exists, do nothing. No automatic hook invocation is added. The model must write the summary; a manual request can require normal model turns.
