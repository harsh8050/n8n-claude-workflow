// n8n Code node: "Parse & Guard Claude Response"  (mode: Run Once for Each Item)
// Never trusts the response blindly:
//  1. checks stop_reason (refusal / max_tokens) before reading content
//  2. reads only `text` blocks (responses can also contain thinking blocks)
//  3. JSON.parse + validates enums/types again (defence in depth)
//  4. applies business guardrails (low confidence => human review, never auto-reply)
// Output: { ok: true, ticket, triage, meta }  or  { ok: false, reason, ticket, ... }

const res = $input.item.json;
const { ticket, config } = $('Build Claude Request').item.json;

const fail = (reason, extra = {}) => ({ json: { ok: false, reason, ticket, ...extra } });

if (res.stop_reason === 'refusal') {
  return fail('claude_refusal', { details: res.stop_details || null });
}
if (res.stop_reason === 'max_tokens') {
  return fail('max_tokens_reached', { hint: 'Increase max_tokens in the Config node' });
}

const text = (Array.isArray(res.content) ? res.content : [])
  .filter((b) => b && b.type === 'text')
  .map((b) => b.text)
  .join('');

let triage;
try {
  triage = JSON.parse(text);
} catch (e) {
  return fail('invalid_json', { raw: String(text).slice(0, 500) });
}

const ENUMS = {
  category: ['billing', 'technical_support', 'sales_lead', 'account', 'feedback', 'spam', 'other'],
  priority: ['low', 'medium', 'high', 'urgent'],
  sentiment: ['positive', 'neutral', 'negative', 'angry'],
  route: ['urgent_escalation', 'sales_pipeline', 'support_queue', 'auto_reply', 'discard'],
};
const problems = [];
for (const [field, allowed] of Object.entries(ENUMS)) {
  if (!allowed.includes(triage[field])) problems.push(`${field}=${JSON.stringify(triage[field])}`);
}
if (typeof triage.confidence !== 'number' || triage.confidence < 0 || triage.confidence > 1) {
  problems.push(`confidence=${JSON.stringify(triage.confidence)}`);
}
if (typeof triage.needs_human_review !== 'boolean') problems.push('needs_human_review');
if (problems.length) return fail('schema_violation', { problems, triage });

// --- Business guardrails -------------------------------------------------------
const guardrails = [];
if (triage.confidence < config.min_confidence && !triage.needs_human_review) {
  triage.needs_human_review = true;
  guardrails.push(`confidence ${triage.confidence} < ${config.min_confidence} -> human review`);
}
if (triage.route === 'auto_reply' && triage.needs_human_review) {
  triage.route = 'support_queue';
  guardrails.push('auto_reply blocked because human review is required -> support_queue');
}

// --- Observability -------------------------------------------------------------
// Prices are USD per 1M tokens for claude-opus-5-5. Update if you change the model.
const PRICE = { input: 4, output: 20, cache_read: 0.2 };
const u = res.usage || {};
const est_cost_usd =
  ((u.input_tokens || 0) * PRICE.input +
    (u.output_tokens || 0) * PRICE.output +
    (u.cache_read_input_tokens || 0) * PRICE.cache_read) / 1e6;

return {
  json: {
    ok: true,
    ticket,
    triage,
    guardrails,
    meta: {
      message_id: res.id,
      model: res.model,
      usage: u,
      est_cost_usd: Number(est_cost_usd.toFixed(6)),
    },
  },
};
