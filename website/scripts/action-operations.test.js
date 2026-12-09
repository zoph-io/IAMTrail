const test = require("node:test");
const assert = require("node:assert/strict");
const { buildActionOperations, LIST_CAP } = require("./action-operations");

const op = (Name, actions, sdk = []) => ({
  Name,
  AuthorizedActions: actions.map((a) => {
    const [Service, N] = a.split(":");
    return { Service, Name: N };
  }),
  SDK: sdk,
});

test("inverts operations into actions, across services, keeping only wanted actions", () => {
  const out = buildActionOperations(
    [
      {
        service: "s3",
        document: {
          Operations: [
            op(
              "AssociateAccessGrantsIdentityCenter",
              ["s3:AssociateAccessGrantsIdentityCenter", "sso:CreateApplication"],
              [{ Name: "s3control", Method: "associate_access_grants_identity_center", Package: "Boto3" }]
            ),
          ],
        },
      },
    ],
    ["sso:CreateApplication"]
  );
  assert.deepEqual(Object.keys(out), ["sso:createapplication"]);
  const [row] = out["sso:createapplication"].operations;
  assert.equal(row.operation, "AssociateAccessGrantsIdentityCenter");
  assert.equal(row.service, "s3");
  assert.deepEqual(row.alsoRequires, [
    { action: "s3:AssociateAccessGrantsIdentityCenter", context: null },
  ]);
  assert.deepEqual(row.sdk, [
    { package: "Boto3", client: "s3control", method: "associate_access_grants_identity_center" },
  ]);
});

test("keys by lowercase, so every spelling the archive uses finds the entry", () => {
  const out = buildActionOperations(
    [{ service: "s3", document: { Operations: [op("ListBuckets", ["s3:ListAllMyBuckets"])] } }],
    ["s3:ListAllMyBuckets", "S3:listAllMyBuckets"]
  );
  assert.deepEqual(Object.keys(out), ["s3:listallmybuckets"]);
  assert.equal(out["s3:listallmybuckets"].operations[0].operation, "ListBuckets");
});

test("keeps the condition AWS attaches to an authorized action", () => {
  const runInstances = {
    Name: "RunInstances",
    AuthorizedActions: [
      { Service: "ec2", Name: "RunInstances" },
      { Service: "iam", Name: "PassRole", Context: { "iam:PassedToService": ["ec2.amazonaws.com"] } },
    ],
  };
  const out = buildActionOperations(
    [{ service: "ec2", document: { Operations: [runInstances] } }],
    ["iam:PassRole", "ec2:RunInstances"]
  );
  assert.deepEqual(out["iam:passrole"].operations[0].context, {
    "iam:PassedToService": ["ec2.amazonaws.com"],
  });
  assert.deepEqual(out["ec2:runinstances"].operations[0].alsoRequires, [
    { action: "iam:PassRole", context: { "iam:PassedToService": ["ec2.amazonaws.com"] } },
  ]);
});

test("an action no operation lists gets no entry, never a guess by name", () => {
  const out = buildActionOperations(
    [{ service: "iam", document: { Operations: [op("CreateRole", ["iam:CreateRole"])] } }],
    ["iam:GetContextKeysForPolicy"]
  );
  assert.deepEqual(out, {});
});

test("the action's own service leads, and long lists keep their total", () => {
  const ops = Array.from({ length: LIST_CAP + 5 }, (_, i) =>
    op(`Op${String(i).padStart(2, "0")}`, ["kms:Decrypt"])
  );
  const out = buildActionOperations(
    [
      { service: "aaa", document: { Operations: ops } },
      { service: "kms", document: { Operations: [op("Zeta", ["kms:Decrypt"])] } },
    ],
    ["kms:Decrypt"]
  );
  assert.equal(out["kms:decrypt"].total, LIST_CAP + 6);
  assert.equal(out["kms:decrypt"].operations.length, LIST_CAP);
  assert.equal(out["kms:decrypt"].operations[0].service, "kms");
});
