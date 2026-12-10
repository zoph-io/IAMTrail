import Link from "next/link";
import type { Metadata } from "next";
import { pageMetadata } from "@/lib/seo";
import { Bot, Braces, Code2, Terminal } from "lucide-react";
import RelatedPages from "@/components/RelatedPages";

export const metadata: Metadata = pageMetadata({
  title: "Free JSON API for AWS Managed IAM Policy Changes",
  description:
    "A free JSON API over the IAMTrail archive of AWS managed IAM policy changes, plus an agent skill for Claude Code, Codex and Cursor. No key or AWS credentials.",
  path: "/api",
});

const BASE = "https://iamtrail.com/api/v1";
const SKILL_URL = "https://github.com/zoph-io/IAMTrail/blob/main/skills/iamtrail/SKILL.md";

// Questions the skill answers from the archive, each mapped to one command.
const AGENT_QUESTIONS: { ask: string; answer: string }[] = [
  {
    ask: "Is it safe to attach PowerUserAccess to this role?",
    answer: "risk rating, the signals behind it and privilege-escalation paths",
  },
  {
    ask: "What changed in ReadOnlyAccess this month?",
    answer: "a diff between any two archived versions, back to 2019",
  },
  {
    ask: "Which AWS managed policies grant iam:PassRole?",
    answer: "literal grants and wildcard grants, with the pattern that matched",
  },
  {
    ask: "Which new AWS services appeared in IAM since October?",
    answer: "first sightings of actions and service prefixes",
  },
];

type Resource = {
  path: string;
  title: string;
  description: string;
};

const RESOURCES: Resource[] = [
  {
    path: "/index.json",
    title: "Service index",
    description:
      "Contract version, generation timestamp, archive counts and the URL of every other resource. Start here and follow the links rather than hard-coding paths, so a future v2 can move files without breaking you.",
  },
  {
    path: "/policies.json",
    title: "Policy list",
    description:
      "Every tracked AWS managed policy with its ARN, current version, creation and last-modified dates, version count, action count and deprecation date.",
  },
  {
    path: "/policies/{policyName}.json",
    title: "Policy detail",
    description:
      "One policy: its current IAM document plus the full commit history, each entry carrying what that version changed when the change index reaches back that far.",
  },
  {
    path: "/changes.json",
    title: "Change timeline",
    description:
      "The most recent policy changes, newest first, each naming the actions added and removed, any never-before-seen actions or service prefixes, and any permissions management actions gained.",
  },
  {
    path: "/actions.json",
    title: "Action index",
    description:
      "Every literal IAM action seen in a managed policy, mapped to the policies that allow, deny or NotAction it, with the date it was first seen anywhere in the archive. wildcardGrants lists every Allow wildcard such as s3:Get* by service prefix, so you can find the policies that grant an action without naming it.",
  },
  {
    path: "/discoveries.json",
    title: "Discoveries",
    description:
      "Service prefixes and actions that appeared for the first time anywhere in the archive, newest first. AWS usually ships the IAM component before the SDK and the docs.",
  },
  {
    path: "/reinvent.json",
    title: "re:Invent seasons",
    description:
      "October 1 through December 31 of each year: new AWS services, never-before-seen actions, new policies, endpoint changes and GuardDuty announcements, plus major What's New posts in whatsNewPosts. A post with timing \"before\" is pre-re:Invent. Regional rollouts are omitted. whatsNewPosts.available is false when that feed could not be loaded. editions[0] is the newest season.",
  },
  {
    path: "/risk.json",
    title: "Risk assessment",
    description:
      "Every policy that carries a risk signal, with its level (critical, high or medium), its signals and the pathfinding.cloud escalation paths it covers, each marked unrestricted or scoped. A policy absent from the list carries no signal. Levels are data: they move when AWS changes a policy, and signal ids may be added as the assessment grows. The methodology is on the Security findings page.",
  },
];

function Snippet({ children }: { children: string }) {
  return (
    <pre className="mt-3 overflow-x-auto rounded bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 px-4 py-3 text-xs font-mono text-zinc-800 dark:text-zinc-200">
      {children}
    </pre>
  );
}

export default function ApiPage() {
  return (
    <div className="space-y-10">
      <div className="py-8 border-b border-zinc-100 dark:border-zinc-800">
        <div className="max-w-3xl">
          <div className="flex items-center gap-3 mb-2">
            <Braces className="w-7 h-7 text-red-600 dark:text-red-400" />
            <h1 className="text-2xl font-bold font-mono text-zinc-900 dark:text-white">
              API
            </h1>
            <span className="inline-block px-2 py-0.5 text-[10px] font-mono font-semibold uppercase tracking-widest bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400 rounded">
              v1
            </span>
          </div>
          <p className="text-sm text-zinc-600 dark:text-zinc-400 leading-relaxed">
            The whole archive as JSON. No key and no sign-up - these are static
            files on the same CloudFront distribution that serves the site,
            regenerated on every deploy. Use them in a script, a dashboard, or a
            CI check that fails when a policy you depend on changes.
          </p>
          <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">
            Base URL:{" "}
            <code className="font-mono text-zinc-700 dark:text-zinc-300">
              {BASE}
            </code>
          </p>
        </div>
      </div>

      <section className="space-y-4">
        <div className="flex items-center gap-2">
          <Code2 className="w-5 h-5 text-zinc-500 dark:text-zinc-400" />
          <h2 className="text-xl font-bold font-mono text-zinc-900 dark:text-white">
            Resources
          </h2>
        </div>
        <div className="space-y-3">
          {RESOURCES.map((r) => (
            <div
              key={r.path}
              className="border border-zinc-200 dark:border-zinc-800 rounded-lg p-4 bg-white dark:bg-zinc-900"
            >
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h3 className="font-semibold text-sm text-zinc-900 dark:text-white">
                  {r.title}
                </h3>
                {r.path.includes("{") ? (
                  <code className="text-xs font-mono text-zinc-500 dark:text-zinc-400 break-all">
                    /api/v1{r.path}
                  </code>
                ) : (
                  <a
                    href={`${BASE}${r.path}`}
                    className="text-xs font-mono text-red-600 dark:text-red-400 hover:underline break-all"
                  >
                    /api/v1{r.path}
                  </a>
                )}
              </div>
              <p className="mt-1.5 text-sm text-zinc-600 dark:text-zinc-400 leading-relaxed">
                {r.description}
              </p>
            </div>
          ))}
        </div>
      </section>

      <section className="space-y-4">
        <div className="flex items-center gap-2">
          <Terminal className="w-5 h-5 text-zinc-500 dark:text-zinc-400" />
          <h2 className="text-xl font-bold font-mono text-zinc-900 dark:text-white">
            Examples
          </h2>
        </div>

        <div>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            What changed in the last day, as one line per policy:
          </p>
          <Snippet>{`curl -s --compressed ${BASE}/changes.json \\
  | jq -r '.changes[]
      | select(.date > (now - 86400 | todate))
      | "\\(.policyName) \\(.versionId): \\(.summary)"'`}</Snippet>
        </div>

        <div>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Every never-before-seen action AWS has shipped recently, which is
            usually the first public sign of an unannounced service:
          </p>
          <Snippet>{`curl -s --compressed ${BASE}/changes.json \\
  | jq -r '.changes[] | select(.newActions | length > 0)
      | "\\(.date[0:10]) \\(.policyName): \\(.newActions | join(", "))"'`}</Snippet>
        </div>

        <div>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            New AWS services in the latest re:Invent season:
          </p>
          <Snippet>{`curl -s --compressed ${BASE}/reinvent.json \\
  | jq -r '.editions[0].services[] | "\\(.firstSeen) \\(.prefix) \\(.name // "")"'`}</Snippet>
        </div>

        <div>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Pre-re:Invent What&apos;s New posts in the latest season:
          </p>
          <Snippet>{`curl -s --compressed ${BASE}/reinvent.json \\
  | jq -r '.editions[0].whatsNewPosts.items[]
      | select(.timing == "before")
      | "\\(.date) \\(.headline)"'`}</Snippet>
        </div>

        <div>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Which managed policies grant a given action:
          </p>
          <Snippet>{`curl -s --compressed ${BASE}/actions.json \\
  | jq -r '.actions["kms:Decrypt"].actionAllowPolicies[]'`}</Snippet>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Most broad policies grant through wildcards instead. Those live in{" "}
            <code className="font-mono text-xs">wildcardGrants</code>, keyed by
            service prefix, with <code className="font-mono text-xs">&quot;*&quot;</code>{" "}
            holding patterns whose prefix is itself a wildcard. Match them the
            way IAM does, case-insensitively:
          </p>
          <Snippet>{`curl -s --compressed ${BASE}/actions.json \\
  | jq -r --arg a "kms:Decrypt" '
      .wildcardGrants as $g
      | ($g[$a | split(":")[0] | ascii_downcase] // {}) + ($g["*"] // {})
      | to_entries[]
      | .key as $p
      | select($a | test("^" + ($p | gsub("\\\\*"; ".*") | gsub("\\\\?"; ".")) + "$"; "i"))
      | "\\($p): \\(.value | join(", "))"'`}</Snippet>
        </div>

        <div>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Fail a pipeline when the account has a critical AWS managed policy
            attached:
          </p>
          <Snippet>{`attached=$(aws iam list-policies --scope AWS --only-attached \\
  --query 'Policies[].PolicyName' --output json)
critical=$(curl -s --compressed ${BASE}/risk.json \\
  | jq -r --argjson mine "$attached" \\
      '.policies[] | select(.level == "critical" and (.name | IN($mine[]))) | .name')
[ -z "$critical" ] || { echo "Critical AWS managed policies attached: $critical"; exit 1; }`}</Snippet>
        </div>

        <div>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Watch only the AWS managed policies you actually have attached
            (your own customer-managed policies are not in the archive, so they
            are filtered out by ARN):
          </p>
          <Snippet>{`aws iam list-attached-role-policies --role-name my-role \\
  | jq -r '.AttachedPolicies[]
      | select(.PolicyArn | contains(":iam::aws:policy/"))
      | .PolicyName' \\
  | while read -r name; do
      curl -s --compressed "${BASE}/policies/\${name}.json" \\
        | jq -r '"\\(.name) \\(.versionId) last changed \\(.lastModified)"'
    done`}</Snippet>
        </div>
      </section>

      <section id="agent-skill" className="space-y-4 scroll-mt-20">
        <div className="flex items-center gap-2">
          <Bot className="w-5 h-5 text-zinc-500 dark:text-zinc-400" />
          <h2 className="text-xl font-bold font-mono text-zinc-900 dark:text-white">
            Use it from an AI agent
          </h2>
        </div>
        <p className="text-sm text-zinc-600 dark:text-zinc-400 leading-relaxed max-w-3xl">
          Coding agents answer questions about AWS managed policies from
          memory, and AWS changes these policies several times a week. The{" "}
          <a
            href={SKILL_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-red-600 dark:text-red-400 hover:underline font-medium"
          >
            iamtrail skill
          </a>{" "}
          has them query this API instead, and cite the page each answer comes
          from. It needs no AWS credentials, only Python 3.9 or{" "}
          <code className="font-mono text-xs">curl</code> and{" "}
          <code className="font-mono text-xs">jq</code>.
        </p>

        <div className="grid gap-3 md:grid-cols-2">
          {AGENT_QUESTIONS.map((q) => (
            <div
              key={q.ask}
              className="border border-zinc-200 dark:border-zinc-800 rounded-lg p-4 bg-white dark:bg-zinc-900"
            >
              <p className="text-sm font-medium text-zinc-900 dark:text-white">
                &ldquo;{q.ask}&rdquo;
              </p>
              <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                {q.answer}
              </p>
            </div>
          ))}
        </div>

        <div>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Claude Code:
          </p>
          <Snippet>{`/plugin install iamtrail --marketplace zoph-io/IAMTrail`}</Snippet>
          <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
            Before Claude Code 2.1.275, run{" "}
            <code className="font-mono">/plugin marketplace add zoph-io/IAMTrail</code>{" "}
            first, then{" "}
            <code className="font-mono">/plugin install iamtrail@iamtrail</code>.
          </p>
        </div>

        <div>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Codex, Cursor, Kiro and other agents that read skills:
          </p>
          <Snippet>{`npx skills add zoph-io/IAMTrail`}</Snippet>
        </div>

        <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed max-w-3xl">
          It covers AWS managed policies only. For the roles and policies in
          your own account, and for which actions an API operation needs, use
          the{" "}
          <a
            href="https://github.com/aws/agent-toolkit-for-aws"
            target="_blank"
            rel="noopener noreferrer"
            className="text-red-600 dark:text-red-400 hover:underline"
          >
            Agent Toolkit for AWS
          </a>
          ; the two work side by side.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-bold font-mono text-zinc-900 dark:text-white">
          Stability and fair use
        </h2>
        <ul className="space-y-2 text-sm text-zinc-600 dark:text-zinc-400 leading-relaxed list-disc pl-5">
          <li>
            Fields are added, never removed or repurposed, within a version. A
            breaking change means a new path under{" "}
            <code className="font-mono text-xs">/api/v2/</code>.
          </li>
          <li>
            Files under <code className="font-mono text-xs">/api/v1/</code> are
            regenerated on every deploy and served with a short cache lifetime.
            The scraper runs hourly, every day, so polling more than a few
            times an hour buys you nothing.
          </li>
          <li>
            There is a rate limit of 500 requests per five minutes per IP
            address, which is roughly ten times what any normal use of this API
            needs. Exceed it and you get{" "}
            <code className="font-mono text-xs">429</code> with a JSON body
            until the window clears. If you need bulk access, mirror the files
            rather than fetching them in a loop.
          </li>
          <li>
            Always send{" "}
            <code className="font-mono text-xs">Accept-Encoding: gzip</code>,
            which is what{" "}
            <code className="font-mono text-xs">--compressed</code> does above.
            Plain <code className="font-mono text-xs">curl</code> omits it, and{" "}
            <code className="font-mono text-xs">actions.json</code> is 4.5 MB
            uncompressed against 256 KB gzipped.
          </li>
          <li>
            <code className="font-mono text-xs">changes.json</code> covers the
            recent window that the archive replay indexes. For anything older,
            read a policy&apos;s own{" "}
            <code className="font-mono text-xs">history</code>, which goes back
            to 2019.
          </li>
          <li>
            This is an unofficial archive, not an AWS service, and it carries no
            uptime guarantee. If you need a hard dependency, mirror the files.
          </li>
          <li>
            The data is GPL-3.0, same as the{" "}
            <a
              href="https://github.com/zoph-io/IAMTrail"
              target="_blank"
              rel="noopener noreferrer"
              className="text-red-600 dark:text-red-400 hover:underline"
            >
              repository
            </a>
            . Attribution to IAMTrail is appreciated.
          </li>
        </ul>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-bold font-mono text-zinc-900 dark:text-white">
          Prefer a feed?
        </h2>
        <p className="text-sm text-zinc-600 dark:text-zinc-400 leading-relaxed">
          If you want to read changes rather than process them, the{" "}
          <Link
            href="/feeds"
            className="text-red-600 dark:text-red-400 hover:underline font-medium"
          >
            RSS feeds
          </Link>{" "}
          carry the same information in the same words, and{" "}
          <Link
            href="/subscribe"
            className="text-red-600 dark:text-red-400 hover:underline font-medium"
          >
            email digests
          </Link>{" "}
          can be narrowed to specific policies.
        </p>
      </section>

      <RelatedPages current="/api" />
    </div>
  );
}
