import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * A standing style contract (2026-08-09): no em dash anywhere in the repo. Prose and comments
 * use plain punctuation instead. Evidence-derived files are exempt, because a style rule must
 * never force an edit to bytes that mirror upstream evidence.
 */
const EXEMPT = new Set([
  "packages/set-omens/src/set-snapshot.generated.ts",
  "apps/server/card-image-manifest.json"
]);

test("no tracked file contains an em dash", () => {
  const files = execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n").filter(Boolean);
  const offenders = [];
  for (const name of files) {
    if (EXEMPT.has(name)) continue;
    let text;
    try {
      text = readFileSync(name, "utf8");
    } catch {
      continue;
    }
    // The character is spelled as an escape so this guard never trips over itself.
    if (text.includes("\u2014")) offenders.push(name);
  }
  assert.deepEqual(offenders, [], "write a plain hyphen or reword instead of an em dash");
});
