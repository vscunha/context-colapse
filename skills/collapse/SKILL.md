---
name: collapse
description: Manually collapse eligible older context now, regardless of usage, while retaining the latest ten raw events and previous summaries.
disable-model-invocation: true
---

# Manual collapse

The user explicitly requested a collapse. Do not wait for the usage warning or the 85% point. Load the shared context-collapse skill for its summary and retrieval rules, but override its automatic timing condition.

1. Call `collapse` with `{"preview": true}` to get the safe eligible prefix and stable event IDs. This is read-only. If no eligible prefix exists, briefly tell the user and stop (or follow their explicit next-task request).
2. Write a concise summary of exactly those older events, following the shared skill. Use the preview's exact `throughEventId`. Never include earlier summaries, protected recent events or system instructions in the new collapse.
3. Call `collapse` with that cutoff and your summary, once in the turn. The extension revalidates and applies the same persistent context edits after this tool-call batch, before the next model step. You do not need to end the user interaction or wait for a new message. Do not run unrelated tools first.
4. Report the outcome briefly. The tool initially reports a request, not a committed edit. If you need to confirm it, use `retrieve` with the returned collapse ID after the turn boundary. If rejected, say so; do not retry blindly.

If the user supplied a next task with the command, resume that work after the collapse at a safe boundary. Otherwise, stop after reporting the outcome. Never clear the session or invoke native compaction just to satisfy this manual request.

A request is not proof of a committed edit. If Pi reports that the edit was not persisted, do not call collapse again on that history; continue your task and let native compaction handle it.
