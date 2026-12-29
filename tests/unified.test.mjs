import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { thresholdsFromLimit, plan, state, collapseContent, isCollapseSummary, SUMMARY_PREFIX } from '../lib/core.mjs';
import { install } from '../lib/adapter.mjs';

const message = (id, role = 'user', extra = {}) => ({ type: 'message', id, message: { role, content: `message ${id}`, ...extra } });
const make = (n, first = 1) => Array.from({ length: n }, (_, i) => message(`e${first + i}`, i % 2 ? 'assistant' : 'user'));
const model = { provider: 'test', id: 'model', contextWindow: 200000 };

function mock(branch, tokens) {
  const handlers = {}, tools = {}, commands = {}, sent = [];
  const pi = {
    on: (name, fn) => { handlers[name] = fn; },
    registerTool: tool => { tools[tool.name] = tool; },
    registerCommand: (name, cmd) => { commands[name] = cmd; },
    sendUserMessage: (msg, options) => sent.push({ msg, options }),
    getSettings: () => ({ compaction: { reserveTokens: 0 } }),
  };
  const Type = new Proxy({}, { get: () => () => ({}) });
  install(pi, Type);
  const ctx = { model, getContextUsage: () => ({ tokens }), sessionManager: { getBranch: () => branch, buildContextEntries: () => branch } };
  return { handlers, tools, commands, sent, ctx };
}

const persistDrafts = (branch, entries) => {
  for (const e of entries) {
    assert.ok(e.type === 'custom' || e.type === 'context_edit');
    branch.push({ ...e, id: `draft${branch.length}` });
  }
};

test('one unified collapse skill is shipped and documents both harnesses and automatic/manual modes', () => {
  const skills = readdirSync(new URL('../skills', import.meta.url));
  assert.deepEqual(skills, ['collapse']);
  assert.equal(existsSync(new URL('../skills/context-collapse/SKILL.md', import.meta.url)), false);
  const skill = readFileSync(new URL('../skills/collapse/SKILL.md', import.meta.url), 'utf8');
  assert.match(skill, /name: collapse/);
  assert.match(skill, /Automatic:/);
  assert.match(skill, /Manual:/);
  assert.match(skill, /MUST\*\* collapse|MUST collapse/);
  assert.match(skill, /mcp__context-collapse__collapse/);
  assert.match(skill, /end this turn immediately/i);
  assert.match(skill, /minimal visible handoff status line/i);
  assert.match(skill, /Pi handoff/);
  assert.match(skill, /Claude Code handoff/);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(pkg.pi.skills, ['./skills']);
});

test('collapse and context-collapse aliases share the one skill and manual use works below threshold', async () => {
  const b = make(20), h = mock(b, 1000);
  h.ctx.waitForIdle = async () => {};
  assert.equal(typeof h.commands.collapse.handler, 'function');
  assert.equal(typeof h.commands['context-collapse'].handler, 'function');
  await h.commands.collapse.handler('continue tests', h.ctx);
  await h.commands['context-collapse'].handler('', h.ctx);
  assert.deepEqual(h.sent, [
    { msg: '/skill:collapse continue tests', options: { expandPromptTemplates: true } },
    { msg: '/skill:collapse', options: { expandPromptTemplates: true } },
  ]);
  const preview = await h.tools.collapse.execute('p', { preview: true }, null, null, h.ctx);
  assert.equal(preview.details.available, true);
  const req = await h.tools.collapse.execute('c', { throughEventId: preview.details.throughEventId, summary: 'manual' }, null, null, h.ctx);
  assert.equal(req.details.status, 'requested');
});

test('threshold gating blocks a whole tool batch, bounds to two model rounds, and resets on input', () => {
  const b = make(20), h = mock(b, 170000);
  const block = () => h.handlers.tool_call({ toolName: 'bash' }, h.ctx);
  // All calls in one assistant batch are blocked; none execute.
  for (let i = 0; i < 6; i++) {
    const out = block();
    assert.equal(out.block, true);
    assert.match(out.reason, /MUST follow the collapse skill/);
    assert.match(out.reason, /throughEventId e10/);
    assert.match(out.reason, /Native compaction remains available/);
  }
  // Next model step: context runs before the request, a second round is blocked.
  assert.match(h.handlers.context({ messages: [] }, h.ctx).messages[0].content, /Threshold reached/);
  assert.equal(block().block, true);
  // Third model step releases to the native safety fallback.
  h.handlers.context({ messages: [] }, h.ctx);
  assert.equal(block(), undefined);
  assert.equal(block(), undefined);
  // A fresh user task resets the bounded epoch.
  h.handlers.input({ type: 'input', text: '/new' }, h.ctx);
  assert.equal(block().block, true);
});

test('enforcement only activates with eligible history and never blocks collapse or retrieve', () => {
  const short = make(11), hs = mock(short, 170000);
  assert.equal(hs.handlers.tool_call({ toolName: 'bash' }, hs.ctx), undefined);
  const b = make(20), h = mock(b, 170000);
  assert.equal(h.handlers.tool_call({ toolName: 'collapse' }, h.ctx), undefined);
  assert.equal(h.handlers.tool_call({ toolName: 'retrieve' }, h.ctx), undefined);
  assert.equal(h.handlers.tool_call({ toolName: 'bash' }, h.ctx).block, true);
});

test('agent_before_settle nudges at most once per threshold epoch and after a successful collapse', async () => {
  const b = make(20), h = mock(b, 170000);
  assert.equal(h.handlers.agent_before_settle({ outcome: 'aborted' }, h.ctx), undefined);
  assert.deepEqual(h.handlers.agent_before_settle({ outcome: 'completed' }, h.ctx), { continue: true });
  assert.equal(h.handlers.agent_before_settle({ outcome: 'completed' }, h.ctx), undefined);
  // Fresh input resets the epoch.
  h.handlers.input({}, h.ctx);
  assert.deepEqual(h.handlers.agent_before_settle({ outcome: 'completed' }, h.ctx), { continue: true });
  // A committed collapse also starts a new epoch.
  const preview = await h.tools.collapse.execute('p', { preview: true }, null, null, h.ctx);
  const req = await h.tools.collapse.execute('c', { throughEventId: preview.details.throughEventId, summary: 'one' }, null, null, h.ctx);
  const out = h.handlers.turn_end({ outcome: 'completed', toolResults: [{ toolName: 'collapse', details: req.details }], entries: [] }, h.ctx);
  persistDrafts(b, out.entries);
  b.push(...make(20, 100));
  assert.deepEqual(h.handlers.agent_before_settle({ outcome: 'completed' }, h.ctx), { continue: true });
});

test('automatic applies are capped per threshold epoch and input starts a new epoch', async () => {
  const b = make(20), h = mock(b, 170000);
  for (let cycle = 0; cycle < 2; cycle++) {
    const preview = await h.tools.collapse.execute('p', { preview: true }, null, null, h.ctx);
    const req = await h.tools.collapse.execute('c', { throughEventId: preview.details.throughEventId, summary: `cycle ${cycle}` }, null, null, h.ctx);
    const out = h.handlers.turn_end({ outcome: 'completed', toolResults: [{ toolName: 'collapse', details: req.details }], entries: [] }, h.ctx);
    persistDrafts(b, out.entries);
    b.push(...make(20, 100 + cycle * 20));
  }
  assert.equal(h.handlers.tool_call({ toolName: 'bash' }, h.ctx), undefined);
  assert.equal(h.handlers.agent_before_settle({ outcome: 'completed' }, h.ctx), undefined);
  h.handlers.input({}, h.ctx);
  assert.equal(h.handlers.tool_call({ toolName: 'bash' }, h.ctx).block, true);
});

test('pending collapse blocks sibling tools in the same batch, then commit releases the lock', async () => {
  const b = make(25), h = mock(b, 1000);
  const req = await h.tools.collapse.execute('c', { throughEventId: 'e15', summary: 'pending' }, null, null, h.ctx);
  assert.equal(req.details.status, 'requested');
  const sibling = h.handlers.tool_call({ toolName: 'bash' }, h.ctx);
  assert.equal(sibling.block, true);
  assert.match(sibling.reason, /already pending in this tool batch/);
  assert.equal(h.handlers.tool_call({ toolName: 'retrieve' }, h.ctx), undefined);
  assert.equal((await h.tools.collapse.execute('c2', { throughEventId: 'e15', summary: 'again' }, null, null, h.ctx)).details.status, 'pending');
  const out = h.handlers.turn_end({ outcome: 'completed', toolResults: [{ toolName: 'collapse', details: req.details }], entries: [] }, h.ctx);
  persistDrafts(b, out.entries);
  assert.equal(h.handlers.tool_call({ toolName: 'bash' }, h.ctx), undefined);
});

test('commit rejects malformed or duplicate requests without mutating history', async () => {
  const b = make(20), h = mock(b, 1000);
  const req = await h.tools.collapse.execute('c', { throughEventId: 'e10', summary: 'x' }, null, null, h.ctx);
  const dup = h.handlers.turn_end({ outcome: 'completed', toolResults: [
    { toolName: 'collapse', details: req.details }, { toolName: 'collapse', details: req.details },
  ], entries: [] }, h.ctx);
  assert.match(dup.entries.at(-1).content, /exactly one collapse/);
  assert.equal(dup.continue, undefined);
  assert.equal(b.length, 20);
  // A failed request after tampering does not silently apply.
  const fresh = mock(make(20), 1000);
  const req2 = await fresh.tools.collapse.execute('c', { throughEventId: 'e10', summary: 'x' }, null, null, fresh.ctx);
  fresh.ctx.sessionManager.getBranch().reverse();
  const failed = fresh.handlers.turn_end({ outcome: 'completed', toolResults: [{ toolName: 'collapse', details: req2.details }], entries: [] }, fresh.ctx);
  assert.match(failed.entries.at(-1).content, /Collapse not applied/);
  assert.equal(failed.continue, undefined);
});

test('summary protocol and batch results support user-message tool result records', () => {
  assert.equal(isCollapseSummary(`${SUMMARY_PREFIX}\nContext collapse e1. Archived 10 events (e1 through e10). Use retrieve`), true);
  assert.equal(isCollapseSummary('normal user message'), false);
  assert.equal(collapseContent({ anchorId: 'e1', ids: ['e1', 'e2'], throughId: 'e2' }, ' body '), `${SUMMARY_PREFIX}\nContext collapse e1. Archived 2 events (e1 through e2). Use retrieve with collapseId e1 to list exact event IDs; use eventId to recover originals.\n\nbody`);
  const b = make(20);
  b[9] = { type: 'message', id: 'e10', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'a' }] } };
  b[10] = { type: 'message', id: 'e11', message: { role: 'user', content: [], toolResults: [{ toolCallId: 'a' }] } };
  const s = state(b, b);
  assert.equal(plan(s).throughId, 'e9');
  assert.equal(plan(s, 'e10').throughId, 'e9');
  assert.throws(() => plan(s, 'e11'));
  const empty = { type: 'message', id: 'bad', message: { role: 'toolResult', content: [] } };
  const malformed = [empty, ...make(19)];
  const s2 = state(malformed, malformed);
  assert.equal(plan(s2), null);
});

test('thresholdsFromLimit validates inputs and matches Pi thresholds', () => {
  assert.equal(thresholdsFromLimit(0, 1), null);
  assert.equal(thresholdsFromLimit(100, -1), null);
  assert.equal(thresholdsFromLimit(100, 1, false).enabled, false);
  const t = thresholdsFromLimit(100000, 82000);
  assert.deepEqual(t, { used: 82000, limit: 100000, fraction: 0.82, action: 85000, warning: 80000, enabled: true });
});
