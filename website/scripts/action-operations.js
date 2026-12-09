/**
 * Which AWS API operations need a given IAM action, from the Operations block of
 * AWS's Service Reference (https://servicereference.us-east-1.amazonaws.com/).
 *
 * AWS publishes the mapping the other way round: each operation lists the IAM
 * actions it is authorized by (AuthorizedActions), which can span services and
 * carry a condition (ec2 RunInstances needs iam:PassRole only where
 * iam:PassedToService is ec2.amazonaws.com). Inverting it gives, per action, the
 * operations that need it and what else each of them needs. Only this official
 * mapping is used: an action no operation lists (console-only actions, services
 * AWS has not mapped yet) gets no entry rather than a guess by name.
 *
 * Keys are lowercase: IAM action names are case-insensitive, and the archive
 * gives each spelling a policy uses (ec2:DescribeAddresses, ec2:describeAddresses)
 * its own page, all of which look up the same entry.
 */

const LIST_CAP = 30;

function contextOf(authorized) {
  const ctx = authorized && authorized.Context;
  if (!ctx || typeof ctx !== "object") return null;
  const out = {};
  for (const [key, values] of Object.entries(ctx)) {
    out[key] = (Array.isArray(values) ? values : [values]).map(String);
  }
  return Object.keys(out).length ? out : null;
}

/**
 * @param {Array<{service: string, document: object}>} services one per
 *   Service Reference file: its index prefix and parsed JSON
 * @param {Iterable<string>} wanted the actions to keep, any case
 * @returns {Record<string, {total: number, operations: Array<{
 *   operation: string, service: string, context: Record<string, string[]> | null,
 *   sdk: {package: string, client: string, method: string}[],
 *   alsoRequires: {action: string, context: Record<string, string[]> | null}[]}>}>}
 *   keyed by lowercase action; operations capped at LIST_CAP
 */
function buildActionOperations(services, wanted) {
  const keep = new Set([...wanted].map((a) => a.toLowerCase()));

  const byAction = new Map();
  for (const { service, document } of services) {
    for (const op of (document && document.Operations) || []) {
      const name = String(op.Name || "").trim();
      if (!name) continue;
      const authorized = [];
      const seen = new Set();
      for (const a of op.AuthorizedActions || []) {
        if (!a || !a.Service || !a.Name) continue;
        const action = `${a.Service}:${a.Name}`;
        const context = contextOf(a);
        const id = `${action.toLowerCase()} ${JSON.stringify(context)}`;
        if (seen.has(id)) continue;
        seen.add(id);
        authorized.push({ action, context });
      }
      const sdk = (op.SDK || [])
        .filter((s) => s && s.Name && s.Method)
        .map((s) => ({ package: s.Package || "", client: s.Name, method: s.Method }));

      const done = new Set();
      for (const { action, context } of authorized) {
        const key = action.toLowerCase();
        if (!keep.has(key) || done.has(key)) continue;
        done.add(key);
        const rows = byAction.get(key) || [];
        rows.push({
          operation: name,
          service,
          context,
          sdk,
          alsoRequires: authorized
            .filter((other) => other.action.toLowerCase() !== key)
            .slice(0, LIST_CAP),
        });
        byAction.set(key, rows);
      }
    }
  }

  const out = {};
  for (const key of [...byAction.keys()].sort()) {
    const rows = byAction.get(key);
    // The action's own service first, then by operation name, so iam:CreateRole
    // leads with iam's CreateRole rather than another service's wrapper.
    const prefix = key.split(":")[0];
    rows.sort(
      (a, b) =>
        Number(b.service === prefix) - Number(a.service === prefix) ||
        a.operation.localeCompare(b.operation) ||
        a.service.localeCompare(b.service)
    );
    out[key] = { total: rows.length, operations: rows.slice(0, LIST_CAP) };
  }
  return out;
}

module.exports = { buildActionOperations, LIST_CAP };
