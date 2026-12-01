import assert from "node:assert/strict";
import { test } from "node:test";

// A single cheap test for the suite runner's real process boundary, not a nested project suite.
test("fixture arithmetic", () => {
	assert.equal(1 + 1, 2);
});
