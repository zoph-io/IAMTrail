const fs = require("fs");
const path = require("path");
const https = require("https");
const { spawnSync } = require("child_process");
const { simpleGit } = require("simple-git");
const yaml = require("js-yaml");
const { generateUsageStats } = require("./generate-usage-stats");
const wording = require("./change-wording");
const reinventWindow = require("./reinvent-window");
const { fetchWhatsNew } = require("./whats-new");
const { buildActionOperations } = require("./action-operations");
const { createRiskEngine, diffAssessments, LEVELS } = require("./policy-risk");

const REPO_ROOT = path.join(__dirname, "../..");
const POLICIES_DIR = path.join(REPO_ROOT, "policies");
const FINDINGS_DIR = path.join(REPO_ROOT, "findings");
const PATHFINDING_PATHS_JSON = path.join(
  REPO_ROOT,
  "data/pathfinding/paths.json"
);
const ACTION_REGISTRY_JSON = path.join(REPO_ROOT, "data/action-registry.json");
const POLICY_DELTAS_JSON = path.join(
  REPO_ROOT,
  "data/policy-change-deltas.json"
);
const IAM_METADATA_JSON = path.join(REPO_ROOT, "data/iam-metadata.json");
const OUTPUT_DIR = path.join(__dirname, "../public/data");
const PUBLIC_DIR = path.join(__dirname, "../public");
const FEEDS_DIR = path.join(PUBLIC_DIR, "feeds");
// The public contract, held apart from public/data so the site's own files stay
// free to change shape without breaking anyone consuming the API.
const API_VERSION = "v1";
const API_DIR = path.join(PUBLIC_DIR, "api", API_VERSION);
const API_POLICIES_DIR = path.join(API_DIR, "policies");
// One timestamp for the whole run, so a consumer that fetches two resources can
// tell whether they came from the same build.
const GENERATED_AT = new Date().toISOString();
const SITE_URL = "https://iamtrail.com";
const GITHUB_REPO = "https://github.com/zoph-io/IAMTrail";
const git = simpleGit(REPO_ROOT);

/** Map legacy git author names to IAMTrail for UI and exports. */
function displayAuthorName(name) {
  if (!name || typeof name !== "string") return name;
  const t = name.trim();
  if (/^mamip\s*bot$/i.test(t)) return "IAMTrail";
  if (/mamip-github-actions/i.test(t)) return "IAMTrail";
  return name;
}

/**
 * First-ever sighting of each IAM action and service prefix, from
 * data/action-registry.json (built by automation/scripts/build_action_registry.py).
 *
 * The registry replays the whole archive, so it knows when an action appeared for
 * the first time anywhere - which the per-policy git history cannot answer, since
 * a prefix new to AWS can arrive inside a policy that has existed since 2019.
 *
 * Keys are lowercased there because IAM matches actions case-insensitively and
 * AWS is inconsistent about it. Required: the build fails rather than publishing a
 * site with no discoveries in it.
 *
 * Anything whose first sighting is the archive's own first commit is flagged
 * sinceStart: those actions already existed in 2019 when tracking began, so their
 * date is the archive's floor and says nothing about when AWS shipped them.
 */
/**
 * Read a generated data file the build cannot honestly do without.
 *
 * These loaders used to fall back to empty maps so the site would still build. That
 * was worse than a failed build: /discoveries rendered empty, the feeds dropped
 * their permissions-management callouts, and the deploy went green, so the site
 * published "nothing ever happened" with no signal to anyone. The deploy workflow
 * regenerates all of these immediately before this script runs, so an absent or
 * unparseable file is a defect and must stop the deploy.
 */
function readRequired(file, whatBreaks, howToFix) {
  const shown = path.relative(process.cwd(), file);
  if (!fs.existsSync(file)) {
    console.error(`\n❌ Missing ${shown}\n   ${whatBreaks}\n   Fix: ${howToFix}\n`);
    process.exit(1);
  }
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    console.error(
      `\n❌ Could not parse ${shown}: ${e.message}\n   ${whatBreaks}\n   Fix: ${howToFix}\n`
    );
    process.exit(1);
  }
}

function loadActionRegistry() {
  const raw = readRequired(
    ACTION_REGISTRY_JSON,
    "Without it every action page loses its first-seen date and /discoveries and the discoveries feed render empty, which reads as though AWS has never shipped a new action.",
    "python3 automation/scripts/build_action_registry.py"
  );
  const entries = Object.entries(raw.entries || {});

  // Derived rather than hardcoded, so a rebased or re-imported archive stays right.
  let baseline = null;
  for (const [, value] of entries) {
    if (!baseline || (value.first_seen_at || "") < baseline.first_seen_at) {
      baseline = value;
    }
  }
  const baselineCommit = baseline ? baseline.first_commit_sha : "";
  const archiveStart = baseline ? baseline.first_seen_at.slice(0, 10) : "";

  const actions = {};
  const services = {};
  // Registry keys are lowercased because IAM is case-insensitive; this keeps the
  // casing AWS shipped, for display. Held apart from the sightings so it does not
  // get spread into every entry of the action index.
  const actionLabels = {};
  let sinceStartCount = 0;
  for (const [key, value] of entries) {
    // Day precision is all an action page shows, and it keeps the index small.
    const firstSeen = (value.first_seen_at || "").slice(0, 10);
    if (!firstSeen) continue;
    const sighting = { firstSeen, firstPolicy: value.first_policy || "" };
    if (value.first_commit_sha && value.first_commit_sha === baselineCommit) {
      sighting.sinceStart = true;
      sinceStartCount++;
    }
    if (key.startsWith("act#")) {
      actions[key.slice(4)] = sighting;
      actionLabels[key.slice(4)] = value.first_action || key.slice(4);
    } else if (key.startsWith("svc#")) {
      services[key.slice(4)] = sighting;
    }
  }
  console.log(
    `   🕵️  Action registry: first-seen for ${Object.keys(actions).length} actions, ` +
      `${Object.keys(services).length} services (${sinceStartCount} present at archive start ${archiveStart})`
  );
  return { actions, services, actionLabels, archiveStart };
}

/**
 * What each recent commit actually changed, from data/policy-change-deltas.json
 * (built by the same archive replay as the action registry).
 *
 * Keyed by "<sha>:<policyName>" because one commit can touch several policies.
 * Insertion order is the file's own newest-first order, so iterating the values
 * gives a ready-made timeline for /changes.
 *
 * Required: the build fails rather than publishing feeds that name a policy without
 * ever saying what changed in it.
 *
 * Memoized: the per-policy history, the changes timeline, the public API and the
 * feeds all want the same map, and it is a 400 KB parse.
 */
let policyChangeDeltasCache = null;
function loadPolicyChangeDeltas() {
  if (policyChangeDeltasCache) return policyChangeDeltasCache;

  const raw = readRequired(
    POLICY_DELTAS_JSON,
    "Without it /changes is empty and every feed item says only that a policy was updated, instead of which actions were added or removed.",
    "python3 automation/scripts/build_action_registry.py"
  );
  const byCommit = new Map();
  for (const change of raw.changes || []) {
    if (!change.sha || !change.policyName) continue;
    byCommit.set(`${change.sha}:${change.policyName}`, change);
  }
  console.log(`   🧾 Change deltas: ${byCommit.size} recent policy changes`);
  policyChangeDeltasCache = byCommit;
  return byCommit;
}

/**
 * Access levels and friendly service names, from data/iam-metadata.json.
 *
 * The same file ships inside the notification Lambdas, so a feed item and a post
 * about the same change describe it in the same words.
 */
let iamMetadataCache = null;
function loadIamMetadata() {
  if (iamMetadataCache) return iamMetadataCache;

  const raw = readRequired(
    IAM_METADATA_JSON,
    "Without it no feed item flags permissions management, so a policy granting iam:PassRole reads like any routine update, and services show as bare prefixes.",
    "python3 automation/scripts/build_iam_metadata.py"
  );
  iamMetadataCache = {
    permissionsManagement: new Set(raw.permissionsManagement || []),
    serviceNames: raw.serviceNames || {},
  };
  return iamMetadataCache;
}

function iamActionToSlug(action) {
  return Buffer.from(action, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return fetchUrl(res.headers.location).then(resolve, reject);
        }
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve(data));
        res.on("error", reject);
      })
      .on("error", reject);
  });
}

/**
 * An IAM action pattern as a regex, matched the way IAM does: case-insensitive,
 * `*` for any run of characters and `?` for one, the colon included. Mirrored in
 * website/lib/iamActionPattern.ts for the pages that match in the browser.
 */
function iamPatternRegex(pattern) {
  let body = "";
  for (const ch of pattern) {
    if (ch === "*") body += ".*";
    else if (ch === "?") body += ".";
    else body += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${body}$`, "i");
}

/**
 * The bucket a wildcard pattern is filed under: its lowercased service prefix, or
 * "*" when the prefix itself is wildcarded (`*`, `*:Get*`), since those can match
 * an action of any service.
 */
function wildcardBucket(pattern) {
  const colon = pattern.indexOf(":");
  const prefix = colon > 0 ? pattern.slice(0, colon) : pattern;
  return /[*?]/.test(prefix) ? "*" : prefix.toLowerCase();
}

/**
 * Build per-policy git history from a SINGLE `git log --name-only` pass over
 * policies/ instead of spawning one `git log` subprocess per policy
 * (~1,566 sequential spawns, the dominant cost of data generation).
 *
 * Stored history entries are newest-first and uncapped: the seven-year archive
 * is the point of the site, and truncating it only pushed readers to GitHub to
 * see the rest. The deepest policy is ReadOnlyAccess at 115 commits, so the
 * whole history costs a few KB per file. Modification counts and first-seen
 * dates come from the same pass, and bulk-reformat days are detected here so
 * every consumer shares one definition.
 *
 * Returns:
 * - historyByPolicy: Map<name, entries[]> (newest-first, full history)
 * - versionsCountByPolicy: Map<name, count> of real modifications (excluding
 *   bulk-reformat days)
 * - firstSeenByPolicy: Map<name, ISO date> of the oldest commit
 * - bulkDays: Set<YYYY-MM-DD> of false-positive bulk-reformat days
 */
async function buildPolicyHistory() {
  const BULK_DAY_THRESHOLD = 50;
  const COMMIT_PREFIX = "__C__";
  // --no-renames matches the previous per-path behavior (no --follow, no
  // false rename/copy detection).
  const raw = await git.raw([
    "log",
    "--no-renames",
    `--format=${COMMIT_PREFIX}%H|%aI|%s|%an`,
    "--name-only",
    "--",
    "policies/",
  ]);
  const historyByPolicy = new Map();
  const daysByPolicy = new Map();
  const firstSeenByPolicy = new Map();
  const commitsByDate = {};
  let current = null;
  for (const line of (raw || "").split("\n")) {
    if (line.startsWith(COMMIT_PREFIX)) {
      const [hash, date, message, author_name] = line
        .slice(COMMIT_PREFIX.length)
        .split("|");
      current = { hash, date, message, author_name };
      continue;
    }
    if (!current) continue;
    const trimmed = line.trim();
    if (!trimmed.startsWith("policies/")) continue;
    const policyName = trimmed.slice("policies/".length);
    if (!policyName || policyName.includes("/")) continue;

    let entries = historyByPolicy.get(policyName);
    if (!entries) {
      entries = [];
      historyByPolicy.set(policyName, entries);
    }
    entries.push(current);

    // Uncapped per-policy day tracking for accurate modification counts.
    const day = new Date(current.date).toISOString().slice(0, 10);
    let days = daysByPolicy.get(policyName);
    if (!days) {
      days = [];
      daysByPolicy.set(policyName, days);
    }
    days.push(day);

    // Log is newest-first, so the last commit seen per policy is its oldest.
    firstSeenByPolicy.set(policyName, current.date);

    // Global per-policy-file changes per day (2019 import excluded, matching
    // the chart-data bulk-day logic).
    if (!day.startsWith("2019-")) {
      commitsByDate[day] = (commitsByDate[day] || 0) + 1;
    }
  }

  // Bulk-reformat days: any day where >= BULK_DAY_THRESHOLD policy files
  // changed (e.g. jq -S key-sorting, invisible character normalization) is
  // treated as false-positive churn rather than real modifications.
  const bulkDays = new Set(
    Object.entries(commitsByDate)
      .filter(([, count]) => count >= BULK_DAY_THRESHOLD)
      .map(([day]) => day)
  );

  // Real modification count per policy: uncapped, excluding bulk-reformat days.
  const versionsCountByPolicy = new Map();
  for (const [policyName, days] of daysByPolicy) {
    let count = 0;
    for (const day of days) {
      if (!bulkDays.has(day)) count++;
    }
    versionsCountByPolicy.set(policyName, count);
  }

  return { historyByPolicy, versionsCountByPolicy, firstSeenByPolicy, bulkDays };
}

/**
 * The pathfinding.cloud privilege escalation catalog, refreshed by the
 * data-freshness workflow. Required: without it every policy would read as
 * having no escalation path, which is the one thing /findings must never claim
 * by accident.
 */
function loadPathfindingCatalog() {
  const raw = readRequired(
    PATHFINDING_PATHS_JSON,
    "Without it /findings and every policy page report no privilege escalation paths, which reads as though no managed policy can escalate.",
    'curl -fsSL "https://pathfinding.cloud/paths.json" -o data/pathfinding/paths.json'
  );
  if (!Array.isArray(raw) || raw.length === 0) {
    console.error(`\n❌ ${path.relative(process.cwd(), PATHFINDING_PATHS_JSON)} holds no paths\n`);
    process.exit(1);
  }
  let catalogLastUpdated = null;
  for (const p of raw) {
    const lu = p.gitMetadata?.lastUpdated;
    if (typeof lu === "string" && (!catalogLastUpdated || lu > catalogLastUpdated)) {
      catalogLastUpdated = lu;
    }
  }
  return { paths: raw, catalogLastUpdated };
}

/**
 * Many "<rev>:<path>" blobs from one `git cat-file --batch` process rather than
 * a subprocess each. A spec that does not resolve, because the policy did not
 * exist at that revision, maps to null.
 */
function readGitBlobs(specs) {
  const blobs = new Map();
  if (!specs.length) return blobs;
  const result = spawnSync("git", ["cat-file", "--batch"], {
    cwd: REPO_ROOT,
    input: `${specs.join("\n")}\n`,
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`git cat-file --batch failed: ${result.stderr}`);
  }
  const out = result.stdout;
  let pos = 0;
  for (const spec of specs) {
    const eol = out.indexOf(10, pos);
    if (eol < 0) throw new Error(`git cat-file --batch ended early at ${spec}`);
    const header = out.toString("utf8", pos, eol);
    pos = eol + 1;
    if (/ (missing|ambiguous)$/.test(header)) {
      blobs.set(spec, null);
      continue;
    }
    const size = Number(header.split(" ")[2]);
    blobs.set(spec, out.toString("utf8", pos, pos + size));
    pos += size + 1;
  }
  return blobs;
}

/**
 * When each service prefix first appeared in AWS's Service Authorization
 * Reference, read from the commit history of data/iam-metadata.json (refreshed
 * daily since it was added). This is what tells a brand-new service from an
 * existing one that only now shows up in a managed policy: AWS Wickr gaining a
 * managed policy is not a re:Invent spoiler, an undocumented prefix is.
 *
 * Returns { start, since } where start is the first snapshot's day and since
 * maps prefix -> first day it was listed. A prefix already in the first
 * snapshot maps to start, meaning "on or before". Null when there is no
 * history (shallow clone, no git), so the page simply does not classify.
 */
function loadDocsHistory() {
  const rel = path.relative(REPO_ROOT, IAM_METADATA_JSON);
  const log = spawnSync(
    "git",
    ["log", "--reverse", "--format=%H %cs", "--", rel],
    { cwd: REPO_ROOT, encoding: "utf8" }
  );
  if (log.status !== 0 || !log.stdout.trim()) return null;
  const commits = log.stdout
    .trim()
    .split("\n")
    .map((line) => {
      const [sha, date] = line.split(" ");
      return { sha, date };
    });
  const specs = commits.map((c) => `${c.sha}:${rel}`);
  let blobs;
  try {
    blobs = readGitBlobs(specs);
  } catch (error) {
    console.error(`   Docs history unavailable: ${error.message}`);
    return null;
  }
  const since = {};
  for (const [index, commit] of commits.entries()) {
    const blob = blobs.get(specs[index]);
    if (!blob) continue;
    let names;
    try {
      names = JSON.parse(blob).serviceNames || {};
    } catch {
      continue;
    }
    for (const prefix of Object.keys(names)) {
      if (!since[prefix]) since[prefix] = commit.date;
    }
  }
  // Today's working copy may list prefixes not committed yet.
  for (const prefix of Object.keys(loadIamMetadata().serviceNames)) {
    if (!since[prefix]) since[prefix] = GENERATED_AT.slice(0, 10);
  }
  return { start: commits[0].date, since };
}

const RISK_CHANGE_WINDOW_DAYS = 90;

/**
 * Every recent policy version whose risk differs from the one before it, newest
 * first. This is what only an archive can say: not that a policy is risky, but
 * that AWS made it so on a given day.
 *
 * Access Analyzer findings exist only for the current version, so both sides are
 * assessed from the document alone to compare like with like.
 */
function computeRiskChanges({ historyByPolicy, bulkDays, riskEngine, currentPolicies }) {
  const since = Date.parse(GENERATED_AT) - RISK_CHANGE_WINDOW_DAYS * 86_400_000;
  const commits = [];
  for (const [policyName, entries] of historyByPolicy) {
    if (!currentPolicies.has(policyName)) continue;
    for (const entry of entries) {
      if (Date.parse(entry.date) < since) break;
      if (bulkDays.has(new Date(entry.date).toISOString().slice(0, 10))) continue;
      commits.push({ policyName, hash: entry.hash, date: entry.date });
    }
  }
  const spec = (rev, name) => `${rev}:policies/${name}`;
  const blobs = readGitBlobs(
    commits.flatMap((c) => [spec(c.hash, c.policyName), spec(`${c.hash}^`, c.policyName)])
  );
  // undefined when a version exists but cannot be parsed, like the empty files
  // an interrupted scrape once committed: no honest comparison is possible.
  const assessBlob = (text) => {
    if (text === null) return null;
    try {
      return riskEngine.assess(JSON.parse(text).PolicyVersion?.Document);
    } catch {
      return undefined;
    }
  };

  const changes = [];
  let unreadable = 0;
  for (const c of commits) {
    const after = assessBlob(blobs.get(spec(c.hash, c.policyName)));
    const before = assessBlob(blobs.get(spec(`${c.hash}^`, c.policyName)));
    if (after === undefined || before === undefined) {
      unreadable++;
      continue;
    }
    if (!after) continue;
    const base = { policy: c.policyName, date: c.date, hash: c.hash };
    if (before === null) {
      if (after.level === "critical" || after.level === "high") {
        changes.push({
          ...base,
          kind: "new",
          from: null,
          to: after.level,
          direction: "riskier",
          added: after.signals
            .filter((s) => s.severity !== "medium")
            .map((s) => ({ id: s.id, title: s.title, severity: s.severity })),
          removed: [],
          pathsAdded: after.openPathIds,
          pathsRemoved: [],
        });
      }
      continue;
    }
    const diff = diffAssessments(before, after);
    if (diff) changes.push({ ...base, kind: "change", ...diff });
  }
  if (unreadable) {
    console.log(`   ⚠️  Risk timeline: ${unreadable} versions could not be parsed and were not compared`);
  }
  changes.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  return changes;
}

const SERVICE_REFERENCE_URL = "https://servicereference.us-east-1.amazonaws.com/";

/** GET and parse JSON, failing on a non-2xx and retrying transient errors. */
async function fetchJson(url, attempts = 4) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "IAMTrail/1.0" } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.json();
    } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
}

/**
 * public/data/action-operations.json: for each archived action, the AWS API
 * operations that need it, from the Operations block of AWS's Service Reference.
 * Every service file is fetched, since an operation in one service can need
 * another service's action. One failed file and the whole mapping is marked
 * unavailable rather than shipped with a service silently missing.
 */
async function writeActionOperations(actions) {
  const out = {
    schemaVersion: 1,
    source: "aws-service-reference",
    sourceUrl: SERVICE_REFERENCE_URL,
    sourceDocs:
      "https://docs.aws.amazon.com/service-authorization/latest/reference/service-reference.html",
    generatedAt: GENERATED_AT,
    available: false,
    operations: {},
  };
  console.log("🔎 Fetching AWS Service Reference operations...");
  try {
    const index = await fetchJson(SERVICE_REFERENCE_URL);
    const entries = index.filter((e) => e && e.service && e.url);
    const services = [];
    for (let i = 0; i < entries.length; i += 16) {
      const batch = entries.slice(i, i + 16);
      const docs = await Promise.all(batch.map((e) => fetchJson(e.url)));
      batch.forEach((e, j) => services.push({ service: e.service, document: docs[j] }));
    }
    out.operations = buildActionOperations(services, actions);
    out.available = true;
    console.log(
      `   🔗 API operations: ${Object.keys(out.operations).length} of ${new Set(actions.map((a) => a.toLowerCase())).size} archived actions (case-insensitive) mapped from ${entries.length} services`
    );
  } catch (err) {
    console.warn("⚠️  Could not build action operations:", err.message);
  }
  fs.writeFileSync(
    path.join(OUTPUT_DIR, "action-operations.json"),
    JSON.stringify(out)
  );
}

async function generatePolicyData() {
  console.log("🔍 Scanning policies directory...");

  // Read all policy files
  const policyFiles = fs
    .readdirSync(POLICIES_DIR)
    .filter((file) => !file.startsWith(".") && file !== "README.md");

  console.log(`📊 Found ${policyFiles.length} policies`);

  const policies = [];
  const errors = [];
  const allCommitEntries = [];
  const uniqueLiteralActions = new Set();
  const actionBuckets = new Map();
  const policiesWithWildcard = new Set();
  const wildcardPoliciesByService = {};
  const pathfinding = loadPathfindingCatalog();
  const riskEngine = createRiskEngine({
    paths: pathfinding.paths,
    permissionsManagement: loadIamMetadata().permissionsManagement,
  });
  console.log(`🧭 Pathfinding catalog: ${riskEngine.pathsInCatalog} paths with required permissions`);
  // Every policy's assessment, and the Access Analyzer findings read alongside it.
  const riskByPolicy = new Map();
  const accessAnalyzerByPolicy = new Map();

  function actionBucket(action) {
    if (!actionBuckets.has(action)) {
      actionBuckets.set(action, {
        actionAllow: new Set(),
        actionDeny: new Set(),
        notAction: new Set(),
      });
    }
    return actionBuckets.get(action);
  }

  function noteWildcardPolicy(policyName, actionStr) {
    policiesWithWildcard.add(policyName);
    const colon = actionStr.indexOf(":");
    const prefix =
      colon > 0 ? actionStr.slice(0, colon).toLowerCase() : "";
    if (prefix && prefix !== "*") {
      if (!wildcardPoliciesByService[prefix]) {
        wildcardPoliciesByService[prefix] = new Set();
      }
      wildcardPoliciesByService[prefix].add(policyName);
    }
  }

  // Allow wildcards, filed by service prefix and then by the pattern itself, so a
  // pattern shared by forty policies is stored once rather than on every action
  // it matches. Listing ReadOnlyAccess under each of its thousands of actions
  // would have doubled a 4 MB index.
  const wildcardGrants = {};
  function noteWildcardGrant(policyName, pattern) {
    const trimmed = pattern.trim();
    const bucket = wildcardBucket(trimmed);
    if (!wildcardGrants[bucket]) wildcardGrants[bucket] = {};
    if (!wildcardGrants[bucket][trimmed]) wildcardGrants[bucket][trimmed] = new Set();
    wildcardGrants[bucket][trimmed].add(policyName);
  }

  // Read deprecated policies early so per-policy detail can reference it
  const deprecatedPath = path.join(REPO_ROOT, "DEPRECATED.json");
  let deprecated = {};
  if (fs.existsSync(deprecatedPath)) {
    deprecated = JSON.parse(fs.readFileSync(deprecatedPath, "utf8"));
  }

  function computeLifespan(startISO, endDateStr) {
    if (!startISO || !endDateStr || endDateStr === "Unknown") return null;
    const start = new Date(startISO);
    const end = new Date(endDateStr);
    if (isNaN(start) || isNaN(end) || end <= start) return null;
    let years = end.getFullYear() - start.getFullYear();
    let months = end.getMonth() - start.getMonth();
    if (months < 0) { years--; months += 12; }
    const parts = [];
    if (years > 0) parts.push(`${years} year${years !== 1 ? "s" : ""}`);
    if (months > 0) parts.push(`${months} month${months !== 1 ? "s" : ""}`);
    return parts.length > 0 ? parts.join(", ") : "< 1 month";
  }

  console.log("🕘 Building git history (single pass)...");
  const {
    historyByPolicy,
    versionsCountByPolicy,
    firstSeenByPolicy,
    bulkDays,
  } = await buildPolicyHistory();

  // What each recent commit actually changed, so a version history row can say
  // "31 actions added" instead of only naming the version it bumped to.
  const changeDeltas = loadPolicyChangeDeltas();
  const iamMeta = loadIamMetadata();

  for (const policyName of policyFiles) {
    try {
      const policyPath = path.join(POLICIES_DIR, policyName);

      // Read policy content
      const content = fs.readFileSync(policyPath, "utf8");
      let policyData;
      try {
        policyData = JSON.parse(content);
      } catch (e) {
        console.warn(`⚠️  Could not parse JSON for ${policyName}, skipping`);
        continue;
      }

      const logEntries = historyByPolicy.get(policyName) || [];

      for (const entry of logEntries) {
        allCommitEntries.push({
          date: entry.date,
          message: entry.message,
          hash: entry.hash,
          policyName,
        });
      }

      // Get file stats
      const stats = fs.statSync(policyPath);

      // Count actions and extract service prefixes from IAM actions
      let actionCount = 0;
      const servicePrefixes = new Set();
      try {
        const statements =
          policyData.PolicyVersion?.Document?.Statement || [];
        const stmtArray = Array.isArray(statements)
          ? statements
          : [statements];
        for (const stmt of stmtArray) {
          const effect = stmt.Effect === "Deny" ? "Deny" : "Allow";

          if (stmt.Action) {
            const raw = stmt.Action;
            const actionArray = Array.isArray(raw) ? raw : [raw];
            actionCount += actionArray.length;
            for (const action of actionArray) {
              if (typeof action !== "string") continue;
              const prefix = action.split(":")[0];
              if (prefix && prefix !== "*") {
                servicePrefixes.add(prefix.toLowerCase());
              }
              if (action.includes("*")) {
                noteWildcardPolicy(policyName, action);
                if (effect === "Allow") noteWildcardGrant(policyName, action);
                continue;
              }
              uniqueLiteralActions.add(action);
              const b = actionBucket(action);
              if (effect === "Deny") b.actionDeny.add(policyName);
              else b.actionAllow.add(policyName);
            }
          }

          if (stmt.NotAction) {
            const raw = stmt.NotAction;
            const actionArray = Array.isArray(raw) ? raw : [raw];
            actionCount += actionArray.length;
            for (const action of actionArray) {
              if (typeof action !== "string") continue;
              const prefix = action.split(":")[0];
              if (prefix && prefix !== "*") {
                servicePrefixes.add(prefix.toLowerCase());
              }
              if (action.includes("*")) {
                noteWildcardPolicy(policyName, action);
                continue;
              }
              uniqueLiteralActions.add(action);
              actionBucket(action).notAction.add(policyName);
            }
          }
        }
      } catch (e) {
        // skip action parsing errors
      }

      const firstSeenDate =
        firstSeenByPolicy.get(policyName) ||
        (logEntries.length > 0
          ? logEntries[logEntries.length - 1].date
          : stats.mtime.toISOString());

      const policy = {
        name: policyName,
        createDate: policyData.PolicyVersion?.CreateDate || null,
        versionId: policyData.PolicyVersion?.VersionId || null,
        lastModified: logEntries.length > 0
          ? logEntries[0].date
          : stats.mtime.toISOString(),
        versionsCount: versionsCountByPolicy.get(policyName) ?? logEntries.length,
        size: stats.size,
        actionCount,
        servicePrefixes: [...servicePrefixes],
        firstSeen: firstSeenDate,
        // Deliberately short: this object is also spread into summary.json's
        // stats lists (mostModified, recentlyUpdated, newest, oldest), and the
        // full history belongs in the per-policy file that the detail page
        // actually loads.
        history: logEntries.slice(0, 10).map((entry) => ({
          hash: entry.hash,
          date: entry.date,
          message: entry.message,
          author: displayAuthorName(entry.author_name),
        })),
      };

      policies.push(policy);

      // The detail page gets every version, each carrying what it changed when
      // the archive replay reached back far enough to know.
      const fullHistory = logEntries.map((entry) => {
        const row = {
          hash: entry.hash,
          date: entry.date,
          message: entry.message,
          author: displayAuthorName(entry.author_name),
        };
        const delta = normalizeDelta(
          changeDeltas.get(`${entry.hash}:${policyName}`),
          iamMeta
        );
        if (delta) row.delta = delta;
        return row;
      });

      // A policy with no file here has no Access Analyzer finding. One that cannot
      // be read is not the same thing, so it stops the build instead of quietly
      // dropping the policy's security warnings.
      let accessAnalyzerFindings = [];
      const findingsPath = path.join(FINDINGS_DIR, `${policyName}.json`);
      if (fs.existsSync(findingsPath)) {
        const arr = readRequired(
          findingsPath,
          "The policy would lose its Access Analyzer findings on /findings and on its own page.",
          "re-run the policy validation workflow, or delete the file if the policy has no findings"
        );
        accessAnalyzerFindings = (Array.isArray(arr) ? arr : []).map((f) => ({
          source: "access_analyzer",
          findingType: f.findingType,
          findingDetails: f.findingDetails,
          issueCode: f.issueCode,
          learnMoreLink: f.learnMoreLink,
        }));
      }
      if (accessAnalyzerFindings.length) {
        accessAnalyzerByPolicy.set(policyName, accessAnalyzerFindings);
      }

      const risk = riskEngine.assess(policyData.PolicyVersion?.Document, {
        securityWarnings: accessAnalyzerFindings.filter(
          (f) => f.findingType === "SECURITY_WARNING"
        ),
      });
      riskByPolicy.set(policyName, risk);

      // Save individual policy with full content
      const policyDetail = {
        ...policy,
        history: fullHistory,
        content: policyData,
        deprecation: deprecated[policyName]
          ? {
              date: deprecated[policyName],
              lifespan: computeLifespan(
                policy.createDate || policy.firstSeen,
                deprecated[policyName]
              ),
            }
          : null,
        securitySignals: {
          accessAnalyzerFindings,
          risk: risk.level ? { level: risk.level, signals: risk.signals } : null,
        },
      };

      fs.writeFileSync(
        path.join(OUTPUT_DIR, `${policyName}.json`),
        JSON.stringify(policyDetail, null, 2)
      );

      // Public API twin. Named fields only, so a consumer is not exposed to the
      // site's UI-shaped extras (securitySignals, servicePrefixes) that exist to
      // serve a component and may be reshaped at any time.
      fs.writeFileSync(
        path.join(API_POLICIES_DIR, `${policyName}.json`),
        JSON.stringify({
          schemaVersion: 1,
          generatedAt: GENERATED_AT,
          name: policyName,
          arn: `arn:aws:iam::aws:policy/${policyName}`,
          versionId: policy.versionId,
          createDate: policy.createDate,
          lastModified: policy.lastModified,
          firstSeen: policy.firstSeen,
          versionsCount: policy.versionsCount,
          actionCount,
          deprecatedOn: deprecated[policyName] || null,
          document: policyData.PolicyVersion?.Document ?? null,
          history: fullHistory,
        })
      );
    } catch (error) {
      errors.push({ policyName, error: error.message });
      console.error(`❌ Error processing ${policyName}:`, error.message);
    }
  }

  // Sort and calculate stats
  policies.sort((a, b) => new Date(b.lastModified) - new Date(a.lastModified));

  // Brand new policies: v1 (never updated by AWS) created within a recent
  // window, so this genuinely spotlights new services/features instead of every
  // old-but-unchanged v1 policy. Tune the window with BRAND_NEW_WINDOW_DAYS.
  const BRAND_NEW_WINDOW_DAYS = 90;
  const brandNewCutoff = new Date();
  brandNewCutoff.setDate(brandNewCutoff.getDate() - BRAND_NEW_WINDOW_DAYS);
  const brandNewPolicies = [...policies]
    .filter(
      (p) =>
        p.versionId === "v1" &&
        p.createDate &&
        new Date(p.createDate) >= brandNewCutoff
    )
    .sort((a, b) => new Date(b.createDate) - new Date(a.createDate));

  const wildcardPoliciesByServiceCounts = {};
  for (const [svc, set] of Object.entries(wildcardPoliciesByService)) {
    wildcardPoliciesByServiceCounts[svc] = set.size;
  }

  const stats = {
    totalPolicies: policies.length,
    uniqueLiteralActionCount: uniqueLiteralActions.size,
    policiesWithWildcardActions: policiesWithWildcard.size,
    wildcardPoliciesByService: wildcardPoliciesByServiceCounts,
    lastUpdate: new Date().toISOString(),
    mostModified: [...policies]
      .sort((a, b) => b.versionsCount - a.versionsCount)
      .slice(0, 10),
    recentlyUpdated: policies.slice(0, 10),
    newest: [...policies]
      .filter((p) => p.createDate)
      .sort((a, b) => new Date(b.createDate) - new Date(a.createDate))
      .slice(0, 10),
    oldest: [...policies]
      .sort((a, b) => new Date(a.lastModified) - new Date(b.lastModified))
      .slice(0, 10),
    brandNew: brandNewPolicies,
    brandNewWindowDays: BRAND_NEW_WINDOW_DAYS,
  };

  // Policies by year (based on first-seen in git)
  const policiesByYear = {};
  for (const p of policies) {
    const year = new Date(p.firstSeen).getFullYear().toString();
    policiesByYear[year] = (policiesByYear[year] || 0) + 1;
  }
  stats.policiesByYear = policiesByYear;

  // Largest policies by action count
  stats.largestByActionCount = [...policies]
    .sort((a, b) => b.actionCount - a.actionCount)
    .slice(0, 20)
    .map((p) => ({ name: p.name, actionCount: p.actionCount }));

  // Service growth: find the earliest year each IAM service prefix appeared
  const serviceFirstSeen = {};
  for (const p of policies) {
    const year = new Date(p.firstSeen).getFullYear();
    for (const svc of p.servicePrefixes) {
      if (!serviceFirstSeen[svc] || year < serviceFirstSeen[svc]) {
        serviceFirstSeen[svc] = year;
      }
    }
  }
  const serviceGrowth = {};
  for (const [svc, year] of Object.entries(serviceFirstSeen)) {
    const yearStr = year.toString();
    if (!serviceGrowth[yearStr]) {
      serviceGrowth[yearStr] = [];
    }
    serviceGrowth[yearStr].push(svc);
  }
  for (const year of Object.keys(serviceGrowth)) {
    serviceGrowth[year].sort();
  }
  stats.serviceGrowth = serviceGrowth;

  // --- New chart data aggregations ---
  // 2019 is always excluded: it's the initial fork/import, not real activity.
  console.log("📈 Computing chart data from git history...");

  // Build a lookup of each policy's first-seen year and date
  const newPoliciesByYear = {};
  const newPoliciesByReinventYear = {};
  for (const p of policies) {
    const d = new Date(p.firstSeen);
    const yr = d.getUTCFullYear();
    if (yr === 2019) continue;
    const yrStr = yr.toString();
    newPoliciesByYear[yrStr] = (newPoliciesByYear[yrStr] || 0) + 1;

    const season = reinventWindow.seasonYear(p.firstSeen);
    if (season) {
      newPoliciesByReinventYear[season] =
        (newPoliciesByReinventYear[season] || 0) + 1;
    }
  }

  // Filter commit entries to exclude 2019
  const filteredEntries = allCommitEntries.filter(
    (e) => new Date(e.date).getUTCFullYear() !== 2019
  );

  // Bulk-reformat days (jq -S key-sorting, invisible character normalization,
  // etc. that made every policy appear modified) are detected once, uncapped,
  // in buildPolicyHistory() and reused here so chart data, modification counts,
  // and volatility all share one definition.
  if (bulkDays.size > 0) {
    console.log(
      `   ⚠️  Excluding ${wording.plural(bulkDays.size, "bulk-reformat day")}: ${[...bulkDays].join(", ")}`
    );
  }
  const cleanEntries = filteredEntries.filter(
    (e) => !bulkDays.has(new Date(e.date).toISOString().slice(0, 10))
  );
  const cleanDates = cleanEntries.map((e) => new Date(e.date));

  stats.bulkDaysExcluded = [...bulkDays].sort();

  // Monthly seasonality: aggregate commits by calendar month (01-12)
  const changesByMonth = {};
  for (let m = 1; m <= 12; m++) {
    changesByMonth[String(m).padStart(2, "0")] = 0;
  }
  for (const d of cleanDates) {
    const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
    changesByMonth[mo]++;
  }
  stats.changesByMonth = changesByMonth;

  // re:Invent pulse: October 1 - December 31, the same season /reinvent uses.
  const reinventByYear = {};
  for (const e of cleanEntries) {
    const season = reinventWindow.seasonYear(e.date);
    if (season) {
      reinventByYear[season] = (reinventByYear[season] || 0) + 1;
    }
  }
  const reinventYears = Object.keys(reinventByYear).sort();
  stats.reinventPulse = reinventYears.map((yr) => ({
    year: yr,
    changes: reinventByYear[yr] || 0,
    newPolicies: newPoliciesByReinventYear[yr] || 0,
  }));
  stats.reinventWindow = reinventWindow.WINDOW_LABEL;

  // Version distribution: count policies at each current version
  const versionDist = {};
  for (const p of policies) {
    const v = p.versionId || "unknown";
    versionDist[v] = (versionDist[v] || 0) + 1;
  }
  stats.versionDistribution = versionDist;

  // Top version policies (the most-revised outliers)
  stats.topVersionPolicies = [...policies]
    .map((p) => {
      const num = parseInt((p.versionId || "v0").replace("v", ""), 10) || 0;
      return { name: p.name, version: p.versionId || "v0", versionNumber: num };
    })
    .sort((a, b) => b.versionNumber - a.versionNumber)
    .slice(0, 10);

  // Yearly velocity: total commits per year, with new-launches from firstSeen
  const velocityTotalByYear = {};
  for (const e of cleanEntries) {
    const yr = new Date(e.date).getUTCFullYear().toString();
    velocityTotalByYear[yr] = (velocityTotalByYear[yr] || 0) + 1;
  }
  const velYears = Object.keys(velocityTotalByYear).sort();
  stats.yearlyVelocity = velYears.map((yr) => {
    const total = velocityTotalByYear[yr] || 0;
    const np = newPoliciesByYear[yr] || 0;
    return { year: yr, total, newPolicies: np, updates: total - np };
  });

  // Most volatile this year (trailing 12 months). Counted from cleanEntries
  // (excludes 2019 + bulk-reformat days) so it reflects real changes and is not
  // capped by the truncated per-policy history array.
  const oneYearAgo = new Date();
  oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);
  const recentChanges = {};
  for (const e of cleanEntries) {
    if (new Date(e.date) >= oneYearAgo) {
      recentChanges[e.policyName] = (recentChanges[e.policyName] || 0) + 1;
    }
  }
  stats.volatileThisYear = Object.entries(recentChanges)
    .filter(([, count]) => count > 1)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([name, changesThisYear]) => ({ name, changesThisYear }));

  console.log(
    `   📈 Chart data: ${cleanEntries.length} commit entries (excl. 2019 + ${wording.plural(bulkDays.size, "bulk day")}), ` +
      `${reinventYears.length} re:Invent years, ` +
      `${stats.volatileThisYear.length} volatile policies`
  );

  // deprecated dict was loaded before the per-policy loop

  // IAM action inverse index (literal strings only; wildcards excluded from keys)
  const registry = loadActionRegistry();
  const actionsOut = {};
  for (const action of [...uniqueLiteralActions].sort()) {
    const b = actionBucket(action);
    const sighting = registry.actions[action.toLowerCase()];
    actionsOut[action] = {
      actionAllowPolicies: [...b.actionAllow].sort(),
      actionDenyPolicies: [...b.actionDeny].sort(),
      notActionPolicies: [...b.notAction].sort(),
      ...(sighting || {}),
    };
  }

  const wildcardGrantsOut = {};
  const compiledGrants = {};
  for (const bucket of Object.keys(wildcardGrants).sort()) {
    wildcardGrantsOut[bucket] = {};
    compiledGrants[bucket] = [];
    for (const pattern of Object.keys(wildcardGrants[bucket]).sort()) {
      const names = [...wildcardGrants[bucket][pattern]].sort();
      wildcardGrantsOut[bucket][pattern] = names;
      compiledGrants[bucket].push({ re: iamPatternRegex(pattern), names });
    }
  }
  // Policies that allow an action only through a wildcard, for the sitemap: an
  // action page lists them, so it changes whenever one of them does.
  function wildcardPoliciesFor(action) {
    const out = new Set();
    for (const key of [wildcardBucket(action), "*"]) {
      for (const { re, names } of compiledGrants[key] || []) {
        if (re.test(action)) names.forEach((n) => out.add(n));
      }
    }
    return out;
  }

  const actionIndexPayload = {
    schemaVersion: 1,
    generatedAt: GENERATED_AT,
    stats: {
      uniqueLiteralActionCount: uniqueLiteralActions.size,
      policiesWithWildcardActions: policiesWithWildcard.size,
      wildcardPoliciesByService: wildcardPoliciesByServiceCounts,
    },
    effectiveGrantPreview: null,
    actions: actionsOut,
    // Allow-statement wildcards, keyed by lowercased service prefix ("*" when the
    // prefix is itself wildcarded), then pattern, then the policies using it.
    // Match an action against its prefix bucket and the "*" bucket to find every
    // policy that grants it without naming it.
    wildcardGrants: wildcardGrantsOut,
    // Per service prefix rather than repeated on every action, since a prefix
    // arrives only once and thousands of actions can share it.
    services: registry.services,
    archiveStart: registry.archiveStart,
  };
  fs.writeFileSync(
    path.join(OUTPUT_DIR, "action-index.json"),
    JSON.stringify(actionIndexPayload)
  );
  // One file rather than 14,928 per-action files: it is 272 KB over the wire
  // compressed, and a consumer that wants one action can index it locally far
  // faster than it could make one request per action.
  fs.writeFileSync(
    path.join(API_DIR, "actions.json"),
    JSON.stringify(actionIndexPayload)
  );
  console.log(
    `   🔑 Action index: ${uniqueLiteralActions.size} literal actions, ${policiesWithWildcard.size} policies with wildcards`
  );

  // Discoveries feed: first-ever sightings, newest first. A dedicated file rather
  // than the 4.4 MB action index, so the page loads only what it renders. Nothing
  // is capped: the page fetches this file to search it, and a capped file would
  // mean a search box that silently misses older sightings. CloudFront compresses
  // it, and the repetition across dates and policy names compresses well.

  // Actions per prefix, counted from the registry so it reflects the whole
  // archive rather than only the actions still present today.
  const registryActionsByPrefix = {};
  for (const action of Object.keys(registry.actions)) {
    const prefix = action.split(":", 1)[0];
    registryActionsByPrefix[prefix] = (registryActionsByPrefix[prefix] || 0) + 1;
  }

  // Anything present at the 2019 import is excluded throughout: its date is when
  // tracking began, not when AWS introduced it.
  const discoveredServices = Object.entries(registry.services)
    .filter(([, v]) => !v.sinceStart)
    .map(([prefix, v]) => ({
      prefix,
      firstSeen: v.firstSeen,
      firstPolicy: v.firstPolicy,
      actionCount: registryActionsByPrefix[prefix] || 0,
    }))
    .sort((a, b) => b.firstSeen.localeCompare(a.firstSeen));

  const newServiceDates = new Set(
    discoveredServices.map((s) => `${s.prefix}|${s.firstSeen}`)
  );
  // Canonical casing of actions still present today, which is what the action
  // page slugs are built from. Anything since removed gets no link.
  const currentActionCasing = {};
  for (const action of Object.keys(actionsOut)) {
    currentActionCasing[action.toLowerCase()] = action;
  }
  // Actions that landed on a service prefix that already existed. The ones that
  // arrived with their prefix are already represented by the service entry.
  const discoveredActions = Object.entries(registry.actions)
    .filter(
      ([action, v]) =>
        !v.sinceStart &&
        !newServiceDates.has(`${action.split(":", 1)[0]}|${v.firstSeen}`)
    )
    .map(([action, v]) => ({
      action: currentActionCasing[action] || registry.actionLabels[action] || action,
      firstSeen: v.firstSeen,
      firstPolicy: v.firstPolicy,
      hasPage: Boolean(currentActionCasing[action]),
    }))
    .sort((a, b) => b.firstSeen.localeCompare(a.firstSeen));

  const discoveriesPayload = {
    schemaVersion: 1,
    generatedAt: GENERATED_AT,
    archiveStart: registry.archiveStart,
    stats: {
      totalNewServices: discoveredServices.length,
      totalNewActions: discoveredActions.length,
      servicesSinceStart: Object.values(registry.services).filter(
        (v) => v.sinceStart
      ).length,
    },
    services: discoveredServices,
    actions: discoveredActions,
  };
  fs.writeFileSync(
    path.join(OUTPUT_DIR, "discoveries.json"),
    JSON.stringify(discoveriesPayload)
  );
  fs.writeFileSync(
    path.join(API_DIR, "discoveries.json"),
    JSON.stringify(discoveriesPayload)
  );
  console.log(
    `   🛰️  Discoveries: ${discoveredServices.length} service prefixes and ` +
      `${discoveredActions.length} actions first seen after ${registry.archiveStart}`
  );

  // SAR-style action definitions (iam-dataset by Ian McKay) intersected with our action keys
  const IAM_DEFINITION_URL =
    "https://raw.githubusercontent.com/iann0036/iam-dataset/main/aws/iam_definition.json";
  const LIST_CAP = 30;
  const attributionText =
    "Action descriptions and access metadata from iam-dataset (Ian McKay, github.com/iann0036/iam-dataset), MIT license. Derived from the AWS Service Authorization Reference; not guaranteed current.";

  function slimPrivilegeRecord(serviceName, priv) {
    const resourceTypes = [];
    const dependentActions = [];
    const seenR = new Set();
    const seenD = new Set();
    for (const rt of priv.resource_types || []) {
      if (resourceTypes.length < LIST_CAP) {
        const t = (rt.resource_type && String(rt.resource_type).trim()) || "";
        if (t && !seenR.has(t)) {
          seenR.add(t);
          resourceTypes.push(t);
        }
      }
      const deps = rt.dependent_actions || [];
      const depArr = Array.isArray(deps) ? deps : [deps];
      for (const da of depArr) {
        if (dependentActions.length >= LIST_CAP) break;
        if (typeof da === "string" && da && !seenD.has(da)) {
          seenD.add(da);
          dependentActions.push(da);
        }
      }
      if (resourceTypes.length >= LIST_CAP && dependentActions.length >= LIST_CAP)
        break;
    }
    return {
      description: priv.description || "",
      accessLevel: priv.access_level || "",
      serviceName: serviceName || "",
      resourceTypes,
      dependentActions,
    };
  }

  console.log("🔎 Fetching iam-dataset (iam_definition.json)...");
  let actionDefinitionsOut = {
    schemaVersion: 1,
    source: "iam-dataset",
    sourceUrl: "https://github.com/iann0036/iam-dataset",
    sourceLicense: "MIT",
    attribution: attributionText,
    generatedAt: GENERATED_AT,
    definitions: {},
  };
  try {
    const iamDefRaw = await fetchUrl(IAM_DEFINITION_URL);
    const iamDef = JSON.parse(iamDefRaw);
    const lookupByActionLower = {};
    if (Array.isArray(iamDef)) {
      for (const svc of iamDef) {
        const prefix = (svc.prefix && String(svc.prefix)) || "";
        const serviceName = (svc.service_name && String(svc.service_name)) || "";
        if (!prefix) continue;
        for (const priv of svc.privileges || []) {
          const p = priv.privilege && String(priv.privilege);
          if (!p) continue;
          const canonical = `${prefix}:${p}`;
          lookupByActionLower[canonical.toLowerCase()] = slimPrivilegeRecord(
            serviceName,
            priv
          );
        }
      }
    }
    const definitions = {};
    for (const actionKey of Object.keys(actionsOut)) {
      const row = lookupByActionLower[actionKey.toLowerCase()];
      if (row) definitions[actionKey] = row;
    }
    actionDefinitionsOut.definitions = definitions;
    const matched = Object.keys(definitions).length;
    console.log(
      `   📚 Action definitions: ${matched} of ${Object.keys(actionsOut).length} indexed actions matched iam-dataset`
    );
  } catch (err) {
    console.warn("⚠️  Could not build action definitions:", err.message);
  }
  fs.writeFileSync(
    path.join(OUTPUT_DIR, "action-definitions.json"),
    JSON.stringify(actionDefinitionsOut)
  );

  await writeActionOperations(Object.keys(actionsOut));

  // Write summary data
  const summary = {
    stats,
    policies: policies.map((p) => ({
      name: p.name,
      lastModified: p.lastModified,
      createDate: p.createDate,
      versionsCount: p.versionsCount,
      versionId: p.versionId,
      actionCount: p.actionCount,
      ...(riskByPolicy.get(p.name)?.level ? { risk: riskByPolicy.get(p.name).level } : {}),
    })),
    deprecated,
  };

  fs.writeFileSync(
    path.join(OUTPUT_DIR, "summary.json"),
    JSON.stringify(summary, null, 2)
  );

  // The change timeline. The archive's whole purpose is that policies change,
  // and until now the only place that said what changed was the RSS feed.
  console.log("🧾 Building change timeline...");
  const timeline = [...changeDeltas.values()]
    .map((d) => normalizeDelta(d, iamMeta))
    .filter(Boolean)
    .sort((a, b) => new Date(b.date) - new Date(a.date));

  const changesOut = {
    schemaVersion: 1,
    generatedAt: GENERATED_AT,
    stats: {
      total: timeline.length,
      discoveries: timeline.filter(isDiscovery).length,
      permissionsManagement: timeline.filter(
        (c) => c.permissionsManagement.length > 0
      ).length,
      oldest: timeline.length ? timeline[timeline.length - 1].date : null,
      newest: timeline.length ? timeline[0].date : null,
    },
    changes: timeline,
  };
  fs.writeFileSync(
    path.join(OUTPUT_DIR, "changes.json"),
    JSON.stringify(changesOut)
  );
  console.log(
    `   🧾 Timeline: ${timeline.length} changes, ${changesOut.stats.discoveries} carrying a discovery`
  );

  // --- Public API ---
  console.log(`🔌 Writing /api/${API_VERSION} ...`);
  fs.writeFileSync(
    path.join(API_DIR, "changes.json"),
    JSON.stringify(changesOut)
  );
  fs.writeFileSync(
    path.join(API_DIR, "policies.json"),
    JSON.stringify({
      schemaVersion: 1,
      generatedAt: GENERATED_AT,
      count: policies.length,
      policies: policies.map((p) => ({
        name: p.name,
        arn: `arn:aws:iam::aws:policy/${p.name}`,
        versionId: p.versionId,
        createDate: p.createDate,
        lastModified: p.lastModified,
        versionsCount: p.versionsCount,
        actionCount: p.actionCount,
        deprecatedOn: deprecated[p.name] || null,
      })),
    })
  );

  // Fetch known AWS accounts from fwdcloudsec community
  console.log("🔎 Fetching known AWS accounts...");
  try {
    const yamlText = await fetchUrl(
      "https://raw.githubusercontent.com/fwdcloudsec/known_aws_accounts/main/accounts.yaml"
    );
    const accounts = yaml.load(yamlText);
    fs.writeFileSync(
      path.join(OUTPUT_DIR, "known-accounts.json"),
      JSON.stringify(accounts, null, 2)
    );
    console.log(`   🏢 Known accounts entries: ${accounts.length}`);
  } catch (err) {
    console.warn("⚠️  Could not fetch known AWS accounts:", err.message);
  }

  // Risk, from the policy documents themselves, plus Access Analyzer's
  // validation, which is mostly hygiene and is kept apart from it. Not wrapped
  // in a try: a /findings page that fails to build must fail the deploy, not
  // publish "no risky policies".
  console.log("🔎 Assessing policy risk...");
  const riskCounts = { critical: 0, high: 0, medium: 0 };
  const riskSignalCounts = {};
  const riskPolicies = [];
  let escalationAny = 0;
  let escalationOpen = 0;
  for (const p of policies) {
    const r = riskByPolicy.get(p.name);
    if (!r || !r.level) continue;
    riskCounts[r.level]++;
    if (r.pathIds.length) escalationAny++;
    if (r.openPathIds.length) escalationOpen++;
    for (const s of r.signals) riskSignalCounts[s.id] = (riskSignalCounts[s.id] || 0) + 1;
    riskPolicies.push({
      name: p.name,
      level: r.level,
      score: r.score,
      headline: r.signals[0].title,
      reason: r.signals[0].summary,
      signals: r.signals.map((s) => ({ id: s.id, severity: s.severity, title: s.title })),
      paths: r.pathIds.length,
      openPaths: r.openPathIds.length,
      lastModified: p.lastModified,
    });
  }
  riskPolicies.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  const riskChanges = computeRiskChanges({
    historyByPolicy,
    bulkDays,
    riskEngine,
    currentPolicies: new Set(policies.map((p) => p.name)),
  });

  const byType = { ERROR: 0, SECURITY_WARNING: 0, WARNING: 0, SUGGESTION: 0 };
  const accessAnalyzerPolicies = [...accessAnalyzerByPolicy]
    .map(([name, findings]) => ({ name, findings }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const pol of accessAnalyzerPolicies) {
    for (const f of pol.findings) {
      if (byType[f.findingType] !== undefined) byType[f.findingType]++;
    }
  }

  const findingsData = {
    lastUpdated: GENERATED_AT.slice(0, 10),
    generatedAt: GENERATED_AT,
    totalPoliciesAnalyzed: policies.length,
    risk: {
      counts: riskCounts,
      signalCounts: riskSignalCounts,
      escalationAny,
      escalationOpen,
      policies: riskPolicies,
      changesWindowDays: RISK_CHANGE_WINDOW_DAYS,
      changes: riskChanges,
    },
    pathfinding: {
      attribution:
        "Privilege escalation paths from pathfinding.cloud (Apache-2.0, open source by Datadog).",
      catalogLastUpdated: pathfinding.catalogLastUpdated,
      pathsInCatalog: riskEngine.pathsInCatalog,
    },
    accessAnalyzer: {
      policiesWithFindings: accessAnalyzerPolicies.length,
      totalFindingRows: Object.values(byType).reduce((a, b) => a + b, 0),
      byType,
      policies: accessAnalyzerPolicies,
    },
  };
  fs.writeFileSync(path.join(OUTPUT_DIR, "findings.json"), JSON.stringify(findingsData));
  // What the "check your policies" box needs and nothing more: every tracked
  // name, so it can tell a policy with no signal from one it does not know.
  fs.writeFileSync(
    path.join(OUTPUT_DIR, "risk-lookup.json"),
    JSON.stringify({
      names: policies.map((p) => p.name).sort(),
      risk: Object.fromEntries(riskPolicies.map((p) => [p.name, [p.level, p.headline]])),
    })
  );
  fs.writeFileSync(
    path.join(API_DIR, "risk.json"),
    JSON.stringify({
      schemaVersion: 1,
      generatedAt: GENERATED_AT,
      documentation: `${SITE_URL}/findings/#methodology`,
      levels: LEVELS,
      count: riskPolicies.length,
      policies: riskPolicies.map((p) => {
        const r = riskByPolicy.get(p.name);
        const open = new Set(r.openPathIds);
        return {
          name: p.name,
          level: p.level,
          signals: p.signals,
          escalationPaths: r.pathIds.map((id) => ({ id, unrestricted: open.has(id) })),
        };
      }),
    })
  );
  console.log(
    `   🚨 Risk: ${riskCounts.critical} critical, ${riskCounts.high} high, ${riskCounts.medium} medium; ` +
      `${riskChanges.length} risk changes in ${RISK_CHANGE_WINDOW_DAYS} days`
  );
  console.log(
    `   🛡️  Access Analyzer: ${accessAnalyzerPolicies.length} policies with a finding, ${findingsData.accessAnalyzer.totalFindingRows} rows`
  );

  // Sitemaps. /sitemap.xml is an index over one child per page type, so Search
  // Console reports indexing coverage per section instead of one number for
  // ~17k URLs. lastmod is the date the page content last changed, never the
  // build date: a lastmod that is always "today" teaches crawlers to ignore it.
  console.log("🗺️  Generating sitemaps...");
  const sitemapDate = (value) => {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().split("T")[0];
  };
  const latestDate = (dates) =>
    dates.reduce((max, d) => (d && (!max || d > max) ? d : max), null);

  const policyLastmod = new Map(
    policies.map((p) => [p.name, sitemapDate(p.lastModified)])
  );
  const archiveLastmod = latestDate([...policyLastmod.values()]);

  // Pages rendered from the policy archive change exactly when a policy does.
  // Endpoints, GuardDuty, findings and the static pages have other sources, so
  // they carry no lastmod rather than a guessed one.
  const pageEntries = [
    { loc: "/", priority: "1.0", changefreq: "daily", lastmod: archiveLastmod },
    { loc: "/changes/", priority: "0.9", changefreq: "hourly", lastmod: archiveLastmod },
    { loc: "/policies/", priority: "0.9", changefreq: "daily", lastmod: archiveLastmod },
    { loc: "/findings/", priority: "0.8", changefreq: "daily" },
    { loc: "/deprecated/", priority: "0.7", changefreq: "weekly", lastmod: archiveLastmod },
    { loc: "/most-active/", priority: "0.7", changefreq: "weekly", lastmod: archiveLastmod },
    { loc: "/accounts/", priority: "0.7", changefreq: "weekly", lastmod: archiveLastmod },
    { loc: "/largest-policies/", priority: "0.7", changefreq: "weekly", lastmod: archiveLastmod },
    { loc: "/service-growth/", priority: "0.7", changefreq: "weekly", lastmod: archiveLastmod },
    { loc: "/stats/", priority: "0.7", changefreq: "weekly", lastmod: archiveLastmod },
    { loc: "/brand-new/", priority: "0.7", changefreq: "daily", lastmod: archiveLastmod },
    { loc: "/subscribe/", priority: "0.6", changefreq: "monthly" },
    { loc: "/usage/", priority: "0.3", changefreq: "daily" },
    { loc: "/discoveries/", priority: "0.8", changefreq: "daily", lastmod: archiveLastmod },
    { loc: "/endpoints/", priority: "0.8", changefreq: "daily" },
    { loc: "/guardduty/", priority: "0.8", changefreq: "daily" },
    { loc: "/feeds/", priority: "0.5", changefreq: "weekly" },
    { loc: "/api/", priority: "0.5", changefreq: "monthly" },
    { loc: "/about/", priority: "0.5", changefreq: "monthly" },
  ];
  const policyEntries = policies.map((p) => ({
    loc: `/policies/${encodeURIComponent(p.name)}/`,
    priority: "0.6",
    changefreq: "weekly",
    lastmod: policyLastmod.get(p.name),
  }));
  // An action page lists the policies that allow, deny or NotAction it, so it
  // changes whenever any of them does.
  const actionEntries = Object.keys(actionsOut)
    .sort()
    .map((action) => {
      const a = actionsOut[action];
      const names = [
        ...a.actionAllowPolicies,
        ...a.actionDenyPolicies,
        ...a.notActionPolicies,
        ...wildcardPoliciesFor(action),
      ];
      return {
        loc: `/actions/${iamActionToSlug(action)}/`,
        priority: "0.5",
        changefreq: "weekly",
        lastmod: latestDate(names.map((n) => policyLastmod.get(n))),
      };
    });

  const urlsetXml = (entries) => `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries
  .map(
    (e) => `  <url>
    <loc>${SITE_URL}${e.loc}</loc>${e.lastmod ? `
    <lastmod>${e.lastmod}</lastmod>` : ""}
    <changefreq>${e.changefreq}</changefreq>
    <priority>${e.priority}</priority>
  </url>`
  )
  .join("\n")}
</urlset>`;

  const sitemapChildren = [
    { file: "sitemap-pages.xml", entries: pageEntries },
    { file: "sitemap-policies.xml", entries: policyEntries },
    { file: "sitemap-actions.xml", entries: actionEntries },
  ];
  for (const child of sitemapChildren) {
    fs.writeFileSync(path.join(PUBLIC_DIR, child.file), urlsetXml(child.entries));
  }
  const sitemapIndexXml = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemapChildren
  .map((child) => {
    const lastmod = latestDate(child.entries.map((e) => e.lastmod));
    return `  <sitemap>
    <loc>${SITE_URL}/${child.file}</loc>${lastmod ? `
    <lastmod>${lastmod}</lastmod>` : ""}
  </sitemap>`;
  })
  .join("\n")}
</sitemapindex>`;
  fs.writeFileSync(path.join(PUBLIC_DIR, "sitemap.xml"), sitemapIndexXml);
  console.log(
    `   🗺️  Sitemap entries: ${sitemapChildren
      .map((c) => `${c.file} ${c.entries.length}`)
      .join(", ")}`
  );

  // The one URL a consumer has to hard-code. Everything else is reachable from
  // here, so a future v2 can move files without breaking a client that starts
  // by reading this document.
  const apiBase = `${SITE_URL}/api/${API_VERSION}`;
  fs.writeFileSync(
    path.join(API_DIR, "index.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        apiVersion: API_VERSION,
        generatedAt: GENERATED_AT,
        name: "IAMTrail API",
        description:
          "An unofficial archive of AWS Managed IAM Policy changes, tracked since 2019 by zoph.io.",
        documentation: `${SITE_URL}/api/`,
        license: "GPL-3.0",
        source: GITHUB_REPO,
        counts: {
          policies: policies.length,
          changes: timeline.length,
          literalActions: uniqueLiteralActions.size,
          discoveredServices: discoveredServices.length,
          discoveredActions: discoveredActions.length,
        },
        resources: {
          policies: `${apiBase}/policies.json`,
          policy: `${apiBase}/policies/{policyName}.json`,
          changes: `${apiBase}/changes.json`,
          actions: `${apiBase}/actions.json`,
          discoveries: `${apiBase}/discoveries.json`,
          reinvent: `${apiBase}/reinvent.json`,
          risk: `${apiBase}/risk.json`,
        },
        feeds: {
          all: `${SITE_URL}/feeds/all.xml`,
          discoveries: `${SITE_URL}/feeds/discoveries.xml`,
          iamPolicies: `${SITE_URL}/feeds/iam-policies.xml`,
          endpoints: `${SITE_URL}/feeds/endpoints.xml`,
          guardduty: `${SITE_URL}/feeds/guardduty.xml`,
        },
      },
      null,
      2
    )
  );
  console.log(`   🔌 API ${API_VERSION}: ${policies.length + 7} documents`);

  console.log("✅ Data generation complete!");
  console.log(`   📁 Policies processed: ${policies.length}`);
  console.log(`   ⚠️  Errors: ${errors.length}`);
  console.log(`   📊 Output directory: ${OUTPUT_DIR}`);

  const reinventActions = Object.entries(registry.actions)
    .filter(([, value]) => !value.sinceStart && value.firstSeen)
    .map(([action, value]) => ({
      action:
        currentActionCasing[action] || registry.actionLabels[action] || action,
      firstSeen: value.firstSeen,
      firstPolicy: value.firstPolicy || "",
      hasPage: Boolean(currentActionCasing[action]),
    }));

  return {
    policies,
    allCommitEntries,
    discoveredServices,
    discoveredActions,
    reinventInput: {
      services: discoveredServices,
      actions: reinventActions,
      policies: policies.map((p) => ({ name: p.name, firstSeen: p.firstSeen })),
      changeDates: cleanEntries.map((e) => e.date),
    },
  };
}

const GUARDDUTY_DIR = path.join(REPO_ROOT, "data/guardduty");

async function generateGuardDutyData() {
  console.log("\n🛡️  Generating GuardDuty announcements data...");

  if (!fs.existsSync(GUARDDUTY_DIR)) {
    console.log("   ⚠️  No data/guardduty/ found, skipping GuardDuty data generation");
    return { announcements: [] };
  }

  const files = fs
    .readdirSync(GUARDDUTY_DIR)
    .filter((f) => f.endsWith(".json") && f !== "import-summary.json")
    .sort()
    .reverse();

  if (files.length === 0) {
    console.log("   ⚠️  No GuardDuty announcement files found");
    return { announcements: [] };
  }

  const announcements = [];
  const typeCounts = {};

  for (const file of files) {
    try {
      const data = JSON.parse(
        fs.readFileSync(path.join(GUARDDUTY_DIR, file), "utf8")
      );
      const type = data.type || "UNKNOWN";
      typeCounts[type] = (typeCounts[type] || 0) + 1;

      announcements.push({
        type,
        detected_at: data.detected_at || "",
        description: data.description || "",
        short_description: data.short_description || "",
        link: data.link || "",
        gist_url: data.gist_url || "",
      });
    } catch (e) {
      console.warn(`   ⚠️  Could not parse ${file}: ${e.message}`);
    }
  }

  announcements.sort(
    (a, b) => new Date(b.detected_at) - new Date(a.detected_at)
  );

  const summary = {
    lastUpdated: new Date().toISOString(),
    stats: {
      total: announcements.length,
      typeCounts,
    },
    announcements,
  };

  fs.writeFileSync(
    path.join(OUTPUT_DIR, "guardduty-summary.json"),
    JSON.stringify(summary, null, 2)
  );

  console.log(
    `   🛡️  GuardDuty: ${announcements.length} announcements (${Object.entries(typeCounts)
      .map(([t, c]) => `${t}: ${c}`)
      .join(", ")})`
  );

  return { announcements };
}

const ENDPOINTS_PATH = path.join(REPO_ROOT, "data/endpoints.json");
const ENDPOINT_CHANGES_DIR = path.join(REPO_ROOT, "data/endpoint-changes");

async function generateEndpointsData() {
  console.log("\n🌐 Generating endpoints data...");

  if (!fs.existsSync(ENDPOINTS_PATH)) {
    console.log("   ⚠️  No data/endpoints.json found, skipping endpoints data generation");
    return { allChangeRecords: [] };
  }

  const endpointsRaw = JSON.parse(fs.readFileSync(ENDPOINTS_PATH, "utf8"));
  const partitions = endpointsRaw.partitions || [];

  let totalRegions = 0;
  let totalServices = 0;
  const partitionSummaries = [];

  for (const p of partitions) {
    const regions = Object.entries(p.regions || {}).map(([code, info]) => ({
      code,
      name: info.description || code,
    }));
    regions.sort((a, b) => a.code.localeCompare(b.code));

    const services = Object.entries(p.services || {}).map(([id, svc]) => {
      const endpoints = Object.keys(svc.endpoints || {});
      const nonFipsEndpoints = endpoints.filter(
        (e) =>
          !e.startsWith("fips-") &&
          e !== "aws-global" &&
          e !== "aws-cn-global" &&
          e !== "aws-us-gov-global"
      );
      return {
        id,
        endpointCount: endpoints.length,
        regionCount: nonFipsEndpoints.length,
        isRegionalized: svc.isRegionalized !== false,
      };
    });
    services.sort((a, b) => a.id.localeCompare(b.id));

    totalRegions += regions.length;
    totalServices += services.length;

    partitionSummaries.push({
      partition: p.partition,
      partitionName: p.partitionName,
      dnsSuffix: p.dnsSuffix,
      regionCount: regions.length,
      serviceCount: services.length,
      regions,
      services,
    });
  }

  let allChangeRecords = [];
  if (fs.existsSync(ENDPOINT_CHANGES_DIR)) {
    const changeFiles = fs
      .readdirSync(ENDPOINT_CHANGES_DIR)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .reverse();

    for (const file of changeFiles) {
      try {
        const data = JSON.parse(
          fs.readFileSync(path.join(ENDPOINT_CHANGES_DIR, file), "utf8")
        );
        allChangeRecords.push(data);
      } catch (e) {
        console.warn(`   ⚠️  Could not parse ${file}: ${e.message}`);
      }
    }
  }

  const changeTypeCounts = {};
  const partitionCounts = {};
  const monthlyActivity = {};
  const serviceCounts = {};
  const regionCounts = {};
  const newRegionTimeline = [];

  for (const record of allChangeRecords) {
    const month = record.detected_at.slice(0, 7);
    monthlyActivity[month] = (monthlyActivity[month] || 0) + 1;

    for (const c of record.changes) {
      changeTypeCounts[c.type] = (changeTypeCounts[c.type] || 0) + 1;
      partitionCounts[c.partition] = (partitionCounts[c.partition] || 0) + 1;

      if (c.service) {
        serviceCounts[c.service] = (serviceCounts[c.service] || 0) + 1;
      }
      if (c.new_regions) {
        for (const r of c.new_regions) {
          regionCounts[r] = (regionCounts[r] || 0) + 1;
        }
      }
      if (c.type === "new_region") {
        newRegionTimeline.push({
          region: c.id,
          partition: c.partition,
          detected_at: record.detected_at,
          description: c.description,
        });
      }
    }
  }

  const topServices = Object.entries(serviceCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([name, count]) => ({ name, count }));

  const topRegions = Object.entries(regionCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([name, count]) => ({ name, count }));

  const sortedMonths = Object.entries(monthlyActivity)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, count]) => ({ month, count }));

  newRegionTimeline.sort(
    (a, b) => new Date(a.detected_at).getTime() - new Date(b.detected_at).getTime()
  );

  const endpointsSummary = {
    lastUpdated: new Date().toISOString(),
    currentState: {
      totalRegions,
      totalServices,
      totalPartitions: partitions.length,
      partitions: partitionSummaries,
    },
    changeStats: {
      totalRecords: allChangeRecords.length,
      totalChangeItems: allChangeRecords.reduce(
        (s, r) => s + r.changes.length,
        0
      ),
      uniqueServices: Object.keys(serviceCounts).length,
      uniqueRegions: Object.keys(regionCounts).length,
      changeTypeCounts,
      partitionCounts,
      monthlyActivity: sortedMonths,
      topServices,
      topRegions,
      newRegionTimeline,
      trackingSince: allChangeRecords.length > 0
        ? allChangeRecords[allChangeRecords.length - 1].detected_at
        : null,
    },
    recentChanges: allChangeRecords,
  };

  fs.writeFileSync(
    path.join(OUTPUT_DIR, "endpoints-summary.json"),
    JSON.stringify(endpointsSummary, null, 2)
  );

  console.log(
    `   🌐 Endpoints: ${totalRegions} regions, ${totalServices} services across ${partitions.length} partitions, ${wording.plural(allChangeRecords.length, "change record")}`
  );

  return { allChangeRecords };
}

// Ensure output directories exist
for (const dir of [OUTPUT_DIR, FEEDS_DIR, API_POLICIES_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function toRFC2822(dateStr) {
  return new Date(dateStr).toUTCString();
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Stable, guid-safe form of an arbitrary string. */
function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

/**
 * Truncate at the nearest word boundary, falling back to a hard cut if no
 * good break is available. Used for RSS titles so feed readers don't show
 * sentences clipped mid-word.
 */
function smartTruncate(text, max) {
  if (!text) return "";
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= max) return collapsed;
  const sliced = collapsed.slice(0, max);
  const lastSpace = sliced.lastIndexOf(" ");
  const cutoff = lastSpace > max * 0.6 ? lastSpace : max;
  return `${sliced.slice(0, cutoff).replace(/[.,;:!?\-]+$/, "")}...`;
}

/**
 * A deploy runs on every push to policies/, so a reader polling hourly is never
 * ahead of the data. Six hours, the previous value, told readers to poll far
 * less often than the feed actually changes.
 */
const FEED_TTL_MINUTES = 60;

/**
 * Drop the URLs out of a run of text.
 *
 * Slack linkifies a bare hostname as readily as one with a scheme, so a scheme
 * is not what makes something a link there.
 */
function stripUrls(text) {
  return String(text)
    .replace(/\bhttps?:\/\/\S+/gi, "")
    .replace(/\bwww\.\S+/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Leave an item with exactly one destination: its own <link>.
 *
 * Slack's RSS app posts the item and then unfurls every URL it finds in it, so a
 * body that repeated its own link and added a GitHub one produced two previews
 * for one change, and the 41-link odb discovery blew past Slack's five-link
 * ceiling and got no preview at all. Anchors are unwrapped rather than dropped
 * so the text they wrapped, usually a policy or action name, survives.
 *
 * The feeds below are written not to emit links in the first place, so this is
 * the net rather than the mechanism: AWS writes the GuardDuty announcements and
 * is free to put a URL in one.
 */
let strippedLinkCount = 0;
function sanitizeDescription(html) {
  const unlinked = String(html)
    .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, "$1")
    .replace(/<\/?a\b[^>]*>/gi, "")
    .replace(/\bhttps?:\/\/\S+/gi, "")
    .replace(/\bwww\.\S+/gi, "");
  if (unlinked !== String(html)) strippedLinkCount++;
  return unlinked.replace(/[ \t]{2,}/g, " ");
}

function buildRSSFeed(channel, items) {
  const itemsXml = items
    .map((item) => {
      const categories = (item.categories || [])
        .map((c) => `\n      <category>${escapeXml(c)}</category>`)
        .join("");
      const enclosure = item.enclosure
        ? `\n      <enclosure url="${escapeXml(item.enclosure.url)}" length="${item.enclosure.length}" type="${escapeXml(item.enclosure.type)}" />`
        : "";
      // A guid identifies an item, it is not a destination. Declaring one a
      // permalink invites a reader to resolve it, and several of ours are
      // GitHub commit URLs kept for provenance rather than for reading.
      return `    <item>
      <title>${escapeXml(item.title)}</title>
      <link>${escapeXml(item.link)}</link>
      <guid isPermaLink="false">${escapeXml(item.guid)}</guid>
      <pubDate>${toRFC2822(item.date)}</pubDate>${categories}${enclosure}
      <description><![CDATA[${sanitizeDescription(item.description)}]]></description>
    </item>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(channel.title)}</title>
    <link>${escapeXml(channel.link)}</link>
    <description>${escapeXml(channel.description)}</description>
    <language>en-us</language>
    <lastBuildDate>${toRFC2822(new Date().toISOString())}</lastBuildDate>
    <ttl>${FEED_TTL_MINUTES}</ttl>
    <atom:link href="${escapeXml(channel.feedUrl)}" rel="self" type="application/rss+xml" />
${itemsXml}
  </channel>
</rss>`;
}

/**
 * The per-policy Open Graph card, when it has already been rendered.
 *
 * generate-og runs after this script, so a policy AWS created today has no image
 * on the first build. RSS requires a byte length on an enclosure, so an image we
 * cannot measure is simply left out rather than guessed at.
 */
function policyEnclosure(policyName) {
  const file = path.join(PUBLIC_DIR, "policies", policyName, "opengraph.png");
  try {
    return {
      url: `${SITE_URL}/policies/${encodeURIComponent(policyName)}/opengraph.png`,
      length: fs.statSync(file).size,
      type: "image/png",
    };
  } catch {
    return null;
  }
}

/**
 * How many names an enumeration prints before it says "and N more".
 *
 * Slack truncates a long item, so a body that listed 40 actions pushed the one
 * sentence that says what happened out of view. The full list is on the page the
 * item links to.
 */
const FEED_LIST_CAP = 8;

/** "iam:PassRole, s3:GetObject and 4 more", so a description names names. */
function listActions(actions, cap = FEED_LIST_CAP) {
  const shown = actions.slice(0, cap).map((a) => escapeXml(a));
  const extra = actions.length - shown.length;
  const body = shown.join(", ");
  return extra > 0 ? `${body} and ${extra} more` : body;
}

/**
 * Assemble an item body from paragraphs, one per line of source.
 *
 * The newlines are the point: Slack flattens the HTML rather than rendering it,
 * and a body written on a single line came out as "was updated.View the diff on
 * GitHub". A real newline between blocks survives tag stripping in any client.
 */
function feedBody(blocks) {
  return blocks
    .filter(Boolean)
    .map((block) => `<p>${block}</p>`)
    .join("\n");
}

/**
 * What a single policy change actually did, as a lead sentence and the detail
 * lines under it.
 *
 * The two are returned apart rather than as finished markup because the lead is
 * only worth printing when the title cannot already carry it: a commit touching
 * one policy has that policy in its title, and repeating it a line below is the
 * kind of restatement that makes a feed read like noise. A commit touching six
 * needs every one of them named.
 *
 * Falls back to naming the policy when no delta is available, which happens for
 * a commit older than the window data/policy-change-deltas.json covers.
 */
function describePolicyChange(policyName, delta, meta) {
  const name = escapeXml(policyName);

  if (!delta) {
    return { lead: `${name} was updated.`, details: [] };
  }

  const added = delta.actionsAdded || [];
  const removed = delta.actionsRemoved || [];
  const patternsAdded = delta.patternsAdded || [];
  const patternsRemoved = delta.patternsRemoved || [];
  const escalations = added.filter((a) =>
    meta.permissionsManagement.has(a.toLowerCase())
  );
  const blocks = [];

  const version = delta.versionId ? ` (${escapeXml(delta.versionId)})` : "";
  const lead = `${escapeXml(
    wording.sentence(
      wording.actionDeltaPhrase(added, removed, patternsAdded, patternsRemoved)
    )
  )} in ${name}${version}.`;

  if (delta.newServicePrefixes && delta.newServicePrefixes.length) {
    const named = delta.newServicePrefixes
      .map((p) => escapeXml(serviceLabel(p, meta)))
      .join(", ");
    blocks.push(
      `<strong>${escapeXml(
        wording.sentence(wording.newServicePhrase(delta.newServicePrefixes))
      )}</strong>: ${named}. Never seen in any AWS managed policy before.`
    );
  }

  const newActions = (delta.newActions || []).filter(
    (a) =>
      !(delta.newServicePrefixes || []).includes(a.split(":", 1)[0].toLowerCase())
  );
  if (newActions.length) {
    blocks.push(
      `<strong>${escapeXml(
        wording.sentence(wording.neverBeforeSeen(newActions.length))
      )}</strong>: ${listActions(newActions)}`
    );
  }

  if (escalations.length) {
    blocks.push(
      `<strong>Permissions management</strong>: ${listActions(escalations)}`
    );
  }

  if (added.length) {
    blocks.push(`Actions added: ${listActions(added)}`);
  }
  if (removed.length) {
    blocks.push(`Actions removed: ${listActions(removed)}`);
  }
  if (patternsAdded.length) {
    blocks.push(`Wildcard patterns added: ${escapeXml(patternsAdded.join(", "))}`);
  }
  if (patternsRemoved.length) {
    blocks.push(`Wildcard patterns removed: ${escapeXml(patternsRemoved.join(", "))}`);
  }

  return { lead, details: blocks };
}

/** "Amazon Bedrock (bedrock)", or the bare prefix when iam-dataset has no name. */
function serviceLabel(prefix, meta) {
  const name = meta.serviceNames[prefix];
  return name ? `${name} (${prefix})` : prefix;
}

/**
 * Collapse same-day, same-service action sightings into one entry.
 *
 * AWS lands a service's actions in a single policy commit, so the ungrouped feed
 * was 48 near-identical odb items in a row and nothing else fit on the page. One
 * item per service per day says the same thing and leaves room for the rest.
 */
function groupDiscoveredActions(actions) {
  const groups = new Map();
  for (const entry of actions) {
    const prefix = entry.action.split(":", 1)[0].toLowerCase();
    const key = `${entry.firstSeen}|${prefix}`;
    if (!groups.has(key)) {
      groups.set(key, {
        prefix,
        firstSeen: entry.firstSeen,
        actions: [],
        policies: new Set(),
        hasPage: {},
      });
    }
    const group = groups.get(key);
    group.actions.push(entry.action);
    group.policies.add(entry.firstPolicy);
    group.hasPage[entry.action] = entry.hasPage;
  }
  for (const group of groups.values()) group.actions.sort();
  return [...groups.values()];
}

/**
 * The headline for one policy change, leading with the strongest signal.
 *
 * A change that grants iam:PassRole used to read as an ordinary "2 actions
 * added", so the one line a reader scans in a feed or in Slack gave no reason to
 * open it. Permissions management now rides along with the action count, below
 * a new service and a never-before-seen action but above everything else. The
 * clause is built the way build_bluesky_post builds its own, so the two channels
 * word one finding identically.
 */
function policyChangeTitle(policyName, delta, meta) {
  if (!delta) return `${policyName} updated`;

  if (delta.newServicePrefixes && delta.newServicePrefixes.length) {
    return `${policyName}: ${wording.newServicePhrase(
      delta.newServicePrefixes
    )}`;
  }
  if (delta.newActions && delta.newActions.length) {
    return `${policyName}: ${wording.neverBeforeSeen(delta.newActions.length)}`;
  }
  if (delta.status === "added") {
    const count = (delta.actionsAdded || []).length;
    return `New policy: ${policyName} (${wording.plural(count, "action")})`;
  }
  if (delta.status === "removed") {
    return `Policy removed: ${policyName}`;
  }

  const escalations = meta
    ? (delta.actionsAdded || []).filter((a) =>
        meta.permissionsManagement.has(a.toLowerCase())
      )
    : [];
  const suffix = delta.versionId ? ` (${delta.versionId})` : "";
  const lead = `${policyName}: ${wording.actionDeltaPhrase(
    delta.actionsAdded,
    delta.actionsRemoved,
    delta.patternsAdded,
    delta.patternsRemoved
  )}${suffix}`;
  if (!escalations.length) return lead;
  return `${lead}. ${wording.sentence(
    wording.permissionsManagementPhrase(escalations)
  )}`;
}

/**
 * A policy change as data rather than as feed markup.
 *
 * describePolicyChange renders the same delta into RSS HTML. This is the shape
 * the /changes page, the per-policy version history and the public API all read,
 * so none of them can end up describing a change differently from the feed.
 * Every phrase still comes from change-wording.js, whose Python counterpart in
 * automation/lambdas/shared/policy_diff.py words the emails and social posts.
 *
 * Returns null for a version with no recorded delta: policy-change-deltas.json
 * covers the most recent 1,000 changes, so older versions have none and callers
 * must render them as "no recorded delta" rather than as "nothing changed".
 */
function normalizeDelta(delta, meta) {
  if (!delta) return null;

  const added = delta.actionsAdded || [];
  const removed = delta.actionsRemoved || [];
  const patternsAdded = delta.patternsAdded || [];
  const patternsRemoved = delta.patternsRemoved || [];
  const prefixes = delta.newServicePrefixes || [];

  // An action that is new only because its whole service prefix is new is
  // already reported by the prefix; listing it twice overstates the finding.
  const newActions = (delta.newActions || []).filter(
    (a) => !prefixes.includes(a.split(":", 1)[0].toLowerCase())
  );

  // A pattern's label can lead with "Deny " or "NotAction ", and a bare "*"
  // names no service.
  const patternServices = [...patternsAdded, ...patternsRemoved]
    .map((p) => p.split(" ").pop())
    .filter((p) => p.includes(":"))
    .map((p) => p.split(":", 1)[0].toLowerCase())
    .filter((p) => !/[*?]/.test(p));
  const services = [
    ...new Set([
      ...[...added, ...removed].map((a) => a.split(":", 1)[0].toLowerCase()),
      ...patternServices,
    ]),
  ].sort();

  const permissionsManagement = added.filter((a) =>
    meta.permissionsManagement.has(a.toLowerCase())
  );

  // Every phrase is rendered here rather than in the React components, so the
  // page, the API and the feed all read the same words out of change-wording.js
  // instead of each growing its own way of saying the same thing.
  const phrases = {
    summary: wording.actionDeltaPhrase(added, removed, patternsAdded, patternsRemoved),
    newService: prefixes.length
      ? wording.sentence(wording.newServicePhrase(prefixes))
      : "",
    newActions: newActions.length
      ? wording.sentence(wording.neverBeforeSeen(newActions.length))
      : "",
    permissionsManagement: wording.sentence(
      wording.permissionsManagementPhrase(permissionsManagement)
    ),
  };

  return {
    sha: delta.sha,
    date: delta.date,
    policyName: delta.policyName,
    versionId: delta.versionId || null,
    status: delta.status || "modified",
    headline: policyChangeTitle(delta.policyName, delta, meta),
    summary: phrases.summary,
    phrases,
    actionsAdded: added,
    actionsRemoved: removed,
    patternsAdded,
    patternsRemoved,
    newActions,
    newServicePrefixes: prefixes,
    permissionsManagement,
    services,
    commitUrl: `${GITHUB_REPO}/commit/${delta.sha}`,
  };
}

/** A change worth leading with: it names something never seen in the archive. */
function isDiscovery(change) {
  return (
    change.newActions.length > 0 || change.newServicePrefixes.length > 0
  );
}

/**
 * Recount an endpoint change record rather than trusting its stored summary.
 *
 * botocore ships the same service in several partitions at once, so counting
 * rows reported "5 new services" for three. Counting distinct identifiers per
 * change type is what a reader means by "new service", and recomputing here
 * fixes the records already committed as well as the ones still to come.
 */
function summarizeEndpointChanges(record) {
  const changes = record.changes || [];
  if (!changes.length) return record.summary || "endpoint changes detected";

  const LABELS = [
    ["new_partition", "new partition"],
    ["new_region", "new region"],
    ["removed_region", "removed region"],
    ["new_service", "new service"],
    ["removed_service", "removed service"],
    ["service_expansion", "service expansion"],
    ["service_contraction", "service contraction"],
    ["region_updated", "region rename"],
    ["removed_partition", "removed partition"],
  ];

  const distinct = {};
  for (const c of changes) {
    (distinct[c.type] = distinct[c.type] || new Set()).add(
      c.id || c.service || c.description || ""
    );
  }

  const parts = [];
  for (const [type, label] of LABELS) {
    if (distinct[type]) parts.push(wording.plural(distinct[type].size, label));
  }
  for (const type of Object.keys(distinct)) {
    if (!LABELS.some(([t]) => t === type)) {
      parts.push(wording.plural(distinct[type].size, type.replace(/_/g, " ")));
    }
  }
  return parts.join(", ") || "endpoint changes detected";
}

/**
 * One line per endpoint change, naming the partition.
 *
 * Without it the same service arriving in aws-iso and aws-iso-b renders as the
 * identical bullet twice, which reads like a bug in the feed.
 */
function describeEndpointChange(change) {
  const partition = change.partition ? ` [${escapeXml(change.partition)}]` : "";
  // The leading newline is what keeps the bullets apart in a client that strips
  // the tags instead of rendering the list, Slack among them.
  return `\n<li>${escapeXml(change.description || change.id || "")}${partition}</li>`;
}

function generateRSSFeeds(policyData, endpointsData, guarddutyData) {
  console.log("\n📡 Generating RSS feeds...");

  const MAX_ITEMS = 50;
  const MAX_POLICIES_PER_ITEM = 6;
  const deltas = loadPolicyChangeDeltas();
  const meta = loadIamMetadata();

  // --- IAM Policies feed ---
  // Grouped by commit, because dropping every entry that repeats a hash would
  // silently discard the other policies a multi-policy commit touched.
  const byCommit = new Map();
  for (const entry of policyData.allCommitEntries || []) {
    if (!byCommit.has(entry.hash)) {
      byCommit.set(entry.hash, {
        hash: entry.hash,
        date: entry.date,
        policyNames: [],
      });
    }
    byCommit.get(entry.hash).policyNames.push(entry.policyName);
  }

  const policyItems = [...byCommit.values()]
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .slice(0, MAX_ITEMS)
    .map((commit) => {
      const names = commit.policyNames;
      const changes = names.map((name) => ({
        name,
        delta: deltas.get(`${commit.hash}:${name}`),
      }));
      const commitUrl = `${GITHUB_REPO}/commit/${commit.hash}`;

      const title =
        names.length === 1
          ? policyChangeTitle(changes[0].name, changes[0].delta, meta)
          : `${wording.plural(names.length, "IAM policy", "IAM policies")} updated: ${names
              .slice(0, 3)
              .join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;

      // A bulk-reformat commit touches hundreds of policies. Describing them all
      // buries the lead in Slack, and the page the item links to has the rest.
      const described = changes.slice(0, MAX_POLICIES_PER_ITEM);
      const remaining = changes.length - described.length;
      const body = feedBody([
        ...described.flatMap(({ name, delta }) => {
          const { lead, details } = describePolicyChange(name, delta, meta);
          // With one policy the title already said this; with several, nothing
          // else tells the reader which policy the detail lines belong to.
          return names.length === 1 && details.length
            ? details
            : [lead, ...details];
        }),
        remaining > 0
          ? `And ${wording.plural(remaining, "more policy", "more policies")} in this change.`
          : "",
      ]);

      // Categories let a reader filter by service, which is the axis they
      // actually care about when a feed carries hundreds of policy names.
      const services = new Set();
      for (const { delta } of changes) {
        for (const action of (delta && delta.actionsAdded) || []) {
          services.add(action.split(":", 1)[0].toLowerCase());
        }
      }

      return {
        title,
        // One destination per item. A commit touching several policies has no
        // single policy page, and /changes is the timeline those rows appear in.
        link:
          names.length === 1
            ? `${SITE_URL}/policies/${encodeURIComponent(names[0])}/`
            : `${SITE_URL}/changes/`,
        // The commit URL stays the identifier, so provenance survives and no
        // reader replays the items it has already seen.
        guid: commitUrl,
        date: commit.date,
        categories: ["IAM Policy", ...[...services].sort().slice(0, 10)],
        enclosure: names.length === 1 ? policyEnclosure(names[0]) : null,
        description: body,
      };
    });

  const policyFeed = buildRSSFeed(
    {
      title: "IAMTrail - IAM Policy Changes",
      link: `${SITE_URL}/policies/`,
      description: "Track changes to AWS Managed IAM Policies. An unofficial archive by zoph.io.",
      feedUrl: `${SITE_URL}/feeds/iam-policies.xml`,
    },
    policyItems
  );
  fs.writeFileSync(path.join(FEEDS_DIR, "iam-policies.xml"), policyFeed);
  console.log(`   📡 IAM Policies feed: ${policyItems.length} items`);

  // --- Endpoints feed ---
  const endpointItems = (endpointsData.allChangeRecords || [])
    .sort((a, b) => new Date(b.detected_at) - new Date(a.detected_at))
    .slice(0, MAX_ITEMS)
    .map((r) => {
      const summary = summarizeEndpointChanges(r);
      const all = r.changes || [];
      const changeList =
        all.slice(0, FEED_LIST_CAP).map(describeEndpointChange).join("") +
        (all.length > FEED_LIST_CAP
          ? `\n<li>and ${all.length - FEED_LIST_CAP} more</li>`
          : "");
      const partitions = [
        ...new Set((r.changes || []).map((c) => c.partition).filter(Boolean)),
      ].sort();
      return {
        title: `Endpoint changes: ${summary}`,
        link: `${SITE_URL}/endpoints/`,
        // The botocore commit stays the identifier rather than a second link.
        guid: r.botocore_commit_url || `iamtrail:endpoints:${r.detected_at}`,
        date: r.detected_at,
        categories: ["Endpoints", ...partitions],
        description: `<p>${escapeXml(
          wording.sentence(summary)
        )} in the AWS endpoint data.</p>\n<ul>${changeList}\n</ul>`,
      };
    });

  const endpointsFeed = buildRSSFeed(
    {
      title: "IAMTrail - Endpoint Changes",
      link: `${SITE_URL}/endpoints/`,
      description: "Track changes to AWS service endpoints from botocore. An unofficial archive by zoph.io.",
      feedUrl: `${SITE_URL}/feeds/endpoints.xml`,
    },
    endpointItems
  );
  fs.writeFileSync(path.join(FEEDS_DIR, "endpoints.xml"), endpointsFeed);
  console.log(`   📡 Endpoints feed: ${endpointItems.length} items`);

  // --- GuardDuty feed ---
  // Titles are always prefixed with "GuardDuty" so feed items remain
  // unambiguous when surfaced alongside unrelated content (Slack, readers, etc.).
  const GUARDDUTY_TYPE_LABELS = {
    NEW_FINDINGS: "GuardDuty New Finding",
    UPDATED_FINDINGS: "GuardDuty Updated Finding",
    NEW_FEATURES: "GuardDuty New Feature",
    NEW_REGION: "GuardDuty New Region",
    GENERAL: "GuardDuty Announcement",
  };

  const FINDING_TYPES = new Set(["NEW_FINDINGS", "UPDATED_FINDINGS"]);

  const guarddutyItems = (guarddutyData.announcements || [])
    .sort((a, b) => new Date(b.detected_at) - new Date(a.detected_at))
    .slice(0, MAX_ITEMS)
    .map((a) => {
      const label =
        GUARDDUTY_TYPE_LABELS[a.type] ||
        `GuardDuty ${a.type
          .toLowerCase()
          .split("_")
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ")}`;

      // Findings store the finding type ID in short_description (use it verbatim).
      // Features/regions/general truncate descriptions mid-word; build a clean
      // word-boundary title from the full description instead.
      //
      // AWS writes this text and is free to put a URL in it, which Slack would
      // unfurl as a second destination, so it is stripped before use.
      const isFinding = FINDING_TYPES.has(a.type);
      const rawSourceText = isFinding
        ? a.short_description || a.description || ""
        : a.description || a.short_description || "";
      const sourceText = stripUrls(rawSourceText);
      const cleanTitle = isFinding
        ? sourceText
        : smartTruncate(sourceText, 120);
      const title = cleanTitle ? `${label}: ${cleanTitle}` : label;

      // The AWS documentation and the raw SNS message are both one click away on
      // /guardduty, which is where the item points, so neither is repeated here.
      const body = feedBody([
        escapeXml(stripUrls(a.description || "") || cleanTitle || label),
      ]);

      // AWS publishes several findings in one SNS batch, so detected_at and type
      // are shared. Keying on those alone gave two distinct findings the same
      // guid, and a reader that dedupes by guid showed only one of them.
      //
      // link is deliberately not part of the chain: several announcements can
      // point at one documentation page (every retired finding links to the same
      // "retired findings" page), so it identifies a topic, not an announcement.
      // Slugged from the text as AWS wrote it, so stripping URLs out of what a
      // reader sees cannot renumber an item a subscriber has already been sent.
      const guid =
        a.gist_url ||
        `iamtrail:guardduty:${a.detected_at}:${a.type}:${slugify(rawSourceText)}`;

      return {
        title,
        link: `${SITE_URL}/guardduty/`,
        guid,
        date: a.detected_at,
        categories: ["GuardDuty", label.replace(/^GuardDuty /, "")],
        description: body,
      };
    });

  const guarddutyFeed = buildRSSFeed(
    {
      title: "IAMTrail - GuardDuty Announcements",
      link: `${SITE_URL}/guardduty/`,
      description: "Track AWS GuardDuty SNS announcements - new findings, features, and region launches. An unofficial archive by zoph.io.",
      feedUrl: `${SITE_URL}/feeds/guardduty.xml`,
    },
    guarddutyItems
  );
  fs.writeFileSync(path.join(FEEDS_DIR, "guardduty.xml"), guarddutyFeed);
  console.log(`   📡 GuardDuty feed: ${guarddutyItems.length} items`);

  // --- Discoveries feed ---
  // The archive's strongest signal, and until now the only one with no feed: an
  // IAM action or service prefix appearing for the very first time, which is
  // usually how a service AWS has not announced becomes visible.
  const discoveryItems = [
    ...(policyData.discoveredServices || []).map((s) => ({
      sortKey: `${s.firstSeen}|0|${s.prefix}`,
      title: wording.sentence(wording.newServicePhrase([s.prefix])),
      link: `${SITE_URL}/discoveries/`,
      guid: `iamtrail:discovery:service:${s.prefix}`,
      date: s.firstSeen,
      categories: ["Discovery", "New AWS service", s.prefix],
      description: feedBody([
        `<strong>${escapeXml(serviceLabel(s.prefix, meta))}</strong> appeared in an AWS managed IAM policy ` +
          `for the first time, in ${escapeXml(s.firstPolicy)}.`,
        `${escapeXml(wording.plural(s.actionCount, "action"))} on this prefix ${
          s.actionCount === 1 ? "is" : "are"
        } now tracked.`,
      ]),
    })),
    ...groupDiscoveredActions(policyData.discoveredActions || []).map((g) => {
      const escalations = g.actions.filter((a) =>
        meta.permissionsManagement.has(a.toLowerCase())
      );
      const single = g.actions.length === 1;

      return {
        sortKey: `${g.firstSeen}|1|${g.prefix}`,
        title: single
          ? `${wording.sentence(wording.neverBeforeSeen(1))}: ${g.actions[0]}`
          : `${wording.sentence(
              wording.neverBeforeSeen(g.actions.length)
            )} on ${serviceLabel(g.prefix, meta)}`,
        link:
          single && g.hasPage[g.actions[0]]
            ? `${SITE_URL}/actions/${iamActionToSlug(g.actions[0])}/`
            : `${SITE_URL}/discoveries/`,
        guid: `iamtrail:discovery:actions:${g.firstSeen}:${g.prefix}`,
        date: g.firstSeen,
        categories: ["Discovery", "Never-before-seen action", g.prefix],
        description: feedBody([
          `${escapeXml(
            wording.sentence(wording.neverBeforeSeen(g.actions.length))
          )} on <strong>${escapeXml(serviceLabel(g.prefix, meta))}</strong>, ` +
            `first seen in ${[...g.policies]
              .slice(0, 3)
              .map((p) => escapeXml(p))
              .join(", ")}.`,
          escalations.length
            ? `<strong>Permissions management</strong>: ${listActions(escalations)}`
            : "",
          listActions(g.actions),
        ]),
      };
    }),
  ]
    // A service prefix outranks a single action on the same day, since the
    // prefix is the finding and the actions under it merely follow from it.
    .sort((a, b) => b.sortKey.localeCompare(a.sortKey))
    .slice(0, MAX_ITEMS);

  const discoveriesFeed = buildRSSFeed(
    {
      title: "IAMTrail - Discoveries",
      link: `${SITE_URL}/discoveries/`,
      description:
        "First-ever sightings of AWS IAM service prefixes and actions, often visible here before AWS announces the service. An unofficial archive by zoph.io.",
      feedUrl: `${SITE_URL}/feeds/discoveries.xml`,
    },
    discoveryItems
  );
  fs.writeFileSync(path.join(FEEDS_DIR, "discoveries.xml"), discoveriesFeed);
  console.log(`   📡 Discoveries feed: ${discoveryItems.length} items`);

  // --- All-in-One feed ---
  // Quotas rather than a plain merge: policy churn runs an order of magnitude
  // hotter than the other sources, so a straight date sort left this feed with
  // 44 policy items and a single GuardDuty one, making "All Changes" a
  // misnomer for the very readers who chose it to avoid missing anything.
  const QUOTAS = [
    [discoveryItems, 8],
    [policyItems, 22],
    [endpointItems, 12],
    [guarddutyItems, 8],
  ];
  const allItems = QUOTAS.flatMap(([items, quota]) => items.slice(0, quota))
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .slice(0, MAX_ITEMS);

  const allFeed = buildRSSFeed(
    {
      title: "IAMTrail - All Changes",
      link: SITE_URL,
      description: "All IAMTrail changes in one feed - discoveries, IAM policies, endpoints, and GuardDuty announcements. An unofficial archive by zoph.io.",
      feedUrl: `${SITE_URL}/feeds/all.xml`,
    },
    allItems
  );
  fs.writeFileSync(path.join(FEEDS_DIR, "all.xml"), allFeed);
  console.log(`   📡 All-in-One feed: ${allItems.length} items`);

  // Expected to be zero: the feeds above are written not to emit links at all,
  // so a non-zero count means one crept back in and the net caught it.
  if (strippedLinkCount > 0) {
    console.log(
      `   ⚠️  Stripped links from ${wording.plural(strippedLinkCount, "feed item")}`
    );
  }
}

const REINVENT_EDITIONS_JSON = path.join(
  __dirname,
  "../data/reinvent-editions.json"
);

function flattenEndpointChanges(records) {
  const out = [];
  for (const record of records || []) {
    for (const change of record.changes || []) {
      if (
        change.type !== "new_region" &&
        change.type !== "new_service" &&
        change.type !== "service_expansion"
      ) {
        continue;
      }
      out.push({
        detectedAt: record.detected_at,
        type: change.type,
        id: change.id || change.service || "",
        description: change.description || "",
      });
    }
  }
  return out;
}

function appendSitemapPages(entries) {
  const file = path.join(PUBLIC_DIR, "sitemap-pages.xml");
  if (!fs.existsSync(file) || entries.length === 0) return;
  let xml = fs.readFileSync(file, "utf8");
  const fresh = entries.filter(
    (entry) => !xml.includes(`${SITE_URL}${entry.loc}`)
  );
  if (fresh.length === 0) return;
  const blocks = fresh
    .map(
      (entry) => `  <url>
    <loc>${SITE_URL}${entry.loc}</loc>${
        entry.lastmod
          ? `
    <lastmod>${entry.lastmod}</lastmod>`
          : ""
      }
    <changefreq>${entry.changefreq}</changefreq>
    <priority>${entry.priority}</priority>
  </url>`
    )
    .join("\n");
  xml = xml.replace("</urlset>", `${blocks}\n</urlset>`);
  fs.writeFileSync(file, xml);
}

/**
 * The re:Invent archive. Written after endpoints and GuardDuty exist, and
 * required: a missing file would ship /reinvent as an empty season.
 */
async function writeReinventArchive(policyData, endpointsData, guarddutyData) {
  if (!policyData.reinventInput) {
    throw new Error(
      "generatePolicyData did not return reinvent input, so /reinvent would render an empty season."
    );
  }
  if (!fs.existsSync(REINVENT_EDITIONS_JSON)) {
    throw new Error(
      `Missing ${REINVENT_EDITIONS_JSON}. Conference dates and announcement roundup URLs live there.`
    );
  }
  const editions = JSON.parse(fs.readFileSync(REINVENT_EDITIONS_JSON, "utf8"));
  const meta = loadIamMetadata();
  let whatsNewByYear = null;
  let whatsNewUnavailable = false;
  try {
    const fetched = await fetchWhatsNew(GENERATED_AT);
    whatsNewByYear = fetched.byYear;
    for (const failure of fetched.errors) {
      const message = failure.error && failure.error.message;
      console.error(
        `   What's New data unavailable for ${failure.year}: ${message || "unknown error"}`
      );
    }
  } catch (error) {
    whatsNewUnavailable = true;
    console.error(
      `   What's New data unavailable: ${error && error.message ? error.message : error}`
    );
  }
  const payload = reinventWindow.buildArchive({
    ...policyData.reinventInput,
    endpointChanges: flattenEndpointChanges(endpointsData.allChangeRecords),
    announcements: guarddutyData.announcements || [],
    editions,
    serviceNames: meta.serviceNames,
    permissions: meta.permissionsManagement,
    docsHistory: loadDocsHistory(),
    generatedAt: GENERATED_AT,
    whatsNewByYear,
    whatsNewUnavailable,
  });
  const json = JSON.stringify(payload);
  fs.writeFileSync(path.join(OUTPUT_DIR, "reinvent.json"), json);
  fs.writeFileSync(path.join(API_DIR, "reinvent.json"), json);

  const pages = [
    {
      loc: "/reinvent/",
      priority: "0.8",
      changefreq: "daily",
      lastmod: payload.lastmod,
    },
    ...payload.editions.map((edition) => ({
      loc: `/reinvent/${edition.year}/`,
      priority: "0.7",
      changefreq: "weekly",
      lastmod: edition.lastmod,
    })),
  ];
  appendSitemapPages(pages);
  const open = payload.editions.find((edition) => edition.status === "open");
  const pre =
    open && open.whatsNewPosts.available
      ? open.whatsNewPosts.items.filter((post) => post.timing === "before").length
      : null;
  console.log(
    `   re:Invent: ${payload.editions.length} seasons` +
      (payload.currentYear ? `, ${payload.currentYear} open` : "") +
      (pre === null ? ", What's New data unavailable" : `, ${pre} pre-re:Invent announcements`)
  );
}

async function main() {
  const policyData = await generatePolicyData();
  const endpointsData = await generateEndpointsData();
  const guarddutyData = await generateGuardDutyData();
  await writeReinventArchive(policyData, endpointsData, guarddutyData);
  generateRSSFeeds(policyData, endpointsData, guarddutyData);
  await generateUsageStats();
}

main().catch((error) => {
  console.error("💥 Fatal error:", error);
  process.exit(1);
});
