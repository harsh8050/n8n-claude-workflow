// n8n Code node: "Validate & Normalize Input"  (mode: Run Once for Each Item)
// Input : webhook item, with the Config fields added by the "Config" Set node
// Output: { valid, errors[], ticket{}, config{} }
// Rejects bad payloads BEFORE spending tokens on them.

const src = $input.item.json;
const b = src.body && typeof src.body === 'object' ? src.body : {};
const str = (v) => (typeof v === 'string' ? v.trim() : '');

const config = {
  model: src.model,
  max_tokens: Number(src.max_tokens),
  effort: src.effort,
  max_input_chars: Number(src.max_input_chars),
  min_confidence: Number(src.min_confidence),
};

const message = str(b.message) || str(b.text) || str(b.body);
const subject = str(b.subject);
const from = str(b.from) || str(b.email);
const channel = str(b.channel) || 'webhook';

const errors = [];
if (!message) errors.push('`message` is required');
if (message.length > config.max_input_chars) {
  errors.push(`\`message\` is ${message.length} chars; limit is ${config.max_input_chars}`);
}
if (from && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) errors.push('`from` must be a valid email');

const ticket_id =
  str(b.ticket_id) || `tkt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

return {
  json: {
    valid: errors.length === 0,
    errors,
    config,
    ticket: {
      ticket_id,
      from,
      subject,
      message,
      channel,
      received_at: new Date().toISOString(),
    },
  },
};
