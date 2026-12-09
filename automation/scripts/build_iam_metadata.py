#!/usr/bin/env python3
"""Build the compact IAM metadata the notification Lambdas need.

The Lambdas need two small facts about IAM that the policy archive cannot tell
them:

- which actions AWS classes as permissions management, because "AWS added
  iam:PassRole to a managed policy" is the one line a security reader wants and
  the notification path cannot currently say it;
- the friendly name behind a service prefix, so a post reads "Oracle
  Database@AWS" rather than "odb".

The primary source is AWS's own Service Reference
(https://servicereference.us-east-1.amazonaws.com/), the machine-readable
Service Authorization Reference: one index listing every service prefix and one
JSON file per service whose actions carry an IsPermissionManagement flag. It
lists new prefixes before community mirrors of the same reference do, which
matters because the history of this file is how the re:Invent pages date when
AWS first documented a service.

iam-dataset (Ian McKay, MIT) is merged in, not dropped, for two reasons:

- AWS's IsPermissionManagement flag is narrower than the access levels the
  reference has historically published: it leaves out iam:PassRole,
  iam:CreateAccessKey, iam:CreateRole and about 140 others. Losing them would
  silently stop flagging the privilege-escalation changes this list exists for,
  so the list is the union of both sources.
- AWS's service names drop the brand ("Certificate Manager"); iam-dataset's
  keep it ("AWS Certificate Manager"), which is what a post should say. Its name
  wins where it has one, and AWS's names the prefixes it does not know yet.

Both fit in about a hundred kilobytes, small enough to ride along in the Lambda
zip. The result is committed rather than rebuilt in CI: a committed file keeps
the deploy from having to push to main, and its history is the docs timeline.
Refresh with `make iam-metadata` and review the diff.

Stdlib only, so it runs on a bare runner.
"""

import json
import subprocess
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

INDEX_URL = "https://servicereference.us-east-1.amazonaws.com/"
IAM_DATASET_URL = (
    "https://raw.githubusercontent.com/iann0036/iam-dataset/main/aws/iam_definition.json"
)
SOURCE_NAME = "aws-service-reference+iam-dataset"
SOURCE_DOCS = (
    "https://docs.aws.amazon.com/service-authorization/latest/reference/"
    "service-reference.html"
)
ATTRIBUTION = (
    "Service prefixes and permissions management actions from the AWS Service "
    "Reference (servicereference.us-east-1.amazonaws.com), merged with access "
    "levels and service names from iam-dataset (Ian McKay, "
    "github.com/iann0036/iam-dataset), MIT license."
)
PERMISSIONS_MANAGEMENT = "permissions management"

METADATA_PATH = "data/iam-metadata.json"
SCHEMA_VERSION = 1
WORKERS = 16
ATTEMPTS = 4


def fetch(url):
    """GET a JSON document, retrying transient failures with backoff."""
    for attempt in range(1, ATTEMPTS + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "IAMTrail/1.0"})
            with urllib.request.urlopen(req, timeout=60) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception:
            if attempt == ATTEMPTS:
                raise
            time.sleep(2 ** attempt)


def fetch_all(index):
    """Every service file the index names, as (entry, document) pairs.

    One failed file fails the run. A partial result would drop that service's
    prefix and permissions-management actions, and the commit history would
    then read as AWS un-documenting a service and documenting it again later.
    """
    entries = [e for e in index if isinstance(e, dict) and e.get("service") and e.get("url")]
    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        documents = list(pool.map(lambda e: fetch(e["url"]), entries))
    return list(zip(entries, documents))


def strip_bookkeeping(name):
    # A few services are filed under "AWS Service - <name>", which reads badly
    # once the prefix is appended. The bookkeeping prefix is not the product name.
    name = str(name or "").strip()
    if name.startswith("AWS Service - "):
        name = name[len("AWS Service - "):].strip()
    return name


def from_service_reference(services):
    """(permissions-management actions, prefix -> name) from AWS's reference."""
    permissions, names = set(), {}
    for entry, document in services:
        prefix = str(entry.get("service") or "").strip().lower()
        if not prefix:
            continue
        name = strip_bookkeeping(entry.get("serviceName") or document.get("ServiceName"))
        if name:
            names.setdefault(prefix, name)
        for action in document.get("Actions") or []:
            action_name = str(action.get("Name") or "").strip()
            props = (action.get("Annotations") or {}).get("Properties") or {}
            if action_name and props.get("IsPermissionManagement") is True:
                permissions.add(f"{prefix}:{action_name}".lower())
    return permissions, names


def from_iam_dataset(definition):
    """(permissions-management actions, prefix -> name) from iam-dataset."""
    permissions, names = set(), {}
    for service in definition if isinstance(definition, list) else []:
        prefix = str(service.get("prefix") or "").strip().lower()
        if not prefix:
            continue
        name = strip_bookkeeping(service.get("service_name"))
        # A prefix can appear more than once; the first non-empty name wins so
        # the output does not depend on iteration order.
        if name:
            names.setdefault(prefix, name)
        for priv in service.get("privileges") or []:
            action = str(priv.get("privilege") or "").strip()
            # access_level is comma-joined when a privilege carries several.
            level = str(priv.get("access_level") or "").lower()
            if action and PERMISSIONS_MANAGEMENT in level:
                permissions.add(f"{prefix}:{action}".lower())
    return permissions, names


def build(services, definition):
    """Merge both sources: every prefix AWS lists, the union of permissions
    management, and iam-dataset's branded name wherever it has one."""
    aws_perm, aws_names = from_service_reference(services)
    ds_perm, ds_names = from_iam_dataset(definition)
    service_names = {
        prefix: ds_names.get(prefix) or aws_names.get(prefix)
        for prefix in set(aws_names) | set(ds_names)
    }
    print(
        f"Permissions management: {len(aws_perm)} from AWS, {len(ds_perm)} from "
        f"iam-dataset, {len(aws_perm | ds_perm)} merged. Prefixes: {len(aws_names)} "
        f"from AWS, {len(set(ds_names) - set(aws_names))} only in iam-dataset"
    )
    return sorted(aws_perm | ds_perm), dict(sorted(service_names.items()))


def unchanged(permissions, service_names, path):
    """True when the file already says exactly this.

    A daily refresh would otherwise stamp a new generatedAt every run and commit a
    one-line diff every day, which buries the days the upstream dataset actually
    moved and triggers a website deploy for nothing.
    """
    try:
        with path.open() as handle:
            current = json.load(handle)
    except (OSError, ValueError):
        return False
    return (
        current.get("permissionsManagement") == permissions
        and current.get("serviceNames") == service_names
        and current.get("schemaVersion") == SCHEMA_VERSION
        and current.get("source") == SOURCE_NAME
    )


def write(permissions, service_names, root):
    """One entry per line, so refreshing the file yields a readable diff."""
    path = root / METADATA_PATH
    path.parent.mkdir(parents=True, exist_ok=True)

    if unchanged(permissions, service_names, path):
        print(f"{path} already matches upstream, leaving it untouched")
        return

    head = {
        "schemaVersion": SCHEMA_VERSION,
        "source": SOURCE_NAME,
        "sourceUrl": INDEX_URL,
        "sourceDocs": SOURCE_DOCS,
        "secondarySourceUrl": "https://github.com/iann0036/iam-dataset",
        "secondarySourceLicense": "MIT",
        "attribution": ATTRIBUTION,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "stats": {
            "permissionsManagementCount": len(permissions),
            "serviceNameCount": len(service_names),
        },
    }

    with path.open("w") as handle:
        handle.write("{\n")
        for key, value in head.items():
            handle.write(f"  {json.dumps(key)}: {json.dumps(value, sort_keys=True)},\n")

        handle.write('  "permissionsManagement": [\n')
        handle.write(",\n".join(f"    {json.dumps(a)}" for a in permissions))
        handle.write("\n  ],\n")

        handle.write('  "serviceNames": {\n')
        handle.write(
            ",\n".join(
                f"    {json.dumps(k)}: {json.dumps(v)}"
                for k, v in service_names.items()
            )
        )
        handle.write("\n  }\n}\n")

    size = path.stat().st_size
    print(
        f"Wrote {path} ({len(permissions)} permissions-management actions, "
        f"{len(service_names)} service names, {size // 1024} KB)"
    )


def main():
    root = Path(
        subprocess.run(
            ["git", "rev-parse", "--show-toplevel"],
            check=True, capture_output=True, text=True,
        ).stdout.strip()
    )

    print(f"Fetching {INDEX_URL}")
    try:
        index = fetch(INDEX_URL)
        print(f"Fetching {len(index)} service files")
        services = fetch_all(index)
    except Exception as e:
        print(f"Could not fetch the AWS Service Reference: {e}", file=sys.stderr)
        return 1

    # Without iam-dataset the merged list would lose iam:PassRole and its kind,
    # so a failed fetch keeps the committed file rather than shrinking it.
    print(f"Fetching {IAM_DATASET_URL}")
    try:
        definition = fetch(IAM_DATASET_URL)
    except Exception as e:
        print(f"Could not fetch iam-dataset: {e}", file=sys.stderr)
        return 1

    permissions, service_names = build(services, definition)
    # An empty result means the upstream shape changed. Keeping the previous file
    # is better than shipping Lambdas that silently stop flagging privilege
    # escalation, which would look identical to a quiet week.
    if not permissions or not service_names:
        print("Empty result, refusing to overwrite the committed metadata", file=sys.stderr)
        return 1

    write(permissions, service_names, root)
    return 0


if __name__ == "__main__":
    sys.exit(main())
