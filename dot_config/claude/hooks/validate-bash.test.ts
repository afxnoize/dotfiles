import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { secretMatcher } from "./validate-bash";

// Each anchor of a Read rule, per the permissions docs: // root, ~/ home, ./ cwd, bare any depth.
test.each([
  ["Read(//etc/x)", "/etc/x", true],
  ["Read(//etc/x)", "/work/etc/x", false],
  ["Read(~/.aws/**)", `${homedir()}/.aws/a/b`, true],
  ["Read(~/.aws/**)", `${homedir()}/.aws`, true],
  ["Read(~/.aws/**)", `${homedir()}/.awsome`, false],
  ["Read(./.env)", "/work/.env", true],
  ["Read(./.env)", "/work/sub/.env", false],
  ["Read(.env)", "/work/sub/.env", true],
  ["Read(**/.env)", "/work/.env", true],
  ["Read(**/.env)", "/work/a/b/.env", true],
  ["Read(**/.env)", "/other/.env", false],
  ["Bash(cat .env)", "/work/.env", false],
])("%s %s → %p", (rule, path, expected) => {
  expect(secretMatcher([rule])(path, "/work")).toBe(expected);
});

test("cwd の glob 文字は文字として扱う", () => {
  expect(secretMatcher(["Read(./.env)"])("/work/[slug]/.env", "/work/[slug]")).toBe(true);
});
