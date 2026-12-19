// Fails when non-test runtime source changed vs the base branch without a package.json version bump.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const base = process.argv[2] ?? "origin/main";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

if (!process.argv[2]) {
  try {
    git("fetch", "origin", "main", "--quiet");
  } catch {
    // offline: fall back to the local origin/main ref
  }
}

const mergeBase = git("merge-base", base, "HEAD");
const changed = git("diff", "--name-only", mergeBase, "HEAD").split("\n").filter(Boolean);

const isRuntimeSource = (file) =>
  file.startsWith("src/") && !file.includes("/__tests__/") && !/\.test\.[cm]?[jt]sx?$/.test(file);

const sourceChanges = changed.filter(isRuntimeSource);
if (sourceChanges.length === 0) process.exit(0);

const baseVersion = JSON.parse(git("show", `${mergeBase}:package.json`)).version;
const currentVersion = JSON.parse(readFileSync("package.json", "utf8")).version;

if (baseVersion === currentVersion) {
  console.error(`Runtime source changed but package.json version is still ${currentVersion}.`);
  console.error("Bump the version in package.json and src/version.ts. Changed files:");
  for (const file of sourceChanges) console.error(`  ${file}`);
  process.exit(1);
}
