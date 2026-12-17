# IAMTrail API: endpoints and `curl | jq` patterns

Use these when `scripts/iamtrail.py` cannot run. Everything is static JSON over
HTTPS, read-only, no key, regenerated about every hour. Index:
`https://iamtrail.com/api/v1/index.json`. Human docs: https://iamtrail.com/api/

| Endpoint | Size | Holds |
|---|---|---|
| `/api/v1/policies.json` | ~450 KB | every policy: name, arn, versionId, lastModified, actionCount, deprecatedOn |
| `/api/v1/policies/{Name}.json` | 2 KB–300 KB | one policy: current `document`, `history[]` with commit hashes |
| `/api/v1/actions.json` | ~6 MB | `actions{}` literal grants per action, `wildcardGrants{}` by service prefix, `services{}` first sightings |
| `/api/v1/changes.json` | ~1.5 MB | latest 1,000 changes with added/removed actions |
| `/api/v1/discoveries.json` | ~1 MB | first sighting of every action and service prefix |
| `/api/v1/risk.json` | ~200 KB | critical/high/medium ratings, signals, escalation path ids |

Old policy versions are not in the API. Each `history[]` entry has a commit
`hash`; the full document at that version is
`https://raw.githubusercontent.com/zoph-io/IAMTrail/{hash}/policies/{Name}`
(AWS `GetPolicyVersion` output: the document is under `.PolicyVersion.Document`).

Page links to cite: `https://iamtrail.com/policies/{Name}/`. Action pages use a
base64url slug of the action name: `https://iamtrail.com/actions/{base64url}/`.

## Patterns

Current document of a policy:

```bash
curl -s https://iamtrail.com/api/v1/policies/ReadOnlyAccess.json | jq '.document'
```

Version history (newest first). Each entry is an archived commit; several can
hold the same AWS version. Older entries have no `delta` (change summary) and a
generic `message` such as "Update detected": read the version from the archived
file (`.PolicyVersion.VersionId`, see the diff pattern below):

```bash
curl -s https://iamtrail.com/api/v1/policies/AmazonS3FullAccess.json \
  | jq '.history[:10][] | {date, message, added: (if .delta then (.delta.actionsAdded | length) else null end), hash}'
```

Diff two versions (take both hashes from `.history`):

```bash
N=ReadOnlyAccess; A=<old hash>; B=<new hash>
diff <(curl -s https://raw.githubusercontent.com/zoph-io/IAMTrail/$A/policies/$N | jq -S .PolicyVersion.Document) \
     <(curl -s https://raw.githubusercontent.com/zoph-io/IAMTrail/$B/policies/$N | jq -S .PolicyVersion.Document)
```

A text diff shows a wildcard change (`gamelift:Get*` removed) but not which actions it
stopped granting. `iamtrail.py diff` reports that as `wildcardEffect`, by expanding
both versions against the service's action list in the AWS Service Reference
(`https://servicereference.us-east-1.amazonaws.com/`).

Policies granting an action literally. Keys keep each policy's own spelling, so
match case-insensitively:

```bash
curl -s https://iamtrail.com/api/v1/actions.json | jq --arg a 'iam:PassRole' '
  .actions | to_entries | map(select(.key | ascii_downcase == ($a | ascii_downcase)))
  | map(.value.actionAllowPolicies) | add | unique'
```

Policies granting it through a wildcard (bucket = service prefix, plus `*` for
patterns whose prefix is itself a wildcard):

```bash
curl -s https://iamtrail.com/api/v1/actions.json | jq --arg a 'iam:PassRole' '
  ($a | split(":")[0] | ascii_downcase) as $p
  | [.wildcardGrants[$p], .wildcardGrants["*"]] | map(select(. != null) | to_entries[]) | .[]
  | select(.key as $k | $a | test("^" + ($k | gsub("\\?"; ".") | gsub("\\*"; ".*")) + "$"; "i"))
  | {pattern: .key, policies: .value}'
```

New service prefixes since a date:

```bash
curl -s https://iamtrail.com/api/v1/discoveries.json \
  | jq --arg d 2026-10-01 '[.services[] | select(.firstSeen >= $d)]'
```

Recent changes that added permissions-management actions:

```bash
curl -s https://iamtrail.com/api/v1/changes.json \
  | jq '[.changes[] | select(.permissionsManagement | length > 0)
         | {date, policyName, permissionsManagement}][:20]'
```

Risk rating of one policy:

```bash
curl -s https://iamtrail.com/api/v1/risk.json \
  | jq --arg n PowerUserAccess '.policies[] | select(.name == $n) | {level, signals: [.signals[].title], paths: (.escalationPaths | length)}'
```

Policies absent from `risk.json` have no risk signal (not rated critical, high or
medium). Escalation path ids refer to the pathfinding.cloud catalog
(https://pathfinding.cloud/paths/).
