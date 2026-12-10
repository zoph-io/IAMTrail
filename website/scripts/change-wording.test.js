const test = require("node:test");
const assert = require("node:assert/strict");
const { actionDeltaPhrase } = require("./change-wording");

test("wildcard patterns are counted apart from actions", () => {
  // ReadOnlyAccess v193: 99 actions added, gamelift:Get* narrowed to one action.
  assert.equal(
    actionDeltaPhrase(Array(99).fill("a"), [], [], ["gamelift:Get*"]),
    "99 actions added, 1 wildcard pattern removed"
  );
  assert.equal(actionDeltaPhrase([], [], ["backup-external:*"], []), "1 wildcard pattern added");
});

test("a change with neither reads as a scope change, as before", () => {
  assert.equal(actionDeltaPhrase([], []), "scope changed, no action added or removed");
  assert.equal(actionDeltaPhrase([], [], [], []), "scope changed, no action added or removed");
  assert.equal(actionDeltaPhrase(["a"], ["b"]), "1 action added, 1 removed");
});
