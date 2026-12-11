// n8n Code node: "Format API Error"  (mode: Run Once for Each Item)
// Receives the HTTP Request node's ERROR output (after its 3 automatic retries failed).
// Turns it into a clean, logged record so the ticket goes to a human instead of being lost.

const item = $input.item.json;
const { ticket } = $('Build Claude Request').item.json;
const err = item.error ?? item;

let detail;
if (typeof err === 'string') detail = err;
else detail = err.message || err.description || JSON.stringify(err);

// Common Anthropic API status codes -> human-readable next step
const HINTS = {
  400: 'Bad request: check the request body / model name in Config',
  401: 'Invalid API key: check the "Anthropic API Key" credential',
  403: 'Key lacks permission for this model or feature',
  413: 'Request too large: lower max_input_chars in Config',
  429: 'Rate limited: lower concurrency or raise your Anthropic rate limit',
  500: 'Anthropic server error: retried automatically, safe to replay later',
  529: 'Anthropic overloaded: retried automatically, safe to replay later',
};
const statusMatch = String(detail).match(/\b(4\d\d|5\d\d)\b/);
const status = statusMatch ? Number(statusMatch[1]) : null;

return {
  json: {
    ok: false,
    reason: 'anthropic_api_error',
    status,
    hint: (status && HINTS[status]) || 'See n8n execution log for details',
    detail: String(detail).slice(0, 500),
    ticket,
  },
};
