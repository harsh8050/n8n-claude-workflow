// Builds the importable n8n workflow JSON files from the Code-node sources in src/code-nodes.
// Keeping node code in real .js files means it can be diffed, reviewed and unit-tested.
//   node scripts/build-workflows.mjs
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const code = (f) => readFileSync(join(root, 'src', 'code-nodes', f), 'utf8');
let idSeq = 0;
const id = (p) => `${p}-0000-4000-8000-${String(++idSeq).padStart(12, '0')}`;

const node = (name, type, typeVersion, position, parameters, extra = {}) => ({
  parameters, id: id('a1b2c3d4'), name, type, typeVersion, position, ...extra,
});
const codeNode = (name, file, position) =>
  node(name, 'n8n-nodes-base.code', 2, position, { mode: 'runOnceForEachItem', jsCode: code(file) });
const setNode = (name, position, fields) =>
  node(name, 'n8n-nodes-base.set', 3.4, position, {
    mode: 'manual',
    assignments: {
      assignments: fields.map(([n, v, t = 'string']) => ({ id: id('f1e2d3c4'), name: n, value: v, type: t })),
    },
    includeOtherFields: true,
    options: {},
  });
const respond = (name, position, code) =>
  node(name, 'n8n-nodes-base.respondToWebhook', 1.1, position, {
    respondWith: 'json',
    responseBody: '={{ JSON.stringify($json, null, 2) }}',
    options: { responseCode: code },
  });
const cond = (left, operator, right) => ({ id: id('c0ffee00'), leftValue: left, rightValue: right, operator });
const condBlock = (conditions) => ({
  options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
  conditions,
  combinator: 'and',
});
const isTrue = (expr) => condBlock([cond(expr, { type: 'boolean', operation: 'true', singleValue: true }, '')]);
const routeRule = (route, key) => ({
  conditions: condBlock([cond('={{ $json.triage.route }}', { type: 'string', operation: 'equals' }, route)]),
  renameOutput: true,
  outputKey: key,
});

// ---------------------------------------------------------------- main workflow
const nodes = [
  node('Webhook: New Ticket', 'n8n-nodes-base.webhook', 2, [0, 300], {
    httpMethod: 'POST', path: 'claude-triage', responseMode: 'responseNode', options: {},
  }, { webhookId: 'b7f6c1e2-5d4a-4c3b-9a8f-1c2d3e4f5a6b' }),
  setNode('Config', [220, 300], [
    ['model', 'claude-opus-5-5'],
    ['max_tokens', 8000, 'number'],
    ['effort', 'low'],
    ['max_input_chars', 20000, 'number'],
    ['min_confidence', 0.7, 'number'],
  ]),
  codeNode('Validate & Normalize Input', '01-validate-input.js', [440, 300]),
  node('Input Valid?', 'n8n-nodes-base.if', 2, [660, 300], { conditions: isTrue('={{ $json.valid }}'), options: {} }),
  respond('Respond 400: Bad Input', [880, 520], 400),
  codeNode('Build Claude Request', '02-build-claude-request.js', [880, 280]),
  node('Claude: Messages API', 'n8n-nodes-base.httpRequest', 4.2, [1100, 280], {
    method: 'POST',
    url: 'https://api.anthropic.com/v1/messages',
    authentication: 'genericCredentialType',
    genericAuthType: 'httpHeaderAuth',
    sendHeaders: true,
    headerParameters: {
      parameters: [
        { name: 'anthropic-version', value: '2026-10-21' },
        { name: 'anthropic-beta', value: 'server-side-fallback-2026-07-01' },
        { name: 'content-type', value: 'application/json' },
      ],
    },
    sendBody: true,
    specifyBody: 'json',
    jsonBody: '={{ JSON.stringify($json.claude_request) }}',
    options: { timeout: 120000 },
  }, {
    retryOnFail: true, maxTries: 3, waitBetweenTries: 3000, onError: 'continueErrorOutput',
    credentials: { httpHeaderAuth: { id: 'REPLACE_WITH_YOUR_CREDENTIAL', name: 'Anthropic API Key' } },
    notes: 'Header Auth credential: Name = x-api-key, Value = your Anthropic API key. Retries 3x on 429/5xx.',
  }),
  codeNode('Parse & Guard Response', '03-parse-claude-response.js', [1320, 200]),
  codeNode('Format API Error', '04-format-api-error.js', [1320, 460]),
  node('Triage OK?', 'n8n-nodes-base.if', 2, [1540, 200], { conditions: isTrue('={{ $json.ok }}'), options: {} }),
  node('Route by Decision', 'n8n-nodes-base.switch', 3, [1760, 100], {
    rules: {
      values: [
        routeRule('urgent_escalation', 'Urgent'),
        routeRule('sales_pipeline', 'Sales'),
        routeRule('auto_reply', 'Auto-reply'),
        routeRule('discard', 'Discard'),
      ],
    },
    options: { fallbackOutput: 'extra', renameFallbackOutput: 'Support queue' },
  }),
  setNode('Urgent → Slack/PagerDuty (swap in)', [2000, -140], [['destination', 'urgent_escalation']]),
  setNode('Sales → CRM (swap in)', [2000, 0], [['destination', 'crm']]),
  setNode('Auto-reply → Email (swap in)', [2000, 140], [['destination', 'email_auto_reply']]),
  setNode('Discard → Log only', [2000, 280], [['destination', 'discarded']]),
  setNode('Support → Helpdesk (swap in)', [2000, 420], [['destination', 'helpdesk_queue']]),
  respond('Respond 200: Triaged', [2240, 140], 200),
  setNode('Fallback → Human Review Queue', [1760, 460], [['destination', 'human_review_queue']]),
  respond('Respond 202: Queued for Human', [2000, 620], 202),
];

const link = (to, index = 0) => ({ node: to, type: 'main', index });
const connections = {
  'Webhook: New Ticket': { main: [[link('Config')]] },
  Config: { main: [[link('Validate & Normalize Input')]] },
  'Validate & Normalize Input': { main: [[link('Input Valid?')]] },
  'Input Valid?': { main: [[link('Build Claude Request')], [link('Respond 400: Bad Input')]] },
  'Build Claude Request': { main: [[link('Claude: Messages API')]] },
  'Claude: Messages API': { main: [[link('Parse & Guard Response')], [link('Format API Error')]] },
  'Parse & Guard Response': { main: [[link('Triage OK?')]] },
  'Format API Error': { main: [[link('Fallback → Human Review Queue')]] },
  'Triage OK?': { main: [[link('Route by Decision')], [link('Fallback → Human Review Queue')]] },
  'Route by Decision': {
    main: [
      [link('Urgent → Slack/PagerDuty (swap in)')],
      [link('Sales → CRM (swap in)')],
      [link('Auto-reply → Email (swap in)')],
      [link('Discard → Log only')],
      [link('Support → Helpdesk (swap in)')],
    ],
  },
  'Urgent → Slack/PagerDuty (swap in)': { main: [[link('Respond 200: Triaged')]] },
  'Sales → CRM (swap in)': { main: [[link('Respond 200: Triaged')]] },
  'Auto-reply → Email (swap in)': { main: [[link('Respond 200: Triaged')]] },
  'Discard → Log only': { main: [[link('Respond 200: Triaged')]] },
  'Support → Helpdesk (swap in)': { main: [[link('Respond 200: Triaged')]] },
  'Fallback → Human Review Queue': { main: [[link('Respond 202: Queued for Human')]] },
};

const main = {
  name: 'Claude AI Ticket Triage (n8n + Anthropic)',
  nodes,
  connections,
  active: false,
  settings: { executionOrder: 'v1', saveManualExecutions: true },
  pinData: {},
  meta: { templateCredsSetupCompleted: false },
};

// ---------------------------------------------------------------- error workflow
idSeq = 100;
const errorWf = {
  name: 'Claude Triage – Error Alerts',
  nodes: [
    node('Error Trigger', 'n8n-nodes-base.errorTrigger', 1, [0, 0], {}),
    node('Build Alert', 'n8n-nodes-base.code', 2, [240, 0], {
      mode: 'runOnceForAllItems',
      jsCode: [
        '// Fires when ANY node in the main workflow crashes unexpectedly.',
        'const e = $input.first().json;',
        'return [{ json: {',
        '  alert: `n8n workflow "${e.workflow?.name}" failed at node "${e.execution?.lastNodeExecuted}"`,',
        '  error: e.execution?.error?.message,',
        '  execution_url: e.execution?.url,',
        '  at: new Date().toISOString(),',
        '} }];',
      ].join('\n'),
    }),
    setNode('Send Alert → Slack/Email (swap in)', [480, 0], [['channel', '#automation-alerts']]),
  ],
  connections: {
    'Error Trigger': { main: [[link('Build Alert')]] },
    'Build Alert': { main: [[link('Send Alert → Slack/Email (swap in)')]] },
  },
  active: false,
  settings: { executionOrder: 'v1' },
  pinData: {},
};

mkdirSync(join(root, 'workflows'), { recursive: true });
writeFileSync(join(root, 'workflows', 'claude-ticket-triage.json'), JSON.stringify(main, null, 2) + '\n');
writeFileSync(join(root, 'workflows', 'error-alerts.json'), JSON.stringify(errorWf, null, 2) + '\n');
console.log('Built workflows/claude-ticket-triage.json and workflows/error-alerts.json');
