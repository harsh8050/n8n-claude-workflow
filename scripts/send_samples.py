"""Send the sample tickets to the running n8n webhook and print a scorecard.

Usage:
    python scripts/send_samples.py                      # production webhook (workflow active)
    python scripts/send_samples.py --test               # test webhook (after "Listen for test event")
    python scripts/send_samples.py --url http://host:5678/webhook/claude-triage

Standard library only, no installs needed.
"""
import argparse
import json
import pathlib
import time
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent


def post(url: str, payload: dict) -> tuple[int, dict]:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        body = e.read()
        try:
            return e.code, json.loads(body)
        except ValueError:
            return e.code, {"raw": body.decode(errors="replace")}


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--url", default=None)
    p.add_argument("--test", action="store_true", help="use /webhook-test/ path")
    args = p.parse_args()
    url = args.url or f"http://localhost:5678/{'webhook-test' if args.test else 'webhook'}/claude-triage"

    samples = json.loads((ROOT / "samples" / "tickets.json").read_text(encoding="utf-8"))
    passed = 0
    total_cost = 0.0
    print(f"POST {url}\n")
    for s in samples:
        t0 = time.perf_counter()
        status, body = post(url, s["payload"])
        ms = int((time.perf_counter() - t0) * 1000)
        triage = body.get("triage", {})
        route = triage.get("route") or body.get("destination") or body.get("reason")
        ok = route == s["expect_route"]
        passed += ok
        total_cost += body.get("meta", {}).get("est_cost_usd", 0) or 0
        print(f"[{'PASS' if ok else 'CHECK'}] {s['name']:<28} HTTP {status}  {ms:>5} ms  "
              f"route={route}  priority={triage.get('priority')}  conf={triage.get('confidence')}")
        if triage.get("summary"):
            print(f"        summary: {triage['summary']}")
    print(f"\n{passed}/{len(samples)} routed as expected · est. total cost ${total_cost:.4f}")


if __name__ == "__main__":
    main()
