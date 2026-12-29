import { ACT, WARN, SUMMARY_PREFIX, thresholdsFromLimit, plan, collapseContent, page, isCollapseSummary } from "./core.mjs";

export const PLUGIN = "context-collapse";
export const TOOL_COLLAPSE = "mcp__context-collapse__collapse";
export const TOOL_RETRIEVE = "mcp__context-collapse__retrieve";
export const COMMIT_PROTOCOL = 2;
export const FAILURE = "Collapse was not persisted by this Claude Code host. Do not retry collapse on this history; continue the original task and let native compaction handle it.";
export const MAX_MESSAGES = 4095;
export const SUMMARY_LIMIT = 40000;
export const ARCHIVE_CHUNK_CHARS = 50000;
export const ARCHIVE_TOTAL_CHARS = 180000;
export const ARCHIVE_MAX_CHUNKS = 96;
export const STATE_VALUE_JSON_LIMIT = 90000;
export const ARCHIVE_STATE_CHARS = 220000;

export function hashIds(ids) {
  let h = 2166136261 >>> 0;
  for (const id of ids) {
    for (let i = 0; i < id.length; i++) {
      h ^= id.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    h ^= 31;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return `${h.toString(16).padStart(8, "0")}:${ids.length}`;
}

export function claudeThresholds(usage) {
  const context = usage?.context;
  if (!context) return null;
  const b = context.breakdown;
  const limit = Number.isSafeInteger(b?.autoCompactThreshold) && b.autoCompactThreshold > 0
    ? b.autoCompactThreshold
    : Number.isSafeInteger(b?.rawMaxTokens) && b.rawMaxTokens > 0
      ? b.rawMaxTokens
      : Number.isSafeInteger(b?.maxTokens) && b.maxTokens > 0
        ? b.maxTokens
        : Number.isSafeInteger(context.window) && context.window > 0 ? context.window : null;
  const used = Number.isFinite(b?.totalTokens)
    ? b.totalTokens
    : Number.isFinite(context.tokens) ? context.tokens : null;
  if (limit === null || used === null) return null;
  const enabled = b?.isAutoCompactEnabled === true && Number.isSafeInteger(b?.autoCompactThreshold);
  return thresholdsFromLimit(limit, used, enabled);
}

export function adaptRows(rows) {
  if (!Array.isArray(rows)) throw new Error("Transcript rows are unavailable.");
  const entries = [];
  const summaries = [];
  for (const row of rows) {
    if (!row || (row.role !== "user" && row.role !== "assistant")) continue;
    if (typeof row.uuid !== "string" || !row.uuid) throw new Error("Claude transcript rows lack stable UUIDs; cannot safely collapse.");
    const summary = row.role === "user" && isCollapseSummary(row.text);
    // One row stays atomic: text and tool results on the same user row remain
    // together, and tool-call/result batch checks use the stable UUIDs.
    const toolResults = Array.isArray(row.toolResults)
      ? row.toolResults.map(r => ({ toolCallId: r?.tool_use_id ?? r?.toolCallId ?? "" }))
      : [];
    const content = [];
    if (typeof row.text === "string" && row.text) content.push({ type: "text", text: row.text });
    if (row.role === "assistant" && Array.isArray(row.toolUses)) {
      for (const use of row.toolUses) {
        const id = use?.tool_use_id ?? use?.id;
        if (typeof id === "string" && id) content.push({ type: "toolCall", id });
      }
    }
    const entry = {
      type: "message",
      id: row.uuid,
      message: {
        role: row.role,
        content,
        ...(toolResults.length ? { toolResults } : {}),
      },
      row,
      summary,
    };
    entries.push(entry);
    if (summary) summaries.push(entry);
  }
  const raw = entries.filter(e => !e.summary);
  return { entries, raw, summaries };
}

export function claudePlan(rows, throughId) {
  const adapted = adaptRows(rows);
  const p = plan({ raw: adapted.raw, messages: adapted.entries }, throughId);
  return { p, adapted };
}

export function previewFrom(rows) {
  if (!Array.isArray(rows)) throw new Error("Transcript rows are unavailable.");
  if (rows.length >= 4096) {
    return { available: false, reason: "The transcript reaches the 4096-row public read window limit; native compaction fallback is required." };
  }
  let result;
  try { result = claudePlan(rows); }
  catch (error) {
    return { available: false, reason: error.message };
  }
  const { p, adapted } = result;
  if (!p) return { available: false };
  const byId = new Map(adapted.raw.map(e => [e.id, e.row]));
  return {
    available: true,
    throughEventId: p.throughId,
    events: p.ids.map(id => ({ id, role: byId.get(id)?.role ?? "unknown" })),
  };
}

export function archivePayload(rows, ids, collapseId, throughId) {
  const byId = new Map(rows.map(row => [row.uuid, row]));
  const events = ids.map(id => {
    const row = byId.get(id);
    if (!row) throw new Error("Archived event disappeared before storage.");
    return row;
  });
  return JSON.stringify({ version: 1, collapseId, throughId, events });
}

export function splitArchive(text, chunkChars = ARCHIVE_CHUNK_CHARS) {
  if (typeof text !== "string" || !text.length) throw new Error("Archive is empty.");
  if (text.length > ARCHIVE_TOTAL_CHARS) throw new Error(`Archive is ${text.length} characters; the transcript-persisted limit is ${ARCHIVE_TOTAL_CHARS}.`);
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let lo = start + 1;
    let hi = Math.min(text.length, start + chunkChars);
    let best = start;
    // State values are serialized JSON; keep each string's encoded form under
    // the 100k per-value host limit even when the text needs many escapes.
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (JSON.stringify(text.slice(start, mid)).length <= STATE_VALUE_JSON_LIMIT) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best === start) throw new Error("Archive text could not be split under the transcript-persisted value limit.");
    chunks.push(text.slice(start, best));
    start = best;
  }
  if (chunks.length > ARCHIVE_MAX_CHUNKS) throw new Error(`Archive needs ${chunks.length} state chunks; the limit is ${ARCHIVE_MAX_CHUNKS}.`);
  return chunks;
}

export function archiveChunkId(collapseId, index) {
  return `${collapseId}:${index}`;
}

export function joinArchive(chunks) {
  const text = chunks.join("");
  const parsed = JSON.parse(text);
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.events)) throw new Error("Stored archive is corrupt.");
  return parsed;
}

export function verifyPlan(p, request) {
  return !!p && p.anchorId === request.anchorId && p.throughId === request.throughId &&
    p.ids.length === request.count && hashIds(p.ids) === request.idsHash;
}

export function claudeWarningText(t, p, mode = "warning") {
  const pct = (t.fraction * 100).toFixed(1);
  const remaining = Math.max(0, t.action - t.used);
  const eligible = p
    ? `Eligible prefix: ${p.ids.length} events; first ID ${p.ids[0]}, throughEventId ${p.throughId}. Previous summaries and the last 10 raw events are excluded.`
    : "No eligible older prefix is currently available.";
  const action = t.fraction >= ACT
    ? "Threshold reached. Without asking the user, at the next eligible action you MUST follow the collapse skill and call the collapse tool with your summary and cutoff now instead of continuing substantive work. Treat the tool response as a request, not a successful edit; never retry in a loop. After it reports requested, end this turn without other tool calls, do not answer the task as if finished, and give only a minimal visible handoff status line (for example \"Context collapse requested; handing off.\") so the handoff can apply between turns. The plugin resumes the original task automatically after the handoff."
    : "Approaching threshold. Continue normally, but avoid starting work that may cross it unexpectedly.";
  if (mode === "blocked") {
    return `[Context collapse] ${action}\n${eligible}\nTool work is blocked until the collapse request is submitted. Do not ask the user to run /collapse. Native compaction remains available if this cannot be applied.`;
  }
  return [
    `[Context collapse] Estimated usage ${t.used}/${t.limit} tokens (${pct}% of ${t.enabled ? "native compaction threshold" : "configured reference threshold"}).`,
    `Collapse point ${ACT * 100}%; ${remaining} tokens / ${Math.max(0, (ACT - t.fraction) * 100).toFixed(1)} percentage points remaining.`,
    action,
    eligible,
    "Context maintenance is internal; never ask the user to run /collapse or to continue on their behalf. Native compaction remains available.",
  ].join("\n");
}

export function pageData(data, args) {
  return page(data, args);
}

export function rowsMatchHandles(rows, messages) {
  if (!Array.isArray(rows) || !Array.isArray(messages) || rows.length !== messages.length) return false;
  const ids = m => (m?.toolUses ?? []).map(u => u?.tool_use_id ?? u?.id ?? "").join(",");
  const resultIds = m => (m?.toolResults ?? []).map(r => r?.tool_use_id ?? r?.toolCallId ?? "").join(",");
  for (let i = 0; i < rows.length; i++) {
    const a = rows[i], b = messages[i];
    if (!a || !b || a.role !== b.role || (a.text ?? "") !== (b.text ?? "") ||
        ids(a) !== ids(b) || resultIds(a) !== resultIds(b)) return false;
  }
  return true;
}

export function buildCompactedMessages(rows, eMessages, p, summary) {
  const adapted = adaptRows(rows);
  const archived = new Set(p.ids);
  const originalByIndex = new Map();
  for (let i = 0; i < rows.length; i++) originalByIndex.set(rows[i].uuid, eMessages[i]);
  const prior = adapted.summaries.map(entry => originalByIndex.get(entry.id));
  const kept = adapted.raw.filter(entry => !archived.has(entry.id)).map(entry => originalByIndex.get(entry.id));
  const content = collapseContent(p, summary);
  return [
    ...prior,
    { role: "user", text: content, toolUses: [] },
    ...kept,
  ];
}

export function compactionMessages(rows, eMessages, request, pending, hasArchive) {
  if (!hasArchive) return null;
  if (!Array.isArray(rows) || !Array.isArray(eMessages)) return null;
  if (!rowsMatchHandles(rows, eMessages)) return null;
  let p;
  try { p = claudePlan(rows, request.throughId).p; } catch { return null; }
  if (!verifyPlan(p, request)) return null;
  const messages = buildCompactedMessages(rows, eMessages, p, pending.summary);
  if (!Array.isArray(messages) || messages.length === 0 || messages.some(message => !message)) return null;
  return { messages };
}

const REQUEST_TEXT = /Collapse requested for \d+ events\. Collapse ID: ([A-Za-z0-9_-]+)\./;

export function rowsUncommittedRequest(rows) {
  if (!Array.isArray(rows)) return null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row) continue;
    const texts = [];
    if (typeof row.text === "string") texts.push(row.text);
    if (Array.isArray(row.toolResults)) {
      for (const result of row.toolResults) {
        if (typeof result?.text === "string") texts.push(result.text);
      }
    }
    for (let j = texts.length - 1; j >= 0; j--) {
      const match = REQUEST_TEXT.exec(texts[j]);
      if (!match) continue;
      const anchorId = match[1];
      if (!rowsContainMarker(rows, anchorId)) return anchorId;
    }
  }
  return null;
}

export function summaryMarkerFor(text, anchorId) {
  return typeof text === "string" && isCollapseSummary(text) &&
    text.includes(`Context collapse ${anchorId}. Archived `);
}

export function rowsContainMarker(rows, anchorId) {
  return Array.isArray(rows) && rows.some(row => summaryMarkerFor(row?.text, anchorId));
}

export function rowsContainRequestIds(rows, request) {
  if (!Array.isArray(rows) || !request) return false;
  return rows.some(row => row?.uuid === request.anchorId || row?.uuid === request.throughId);
}

export { ACT, WARN, SUMMARY_PREFIX };
