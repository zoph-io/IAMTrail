<div align="center">

# IAMTrail

### AWS Managed Policy Changes Archive

_Previously known as MAMIP (Monitor AWS Managed IAM Policies)._

[![Build Status](https://github.com/zoph-io/IAMTrail/actions/workflows/main.yml/badge.svg?branch=main)](https://github.com/zoph-io/IAMTrail/actions/workflows/main.yml)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)
[![Website](https://img.shields.io/badge/website-iamtrail.com-brightgreen)](https://iamtrail.com)

Track every change to AWS Managed IAM Policies with full version history and validation.

**[Website](https://iamtrail.com)** | **[Browse Policies](https://iamtrail.com/policies)** | **[About](https://iamtrail.com/about)**

</div>

---

## Website

Explore AWS Managed IAM Policies through a searchable web interface at **[iamtrail.com](https://iamtrail.com)**:

[![IAMTrail Website](assets/screenshot.png)](https://iamtrail.com)

- A homepage that leads with this week's changes that matter and the newest AWS services spotted, with the charts on [/stats](https://iamtrail.com/stats)
- [re:Invent](https://iamtrail.com/reinvent) - each October 1 to December 31 season: new AWS services and never-before-seen actions, often before the conference, next to that year's AWS News Blog announcement roundup
- Search and filter across 1,465+ managed policies, or search an IAM action to find every policy that grants it, by name or through a wildcard such as `s3:Get*`
- Full version history with git diffs for every policy
- Syntax-highlighted JSON policy viewer, rendered at build time so every policy and IAM action page is readable by search engines and link previews
- New (v1) policy tracking to spot new AWS services
- [Security findings](https://iamtrail.com/findings) - a critical, high or medium risk level for every managed policy that grants admin access, a documented [pathfinding.cloud](https://pathfinding.cloud) privilege escalation path, identity administration, secret or data reads, the power to disable monitoring, or a whole-service wildcard. Each finding says whether the grant is unrestricted or scoped to named resources or a condition, and how to use the policy with caution. Paste `aws iam list-attached-role-policies` output to check your own role, follow the 90-day timeline of policies that became riskier, or script against [`/api/v1/risk.json`](https://iamtrail.com/api/v1/risk.json). Access Analyzer security warnings feed the same assessment
- [Known AWS Account lookup](https://iamtrail.com/accounts) - identify who owns one or a whole list of AWS account IDs, powered by the [fwdcloudsec/known_aws_accounts](https://github.com/fwdcloudsec/known_aws_accounts) community dataset

---

## Get Notified

Subscribe to policy changes:

- **Email Digest** (recommended): [Subscribe on iamtrail.com](https://iamtrail.com/subscribe) - instant, daily or weekly emails with inline diffs, no account required. Paste the output of the command below to follow only the AWS managed policies attached in your account; it is parsed in your browser and only the matched names are stored:

  ```bash
  aws iam list-policies --scope AWS --only-attached --query 'Policies[].Arn' --output text
  ```

- **Slack**: once your email subscription is confirmed, connect a Slack [incoming webhook](https://api.slack.com/messaging/webhooks) from the manage page and every notification is also posted to that channel. A webhook Slack revokes is detached automatically and you are emailed.
- **Bluesky** (unified feed - IAM policies, endpoints, GuardDuty): [@iamtrail.bsky.social](https://bsky.app/profile/iamtrail.bsky.social)
- **RSS Feeds** ([all feeds](https://iamtrail.com/feeds/)):
  - [All Changes](https://iamtrail.com/feeds/all.xml) - everything in one feed
  - [IAM Policy Changes](https://iamtrail.com/feeds/iam-policies.xml) - policy updates, new policies, deprecations
  - [Endpoint Changes](https://iamtrail.com/feeds/endpoints.xml) - new regions, services, and expansions from botocore
  - [GuardDuty Announcements](https://iamtrail.com/feeds/guardduty.xml) - new findings, features, and region launches

See [docs/notifications-and-social.md](docs/notifications-and-social.md) for SSM parameters, Bluesky queue, and GitHub Actions IAM.

## Browse the Data

All policies are stored as JSON in this repository and updated automatically every hour, every day.

| Path | Description |
| --- | --- |
| [`policies/`](./policies/) | 1,465+ current AWS Managed IAM Policies |
| [`findings/`](./findings/) | Access Analyzer validation results |
| [`DEPRECATED.json`](./DEPRECATED.json) | Historical record of 73+ deprecated policies |

## API

The whole archive is also published as versioned JSON at `https://iamtrail.com/api/v1`. No key, no sign-up, no rate limit - these are static files on the same CloudFront distribution that serves the site. Full documentation at [iamtrail.com/api](https://iamtrail.com/api).

| Resource | Description |
| --- | --- |
| [`/api/v1/index.json`](https://iamtrail.com/api/v1/index.json) | Service index: contract version, counts, and the URL of every other resource |
| [`/api/v1/policies.json`](https://iamtrail.com/api/v1/policies.json) | Every tracked policy with its ARN, current version and dates |
| `/api/v1/policies/{policyName}.json` | One policy: current IAM document plus full version history with per-version action deltas |
| [`/api/v1/changes.json`](https://iamtrail.com/api/v1/changes.json) | Recent changes, each naming the actions added and removed |
| [`/api/v1/actions.json`](https://iamtrail.com/api/v1/actions.json) | Every literal IAM action mapped to the policies that allow, deny or NotAction it, plus `wildcardGrants`: every Allow wildcard by service prefix and pattern |
| [`/api/v1/discoveries.json`](https://iamtrail.com/api/v1/discoveries.json) | Actions and service prefixes seen for the first time anywhere in the archive |
| [`/api/v1/reinvent.json`](https://iamtrail.com/api/v1/reinvent.json) | Each re:Invent season (October 1 through December 31): new AWS services, never-before-seen actions, the announcement roundup, and major What's New posts (`whatsNewPosts`, timing `before` is pre-re:Invent) |

```bash
# What changed in the last day
curl -s https://iamtrail.com/api/v1/changes.json \
  | jq -r '.changes[]
      | select(.date > (now - 86400 | todate))
      | "\(.policyName) \(.versionId): \(.summary)"'
```

Fields are added, never removed or repurposed, within a version. A breaking change means a new path under `/api/v2/`.

## Agent Skill

AI coding agents can query the archive through the [`iamtrail` skill](./skills/iamtrail/SKILL.md). It answers what an AWS managed policy grants, how it changed between any two versions, which managed policies grant an action (wildcards included), what is new since a date, and how risky a policy is. It needs no AWS credentials, only Python 3.9+ (standard library) or `curl` and `jq`.

Claude Code:

```bash
/plugin install iamtrail --marketplace zoph-io/IAMTrail
```

On Claude Code before 2.1.275, run `/plugin marketplace add zoph-io/IAMTrail` first, then `/plugin install iamtrail@iamtrail`.

Codex, Cursor, Kiro and other agents that read skills:

```bash
npx skills add zoph-io/IAMTrail
```

The skill complements AWS's own agent tooling rather than replacing it: use the [Agent Toolkit for AWS](https://github.com/aws/agent-toolkit-for-aws) for your account's own IAM and for which actions an API operation needs.

## How It Works

An automated workflow runs every hour, every day:

1. Fetch all AWS Managed IAM Policies via the AWS API
2. Detect new, updated, or deprecated policies
3. Validate each policy with AWS Access Analyzer
4. Commit changes to git (one commit per policy)
5. Notify via Bluesky, Telegram, RSS, email digests, subscribers' Slack channels, and an invite-only Discord webhook (SSM only, not linked on the site)

The website also rebuilds daily on its own schedule, so the homepage's seven-day window keeps moving through a week with no policy change.

## Credits

Inspired by [Scott Piper's](https://twitter.com/0xdabbad00) original [aws_managed_policies](https://github.com/SummitRoute/aws_managed_policies) repository. Thank you, Scott, for pioneering this.

## License

GNU General Public License v3.0 - see [LICENSE](LICENSE) for details.

---

<div align="center">

**[Website](https://iamtrail.com)** | **[RSS Feeds](https://iamtrail.com/feeds/)** | **[Bluesky](https://bsky.app/profile/iamtrail.bsky.social)**

Made by [zoph.io](https://zoph.io) - AWS Cloud Advisory Boutique

[![Build Status](https://github.com/zoph-io/IAMTrail/actions/workflows/main.yml/badge.svg)](https://github.com/zoph-io/IAMTrail/actions/workflows/main.yml)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)

_Unofficial archive, not affiliated with AWS._

</div>
