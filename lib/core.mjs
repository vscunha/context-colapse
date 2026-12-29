export const MARKER = "context-collapse/v1";
export const KEEP = 10;
export const WARN = 0.80;
export const ACT = 0.85;
export const SUMMARY_PREFIX = "[CONTEXT COLLAPSE — archived history, not a new user request]";
const roles = new Set(["user", "assistant", "toolResult"]);

export function thresholdsFromLimit(limit, used, enabled = true) {
  if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isFinite(used) || used < 0) return null;
  return { used, limit, fraction: used / limit, action: Math.ceil(limit * ACT),
    warning: Math.ceil(limit * WARN), enabled };
}

export function thresholds(model, usage, settings = {}) {
  const window = model?.contextWindow ?? usage?.contextWindow;
  const compaction = settings.compaction ?? {};
  const override = compaction.modelOverrides?.[`${model?.provider}/${model?.id}`];
  const reserve = override?.reserveTokens ?? compaction.reserveTokens ?? 16384;
  const used = usage?.tokens;
  // Disabled native compaction: use its configured hypothetical threshold.
  if (!Number.isSafeInteger(window) || !Number.isSafeInteger(reserve) || reserve < 0 ||
      !Number.isFinite(used) || used < 0 || window <= reserve) return null;
  return thresholdsFromLimit(window - reserve, used, compaction.enabled !== false);
}

export function state(branch, selected) {
  const edits = new Map();
  const records = new Map();
  for (const e of branch) {
    if (e.type === "context_edit") edits.set(e.targetId, e.replacement);
    if (e.type === "custom" && e.customType === MARKER && e.data?.version === 1 &&
        typeof e.data.anchorId === "string" && Array.isArray(e.data.ids)) {
      records.set(e.data.anchorId, e.data);
    }
  }
  const messages = selected.filter(e => e.type === "message" && roles.has(e.message?.role) && edits.get(e.id) !== null);
  // Never overwrite a prior collapse summary or another extension's replacement.
  const raw = messages.filter(e => !edits.has(e.id) && !records.has(e.id));
  return { messages, raw, records, edits };
}

function calls(e) {
  return e.message.role === "assistant" && Array.isArray(e.message.content)
    ? e.message.content.filter(c => c.type === "toolCall").map(c => c.id) : [];
}

function resultsOf(e) {
  const message = e.message;
  if (message?.role === "toolResult") return typeof message.toolCallId === "string" ? [message.toolCallId] : [];
  if (!Array.isArray(message?.toolResults)) return [];
  return message.toolResults.map(r => r?.toolCallId ?? r?.tool_use_id).filter(id => typeof id === "string" && id);
}

export function plan(s, throughId) {
  let cut = Math.max(0, s.raw.length - KEEP);
  if (throughId !== undefined) {
    const i = s.raw.findIndex(e => e.id === throughId);
    if (i < 0 || i >= cut) throw new Error("Cutoff is not eligible: preserve the last 10 raw events.");
    cut = i + 1;
  }
  // A tool call and all results are indivisible. Repeatedly move the boundary
  // back if a batch crosses it, or if an assistant's results are incomplete.
  while (cut > 0) {
    const ids = new Set(s.raw.slice(0, cut).map(e => e.id));
    const owners = new Map();
    const results = new Map();
    for (const e of s.messages) {
      for (const id of calls(e)) {
        if (!owners.has(id)) owners.set(id, []);
        owners.get(id).push(e);
      }
      for (const id of resultsOf(e)) {
        if (!results.has(id)) results.set(id, []);
        results.get(id).push(e);
      }
    }
    let bad = -1;
    for (let i = 0; i < cut; i++) {
      const e = s.raw[i];
      const callIds = calls(e);
      const resultIds = resultsOf(e);
      const brokenCall = callIds.some(id => !id || owners.get(id)?.length !== 1 ||
        results.get(id)?.length !== 1 || !results.get(id).every(r => ids.has(r.id)));
      const brokenResult = resultIds.some(id => owners.get(id)?.length !== 1 ||
        results.get(id)?.length !== 1 || !owners.get(id).every(a => ids.has(a.id)));
      const malformedResult = e.message.role === "toolResult" && resultIds.length === 0;
      if (brokenCall || brokenResult || malformedResult) { bad = i; break; }
    }
    if (bad < 0) break;
    cut = bad;
  }
  const chosen = s.raw.slice(0, cut);
  // A replacement preserves its original role. Use a user message if possible;
  // otherwise a plain assistant message, never a tool call or a tool result.
  const anchor = chosen.find(e => e.message.role === "user" && resultsOf(e).length === 0) ??
    chosen.find(e => e.message.role === "user") ??
    chosen.find(e => e.message.role === "assistant" && calls(e).length === 0);
  if (chosen.length < 2 || !anchor) return null;
  return { ids: chosen.map(e => e.id), anchorId: anchor.id, throughId: chosen.at(-1).id };
}

export function collapseContent(p, summary) {
  if (typeof summary !== "string" || !summary.trim()) throw new Error("A non-empty agent-written summary is required.");
  const reference = `Context collapse ${p.anchorId}. Archived ${p.ids.length} events (${p.ids[0]} through ${p.throughId}). Use retrieve with collapseId ${p.anchorId} to list exact event IDs; use eventId to recover originals.`;
  return `${SUMMARY_PREFIX}\n${reference}\n\n${summary.trim()}`;
}

export function isCollapseSummary(text) {
  return typeof text === "string" && text.startsWith(`${SUMMARY_PREFIX}\nContext collapse `);
}

export function collapseDraft(p, summary) {
  const content = collapseContent(p, summary);
  return [
    ...p.ids.map(targetId => ({ type: "context_edit", targetId, replacement: targetId === p.anchorId ? { content } : null })),
    { type: "custom", customType: MARKER, data: { version: 1, ...p } },
  ];
}

export function page(data, args) {
  const all = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  const offset = args.offset ?? 0;
  const limit = args.limit ?? 8000;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > all.length || !Number.isSafeInteger(limit) || limit < 1 || limit > 32000) throw new Error("Invalid page bounds.");
  // Offsets are UTF-16 code units; concatenating pages reproduces the JSON.
  const end = Math.min(all.length, offset + limit);
  return JSON.stringify({ offset, nextOffset: end < all.length ? end : null, totalChars: all.length, data: all.slice(offset, end) });
}

export function recover(branch, s, args) {
  if (!!args.eventId === !!args.collapseId) throw new Error("Provide exactly one of eventId or collapseId.");
  let data;
  if (args.collapseId) {
    const record = s.records.get(args.collapseId);
    if (!record) throw new Error("Unknown collapse on the current branch.");
    const entries = new Map(branch.map(e => [e.id, e]));
    data = record.ids.map(id => ({ id, role: entries.get(id)?.message?.role ?? "unknown" }));
  } else {
    // Only retrieve original eligible conversation messages on this branch.
    const e = branch.find(e => e.id === args.eventId && e.type === "message" && roles.has(e.message?.role));
    if (!e) throw new Error("Unknown conversation event on the current branch.");
    data = e;
  }
  return page(data, args);
}
