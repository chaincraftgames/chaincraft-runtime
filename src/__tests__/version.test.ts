import { readFileSync } from "node:fs";
import { RUNTIME_VERSION } from "#chaincraft/version.js";

test("RUNTIME_VERSION equals the package.json version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  expect(RUNTIME_VERSION).toBe(pkg.version);
});
