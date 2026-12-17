#!/usr/bin/env python3
"""Query IAMTrail, the archive of every AWS managed IAM policy version since 2019.

Reads the public, read-only JSON API at https://iamtrail.com/api/v1/ and, for old
policy versions, the raw files committed to github.com/zoph-io/IAMTrail. Needs no
AWS credentials and no packages beyond the Python standard library.

Every command prints compact JSON with an iamtrail.com link to cite. Large API
files (actions.json is ~6 MB) are cached for an hour, so repeated queries are fast
and the agent never has to read them whole.

    iamtrail.py policy NAME [--document]
    iamtrail.py history NAME [--limit N]
    iamtrail.py diff NAME [--from REF] [--to REF]   (REF: vN, YYYY-MM-DD or commit)
    iamtrail.py grants ACTION [--limit N]
    iamtrail.py new [--since YYYY-MM-DD] [--services | --actions] [--limit N]
    iamtrail.py changes [--since YYYY-MM-DD] [--policy NAME] [--permissions-management] [--limit N]
    iamtrail.py risk NAME | --level critical|high|medium [--limit N]
    iamtrail.py search TEXT [--limit N]
"""

import argparse
import base64
import difflib
import gzip
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

API = "https://iamtrail.com/api/v1"
SITE = "https://iamtrail.com"
RAW = "https://raw.githubusercontent.com/zoph-io/IAMTrail"
SERVICE_REFERENCE = "https://servicereference.us-east-1.amazonaws.com/"
USER_AGENT = "iamtrail-skill/1.0"
CACHE_TTL = 3600
CACHE_DIR = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "iamtrail"


class NotFound(Exception):
    pass


def _download(url):
    last = None
    for attempt in range(3):
        try:
            # gzip as the API's fair-use rules ask: actions.json is ~6 MB raw,
            # a few hundred KB compressed.
            req = urllib.request.Request(
                url, headers={"User-Agent": USER_AGENT, "Accept-Encoding": "gzip"})
            with urllib.request.urlopen(req, timeout=60) as resp:
                body = resp.read()
                if resp.headers.get("Content-Encoding") == "gzip":
                    body = gzip.decompress(body)
                return body
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):
                raise NotFound(url) from e
            last = e
        except OSError as e:
            last = e
        time.sleep(2 ** attempt)
    raise last


def fetch_json(url, cache=True):
    """GET JSON, cached on disk for CACHE_TTL seconds."""
    path = CACHE_DIR / (re.sub(r"[^A-Za-z0-9._-]", "_", url.split("://", 1)[1]))
    if cache and path.exists() and time.time() - path.stat().st_mtime < CACHE_TTL:
        return json.loads(path.read_bytes())
    body = _download(url)
    data = json.loads(body)
    if cache:
        try:
            CACHE_DIR.mkdir(parents=True, exist_ok=True)
            path.write_bytes(body)
        except OSError:
            pass  # a read-only home only costs speed
    return data


def policy_url(name):
    return f"{SITE}/policies/{urllib.parse.quote(name)}/"


def action_url(action):
    slug = base64.urlsafe_b64encode(action.encode()).decode().rstrip("=")
    return f"{SITE}/actions/{slug}/"


def emit(obj):
    json.dump(obj, sys.stdout, indent=1, ensure_ascii=False)
    sys.stdout.write("\n")


def load_policy(name):
    try:
        return fetch_json(f"{API}/policies/{urllib.parse.quote(name)}.json")
    except NotFound:
        names = [p["name"] for p in fetch_json(f"{API}/policies.json")["policies"]]
        close = difflib.get_close_matches(name, names, n=5, cutoff=0.5)
        exact = [n for n in names if n.lower() == name.lower()]
        raise SystemExit(
            json.dumps({"error": f"no AWS managed policy named {name!r}", "didYouMean": exact or close})
        )


def as_list(value):
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


def statement_summary(document):
    rows = []
    for st in as_list((document or {}).get("Statement")):
        key = "Action" if "Action" in st else "NotAction"
        rows.append({
            "sid": st.get("Sid"),
            "effect": st.get("Effect"),
            key: len(as_list(st.get(key))),
            "wildcards": [a for a in as_list(st.get(key)) if "*" in a or "?" in a][:20],
            "resource": as_list(st.get("Resource") or st.get("NotResource"))[:5],
            "conditions": sorted((st.get("Condition") or {}).keys()),
        })
    return rows


def version_of(entry):
    delta = entry.get("delta") or {}
    if delta.get("versionId"):
        return delta["versionId"]
    m = re.search(r"Policy Version (v\d+)", entry.get("message", ""))
    return m.group(1) if m else None


# --- commands -------------------------------------------------------------

def cmd_policy(args):
    p = load_policy(args.name)
    out = {k: p.get(k) for k in (
        "name", "arn", "versionId", "createDate", "lastModified", "firstSeen",
        "versionsCount", "actionCount", "deprecatedOn")}
    out["url"] = policy_url(p["name"])
    if args.document:
        out["document"] = p.get("document")
    else:
        out["statements"] = statement_summary(p.get("document"))
        out["note"] = "Pass --document for the full JSON policy document."
    emit(out)


def cmd_history(args):
    p = load_policy(args.name)
    rows = []
    for h in p.get("history", [])[: args.limit]:
        d = h.get("delta") or {}
        rows.append({
            "date": h.get("date"),
            "versionLabel": version_of(h),
            "headline": d.get("headline") or h.get("message"),
            "summary": d.get("summary") if d else None,
            "actionsAdded": len(d.get("actionsAdded", [])) if d else None,
            "actionsRemoved": len(d.get("actionsRemoved", [])) if d else None,
            "patternsAdded": d.get("patternsAdded", []) if d else None,
            "patternsRemoved": d.get("patternsRemoved", []) if d else None,
            "newActions": d.get("newActions", [])[:20] if d else None,
            "permissionsManagement": d.get("permissionsManagement", []) if d else None,
            "commit": h.get("hash"),
        })
    emit({
        "name": p["name"],
        "versionsCount": p.get("versionsCount"),
        "shown": len(rows),
        "total": len(p.get("history", [])),
        "url": policy_url(p["name"]),
        "note": ("Each entry is an archived commit. Several can hold the same AWS version "
                 "(reformats); older ones carry no version label or change summary (null). "
                 "Use `diff` with a date or commit to compare any two."),
        "history": rows,
    })


def raw_version(commit, name):
    """(document, AWS VersionId) of the policy as archived at a commit."""
    raw = fetch_json(f"{RAW}/{commit}/policies/{urllib.parse.quote(name)}")
    pv = raw.get("PolicyVersion", raw)
    return pv.get("Document", pv), pv.get("VersionId")


def canonical(document):
    """The document with list order and key order removed, to tell a real change
    from AWS or the archive reformatting the same version."""
    def norm(value):
        if isinstance(value, dict):
            return {k: norm(v) for k, v in value.items()}
        if isinstance(value, list):
            return sorted((norm(v) for v in value), key=lambda v: json.dumps(v, sort_keys=True))
        return value
    return json.dumps(norm(document), sort_keys=True)


def action_set(document, effect="Allow"):
    out = set()
    for st in as_list((document or {}).get("Statement")):
        if st.get("Effect") == effect:
            out.update(a for a in as_list(st.get("Action")))
    return out


def resolve(history, ref):
    """A history entry from vN, a date (newest commit on or before it) or a commit hash prefix."""
    if re.fullmatch(r"v\d+", ref):
        for h in history:
            if version_of(h) == ref:
                return h
        raise SystemExit(json.dumps({
            "error": f"{ref} is not labelled in the archive's history",
            "hint": "Older entries carry no version label: pass a date (YYYY-MM-DD) or a commit hash from `history`.",
            "labelled": sorted({v for v in map(version_of, history) if v}, key=lambda v: int(v[1:])),
        }))
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", ref):
        for h in history:
            if h["date"][:10] <= ref:
                return h
        raise SystemExit(json.dumps({"error": f"nothing archived on or before {ref}",
                                     "oldest": history[-1]["date"]}))
    for h in history:
        if h["hash"].startswith(ref.lower()):
            return h
    raise SystemExit(json.dumps({"error": f"no version, date or commit matches {ref!r}"}))


def pattern_regex(pattern):
    body = "".join(".*" if c == "*" else "." if c == "?" else re.escape(c) for c in pattern)
    return re.compile(f"^{body}$", re.IGNORECASE)


def is_pattern(action):
    return "*" in action or "?" in action


def service_actions(prefix):
    """Every action AWS documents for a service prefix, from the AWS Service
    Reference, or None when AWS publishes no file for it."""
    index = fetch_json(SERVICE_REFERENCE)
    entry = next((e for e in index if e.get("service", "").lower() == prefix), None)
    if not entry:
        return None
    data = fetch_json(entry["url"])
    return [f"{prefix}:{a['Name']}" for a in data.get("Actions", []) if a.get("Name")]


def wildcard_effect(old_allow, new_allow):
    """Which actions a changed wildcard grants or stops granting.

    "gamelift:Get* removed" says nothing a reader can act on: the policy stopped
    granting every gamelift Get action it does not also list by name. Expanding
    both versions against AWS's action list for the affected services turns the
    pattern change into the actions that were actually lost or gained.
    """
    changed = {a for a in old_allow ^ new_allow if is_pattern(a)}
    if not changed:
        return None
    prefixes, unexpanded = set(), []
    for pattern in sorted(changed):
        prefix = pattern.split(":", 1)[0].lower() if ":" in pattern else ""
        if not prefix or is_pattern(prefix):
            unexpanded.append(pattern)
        else:
            prefixes.add(prefix)

    lost, gained, unknown = [], [], []
    for prefix in sorted(prefixes):
        catalog = service_actions(prefix)
        if catalog is None:
            unknown.append(prefix)
            continue

        def granted(allow):
            # "*" and "*:Get*" cover this service too, so they count here even
            # though they belong to no prefix of their own.
            mine = [a for a in allow if a.lower().startswith(prefix + ":")
                    or is_pattern(a.split(":", 1)[0])]
            literal = {a.lower() for a in mine if not is_pattern(a)}
            regexes = [pattern_regex(a) for a in mine if is_pattern(a)]
            return {a for a in catalog
                    if a.lower() in literal or any(r.match(a) for r in regexes)}

        before, after = granted(old_allow), granted(new_allow)
        lost += sorted(before - after)
        gained += sorted(after - before)

    out = {
        "noLongerGranted": lost,
        "newlyGranted": gained,
        "basis": "Allow statements' Action lists, expanded against AWS's current action list "
                 "(AWS Service Reference). Ignores Deny, NotAction, Resource and Condition.",
    }
    if unexpanded:
        out["notExpanded"] = unexpanded
    if unknown:
        out["noServiceReference"] = unknown
    return out


def cmd_diff(args):
    p = load_policy(args.name)
    history = [h for h in p.get("history", []) if h.get("hash")]
    if not history:
        raise SystemExit(json.dumps({"error": f"{p['name']} has no archived history"}))
    new = resolve(history, args.to) if args.to else history[0]
    new_doc, new_version = raw_version(new["hash"], p["name"])

    skipped = 0
    if args.frm:
        old = resolve(history, args.frm)
        old_doc, old_version = raw_version(old["hash"], p["name"])
    else:
        # The previous commit can hold the same version, reformatted. Walk back to
        # the last one whose content differs.
        old = old_doc = old_version = None
        for h in history[history.index(new) + 1:]:
            doc, version = raw_version(h["hash"], p["name"])
            if canonical(doc) != canonical(new_doc):
                old, old_doc, old_version = h, doc, version
                break
            skipped += 1
        if old is None:
            emit({"name": p["name"], "to": {"versionId": new_version, "archivedAt": new["date"]},
                  "note": "No earlier archived version differs in content: the policy has not changed since tracking began.",
                  "url": policy_url(p["name"])})
            return

    old_allow, new_allow = action_set(old_doc), action_set(new_doc)
    old_deny, new_deny = action_set(old_doc, "Deny"), action_set(new_doc, "Deny")
    text = list(difflib.unified_diff(
        json.dumps(old_doc, indent=2, sort_keys=True).splitlines(),
        json.dumps(new_doc, indent=2, sort_keys=True).splitlines(),
        f"{old_version} ({old['date'][:10]})", f"{new_version} ({new['date'][:10]})",
        lineterm="", n=1))
    emit({
        "name": p["name"],
        "from": {"versionId": old_version, "archivedAt": old["date"], "commit": old["hash"]},
        "to": {"versionId": new_version, "archivedAt": new["date"], "commit": new["hash"]},
        "sameContentCommitsSkipped": skipped,
        "contentChanged": canonical(old_doc) != canonical(new_doc),
        "allowActionsAdded": sorted(new_allow - old_allow),
        "allowActionsRemoved": sorted(old_allow - new_allow),
        "denyActionsAdded": sorted(new_deny - old_deny),
        "denyActionsRemoved": sorted(old_deny - new_deny),
        "wildcardEffect": wildcard_effect(old_allow, new_allow),
        "unifiedDiff": text[:400] + (["... (truncated)"] if len(text) > 400 else []),
        "url": policy_url(p["name"]),
        "githubCompare": f"https://github.com/zoph-io/IAMTrail/compare/{old['hash']}...{new['hash']}",
    })




def cmd_grants(args):
    if ":" not in args.action:
        raise SystemExit(json.dumps({"error": "give a full action, like iam:PassRole"}))
    data = fetch_json(f"{API}/actions.json")
    target = args.action.lower()
    allow, deny, notaction, spellings, first = set(), set(), set(), [], None
    for name, detail in data["actions"].items():
        if name.lower() != target:
            continue
        spellings.append(name)
        allow.update(detail.get("actionAllowPolicies", []))
        deny.update(detail.get("actionDenyPolicies", []))
        notaction.update(detail.get("notActionPolicies", []))
        if detail.get("firstSeen") and (first is None or detail["firstSeen"] < first["firstSeen"]):
            first = {"firstSeen": detail["firstSeen"], "firstPolicy": detail.get("firstPolicy")}

    prefix = target.split(":", 1)[0]
    wildcard = {}
    for bucket in (prefix, "*"):
        for pattern, policies in (data.get("wildcardGrants", {}).get(bucket) or {}).items():
            if pattern_regex(pattern).match(args.action):
                for pol in policies:
                    if pol not in allow:
                        wildcard.setdefault(pol, []).append(pattern)

    lim = args.limit
    emit({
        "action": args.action,
        "knownToArchive": bool(spellings),
        "spellingsInPolicies": spellings,
        "firstSeen": first,
        "counts": {
            "allowLiteral": len(allow),
            "allowViaWildcard": len(wildcard),
            "deny": len(deny),
            "notAction": len(notaction),
        },
        "allowLiteral": sorted(allow)[:lim],
        "allowViaWildcard": [{"policy": k, "patterns": v} for k, v in sorted(wildcard.items())][:lim],
        "deny": sorted(deny)[:lim],
        "notAction": sorted(notaction)[:lim],
        "url": action_url(spellings[0] if spellings else args.action),
        "caveats": [
            "AWS managed policies only, current versions.",
            "Allow statements written with NotAction are listed, not expanded.",
            "Resource and Condition scoping is not evaluated: this is not an authorization simulation.",
        ],
    })


def cmd_new(args):
    data = fetch_json(f"{API}/discoveries.json")
    since = args.since or "0000"
    out = {"archiveStart": data.get("archiveStart"), "since": args.since}
    if not args.actions:
        svc = [s for s in data["services"] if s["firstSeen"] >= since]
        out["servicesTotal"] = len(svc)
        out["services"] = svc[: args.limit]
    if not args.services:
        acts = [a for a in data["actions"] if a["firstSeen"] >= since]
        out["actionsTotal"] = len(acts)
        out["actions"] = [
            {k: a[k] for k in ("action", "firstSeen", "firstPolicy")} | {"url": action_url(a["action"])}
            for a in acts[: args.limit]
        ]
    out["note"] = ("First appearance in any AWS managed policy, not necessarily the AWS launch date. "
                   "Dates equal to archiveStart mean 'already present when tracking began'.")
    out["url"] = f"{SITE}/discoveries/"
    emit(out)


def cmd_changes(args):
    data = fetch_json(f"{API}/changes.json")
    rows = data["changes"]
    if args.since:
        rows = [c for c in rows if c["date"] >= args.since]
    if args.policy:
        rows = [c for c in rows if c["policyName"].lower() == args.policy.lower()]
    if args.permissions_management:
        rows = [c for c in rows if c.get("permissionsManagement")]
    emit({
        "window": {"oldest": data["stats"]["oldest"], "newest": data["stats"]["newest"]},
        "matched": len(rows),
        "note": "The feed holds the latest 1,000 changes; use `history NAME` for older ones.",
        "changes": [
            {
                "date": c["date"], "policy": c["policyName"], "versionId": c.get("versionId"),
                "status": c.get("status"), "headline": c.get("headline"),
                "summary": c.get("summary"),
                "actionsAdded": len(c.get("actionsAdded", [])),
                "actionsRemoved": len(c.get("actionsRemoved", [])),
                "patternsAdded": c.get("patternsAdded", []),
                "patternsRemoved": c.get("patternsRemoved", []),
                "newServicePrefixes": c.get("newServicePrefixes", []),
                "permissionsManagement": c.get("permissionsManagement", []),
                "url": policy_url(c["policyName"]),
            }
            for c in rows[: args.limit]
        ],
    })


def cmd_risk(args):
    data = fetch_json(f"{API}/risk.json")
    if args.name:
        hit = [p for p in data["policies"] if p["name"].lower() == args.name.lower()]
        if not hit:
            load_policy(args.name)  # exits with suggestions when the name is wrong
            emit({"name": args.name, "level": None,
                  "note": "No risk signal: not rated critical, high or medium.",
                  "methodology": data.get("documentation")})
            return
        p = hit[0]
        emit({
            "name": p["name"], "level": p["level"], "signals": p["signals"],
            "escalationPathCount": len(p.get("escalationPaths", [])),
            "escalationPaths": [e["id"] for e in p.get("escalationPaths", [])][:40],
            "escalationCatalog": "https://pathfinding.cloud/paths/",
            "url": policy_url(p["name"]), "methodology": data.get("documentation"),
        })
        return
    rows = [p for p in data["policies"] if not args.level or p["level"] == args.level]
    emit({
        "level": args.level, "matched": len(rows),
        "policies": [
            {"name": p["name"], "level": p["level"],
             "signals": [s["id"] for s in p["signals"]],
             "escalationPathCount": len(p.get("escalationPaths", []))}
            for p in rows[: args.limit]
        ],
        "methodology": data.get("documentation"),
    })


def cmd_search(args):
    q = args.text.lower()
    rows = [p for p in fetch_json(f"{API}/policies.json")["policies"] if q in p["name"].lower()]
    emit({
        "query": args.text, "matched": len(rows),
        "policies": [
            {k: p.get(k) for k in ("name", "versionId", "lastModified", "actionCount", "deprecatedOn")}
            | {"url": policy_url(p["name"])}
            for p in rows[: args.limit]
        ],
    })


def main(argv=None):
    ap = argparse.ArgumentParser(prog="iamtrail.py", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("policy", help="current version and statement summary")
    s.add_argument("name")
    s.add_argument("--document", action="store_true", help="include the full policy JSON")
    s.set_defaults(fn=cmd_policy)

    s = sub.add_parser("history", help="every archived version, newest first")
    s.add_argument("name")
    s.add_argument("--limit", type=int, default=20)
    s.set_defaults(fn=cmd_history)

    s = sub.add_parser("diff", help="compare two versions (default: latest vs the last different one)")
    s.add_argument("name")
    s.add_argument("--from", dest="frm", metavar="REF", help="vN, YYYY-MM-DD or commit hash")
    s.add_argument("--to", metavar="REF", help="vN, YYYY-MM-DD or commit hash")
    s.set_defaults(fn=cmd_diff)

    s = sub.add_parser("grants", help="which managed policies grant an action, wildcards included")
    s.add_argument("action")
    s.add_argument("--limit", type=int, default=100)
    s.set_defaults(fn=cmd_grants)

    s = sub.add_parser("new", help="actions and service prefixes seen for the first time")
    s.add_argument("--since", metavar="YYYY-MM-DD")
    g = s.add_mutually_exclusive_group()
    g.add_argument("--services", action="store_true")
    g.add_argument("--actions", action="store_true")
    s.add_argument("--limit", type=int, default=50)
    s.set_defaults(fn=cmd_new)

    s = sub.add_parser("changes", help="recent policy changes (latest 1,000)")
    s.add_argument("--since", metavar="YYYY-MM-DD")
    s.add_argument("--policy")
    s.add_argument("--permissions-management", action="store_true")
    s.add_argument("--limit", type=int, default=30)
    s.set_defaults(fn=cmd_changes)

    s = sub.add_parser("risk", help="risk rating and escalation paths")
    s.add_argument("name", nargs="?")
    s.add_argument("--level", choices=["critical", "high", "medium"])
    s.add_argument("--limit", type=int, default=50)
    s.set_defaults(fn=cmd_risk)

    s = sub.add_parser("search", help="find managed policies by name")
    s.add_argument("text")
    s.add_argument("--limit", type=int, default=30)
    s.set_defaults(fn=cmd_search)

    args = ap.parse_args(argv)
    if args.cmd == "risk" and not args.name and not args.level:
        ap.error("risk needs a policy NAME or --level")
    try:
        args.fn(args)
    except NotFound as e:
        raise SystemExit(json.dumps({"error": f"not found: {e}"}))
    except OSError as e:
        raise SystemExit(json.dumps({"error": f"IAMTrail unreachable: {e}"}))


if __name__ == "__main__":
    main()
