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
LINE = re.compile(r"(voice_local_(?:turn|tool|prefetched_search|model_round|smart_turn|hold_check|noise_check)) uuid=(\S+) (\{.*\})\s*$")
SKIPPED = re.compile(r"voice_local_second_trip_skipped uuid=")
SAID_WITH_SAVE = re.compile(r"voice_local_said_with_save uuid=")
# The caller carried on after the line ended their turn (19 Dec 2026: about 30 in one call).
WENT_ON = re.compile(r"voice_local_(continuation|barge_in) uuid=(\S+)(?: (\{.*\})\s*$)?")
UNUSED = re.compile(r"voice_local_early_search_unused uuid=")

turns = []
rounds = []
smart = []
holds = []
noise = []
interruptions = []
skipped = 0
early_unused = 0
said_with_save = 0
pending = defaultdict(lambda: {"tools": [], "prefetch": None})
# Per call, the last Smart Turn verdict not yet followed by anything: a continuation right after it
# means the line ended a turn the caller had not finished.
last_judged = {}
early_ends = []
for raw in sys.stdin:
    clean = ANSI.sub("", raw)
    w = WENT_ON.search(clean)
    if w:
        if w.group(1) == "barge_in" and w.group(3):
            try:
                b = json.loads(w.group(3))
                if "would_hold" in b:
                    interruptions.append(b)
            except ValueError:
                pass
        d = last_judged.pop(w.group(2), None)
        if d is not None and w.group(1) == "continuation":
            early_ends.append(d)
        continue
    if SAID_WITH_SAVE.search(clean):
        said_with_save += 1
        continue
    if SKIPPED.search(clean):
        skipped += 1
        continue
    if UNUSED.search(clean):
        early_unused += 1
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
    elif event == "voice_local_smart_turn":
        smart.append(d)
        last_judged[uuid] = d
    elif event == "voice_local_hold_check":
        holds.append(d)
    elif event == "voice_local_noise_check":
        noise.append((uuid, d))
    elif event == "voice_local_tool":
        p["tools"].append(d)
    elif event == "voice_local_prefetched_search":
        p["prefetch"] = d
    else:
        if event == "voice_local_turn":
            last_judged.pop(uuid, None)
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
    print(f"  spoken from the save's own words (say, from 20 Dec 2026 releases): {said_with_save}")

pre_all = [t["_prefetch"] for t in turns if t.get("_prefetch")]
early = [p for p in pre_all if p.get("early")]
if early or early_unused:
    print(f"\n== Search started at the caller's pause (from 17 Dec 2026 releases): used {len(early)}, "
          f"started but the final question differed {early_unused}")
    print(row("  started before the turn ended by (early_ms)", [p.get("early_ms") for p in early]))
    print(row("  still waited for it after the turn ended (ms)", [p.get("ms") for p in early]))

if smart:
    thr_note = "a turn counts as 'finished' at the threshold (LOCAL_VOICE_SMART_TURN_THRESHOLD, default 0.85)"
    judged = len(smart)
    cut = sum(1 for d in smart if d.get("false_finish"))
    saved = [d.get("saved_ms") for d in smart if d.get("saved_ms") is not None]
    modes = sorted({d.get("mode") for d in smart})
    print(f"\n== Smart Turn ({', '.join(modes)}): {judged} caller turns judged; {thr_note}")
    print(f"  turns where it called a pause finished and the caller went on (would have cut them off): {cut} of {judged}")
    print(f"  turns it called finished at the last pause: {len(saved)} of {judged}")
    print(row("  how much sooner it could have answered (saved_ms)", saved))
    by = defaultdict(list)
    for d in smart:
        by[d.get("ended_by")].append(d.get("saved_ms"))
    for k, xs in sorted(by.items(), key=lambda kv: -len(kv[1])):
        xs2 = [x for x in xs if x is not None]
        print(row(f"    turns recognition ended by {k} ({len(xs)}), saved_ms", xs2))

if early_ends:
    thr = 0.85
    held = [d for d in early_ends if isinstance(d.get("last_p"), (int, float)) and d["last_p"] < thr]
    print(f"\n== Turns the line ended too early (the caller carried on before the reply was heard): {len(early_ends)}")
    print(f"  Smart Turn said 'not finished' (last_p below {thr}) on {len(held)} of them: it would have waited.")
    ps = sorted(d["last_p"] for d in early_ends if isinstance(d.get("last_p"), (int, float)))
    if ps:
        print(f"  its last_p on those turns: median {ps[len(ps) // 2]:.2f}, lowest {ps[0]:.2f}, highest {ps[-1]:.2f}")

# Smart Turn as a veto only ("not finished yet: keep listening"), at several thresholds: how many of the
# early ends above it would have caught, against how many other judged turns it would have held back.
# A held turn waits longer for its reply; by how much depends on how the veto is built, not measured here.
if early_ends and smart:
    early_ids = {id(d) for d in early_ends}
    def scored(ds):
        return [d["last_p"] for d in ds if isinstance(d.get("last_p"), (int, float))]
    early_p = scored(early_ends)
    other_p = scored([d for d in smart if id(d) not in early_ids])
    print(f"\n== Smart Turn as a veto only, by threshold ({len(early_p)} early ends, {len(other_p)} other turns judged)")
    print(f"  {'threshold':>9}  {'early ends caught':>17}  {'other turns held back':>21}")
    for t in (0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.85):
        caught = sum(1 for p in early_p if p < t)
        held_back = sum(1 for p in other_p if p < t)
        pct = f"{100 * held_back / len(other_p):.0f}%" if other_p else "-"
        print(f"  {t:>9.2f}  {caught:>9} of {len(early_p):<5}  {held_back:>11} of {len(other_p):<4} ({pct})")

if holds:
    verdicts = defaultdict(int)
    for h in holds:
        verdicts[h.get("verdict")] += 1
    modes = sorted({str(h.get("mode")) for h in holds})
    print(f"\n== 'I'm still with you' ({', '.join(modes)}; from 22 Dec 2026 releases): judged on {len(holds)} replies")
    print("  " + ", ".join(f"{k}={v}" for k, v in sorted(verdicts.items(), key=lambda kv: -kv[1])))
    left = [t["first_audio_ms"] - t["hold_ms"] for t in turns
            if isinstance(t.get("hold_ms"), (int, float)) and isinstance(t.get("first_audio_ms"), (int, float))]
    print(row("  needed: the reply still took", left))
    print(f"  needed, but the reply came within 1 s (not worth saying): {sum(1 for x in left if x < 1000)} of {len(left)}")

if noise:
    # Background noise (noise.ts): what limits raised above each call's own background would do.
    # noisy = the background raised the voice limit above the fixed 300.
    noisy = [(u, d) for u, d in noise if (d.get("voice_limit") or 0) > 300]
    drop = sum(1 for _, d in noise if d.get("would_drop"))
    print(f"\n== Background noise: {len(noise)} caller turns judged; {len(noisy)} on a noisy line, "
          f"in {len(set(u for u, _ in noisy))} of {len(set(u for u, _ in noise))} calls")
    print(f"  turns with nothing louder than the background behind them (raised limits drop these): {drop}")
    print(f"  interruptions of the agent: {len(interruptions)}, of which raised limits would have held back: "
          f"{sum(1 for b in interruptions if b.get('would_hold'))}")
    for name, ds in (("noisy", [d for _, d in noisy]), ("quiet", [d for _, d in noise if (d.get("voice_limit") or 0) <= 300])):
        sure = [d["confidence"] for d in ds if isinstance(d.get("confidence"), (int, float))]
        if sure:
            print(f"  recognition's confidence, {name} turns: n={len(sure)} median={pct(sure, .5)} lowest tenth={pct(sure, .1)}")
    print("  Before LOCAL_VOICE_NOISE_LIMITS=on, listen to calls with dropped turns: grep '\"would_drop\":true' in the same logs.")
