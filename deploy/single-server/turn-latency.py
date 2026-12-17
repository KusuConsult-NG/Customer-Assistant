#!/usr/bin/env python3
"""Where the caller's wait goes, from the api container's voice_local_* log lines (read on stdin).

Reads only; changes nothing. On the server, for the running release and the saved logs of earlier ones:

  cd /opt/customer-assistant/deploy/single-server
  { zcat logs/*-api.log.gz; sudo docker logs ace-api-1 2>&1; } | python3 turn-latency.py

Per reply (voice_local_turn) it adds the lookups (voice_local_tool) and the line's own
early search (voice_local_prefetched_search) logged in that call since the previous reply.
The caller's silence after they stop talking is endpoint_ms + first_audio_ms.
"""
import json, re, sys
from collections import defaultdict

ANSI = re.compile(r"\x1b\[[0-9;]*m")
LINE = re.compile(r"(voice_local_(?:turn|tool|prefetched_search|model_round)) uuid=(\S+) (\{.*\})\s*$")
SKIPPED = re.compile(r"voice_local_second_trip_skipped uuid=")

turns = []
rounds = []
skipped = 0
pending = defaultdict(lambda: {"tools": [], "prefetch": None})
for raw in sys.stdin:
    clean = ANSI.sub("", raw)
    if SKIPPED.search(clean):
        skipped += 1
        continue
    m = LINE.search(clean)
    if not m:
        continue
    event, uuid, body = m.groups()
    try:
        d = json.loads(body)
    except ValueError:
        continue
    p = pending[uuid]
    if event == "voice_local_model_round":
        rounds.append(d)
    elif event == "voice_local_tool":
        p["tools"].append(d)
    elif event == "voice_local_prefetched_search":
        p["prefetch"] = d
    else:
        d["_tools"], d["_prefetch"] = p["tools"], p["prefetch"]
        pending[uuid] = {"tools": [], "prefetch": None}
        turns.append(d)


def pct(xs, q):
    xs = sorted(x for x in xs if isinstance(x, (int, float)))
    if not xs:
        return None
    return xs[min(len(xs) - 1, int(round(q * (len(xs) - 1))))]


def row(name, xs):
    n = len([x for x in xs if isinstance(x, (int, float))])
    if not n:
        return f"  {name:<40} (none)"
    return f"  {name:<40} n={n:<5} median={pct(xs, .5):>6} ms   p90={pct(xs, .9):>6} ms"


def report(title, ts):
    print(f"\n== {title}: {len(ts)} replies")
    if not ts:
        return
    get = lambda k: [t.get(k) for t in ts]
    print(row("endpoint_ms (deciding they stopped)", get("endpoint_ms")))
    print(row("model_ms (model's first words)", get("model_ms")))
    print(row("first_audio_ms (first reply sound)", get("first_audio_ms")))
    print(row("filler_ms (filler played)", get("filler_ms")))
    print(row("spitch_first_chunk_ms", get("spitch_first_chunk_ms")))
    total = [t["endpoint_ms"] + t["first_audio_ms"] for t in ts
             if isinstance(t.get("endpoint_ms"), (int, float)) and isinstance(t.get("first_audio_ms"), (int, float))]
    print(row("CALLER SILENCE (endpoint+first_audio)", total))
    lookups = [sum(x.get("ms", 0) for x in t["_tools"] if x.get("tool") == "search-knowledge")
               for t in ts if any(x.get("tool") == "search-knowledge" for x in t["_tools"])]
    print(row("lookup time per reply", lookups))
    ended = defaultdict(int)
    for t in ts:
        ended[t.get("ended_by")] += 1
    print("  turn ended by: " + ", ".join(f"{k}={v}" for k, v in sorted(ended.items(), key=lambda kv: -kv[1])))
    cached = sum(1 for t in ts if t.get("cached"))
    print(f"  first clip from disk: {cached}/{len(ts)}")


searched = [t for t in turns if any(x.get("tool") == "search-knowledge" for x in t["_tools"])]
other_tools = [t for t in turns if t["_tools"] and t not in searched]
plain = [t for t in turns if not t["_tools"]]
print(f"Replies found: {len(turns)} in {len(pending)} calls")
report("All replies", turns)
report("Replies with a knowledge-base lookup", searched)
report("Replies with other tools only", other_tools)
report("Replies with no tool", plain)

pre = [t["_prefetch"] for t in turns if t["_prefetch"]]
if pre:
    found = sum(1 for p in pre if p.get("found"))
    timed = sum(1 for p in pre if p.get("timedOut"))
    again = sum(1 for t in turns if t["_prefetch"] and t["_prefetch"].get("found")
                and any(x.get("tool") == "search-knowledge" for x in t["_tools"]))
    print(f"\n== Early search: {len(pre)} runs, found={found}, timed out={timed}, "
          f"model searched again although it found something={again}")
    print(row("early search time", [p.get("ms") for p in pre]))

tools = defaultdict(list)
for t in turns:
    for x in t["_tools"]:
        tools[x.get("tool")].append(x.get("ms"))
if tools:
    print("\n== Each tool call")
    for name, ms in sorted(tools.items(), key=lambda kv: -len(kv[1])):
        print(row(str(name), ms))
per_reply = [len(t["_tools"]) for t in turns if t["_tools"]]
if per_reply:
    print(f"  tool calls per reply that used tools: median={pct(per_reply, .5)} max={max(per_reply)}")

if rounds:
    print(f"\n== Requests to the model (voice_local_model_round, from 17 Dec 2026 releases): {len(rounds)}")
    by = defaultdict(list)
    for r in rounds:
        by[min(r.get("round", 0), 2)].append(r)
    for i in sorted(by):
        rs = by[i]
        label = "first request of a reply" if i == 0 else ("second request" if i == 1 else "third or later")
        print(f"  {label}: {len(rs)}")
        print(row("    answered at all (first_event_ms)", [r.get("first_event_ms") for r in rs]))
        print(row("    first words (first_text_ms)", [r.get("first_text_ms") for r in rs]))
        print(row("    whole request (end_ms)", [r.get("end_ms") for r in rs]))
    first = by.get(0, [])
    with_tools = [r for r in first if r.get("tools")]
    if with_tools:
        silent = [r for r in with_tools if not r.get("text_chars")]
        before = [r for r in with_tools if r.get("text_chars") and r.get("first_text_ms") is not None
                  and (r.get("tools_ms") is None or r["first_text_ms"] <= r["tools_ms"])]
        only_profile = [r for r in with_tools if set(r["tools"]) == {"update-caller-profile"}]
        print(f"  first requests that called a tool: {len(with_tools)}; said nothing and only called tools: {len(silent)}; "
              f"spoke before the tool: {len(before)}; only saved the profile: {len(only_profile)} "
              f"(of which silent: {len([r for r in only_profile if not r.get('text_chars')])})")
    print(f"  second request skipped (spoke and saved in one): {skipped}")
