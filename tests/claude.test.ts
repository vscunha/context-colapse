import { expect, mock, test } from 'claude-code/testing'
// @ts-ignore
import {
  ACT, WARN, SUMMARY_PREFIX, FAILURE, PLUGIN, TOOL_COLLAPSE, TOOL_RETRIEVE,
  MAX_MESSAGES, SUMMARY_LIMIT, ARCHIVE_CHUNK_CHARS, ARCHIVE_TOTAL_CHARS,
  STATE_VALUE_JSON_LIMIT, ARCHIVE_MAX_CHUNKS, ARCHIVE_STATE_CHARS,
  MAX_ARCHIVE_ENTRIES, archiveBudgetFromIndex, defaultArchiveBudget, fitArchivePayload, planWithinBudget,
  hashIds, claudeThresholds, adaptRows, claudePlan, previewFrom, archivePayload,
  splitArchive, archiveChunkId, joinArchive, verifyPlan, claudeWarningText,
  pageData, rowsMatchHandles, buildCompactedMessages, compactionMessages,
  summaryMarkerFor, rowsContainMarker, rowsContainRequestIds, rowsUncommittedRequest,
} from '../lib/claude-adapter.mjs'
// @ts-ignore
import { thresholdsFromLimit, plan as corePlan, state as coreState, collapseContent, isCollapseSummary } from '../lib/core.mjs'

function makeRows(n: number, prefix = 'u', start = 0) {
  const rows: any[] = []
  for (let i = 0; i < n; i++) {
    rows.push({ role: (i + start) % 2 === 0 ? 'user' : 'assistant', text: `msg ${prefix}${i}`, toolUses: [], uuid: `${prefix}${i}` })
  }
  return rows
}
function usageValue(used: number) {
  return { context: { window: 200000, tokens: used, breakdown: { totalTokens: used, rawMaxTokens: 200000, maxTokens: 200000, autoCompactThreshold: 100000, isAutoCompactEnabled: true } } }
}
function usageLarge(used: number) {
  return { context: { window: 1000000, tokens: used, breakdown: { totalTokens: used, rawMaxTokens: 256000, maxTokens: 256000, autoCompactThreshold: 223000, isAutoCompactEnabled: true } } }
}
function largeRows(turns = 324, textChars = 9900) {
  return Array.from({ length: turns }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: 'S'.repeat(textChars),
    toolUses: [],
    uuid: `u${i}`,
  }))
}

// ---------- Pure adapter tests ----------

test('Claude thresholds use the reported auto-compaction threshold and disable flag', () => {
  const t = claudeThresholds(usageValue(82000))
  expect(t).toEqual({ used: 82000, limit: 100000, fraction: 0.82, action: 85000, warning: 80000, enabled: true })
  const disabled = claudeThresholds({ context: { window: 200000, tokens: 90000, breakdown: { totalTokens: 90000, rawMaxTokens: 200000, maxTokens: 200000, autoCompactThreshold: 100000, isAutoCompactEnabled: false } } })
  expect(disabled.enabled).toBe(false)
  expect(disabled.limit).toBe(100000)
  const fallback = claudeThresholds({ context: { window: 200000, tokens: 90000, breakdown: { rawMaxTokens: 200000 } } })
  expect(fallback).toEqual({ used: 90000, limit: 200000, fraction: 0.45, action: 170000, warning: 160000, enabled: false })
  expect(claudeThresholds({ context: {} })).toBeNull()
  expect(claudeThresholds(null)).toBeNull()
  expect(claudeThresholds({ context: { breakdown: { totalTokens: 'x' } } })).toBeNull()
})

test('row adaptation requires stable UUIDs and preserves batches and prior summaries', () => {
  const rows = makeRows(20)
  const adapted = adaptRows(rows)
  expect(adapted.raw).toHaveLength(20)
  expect(adapted.summaries).toHaveLength(0)
  expect(claudePlan(rows).p.throughId).toBe('u9')
  expect(claudePlan(rows).p.ids).toEqual(rows.slice(0, 10).map(r => r.uuid))
  expect(() => adaptRows([{ role: 'user', text: 'x' }])).toThrow()
  expect(() => adaptRows(null)).toThrow()

  const withSummary = [{ role: 'user', text: `${SUMMARY_PREFIX}\nContext collapse z0. Archived 5 events (z0 through z4). Use retrieve`, toolUses: [], uuid: 's1' }, ...rows]
  const a2 = adaptRows(withSummary)
  expect(a2.summaries).toHaveLength(1)
  expect(a2.raw).toHaveLength(20)
  expect(claudePlan(withSummary).p.ids).not.toContain('z0')

  // Tool-use/result batches stay intact; anchor never picks a result user row.
  const batching = makeRows(20)
  batching[9] = { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'a', tool: 'Bash', input: {} }], uuid: 'u9' }
  batching[10] = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'a', text: 'ok', isError: false }], uuid: 'u10' }
  const planBatch = claudePlan(batching).p
  expect(planBatch.throughId).toBe('u8')
  const callRow = { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'b', tool: 'Bash', input: {} }], uuid: 'call-b' }
  const userResultRow = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'b', text: 'ok', isError: false }], uuid: 'r0' }
  const resultFirst = [callRow, userResultRow, ...makeRows(18, 'v')]
  const planResult = claudePlan(resultFirst).p
  expect(planResult.anchorId).toBe('v0')
  expect(planResult.anchorId).not.toBe('r0')
})

test('preview reports safe cutoff and falls back at the 4096-row public read window', () => {
  const rows = makeRows(30)
  const preview = previewFrom(rows)
  expect(preview.available).toBe(true)
  expect(preview.throughEventId).toBe('u19')
  expect(preview.events).toHaveLength(20)
  expect(preview.events[0]).toEqual({ id: 'u0', role: 'user' })
  expect(previewFrom(makeRows(11))).toEqual({ available: false })
  const huge = Array.from({ length: 4096 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: 'x', toolUses: [], uuid: `x${i}` }))
  const fallback = previewFrom(huge)
  expect(fallback.available).toBe(false)
  expect(fallback.reason).toContain('4096-row')
  expect(MAX_MESSAGES).toBe(4095)
})

test('archives round-trip, page exactly, and stay within transcript-persisted limits', () => {
  const rows = makeRows(30)
  rows[0].text = '😀'.repeat(12000)
  const payload = archivePayload(rows, rows.slice(0, 20).map(r => r.uuid), 'u0', 'u19')
  expect(() => archivePayload(rows, ['missing'], 'u0', 'u19')).toThrow()
  const chunks = splitArchive(payload, 997)
  for (const chunk of chunks) expect(JSON.stringify(chunk).length <= STATE_VALUE_JSON_LIMIT).toBe(true)
  const joined = joinArchive(chunks)
  expect(joined.version).toBe(1)
  expect(joined.events).toHaveLength(20)
  expect(joined.events[0].uuid).toBe('u0')
  expect(archiveChunkId('u0', 2)).toBe('u0:2')
  expect(() => joinArchive(['not json'])).toThrow()
  expect(() => joinArchive([JSON.stringify({ version: 2 })] )).toThrow()
  expect(() => splitArchive('')).toThrow()
  expect(() => splitArchive('x'.repeat(ARCHIVE_TOTAL_CHARS + 1))).toThrow()
  const many = 'x'.repeat(ARCHIVE_CHUNK_CHARS * (ARCHIVE_MAX_CHUNKS + 1))
  // The total character guard catches it first or the chunk guard does; either way it is refused.
  expect(() => splitArchive(many)).toThrow()
  const escapedRows = makeRows(3)
  escapedRows[0].text = '"\\\n\u0001'.repeat(5000)
  const escapedPayload = archivePayload(escapedRows, escapedRows.map(r => r.uuid), 'u0', 'u2')
  expect(escapedPayload.length).toBeLessThan(ARCHIVE_TOTAL_CHARS)
  const escapedChunks = splitArchive(escapedPayload, 50000)
  expect(escapedChunks.length).toBeGreaterThan(1)
  for (const chunk of escapedChunks) expect(JSON.stringify(chunk).length <= STATE_VALUE_JSON_LIMIT).toBe(true)
  expect(joinArchive(escapedChunks).events[0].text).toBe(escapedRows[0].text)
  // Pagination concatenation reproduces the serialized data.
  let offset = 0, text = ''
  do {
    const page = JSON.parse(pageData({ a: '😀'.repeat(4000) }, { offset, limit: 751 }))
    text += page.data
    offset = page.nextOffset ?? 0
    if (page.nextOffset === null) break
  } while (true)
  expect(JSON.parse(text)).toEqual({ a: '😀'.repeat(4000) })
  expect(() => pageData('x', { limit: 0 })).toThrow()
  expect(() => pageData('x', { offset: 2 })).toThrow()
})

test('plan verification and compacted handoff protect prior summaries and kept messages', () => {
  const rows = makeRows(30)
  const p = claudePlan(rows).p
  const ids = p.ids
  const request = { anchorId: p.anchorId, throughId: p.throughId, count: ids.length, idsHash: hashIds(ids) }
  expect(verifyPlan(p, request)).toBe(true)
  expect(verifyPlan(p, { ...request, idsHash: 'bad:1' })).toBe(false)
  expect(verifyPlan(p, { ...request, count: 1 })).toBe(false)
  expect(verifyPlan(p, { ...request, count: 999 })).toBe(false)
  expect(verifyPlan(null, request)).toBe(false)
  const eMessages = rows.map((r, i) => ({ ...r, handle: `h${i}` }))
  expect(rowsMatchHandles(rows, eMessages)).toBe(true)
  expect(rowsMatchHandles(rows, eMessages.slice(1))).toBe(false)
  const built = buildCompactedMessages(rows, eMessages, p, 'new summary')
  expect(built).toHaveLength(11)
  expect(built[0].text).toContain(SUMMARY_PREFIX)
  expect(built[0].text).toContain('new summary')
  expect(built[0].handle).toBeUndefined()
  expect(built[1].handle).toBe('h20')
  expect(built[10].handle).toBe('h29')

  const withPrior = [{ role: 'user', text: `${SUMMARY_PREFIX}\nContext collapse old0. Archived 4 events (old0 through old3). Use retrieve`, toolUses: [], uuid: 'old-summary' }, ...rows]
  const priorPlan = claudePlan(withPrior, 'u19').p
  const priorEMessages = withPrior.map((r, i) => ({ ...r, handle: `p${i}` }))
  const built2 = buildCompactedMessages(withPrior, priorEMessages, priorPlan, 'second summary')
  expect(built2).toHaveLength(12)
  expect(built2[0].handle).toBe('p0')
  expect(built2[1].text).toContain('second summary')
  expect(built2[2].handle).toBe('p21')

  const verified = compactionMessages(rows, eMessages, { ...request, anchorId: p.anchorId, throughId: p.throughId }, { anchorId: p.anchorId, summary: 'ok' }, true)
  expect(verified.messages).toHaveLength(11)
  expect(compactionMessages(rows, eMessages, request, { anchorId: p.anchorId, summary: 'ok' }, false)).toBeNull()
  expect(compactionMessages(rows, eMessages.map(r => ({ ...r, text: 'changed' })), request, { anchorId: p.anchorId, summary: 'ok' }, true)).toBeNull()
  expect(compactionMessages(rows, eMessages, { ...request, throughId: 'u9' }, { anchorId: p.anchorId, summary: 'ok' }, true)).toBeNull()
})

test('summary markers and transcript-detected uncommitted requests guard retries', () => {
  const summary = collapseContent({ anchorId: 'u0', ids: ['u0'], throughId: 'u0' }, 'x')
  expect(summaryMarkerFor(summary, 'u0')).toBe(true)
  expect(summaryMarkerFor(summary, 'other')).toBe(false)
  expect(isCollapseSummary(summary)).toBe(true)
  expect(rowsContainMarker([{ role: 'user', text: summary, toolUses: [], uuid: 's' }], 'u0')).toBe(true)
  const rows = makeRows(10)
  rows.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 't', text: 'Collapse requested for 5 events. Collapse ID: missinguuid. End this turn.', isError: false }], uuid: 'r' })
  expect(rowsUncommittedRequest(rows)).toBe('missinguuid')
  expect(rowsContainRequestIds(rows, { anchorId: 'missinguuid', throughId: 'x' })).toBe(false)
  const marked = [...rows, { role: 'user', text: summary.replace('u0', 'missinguuid'), toolUses: [], uuid: 's2' }]
  expect(rowsContainRequestIds(rows, { anchorId: 'u0', throughId: 'u9' })).toBe(true)
  expect(rowsContainMarker(marked, 'missinguuid')).toBe(true)
  expect(rowsUncommittedRequest(marked)).toBeNull()
})

test('warning text states MUST at the action threshold and offers native fallback', () => {
  const rows = makeRows(30)
  const p = claudePlan(rows).p
  const warn = claudeWarningText(claudeThresholds(usageValue(82000)), p, 'warning')
  expect(warn).toContain('Approaching threshold')
  expect(warn).toContain('throughEventId u19')
  const act = claudeWarningText(claudeThresholds(usageValue(86000)), p, 'warning')
  expect(act).toContain('Threshold reached')
  expect(act).toContain('MUST follow the collapse skill')
  expect(act).toContain('next eligible action')
  expect(act).toContain('end this turn without other tool calls')
  expect(act).toContain('Native compaction remains available')
  const blocked = claudeWarningText(claudeThresholds(usageValue(86000)), p, 'blocked')
  expect(blocked).toContain('Tool work is blocked')
  expect(blocked).toContain('throughEventId u19')
})

// ---------- Plugin integration harness ----------

async function setup($: any, on: any, options: any = {}) {
  const env: any = {
    rows: options.rows ?? makeRows(30),
    usage: options.usage ?? usageValue(50000),
    submitted: [] as any[],
    compactCalls: [] as any[],
    waits: [] as any[],
    tools: [] as any[],
    commands: [] as any[],
    toolRuns: 0,
    compactImpl: (() => ({ skip: 'simulated engine skip' })) as (e: any) => any,
  }
  env.clock = mock.clock(on)
  env.session = mock.session(on)
  env.setCompact = (fn: any) => { env.compactImpl = fn }
  on('session.start', () => ({ cwd: '/work' }))
  on('tool.register', ($: any, e: any) => { env.tools.push(e); return { value: undefined } })
  on('command.register', ($: any, e: any) => { env.commands.push(e); return { value: undefined } })
  on('session.waitUntil', ($: any, e: any) => { env.waits.push(e); return { value: undefined } })
  on('session.messages', () => ({ value: env.rows }))
  on('session.usage', () => ({ value: env.usage }))
  on('session.compact', ($: any, e: any) => { env.compactCalls.push(e); return env.compactImpl(e) })
  on('turn.start', ($: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('turn.step', async function* ($: any, e: any) {
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null } as any
  })
  on('prompt.submit', ($: any, e: any) => { env.submitted.push(e); return { text: e.text, origin: e.origin } })
  on('tool.call', ($: any, e: any) => { env.toolRuns += 1; return { result: 'tool ran: ' + e.tool } })
  env.$ = $
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  return env
}

async function fireTurnStart(env: any, turnId = 't1') {
  return env.$.turn.start({ turnId })
}
async function fireTurnComplete(env: any, opts: any = {}) {
  return env.$.turn.complete({ turnId: 't1', reason: 'answer', answer: 'done', durationMs: 0, isAborted: false, ...opts })
}
async function fireStep(env: any) {
  const stream = env.$.turn.step({ turnId: 't1', index: 0, model: 'claude-test', messageCount: 1 })
  let step = await stream.next()
  while (step.done !== true) step = await stream.next()
  return step.value
}
async function callTool(env: any, tool: string, args: any = {}) {
  return env.$.tool.call({ tool, ...args })
}
async function previewAndRequest(env: any, summary = 'summary text', throughOverride?: string) {
  const previewResult = await callTool(env, TOOL_COLLAPSE, { preview: true })
  const preview = JSON.parse(previewResult.result)
  expect(preview.available).toBe(true)
  const through = throughOverride ?? preview.throughEventId
  const req = await callTool(env, TOOL_COLLAPSE, { throughEventId: through, summary })
  return { preview, through, req }
}

async function applyHandoffSuccess(env: any, summary = 'handoff summary') {
  const previewResult = await callTool(env, TOOL_COLLAPSE, { preview: true })
  const preview = JSON.parse(previewResult.result)
  const ids = preview.events.map((e: any) => e.id)
  const anchorId = preview.events.find((e: any) => e.role === 'user').id
  const request = { anchorId, throughId: preview.throughEventId, count: ids.length, idsHash: hashIds(ids) }
  const eMessages = env.rows.map((r: any, i: number) => ({ ...r, handle: `h${i}` }))
  const built = compactionMessages(env.rows, eMessages, request, { anchorId, summary }, true)
  expect(built).not.toBeNull()
  const req = await callTool(env, TOOL_COLLAPSE, { throughEventId: preview.throughEventId, summary })
  expect(req.result).toContain('Collapse requested')
  expect(req.result).toContain('minimal visible handoff status line')
  env.setCompact(() => ({ messages: built.messages }))
  await fireTurnComplete(env)
  await env.clock.settle()
  const byHandle = new Map(eMessages.map((m: any) => [m.handle, m]))
  let summaryIndex = 0
  env.rows = built.messages.map((m: any) => {
    if (m.handle && byHandle.has(m.handle)) {
      const { handle, ...rest } = byHandle.get(m.handle)
      return { ...rest }
    }
    summaryIndex += 1
    return { role: 'user', text: m.text, toolUses: [], uuid: `summary-${summaryIndex}-${Date.now()}` }
  })
  env.setCompact(() => ({ skip: 'simulated engine skip' }))
  return { preview, request, built: built.messages }
}

test('session.start registers collapse/retrieve tools without conflicting with the plugin skill command', async ($, on) => {
  const env = await setup($, on)
  expect(env.tools.map((t: any) => t.name).sort()).toEqual(['collapse', 'retrieve'])
  expect(env.tools.every((t: any) => t.isDeferred === false)).toBe(true)
  expect(env.commands).toHaveLength(0)
})

test('manual collapse below threshold works with preview and a single request', async ($, on) => {
  const env = await setup($, on)
  await fireTurnStart(env)
  const { preview, req } = await previewAndRequest(env, 'manual below threshold')
  expect(preview.throughEventId).toBe('u19')
  expect(req.result).toContain('Collapse requested')
  expect(req.result).toContain('End this turn NOW')
  expect(env.toolRuns).toBe(0)
})

test('preview is read-only and rejects mixed/invalid input and >4095 rows', async ($, on) => {
  const env = await setup($, on)
  await fireTurnStart(env)
  const mixed = await callTool(env, TOOL_COLLAPSE, { preview: true, summary: 'x' })
  expect(mixed.result).toContain('Preview is read-only')
  const missing = await callTool(env, TOOL_COLLAPSE, { summary: 'x' })
  expect(missing.result).toContain('Provide a valid throughEventId')
  const bad = await callTool(env, TOOL_COLLAPSE, { throughEventId: 'unknown', summary: 'x' })
  expect(bad.result).toContain('Collapse not requested')
  const noEligible = await callTool(env, TOOL_COLLAPSE, { preview: true })
  expect(noEligible.result).toContain('throughEventId')
  const huge = makeRows(4096, 'x')
  env.rows = huge
  const hugePreview = await callTool(env, TOOL_COLLAPSE, { preview: true })
  expect(hugePreview.result).toContain('4096-row public read window')
  const hugeReq = await callTool(env, TOOL_COLLAPSE, { throughEventId: 'x0', summary: 'x' })
  expect(hugeReq.result).toContain('Collapse not requested')
  expect(hugeReq.result).toContain('4096-row')
})

test('default engine result is registered in state and retrieval pages exact archived originals', async ($, on) => {
  const env = await setup($, on)
  await fireTurnStart(env)
  env.rows[0].text = 'LONG '.repeat(2500)
  const { preview, req } = await previewAndRequest(env, 'archive test')
  expect(req.result).toContain('Collapse requested for 20 events')
  const listed = await callTool(env, TOOL_RETRIEVE, { collapseId: 'u0' })
  const listPage = JSON.parse(listed.result)
  expect(listPage.totalChars).toBeGreaterThan(0)
  const fullList = JSON.parse(JSON.parse(listed.result).data)
  expect(fullList).toHaveLength(20)
  expect(fullList[0]).toEqual({ id: 'u0', role: 'user' })
  let offset = 0
  let data = ''
  do {
    const result = await callTool(env, TOOL_RETRIEVE, { eventId: 'u0', offset, limit: 733 })
    const page = JSON.parse(result.result)
    data += page.data
    offset = page.nextOffset
  } while (offset !== null && offset !== undefined)
  const original = JSON.parse(data)
  expect(original.uuid).toBe('u0')
  expect(original.text).toBe('LONG '.repeat(2500))
  const kept = await callTool(env, TOOL_RETRIEVE, { eventId: 'u29' })
  expect(JSON.parse(JSON.parse(kept.result).data).uuid).toBe('u29')
  const both = await callTool(env, TOOL_RETRIEVE, { eventId: 'u0', collapseId: 'u0' })
  expect(both.result).toContain('Retrieve failed')
  const neither = await callTool(env, TOOL_RETRIEVE, {})
  expect(neither.result).toContain('Retrieve failed')
  const unknown = await callTool(env, TOOL_RETRIEVE, { eventId: 'nope' })
  expect(unknown.result).toContain('Retrieve failed')
})

test('subagent calls cannot use collapse/retrieve but pass other tools through', async ($, on) => {
  const env = await setup($, on)
  await fireTurnStart(env)
  const denied = await callTool(env, TOOL_COLLAPSE, { preview: true, agentId: 'a1' })
  expect(denied.deny).toContain('main conversation')
  const deniedRetrieve = await callTool(env, TOOL_RETRIEVE, { eventId: 'u0', agentId: 'a1' })
  expect(deniedRetrieve.deny).toContain('main conversation')
  const bash = await callTool(env, 'Bash', { command: 'ls', agentId: 'a1' })
  expect(bash.result).toBe('tool ran: Bash')
  expect(env.toolRuns).toBe(1)
})

test('successful handoff compacts via session.compact, persists marker, resumes automatically, and preserves retrieval', async ($, on) => {
  const env = await setup($, on)
  await fireTurnStart(env)
  const { built } = await applyHandoffSuccess(env, 'keep the plan')
  expect(built[0].text).toContain('keep the plan')
  expect(env.compactCalls).toHaveLength(1)
  expect(env.submitted).toHaveLength(1)
  expect(env.submitted[0].text).toContain('Context collapse handoff applied')
  expect(env.submitted[0].text).toContain('Continue the original user task automatically')
  expect(env.submitted[0].wait).toBe(false)
  expect(env.submitted[0].origin).toEqual({ kind: 'plugin', name: PLUGIN })
  expect(env.session.appended()).toHaveLength(0)
  // Transcript now holds summary + kept events; archived originals remain retrievable.
  expect(env.rows).toHaveLength(11)
  expect(env.rows[0].text).toContain('keep the plan')
  const archived = await callTool(env, TOOL_RETRIEVE, { eventId: 'u0' })
  expect(JSON.parse(JSON.parse(archived.result).data).uuid).toBe('u0')
  await fireTurnStart(env, 't2')
  // No failure notice after a durable handoff.
  expect(env.session.appended()).toHaveLength(0)
  // A later independent collapse can be requested and does not touch the prior summary.
  env.rows.push(...makeRows(20, 'v'))
  env.usage = usageValue(50000)
  const preview = JSON.parse((await callTool(env, TOOL_COLLAPSE, { preview: true })).result)
  expect(preview.available).toBe(true)
  expect(preview.events.some((e: any) => e.id === env.rows[0].uuid)).toBe(false)
})

test('failed handoff reports FAILURE once, never retries automatically, and clears after native compaction', async ($, on) => {
  const env = await setup($, on)
  await fireTurnStart(env)
  const { req } = await previewAndRequest(env, 'will fail')
  expect(req.result).toContain('Collapse requested')
  await fireTurnComplete(env)
  await env.clock.settle()
  expect(env.compactCalls).toHaveLength(1)
  expect(env.submitted).toHaveLength(1)
  expect(env.submitted[0].text).toContain(FAILURE)
  expect(env.submitted[0].text).toContain('Resume the original task now')
  expect(env.clock.now()).toBe(0)
  // Retrying on the same history is refused and stores no new request.
  const retry = await callTool(env, TOOL_COLLAPSE, { throughEventId: env.previewThrough ?? 'u19', summary: 'retry' })
  expect(retry.result).toContain('Collapse was not persisted')
  expect(env.submitted).toHaveLength(1)
  await fireTurnComplete(env)
  await env.clock.settle()
  expect(env.submitted).toHaveLength(1)
  expect(env.compactCalls).toHaveLength(1)
  // Native compaction removes the guarded IDs; the guard clears at the next turn.
  env.rows = makeRows(30, 'n')
  await fireTurnStart(env, 't3')
  const fresh = await previewAndRequest(env, 'fresh after native')
  expect(fresh.req.result).toContain('Collapse requested')
})

test('aborted turn does not apply or auto-resume, marks the guard failed, and reports FAILURE on next turn start', async ($, on) => {
  const env = await setup($, on)
  await fireTurnStart(env)
  await previewAndRequest(env, 'aborted pending')
  await fireTurnComplete(env, { reason: 'aborted', isAborted: true, answer: '' })
  await env.clock.settle()
  expect(env.compactCalls).toHaveLength(0)
  expect(env.submitted).toHaveLength(0)
  expect(env.session.appended()).toHaveLength(0)
  await fireTurnStart(env, 't2')
  expect(env.session.appended()).toHaveLength(1)
  expect(env.session.appended()[0].message.content[0].text).toContain('Collapse was not persisted')
  const retry = await callTool(env, TOOL_COLLAPSE, { throughEventId: 'u19', summary: 'retry after abort' })
  expect(retry.result).toContain('Collapse was not persisted')
  await fireTurnStart(env, 't3')
  expect(env.session.appended()).toHaveLength(1)
})

test('restart with lost state still detects an uncommitted request in the transcript and refuses retries', async ($, on) => {
  const rows = makeRows(30)
  rows.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'call1', text: 'Collapse requested for 20 events. Collapse ID: u0. End this turn NOW without calling any other tools.', isError: false }], uuid: 'result-row' })
  const env = await setup($, on, { rows })
  await fireTurnStart(env)
  expect(env.session.appended()).toHaveLength(1)
  expect(env.session.appended()[0].message.content[0].text).toContain('Collapse was not persisted')
  const blocked = await callTool(env, TOOL_COLLAPSE, { throughEventId: 'u19', summary: 'lost retry' })
  expect(blocked.result).toContain('Collapse was not persisted')
  await fireTurnStart(env, 't2')
  expect(env.session.appended()).toHaveLength(1)
  // Native compaction removes the anchor ID from the transcript; guard clears.
  env.rows = makeRows(30, 'q')
  await fireTurnStart(env, 't3')
  const fresh = await previewAndRequest(env, 'after lost guard')
  expect(fresh.req.result).toContain('Collapse requested')
})

test('warning note is appended once at 80% and resets when usage drops', async ($, on) => {
  const env = await setup($, on, { usage: usageValue(82000) })
  await fireTurnStart(env)
  const first = await callTool(env, 'Bash', { command: 'ls' })
  expect(first.result).toBe('tool ran: Bash')
  expect(env.session.appended()).toHaveLength(1)
  expect(env.session.appended()[0].message.content[0].text).toContain('Approaching threshold')
  const second = await callTool(env, 'Bash', { command: 'ls' })
  expect(second.result).toBe('tool ran: Bash')
  expect(env.session.appended()).toHaveLength(1)
  env.usage = usageValue(50000)
  await callTool(env, 'Bash', { command: 'ls' })
  env.usage = usageValue(82000)
  await callTool(env, 'Bash', { command: 'ls' })
  expect(env.session.appended()).toHaveLength(2)
})

test('threshold gate blocks whole tool batches, bounds to two model steps, and resets on a new user prompt', async ($, on) => {
  const env = await setup($, on, { usage: usageValue(86000) })
  await fireTurnStart(env)
  const before = env.toolRuns
  for (let i = 0; i < 5; i++) {
    const denied = await callTool(env, 'Bash', { command: 'ls' })
    expect(denied.deny).toContain('Threshold reached')
    expect(denied.deny).toContain('MUST follow the collapse skill')
    expect(denied.deny).toContain('throughEventId u19')
  }
  expect(env.toolRuns).toBe(before)
  await fireStep(env)
  const round2 = await callTool(env, 'Bash', { command: 'ls' })
  expect(round2.deny).toContain('Threshold reached')
  await fireStep(env)
  const released = await callTool(env, 'Bash', { command: 'ls' })
  expect(released.result).toBe('tool ran: Bash')
  expect(env.toolRuns).toBe(before + 1)
  const afterRelease = await callTool(env, 'Read', { file_path: 'x' })
  expect(afterRelease.result).toContain('tool ran: Read')
  // A new user prompt resets the bounded epoch; the gate blocks again.
  env.usage = usageValue(86000)
  await env.$.prompt.submit({ text: 'new task' })
  const blockedAgain = await callTool(env, 'Bash', { command: 'ls' })
  expect(blockedAgain.deny).toContain('Threshold reached')
})

test('manual and automatic tools remain allowed while the gate blocks ordinary tools', async ($, on) => {
  const env = await setup($, on, { usage: usageValue(86000) })
  await fireTurnStart(env)
  const preview = JSON.parse((await callTool(env, TOOL_COLLAPSE, { preview: true })).result)
  expect(preview.available).toBe(true)
  const retrieve = await callTool(env, TOOL_RETRIEVE, { eventId: 'u0' })
  expect(JSON.parse(JSON.parse(retrieve.result).data).uuid).toBe('u0')
  const denied = await callTool(env, 'Bash', { command: 'ls' })
  expect(denied.deny).toContain('Threshold reached')
})

test('pending request blocks other tools in whole batches and is bounded after two model steps', async ($, on) => {
  const env = await setup($, on)
  await fireTurnStart(env)
  await previewAndRequest(env, 'pending gate')
  const p1 = await callTool(env, 'Bash', { command: 'ls' })
  expect(p1.deny).toContain('Collapse is pending')
  const p2 = await callTool(env, 'Read', { file_path: 'x' })
  expect(p2.deny).toContain('Collapse is pending')
  expect(env.toolRuns).toBe(0)
  const duplicate = await callTool(env, TOOL_COLLAPSE, { throughEventId: 'u19', summary: 'again' })
  expect(duplicate.result).toContain('already pending')
  const retrieve = await callTool(env, TOOL_RETRIEVE, { eventId: 'u0' })
  expect(JSON.parse(JSON.parse(retrieve.result).data).uuid).toBe('u0')
  await fireStep(env)
  const round2 = await callTool(env, 'Bash', { command: 'ls' })
  expect(round2.deny).toContain('Collapse is pending')
  await fireStep(env)
  const released = await callTool(env, 'Bash', { command: 'ls' })
  expect(released.result).toBe('tool ran: Bash')
})

test('turn completion nudges once at the action threshold and resets after usage drops', async ($, on) => {
  const env = await setup($, on, { usage: usageValue(86000) })
  await fireTurnStart(env)
  await fireTurnComplete(env)
  expect(env.submitted).toHaveLength(1)
  expect(env.submitted[0].text).toContain('Threshold reached')
  expect(env.submitted[0].text).toContain('MUST follow the collapse skill')
  expect(env.submitted[0].wait).toBe(false)
  await fireTurnComplete(env, { turnId: 't2' })
  await env.clock.settle()
  expect(env.submitted).toHaveLength(1)
  // Drop below the action point and cross it again in a new threshold epoch.
  env.usage = usageValue(50000)
  await fireTurnComplete(env, { turnId: 't3' })
  await env.clock.settle()
  env.usage = usageValue(86000)
  await fireTurnComplete(env, { turnId: 't4' })
  await env.clock.settle()
  expect(env.submitted).toHaveLength(2)
})

test('turn completion appends an 80% warning note without forcing collapse', async ($, on) => {
  const env = await setup($, on, { usage: usageValue(82000) })
  await fireTurnStart(env)
  await fireTurnComplete(env)
  expect(env.submitted).toHaveLength(0)
  expect(env.session.appended()).toHaveLength(1)
  expect(env.session.appended()[0].message.content[0].text).toContain('Approaching threshold')
})

test('automatic applies are capped at two per threshold epoch and user input starts a new epoch', async ($, on) => {
  const env = await setup($, on, { usage: usageValue(86000), rows: makeRows(30) })
  await fireTurnStart(env)
  await applyHandoffSuccess(env, 'first auto')
  env.rows.push(...makeRows(20, 'v'))
  env.usage = usageValue(86000)
  await fireTurnStart(env, 't2')
  await applyHandoffSuccess(env, 'second auto')
  env.rows.push(...makeRows(20, 'w'))
  env.usage = usageValue(86000)
  await fireTurnStart(env, 't3')
  // Third auto enforcement is suppressed; ordinary tools run.
  const allowed = await callTool(env, 'Bash', { command: 'ls' })
  expect(allowed.result).toBe('tool ran: Bash')
  const promptsBefore = env.submitted.length
  await fireTurnComplete(env)
  await env.clock.settle()
  expect(env.submitted).toHaveLength(promptsBefore)
  // New user prompt resets the epoch; enforcement blocks again.
  await env.$.prompt.submit({ text: 'start a new epoch' })
  const blocked = await callTool(env, 'Bash', { command: 'ls' })
  expect(blocked.deny).toContain('Threshold reached')
})

// ---------- Oversized archive / native fallback regressions ----------

test('oversized eligible prefix selects the largest archive-fitting cutoff within real limits', () => {
  const rows = largeRows()
  const full = claudePlan(rows).p
  expect(full.ids).toHaveLength(314)
  const fullFit = fitArchivePayload(rows, full, defaultArchiveBudget())
  expect(fullFit.ok).toBe(false)
  expect(fullFit.reason).toContain('3126292')
  const budget = defaultArchiveBudget()
  expect(budget.raw).toBe(ARCHIVE_TOTAL_CHARS)
  expect(budget.state).toBe(ARCHIVE_STATE_CHARS)
  expect(budget.entries).toBe(MAX_ARCHIVE_ENTRIES)
  const planned = planWithinBudget(rows, budget)
  expect(planned.available).toBe(true)
  expect(planned.limited).toBe(true)
  expect(planned.fullEligibleEvents).toBe(314)
  expect(planned.p.ids.length).toBeLessThan(314)
  expect(planned.check.ok).toBe(true)
  expect(planned.check.chars).toBeLessThanOrEqual(ARCHIVE_TOTAL_CHARS)
  const preview = previewFrom(rows)
  expect(preview.available).toBe(true)
  expect(preview.storageLimited).toBe(true)
  expect(preview.fullEligibleEvents).toBe(314)
  expect(preview.throughEventId).toBe(planned.p.throughId)
  expect(preview.events.map((e: any) => e.id)).toEqual(planned.p.ids)
  expect(preview.events.some((e: any) => e.id === 'u313')).toBe(false)
  const payload = archivePayload(rows, planned.p.ids, planned.p.anchorId, planned.p.throughId)
  expect(payload.length).toBe(planned.check.chars)
  const archive = joinArchive(splitArchive(payload))
  expect(archive.events.map((e: any) => e.uuid)).toEqual(planned.p.ids)
  expect(archive.events[0].text).toBe(rows[0].text)
  expect(archive.events.at(-1).text).toBe(rows[planned.p.ids.length - 1].text)
  // Remaining budget shrinks and existing entries reduce the available budget.
  const smallerBudget = { ...budget, raw: planned.check.chars - 1 }
  const smaller = planWithinBudget(rows, smallerBudget)
  expect(smaller.available).toBe(true)
  expect(smaller.p.ids.length).toBeLessThan(planned.p.ids.length)
  const fromIndex = archiveBudgetFromIndex([{ id: 'old', chunks: 4, chars: 179000, encoded: 179500 }])
  expect(fromIndex.raw).toBe(ARCHIVE_TOTAL_CHARS - 179000)
  expect(fromIndex.state).toBe(ARCHIVE_STATE_CHARS - 179500)
  expect(fromIndex.entries).toBe(MAX_ARCHIVE_ENTRIES - 1)
  const exhausted = planWithinBudget(rows, { raw: ARCHIVE_TOTAL_CHARS, state: 0, entries: 1 })
  expect(exhausted.available).toBe(false)
  expect(exhausted.hasEligible).toBe(true)
  expect(exhausted.reason).toContain('No eligible prefix fits')
})

test('individual event larger than archive ceiling preserves prefix identity and never partial-corrupts', () => {
  const hugeFirst = [
    { role: 'user', text: 'H'.repeat(ARCHIVE_TOTAL_CHARS + 20000), toolUses: [], uuid: 'h0' },
    ...Array.from({ length: 24 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', text: 'small ' + i, toolUses: [], uuid: `q${i}` })),
  ]
  const blocked = previewFrom(hugeFirst)
  expect(blocked.available).toBe(false)
  expect(blocked.reason).toContain('No eligible prefix fits')
  const smallBefore = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', text: 'small ' + i, toolUses: [], uuid: `m${i}` }))
  const hugeMiddle = [
    ...smallBefore,
    { role: 'user', text: 'H'.repeat(ARCHIVE_TOTAL_CHARS + 20000), toolUses: [], uuid: 'm20' },
    ...Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', text: 'tail ' + i, toolUses: [], uuid: `t${i}` })),
  ]
  const preview = previewFrom(hugeMiddle)
  expect(preview.available).toBe(true)
  expect(preview.storageLimited).toBe(true)
  expect(preview.throughEventId).toBe('m19')
  expect(preview.events).toHaveLength(20)
  expect(preview.events.some((e: any) => e.id === 'm20')).toBe(false)
  const ids = preview.events.map((e: any) => e.id)
  const payload = archivePayload(hugeMiddle, ids, 'm0', preview.throughEventId)
  expect(payload).not.toContain('HHHHHHHHHH')
  expect(joinArchive(splitArchive(payload)).events.map((e: any) => e.uuid)).toEqual(ids)
})

test('archive-fitting selection respects tool-call/result batches and never splits them', () => {
  const rows = [
    { role: 'user', text: 'A'.repeat(10000), toolUses: [], uuid: 'c0' },
    { role: 'assistant', text: 'A'.repeat(10000), toolUses: [], uuid: 'c1' },
    { role: 'user', text: 'A'.repeat(10000), toolUses: [], uuid: 'c2' },
    { role: 'assistant', text: 'A'.repeat(10000), toolUses: [{ tool_use_id: 'call1', tool: 'Bash' }], uuid: 'c3' },
    { role: 'user', text: 'A'.repeat(10000), toolUses: [], toolResults: [{ tool_use_id: 'call1', text: 'ok' }], uuid: 'c4' },
    ...Array.from({ length: 25 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', text: 'T'.repeat(10000), toolUses: [], uuid: `t${i}` })),
  ]
  const small = planWithinBudget(rows, { raw: 35000, state: ARCHIVE_STATE_CHARS, entries: 1 })
  expect(small.available).toBe(true)
  expect(small.p.ids).toEqual(['c0', 'c1', 'c2'])
  expect(small.p.ids).not.toContain('c3')
  expect(small.p.ids).not.toContain('c4')
  const complete = planWithinBudget(rows, { raw: 55000, state: ARCHIVE_STATE_CHARS, entries: 1 })
  expect(complete.available).toBe(true)
  expect(complete.p.ids).toEqual(['c0', 'c1', 'c2', 'c3', 'c4'])
  const preview = previewFrom(rows, { raw: 55000, state: ARCHIVE_STATE_CHARS, entries: 1 })
  expect(preview.events.map((e: any) => e.id)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4'])
})

test('large history collapse uses preview cutoff, refuses oversized explicit cutoff, and preserves retrieval/identity after handoff', async ($, on) => {
  const rows = largeRows()
  const env = await setup($, on, { rows, usage: usageLarge(193603) })
  await fireTurnStart(env)
  const preview = JSON.parse((await callTool(env, TOOL_COLLAPSE, { preview: true })).result)
  expect(preview.available).toBe(true)
  expect(preview.storageLimited).toBe(true)
  expect(preview.fullEligibleEvents).toBe(314)
  expect(preview.events.length).toBeLessThan(314)
  const denied = await callTool(env, 'Bash', { command: 'ls' })
  expect(denied.deny).toContain('Threshold reached')
  expect(denied.deny).toContain(`throughEventId ${preview.throughEventId}`)
  expect(denied.deny).not.toContain('throughEventId u313')
  const fullRefused = await callTool(env, TOOL_COLLAPSE, { throughEventId: 'u313', summary: 'too large' })
  expect(fullRefused.result).toContain('Collapse not requested')
  expect(fullRefused.result).toContain('largest archive-fitting cutoff')
  expect(fullRefused.result).not.toContain('fallback is active')
  const req = await callTool(env, TOOL_COLLAPSE, { throughEventId: preview.throughEventId, summary: 'partial archive summary' })
  expect(req.result).toContain(`Collapse requested for ${preview.events.length} events`)
  const ids = preview.events.map((e: any) => e.id)
  const archivedFirst = JSON.parse(JSON.parse((await callTool(env, TOOL_RETRIEVE, { eventId: ids[0], limit: 32000 })).result).data)
  expect(archivedFirst.uuid).toBe(ids[0])
  expect(archivedFirst.text).toBe(rows[0].text)
  const list = JSON.parse(JSON.parse((await callTool(env, TOOL_RETRIEVE, { collapseId: ids[0] })).result).data)
  expect(list.map((e: any) => e.id)).toEqual(ids)
  const keptId = rows[ids.length].uuid
  const kept = JSON.parse(JSON.parse((await callTool(env, TOOL_RETRIEVE, { eventId: keptId, limit: 32000 })).result).data)
  expect(kept.uuid).toBe(keptId)
  // Apply the partial handoff: archive originals are replaced by summary, kept originals stay recoverable.
  const anchorId = preview.events.find((e: any) => e.role === 'user').id
  const request = { anchorId, throughId: preview.throughEventId, count: ids.length, idsHash: hashIds(ids) }
  const eMessages = env.rows.map((r: any, i: number) => ({ ...r, handle: `h${i}` }))
  const built = compactionMessages(env.rows, eMessages, request, { anchorId, summary: 'partial archive summary' }, true)
  expect(built).not.toBeNull()
  env.setCompact(() => ({ messages: built.messages }))
  await fireTurnComplete(env)
  await env.clock.settle()
  const byHandle = new Map(eMessages.map((m: any) => [m.handle, m]))
  let summaryCount = 0
  env.rows = built.messages.map((m: any) => {
    if (m.handle && byHandle.has(m.handle)) {
      const { handle, ...rest } = byHandle.get(m.handle)
      return { ...rest }
    }
    summaryCount += 1
    return { role: 'user', text: m.text, toolUses: [], uuid: `summary-${summaryCount}` }
  })
  expect(env.rows[0].text).toContain('partial archive summary')
  expect(env.rows[0].text).toContain(`Archived ${ids.length} events`)
  expect(env.rows.some((r: any) => r.uuid === keptId)).toBe(true)
  const after = JSON.parse(JSON.parse((await callTool(env, TOOL_RETRIEVE, { eventId: ids[0], limit: 32000 })).result).data)
  expect(after.uuid).toBe(ids[0])
  expect(after.text).toBe(rows[0].text)
})

test('when no collapse fits, native fallback releases tools once and does not reappear in a loop', async ($, on) => {
  const rows = [
    { role: 'user', text: 'H'.repeat(ARCHIVE_TOTAL_CHARS + 20000), toolUses: [], uuid: 'huge0' },
    ...Array.from({ length: 34 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', text: 'x' + i, toolUses: [], uuid: `v${i}` })),
  ]
  const env = await setup($, on, { rows, usage: usageLarge(193603) })
  await fireTurnStart(env)
  const first = await callTool(env, 'Bash', { command: 'ls' })
  expect(first.result).toBe('tool ran: Bash')
  expect(env.session.appended()).toHaveLength(1)
  expect(env.session.appended()[0].message.content[0].text).toContain('Native compaction fallback is active')
  expect(env.session.appended()[0].message.content[0].text).toContain('tools are not blocked')
  const second = await callTool(env, 'Read', { file_path: 'x' })
  expect(second.result).toBe('tool ran: Read')
  const preview = await callTool(env, TOOL_COLLAPSE, { preview: true })
  expect(preview.result).toContain('No eligible prefix fits')
  const blockedReq = await callTool(env, TOOL_COLLAPSE, { throughEventId: 'v19', summary: 'retry huge' })
  expect(blockedReq.result).toContain('Native compaction fallback is active')
  expect(blockedReq.result).toContain('without retrying collapse')
  expect(env.session.appended()).toHaveLength(1)
  await fireTurnComplete(env)
  await env.clock.settle()
  expect(env.submitted).toHaveLength(0)
  expect(env.session.appended()).toHaveLength(1)
  // New user prompts and steps must not resurrect the MUST gate or nudge.
  for (let i = 0; i < 3; i++) {
    await env.$.prompt.submit({ text: 'new user task ' + i })
    const allowed = await callTool(env, 'Bash', { command: 'echo ' + i })
    expect(allowed.result).toBe('tool ran: Bash')
    await fireTurnComplete(env, { turnId: `tw${i}` })
    await env.clock.settle()
  }
  expect(env.submitted.filter((e: any) => e.origin?.kind === 'plugin')).toHaveLength(0)
  expect(env.session.appended()).toHaveLength(1)
  // Native compaction replaces the guarded history; the fallback guard clears.
  env.rows = makeRows(30, 'fresh')
  await fireTurnStart(env, 'native-compacted')
  const freshPreview = await callTool(env, TOOL_COLLAPSE, { preview: true })
  expect(JSON.parse(freshPreview.result).available).toBe(true)
})

test('exhausted archive budget falls back after a partial archive and keeps tools open', async ($, on) => {
  // Each row is large enough that two rows nearly fill the archive budget.
  const rows = Array.from({ length: 30 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: 'B'.repeat(85000),
    toolUses: [],
    uuid: `b${i}`,
  }))
  const env = await setup($, on, { rows, usage: usageLarge(193603) })
  await fireTurnStart(env)
  const preview = JSON.parse((await callTool(env, TOOL_COLLAPSE, { preview: true })).result)
  expect(preview.available).toBe(true)
  expect(preview.storageLimited).toBe(true)
  expect(preview.events.length).toBe(2)
  const req = await callTool(env, TOOL_COLLAPSE, { throughEventId: preview.throughEventId, summary: 'two big rows' })
  expect(req.result).toContain('Collapse requested for 2 events')
  const ids = preview.events.map((e: any) => e.id)
  const anchorId = preview.events.find((e: any) => e.role === 'user').id
  const request = { anchorId, throughId: preview.throughEventId, count: ids.length, idsHash: hashIds(ids) }
  const eMessages = env.rows.map((r: any, i: number) => ({ ...r, handle: `h${i}` }))
  const built = compactionMessages(env.rows, eMessages, request, { anchorId, summary: 'two big rows' }, true)
  expect(built).not.toBeNull()
  env.setCompact(() => ({ messages: built.messages }))
  await fireTurnComplete(env)
  await env.clock.settle()
  const byHandle = new Map(eMessages.map((m: any) => [m.handle, m]))
  let summaryCount = 0
  env.rows = built.messages.map((m: any) => {
    if (m.handle && byHandle.has(m.handle)) {
      const { handle, ...rest } = byHandle.get(m.handle)
      return { ...rest }
    }
    summaryCount += 1
    return { role: 'user', text: m.text, toolUses: [], uuid: `summary-${summaryCount}` }
  })
  // Remaining archive budget cannot fit the next 85k-character event.
  env.usage = usageLarge(193603)
  const blocked = await callTool(env, 'Bash', { command: 'ls' })
  expect(blocked.result).toBe('tool ran: Bash')
  expect(env.session.appended().length).toBeGreaterThanOrEqual(1)
  expect(env.session.appended().at(-1).message.content[0].text).toContain('Native compaction fallback is active')
  const again = await callTool(env, 'Read', { file_path: 'x' })
  expect(again.result).toBe('tool ran: Read')
  const promptsBefore = env.submitted.length
  await fireTurnComplete(env)
  await env.clock.settle()
  expect(env.submitted).toHaveLength(promptsBefore)
})
