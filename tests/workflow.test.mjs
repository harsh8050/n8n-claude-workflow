// Offline tests: no n8n, no API key, no network.
// Runs each Code node exactly as n8n would (with mocked $input / $()) and checks the
// workflow graph is wired correctly.   Run:  node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wf = JSON.parse(readFileSync(join(root, 'workflows', 'claude-ticket-triage.json'), 'utf8'));
const errWf = JSON.parse(readFileSync(join(root, 'workflows', 'error-alerts.json'), 'utf8'));
const byName = Object.fromEntries(wf.nodes.map((n) => [n.name, n]));

/** Execute an n8n Code node (Run Once for Each Item) with mocked globals. */
function runCodeNode(nodeName, inputJson, otherNodes = {}) {
  const js = byName[nodeName].parameters.jsCode;
  const $input = { item: { json: inputJson } };
  const $ = (name) => {
    if (!(name in otherNodes)) throw new Error(`test did not mock node "${name}"`);
    return { item: { json: otherNodes[name] } };
  };
  return new Function('$input', '$', js)($input, $).json;
}

const CONFIG = { model: 'claude-opus-5-5', max_tokens: 8000, effort: 'low', max_input_chars: 20000, min_confidence: 0.7 };
const samples = JSON.parse(readFileSync(join(root, 'samples', 'tickets.json'), 'utf8'));

function claudeResponse(triage, overrides = {}) {
  return {
    id: 'msg_test', model: 'claude-opus-5-5', stop_reason: 'end_turn',
    content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(triage) }],
    usage: { input_tokens: 600, output_tokens: 250 },
    ...overrides,
  };
}
const GOOD = {
  category: 'technical_support', priority: 'urgent', sentiment: 'angry', language: 'en',
  customer_name: 'Marie', summary: 'Production checkout is down.', action_items: ['Page on-call'],
  route: 'urgent_escalation', needs_human_review: true, confidence: 0.93, suggested_reply: 'We are on it.',
};

// ---------------------------------------------------------------- graph checks
test('every connection points at a node that exists', () => {
  for (const w of [wf, errWf]) {
    const names = new Set(w.nodes.map((n) => n.name));
    for (const [from, c] of Object.entries(w.connections)) {
      assert.ok(names.has(from), `unknown source ${from}`);
      for (const branch of c.main) for (const l of branch) assert.ok(names.has(l.node), `unknown target ${l.node}`);
    }
  }
});

test('every node except the trigger has an incoming connection', () => {
  const targets = new Set(Object.values(wf.connections).flatMap((c) => c.main.flat().map((l) => l.node)));
  for (const n of wf.nodes) if (n.type !== 'n8n-nodes-base.webhook') assert.ok(targets.has(n.name), `${n.name} is orphaned`);
});

test('Claude HTTP node retries and has an error branch', () => {
  const h = byName['Claude: Messages API'];
  assert.equal(h.retryOnFail, true);
  assert.equal(h.maxTries, 3);
  assert.equal(h.onError, 'continueErrorOutput');
  assert.equal(wf.connections['Claude: Messages API'].main.length, 2);
  assert.equal(h.parameters.url, 'https://api.anthropic.com/v1/messages');
});

test('no API key is hard-coded anywhere', () => {
  const raw = readFileSync(join(root, 'workflows', 'claude-ticket-triage.json'), 'utf8');
  assert.ok(!/sk-ant-/.test(raw));
});

// ---------------------------------------------------------------- validate node
test('validate: accepts every sample ticket', () => {
  for (const s of samples) {
    const out = runCodeNode('Validate & Normalize Input', { body: s.payload, ...CONFIG });
    assert.equal(out.valid, true, `${s.name}: ${out.errors}`);
    assert.ok(out.ticket.ticket_id);
  }
});

test('validate: rejects missing message, bad email, oversized input', () => {
  assert.equal(runCodeNode('Validate & Normalize Input', { body: { from: 'a@b.co' }, ...CONFIG }).valid, false);
  assert.equal(runCodeNode('Validate & Normalize Input', { body: { message: 'hi', from: 'nope' }, ...CONFIG }).valid, false);
  const big = runCodeNode('Validate & Normalize Input', { body: { message: 'x'.repeat(20001) }, ...CONFIG });
  assert.equal(big.valid, false);
  assert.match(big.errors[0], /limit is 20000/);
});

// ---------------------------------------------------------------- build node
test('build: request uses structured outputs, effort and fallbacks', () => {
  const v = runCodeNode('Validate & Normalize Input', { body: samples[0].payload, ...CONFIG });
  const { claude_request: r } = runCodeNode('Build Claude Request', v);
  assert.equal(r.model, 'claude-opus-5-5');
  assert.equal(r.output_config.effort, 'low');
  assert.equal(r.output_config.format.type, 'json_schema');
  assert.equal(r.output_config.format.schema.additionalProperties, false);
  assert.equal(r.fallbacks, 'default');
  assert.ok(!('temperature' in r), 'temperature is rejected by current models');
  assert.ok(!('thinking' in r), 'thinking is always on for this model; do not disable it');
  assert.match(r.messages[0].content, /<message>[\s\S]+<\/message>/);
});

// ---------------------------------------------------------------- parse node
const ctx = (cfg = CONFIG) => ({ 'Build Claude Request': { ticket: { ticket_id: 't1' }, config: cfg } });

test('parse: happy path returns triage + cost', () => {
  const out = runCodeNode('Parse & Guard Response', claudeResponse(GOOD), ctx());
  assert.equal(out.ok, true);
  assert.equal(out.triage.route, 'urgent_escalation');
  assert.equal(out.meta.est_cost_usd, (600 * 4 + 250 * 20) / 1e6);
});

test('parse: refusal and max_tokens are caught before reading content', () => {
  assert.equal(runCodeNode('Parse & Guard Response', claudeResponse(GOOD, { stop_reason: 'refusal' }), ctx()).reason, 'claude_refusal');
  assert.equal(runCodeNode('Parse & Guard Response', claudeResponse(GOOD, { stop_reason: 'max_tokens' }), ctx()).reason, 'max_tokens_reached');
});

test('parse: invalid JSON and schema violations go to fallback', () => {
  const bad = claudeResponse(GOOD, { content: [{ type: 'text', text: 'not json' }] });
  assert.equal(runCodeNode('Parse & Guard Response', bad, ctx()).reason, 'invalid_json');
  const wrong = claudeResponse({ ...GOOD, route: 'delete_database' });
  const out = runCodeNode('Parse & Guard Response', wrong, ctx());
  assert.equal(out.reason, 'schema_violation');
  assert.match(out.problems[0], /route/);
});

test('parse: low confidence never auto-replies', () => {
  const t = { ...GOOD, route: 'auto_reply', needs_human_review: false, confidence: 0.4 };
  const out = runCodeNode('Parse & Guard Response', claudeResponse(t), ctx());
  assert.equal(out.ok, true);
  assert.equal(out.triage.needs_human_review, true);
  assert.equal(out.triage.route, 'support_queue');
  assert.equal(out.guardrails.length, 2);
});

// ---------------------------------------------------------------- error node
test('format error: maps status codes to actionable hints', () => {
  const out = runCodeNode('Format API Error', { error: { message: '429 - rate_limit_error' } }, ctx());
  assert.equal(out.status, 429);
  assert.match(out.hint, /Rate limited/);
  const out2 = runCodeNode('Format API Error', { error: 'socket hang up' }, ctx());
  assert.equal(out2.status, null);
});
