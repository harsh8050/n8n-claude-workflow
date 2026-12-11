# n8n + Claude (Anthropic): AI Ticket Triage, Production-Style

[![tests](https://github.com/harsh8050/n8n-claude-workflow/actions/workflows/test.yml/badge.svg)](https://github.com/harsh8050/n8n-claude-workflow/actions/workflows/test.yml)

An **importable n8n workflow** that connects to the **Anthropic Claude API**. It turns any inbound message
(email, form, chat) into a **validated, structured decision**, then routes it automatically.

This is a hands-on example of the three things an n8n ↔ Anthropic integration needs:

| Requirement | How this example does it |
|---|---|
| **Set up the connection** | Native n8n HTTP Request node → `POST /v1/messages`. The API key lives in an n8n *Header Auth* credential and is never stored in the workflow JSON. |
| **Test the integration** | 12 offline unit tests run every Code node exactly as n8n does, with no API key needed and CI on every push. `send_samples.py` sends 5 realistic tickets end-to-end and prints a scorecard. |
| **Reliable data flow** | Input validation, **structured outputs** (JSON schema enforced by the API), retries, a stop-reason check, schema re-validation, confidence guardrails, an error branch, a global error workflow, and a human-review fallback. **No ticket is ever silently dropped.** |

---

## Flow

```mermaid
flowchart LR
    A[Webhook<br/>new ticket] --> B[Config]
    B --> C[Validate &<br/>Normalize]
    C -->|invalid| X[400 + reasons]
    C -->|valid| D[Build Claude<br/>Request]
    D --> E[Claude<br/>Messages API<br/>retry x3]
    E -->|success| F[Parse & Guard<br/>stop_reason, JSON,<br/>schema, confidence]
    E -->|API error| G[Format API Error<br/>actionable hint]
    F -->|ok| H{Route}
    F -->|refusal / bad JSON /<br/>schema violation| HR[Human Review Queue<br/>202]
    G --> HR
    H --> U[Urgent → Slack/PagerDuty]
    H --> S[Sales → CRM]
    H --> R[Auto-reply → Email]
    H --> Q[Support → Helpdesk]
    H --> Z[Discard → log]
    U & S & R & Q & Z --> OK[200 + triage JSON]
```

### Example output (`200`)

```json
{
  "ok": true,
  "ticket": { "ticket_id": "tkt_m4x...", "from": "marie.dubois@example.com", "subject": "URGENT - checkout down since 9am", "channel": "email" },
  "triage": {
    "category": "technical_support",
    "priority": "urgent",
    "sentiment": "angry",
    "language": "en",
    "customer_name": "Marie",
    "summary": "Checkout has returned 500 errors since 9am, causing lost orders; customer threatens to cancel.",
    "action_items": ["Page on-call engineer", "Post status update", "Account manager follow-up"],
    "route": "urgent_escalation",
    "needs_human_review": true,
    "confidence": 0.95,
    "suggested_reply": "Hi Marie, I'm sorry. Our engineering team is investigating the checkout errors right now..."
  },
  "guardrails": [],
  "meta": { "message_id": "msg_...", "model": "claude-opus-5-5", "usage": { "input_tokens": 612, "output_tokens": 240 }, "est_cost_usd": 0.007248 },
  "destination": "urgent_escalation"
}
```
*(Illustrative. Your exact wording will differ.)*

---

## Quick start (about 5 minutes)

1. **Run n8n** (skip this step if you already have n8n Cloud or a self-hosted instance):
   ```bash
   docker compose up -d        # → http://localhost:5678
   ```
2. **Import** `workflows/claude-ticket-triage.json` (and optionally `workflows/error-alerts.json`):
   *Workflows → Import from File*.
3. **Add the credential.** Open the **Claude: Messages API** node → Credential → *Create new* → **Header Auth**:
   - Name: `x-api-key`
   - Value: your Anthropic API key from <https://console.anthropic.com>
4. *(Optional)* Open **Workflow settings → Error workflow** and select *Claude Triage – Error Alerts*.
5. Click **Test workflow** (or activate it), then run:
   ```bash
   python scripts/send_samples.py --test     # use without --test once the workflow is active
   ```
   ```
   [PASS] urgent outage                 HTTP 200   3120 ms  route=urgent_escalation  priority=urgent  conf=0.95
   [PASS] sales lead (French)           HTTP 200   2870 ms  route=sales_pipeline     priority=medium  conf=0.92
   ...
   ```
   Or use curl:
   ```bash
   curl -X POST http://localhost:5678/webhook/claude-triage \
     -H "Content-Type: application/json" \
     -d '{"from":"sam@example.com","subject":"Invoices","message":"Where can I download last year invoices?"}'
   ```

## Configuration (the **Config** node)

| Field | Default | Meaning |
|---|---|---|
| `model` | `claude-opus-5-5` | Any current Claude model ID. If you change it, update the prices in *Parse & Guard*. |
| `effort` | `low` | `low` is fast and cheap for triage. Use `medium`/`high` for harder reasoning tasks. |
| `max_tokens` | `8000` | Output ceiling. A `max_tokens` stop is caught and sent to human review. |
| `max_input_chars` | `20000` | Oversized payloads are rejected before spending tokens. |
| `min_confidence` | `0.7` | Below this, the ticket is forced to human review and auto-reply is blocked. |

## Reliability design (what usually breaks in n8n + LLM workflows, and how it's handled)

| Failure | Handling |
|---|---|
| Malformed / empty / huge payload | Rejected in **Validate** with a 400 and clear reasons. No tokens are spent. |
| 429 rate limit, 5xx, 529 overloaded, timeouts | HTTP node **retries 3×** (3 s apart), then goes to the **error branch**. That branch returns a status-specific hint (e.g. *"401 → check the credential"*) and queues the ticket for a human. |
| Model returns prose instead of JSON | Prevented by **structured outputs** (`output_config.format` + JSON schema). It is also re-validated in code as defence in depth. |
| Safety refusal / truncated output | `stop_reason` is checked *before* the content is read. The ticket goes to the fallback queue. **Server-side fallbacks** (`fallbacks: "default"`) re-route declined requests first. |
| Hallucinated enum value (e.g. `route: "delete_database"`) | Caught as a `schema_violation` and sent to human review. |
| Over-confident automation | Low confidence forces `needs_human_review`, and an auto-reply is never sent when review is required. |
| Prompt injection inside the ticket | The ticket is wrapped in tags and the system prompt treats it as data. The sample set includes an injection attempt. |
| Unexpected crash anywhere | The **Error Alerts** workflow posts the node name, the error and a link to the execution. |
| Cost visibility | Every response carries `usage` and `est_cost_usd`, ready to log to Sheets or a database. |

## Adapting it to your workflow

- **Different input** (Gmail, Typeform, Intercom, Zendesk, Shopify…): replace the Webhook node and map fields to `message`, `subject` and `from`.
- **Different task** (extract invoice fields, qualify leads, summarize calls, tag CRM records): edit `SYSTEM_PROMPT` and `TRIAGE_SCHEMA` in *Build Claude Request*. The guardrails and error handling stay the same.
- **Real destinations:** each `(swap in)` Set node marks where a Slack, HubSpot, Gmail or Zendesk node goes.

## Developing

Code-node source lives in `src/code-nodes/*.js`, so it can be reviewed, diffed and tested like normal code.

```bash
node scripts/build-workflows.mjs   # regenerate workflows/*.json from src/
node --test                        # 12 offline tests (Node 18+), no API key needed
```

```
├── workflows/                 importable n8n JSON (generated)
├── src/code-nodes/            JS for each n8n Code node
├── scripts/build-workflows.mjs
├── scripts/send_samples.py    end-to-end smoke test against a live n8n
├── samples/tickets.json       5 realistic tickets (EN/FR, spam + prompt injection)
├── tests/workflow.test.mjs
└── docker-compose.yml
```
