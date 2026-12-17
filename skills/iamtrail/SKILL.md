---
name: iamtrail
description: >-
  Answers questions about AWS managed IAM policies from IAMTrail, the archive of
  every published version since 2019: what an AWS managed policy grants today,
  how and when it changed (version history and diffs between any two versions),
  which managed policies grant an action including through wildcards, which IAM
  actions and service prefixes appeared for the first time and when (often before
  an AWS launch), recent changes and new permissions-management actions, and risk
  ratings with privilege-escalation paths. Use when a task names an AWS managed
  policy (ReadOnlyAccess, PowerUserAccess, AmazonS3FullAccess, any
  arn:aws:iam::aws:policy/...), asks whether attaching one is safe, asks what
  changed in one, or asks which managed policy grants an action. Needs no AWS
  credentials. Does not cover customer-managed or inline policies, or anything in
  the user's own AWS account.
metadata:
  version: "1"
---

# IAMTrail: AWS managed IAM policy history

IAMTrail (https://iamtrail.com) checks every AWS managed IAM policy every hour and
keeps every version since February 2019, including policies AWS has since
deprecated. It is unofficial (not affiliated with AWS) and read-only.

Use it instead of memory: AWS managed policies change several times a week, and
your training data is out of date for most of them.

## Query with the helper script

`scripts/iamtrail.py` (next to this file) wraps the public API. Python 3.9+, standard
library only, no credentials. It prints compact JSON, each answer with an
iamtrail.com `url` to cite, and caches the large files for an hour.

```bash
python3 scripts/iamtrail.py policy ReadOnlyAccess            # current version, statement summary
python3 scripts/iamtrail.py policy ReadOnlyAccess --document # full JSON document
python3 scripts/iamtrail.py history AmazonS3FullAccess       # versions, newest first
python3 scripts/iamtrail.py diff ReadOnlyAccess              # latest vs previous version
python3 scripts/iamtrail.py diff ReadOnlyAccess --from v180 --to v193
python3 scripts/iamtrail.py grants iam:PassRole              # policies granting it, wildcards included
python3 scripts/iamtrail.py new --since 2026-10-01 --services
python3 scripts/iamtrail.py changes --since 2026-12-01 --permissions-management
python3 scripts/iamtrail.py changes --policy PowerUserAccess
python3 scripts/iamtrail.py risk PowerUserAccess             # rating, signals, escalation paths
python3 scripts/iamtrail.py risk --level critical
python3 scripts/iamtrail.py search Bedrock                   # find a policy by name
```

Resolve `scripts/iamtrail.py` relative to this skill's directory. A misspelled
policy name returns `didYouMean` suggestions; retry with one of them.

If Python is not available, use the `curl | jq` patterns in
[references/api.md](references/api.md). Never read `actions.json` (about 6 MB)
whole: filter it.

## Common workflows

**"Is it safe to attach AWS managed policy X?"**
1. `risk X` for the rating, the risk signals and the privilege-escalation paths.
2. `policy X` for what it grants: watch for `*` resources, wildcard actions and
   NotAction statements.
3. `history X --limit 5` to see how often AWS changes it. A policy with wildcards
   gains new actions without a new version.

**"What changed in policy X?"** `history X`, then `diff X` (or with `--from`/`--to`).
Report the added and removed actions and any permissions-management actions. When a
wildcard changed, report `wildcardEffect` from `diff`: the actions the policy actually
stopped or started granting. A wildcard swap is never "nothing lost" without it:
ReadOnlyAccess v193 replaced `gamelift:Get*` with one action, no action shows as
removed, yet `wildcardEffect.noLongerGranted` lists 4 actions it no longer grants.

**"Which AWS managed policies grant action A?"** `grants A`. Report literal grants
and wildcard grants separately, with the pattern that matched (`s3:Get*`, `*`).

**"What is new in IAM / what is AWS about to launch?"** `new --since DATE` and
`changes --since DATE`. A brand-new service prefix in a managed policy often comes
days before the announcement.

**Least privilege.** Use `grants` and `policy` to find the narrowest AWS managed
policy that covers a need, or to show why a broad one (PowerUserAccess,
ReadOnlyAccess) is broader than it looks.

## Read the results correctly

- **First seen is not a launch date.** `firstSeen` is the first time an action or
  service prefix appeared in any AWS managed policy. A date equal to
  `archiveStart` (2019-02-10) means it was already present when tracking began.
- **A new prefix is not always a new service.** An existing service can appear in
  a managed policy for the first time.
- **Not an authorization simulation.** `grants` matches action names. It does not
  evaluate Resource, Condition, permission boundaries or SCPs, and lists Allow
  statements written with NotAction without expanding them. For an effective
  answer in a real account, use the IAM policy simulator.
- **The change feed holds the latest 1,000 changes** (about nine months). Use
  `history` for anything older.
- **Version numbers are AWS's.** A policy older than the archive started with
  versions IAMTrail never saw, so the latest `vN` can be far above the number of
  archived versions. `versionsCount` also leaves out days when AWS reformatted
  many policies at once without changing what they grant.

Always cite the `url` from the output so the user can check the source.

## Out of scope: use something else

- **Customer-managed policies, inline policies, roles and users in the user's
  account:** IAMTrail only knows AWS managed policies. Use the AWS MCP Server or
  the AWS CLI with the user's credentials.
- **Which IAM actions an API operation needs, resource ARN formats, condition
  keys:** use AWS's Service Reference
  (`https://servicereference.us-east-1.amazonaws.com/`), for example through the
  `aws-iam` skill of the Agent Toolkit for AWS.
