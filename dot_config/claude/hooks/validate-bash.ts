#!/usr/bin/env bun
// Validate Bash commands via PreToolUse hook.
// Blocks dangerous git/gh operations and commands that print secret files. Rules inspect the argv of each command
// found by shell-parse.ts instead of regexing the raw string, so global options
// (`git -C . push`), wrappers (`sudo git push`), subshells and chained commands
// are all seen.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { basename, invocations, isDynamic, UNVERIFIABLE } from "./shell-parse";

export interface Decision {
  decision: "deny" | "ask";
  reason: string;
}

export interface Context {
  cwd: string;
  /** Current branch of the repository at dir, or null when it cannot be told. */
  currentBranch: (dir: string) => string | null;
  /** Value of the git alias `name` in effect at dir, or null. */
  gitAlias: (dir: string, name: string) => string | null;
  /** True when `git checkout ARG` at dir would restore a file, not switch branches. */
  isCheckoutFile: (dir: string, arg: string) => boolean;
  /** True when permissions.deny has a Read rule for the absolute path. */
  isSecret: (path: string, cwd: string) => boolean;
}

/** What earlier commands of the same command line changed. */
interface State {
  dir: string | null; // null: cannot be told
  // The branch HEAD will be on: a name, null when it cannot be told, or undefined when
  // no earlier command switched it.
  head: string | null | undefined;
}

// Branch names that are protected as a whole: main, master, development, develop,
// dev, and release or anything under release/ (release/1.0). Anchored at both ends,
// so `maintenance` and `dev-x` are not protected. main/master as a later path
// segment (hotfix/main) is handled by isProtectedBranch().
const PROTECTED_EXACT = /^(main|master|development|develop|dev|release(\/.*)?)$/;
const PROTECTED_MSG = "Push to protected branch is blocked. Ask the user to push manually.";
const FORCE_PUSH_MSG =
  "Force-pushing and deleting remote branches are blocked. Ask the user to do it manually.";
const HEAD_PUSH_MSG =
  "Cannot tell which branch HEAD pushes to. Naming the branch (git push origin <branch>) avoids this prompt. Proceed?";
const BARE_PUSH_MSG =
  "Bare git push is blocked. Specify remote and branch explicitly (e.g. git push origin <branch>), or ask the user to push.";

// Options of `git` itself that consume the next word.
const GIT_VALUE_OPTS = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path",
  "--super-prefix", "--config-env", "--attr-source",
]);
// Options of `git push` that consume the next word.
const PUSH_VALUE_OPTS = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option"]);
const GH_VALUE_OPTS = new Set(["-R", "--repo", "-H", "--hostname"]);

const GH_DENY: Array<[string, string, string]> = [
  ["pr", "merge", "gh pr merge is blocked. Ask the user to merge manually."],
  ["pr", "close", "gh pr close is blocked. Ask the user to close PRs manually."],
  ["issue", "close", "gh issue close is blocked. Ask the user to close issues manually."],
  ["issue", "delete", "gh issue delete is blocked. Ask the user to delete issues manually."],
  ["repo", "delete", "gh repo delete is blocked. Ask the user to delete repos manually."],
  ["repo", "archive", "gh repo archive is blocked. Ask the user to archive repos manually."],
  ["release", "delete", "gh release delete is blocked. Ask the user to delete releases manually."],
  ["release", "delete-asset", "gh release delete-asset is blocked. Ask the user to delete assets manually."],
  ["auth", "token", "gh auth token prints a credential and is blocked."],
];

// Commands that print, copy or pack the files they are given. `read` is `rtk read`.
const READERS = new Set([
  "cat", "tac", "nl", "head", "tail", "less", "more", "bat", "cut", "sort", "uniq",
  "diff", "cmp", "xxd", "od", "hexdump", "strings", "base64", "cp", "scp", "rsync",
  "tar", "zip", "read",
]);
// Same, but the first argument is a pattern or a program unless -e / -f gives it.
const PATTERN_READERS = new Set(["grep", "egrep", "fgrep", "rg", "sed", "awk", "gawk", "jq", "yq"]);

const MAX_ALIAS_DEPTH = 5;

const deny = (reason: string): Decision => ({ decision: "deny", reason });
const ask = (reason: string): Decision => ({ decision: "ask", reason });

// True when `token` is a cluster of short options that contains `letter`:
// "-f", "-fd" and "-df" match for "f"; "--force" and "-C=f" do not. The pattern is
// `-`, any letters, `letter`, any letters, end of token. Case-sensitive (-D is not
// -d). Callers pass a fixed letter, so it is safe to put into the pattern.
function shortCluster(token: string, letter: string): boolean {
  return new RegExp(`^-[A-Za-z]*${letter}[A-Za-z]*$`).test(token);
}

// True when `token` is the long option `name`, with or without `=value`, or one of the
// abbreviations git accepts (`--forc`). Shorter ones than `--xx` are ambiguous to git.
function isLong(token: string, name: string): boolean {
  const head = token.split("=")[0];
  return head.length >= 4 && name.startsWith(head);
}

const hasLong = (args: string[], ...names: string[]) =>
  args.some((t) => names.some((name) => isLong(t, name)));
const hasShort = (args: string[], letter: string) => args.some((t) => shortCluster(t, letter));

function isProtectedBranch(name: string): boolean {
  if (PROTECTED_EXACT.test(name)) return true;
  // main/master as a later path segment: hotfix/main, feature/sub/master
  return name.split("/").slice(1).some((seg) => seg === "main" || seg === "master");
}

interface GitCall {
  sub: string | null;
  args: string[];
  dirs: string[]; // -C values, in order
  config: string[]; // -c values
  aliases: Map<string, string>; // from `-c alias.NAME=VALUE`
  otherRepo: boolean; // --git-dir / --work-tree point somewhere we do not resolve
}

function parseGit(argv: string[]): GitCall {
  const dirs: string[] = [];
  const config: string[] = [];
  const aliases = new Map<string, string>();
  let otherRepo = false;
  let i = 1;
  while (i < argv.length && argv[i].startsWith("-")) {
    const t = argv[i];
    const eq = t.indexOf("=");
    const name = eq < 0 ? t : t.slice(0, eq);
    if (name === "--git-dir" || name === "--work-tree") otherRepo = true;
    if (t === "-C") {
      dirs.push(argv[i + 1] ?? "");
      i += 2;
    } else if (t === "-c") {
      // `-c alias.p=push` makes `git p` run push.
      // Pattern `alias.NAME=VALUE`: group 1 is NAME (up to the first `=`), group 2 is
      // VALUE.
      const value = argv[i + 1] ?? "";
      config.push(value);
      const m = /^alias\.([^=]+)=(.*)$/s.exec(value);
      if (m) aliases.set(m[1], m[2]);
      i += 2;
    } else if (GIT_VALUE_OPTS.has(name) && eq < 0) {
      i += 2;
    } else {
      i++;
    }
  }
  return { sub: argv[i] ?? null, args: argv.slice(i + 1), dirs, config, aliases, otherRepo };
}

function resolveDir(call: GitCall, state: State): string | null {
  if (state.dir === null || call.dirs.some(isDynamic)) return null;
  return call.dirs.reduce((acc, d) => resolve(acc, expandHome(d)), state.dir);
}

// `~`, `$HOME` and `${HOME}` at the start of a path (first group), followed by `/` or
// the end.
function expandHome(path: string): string {
  return path.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, () => homedir());
}

function checkPush(call: GitCall, ctx: Context, state: State): Decision | null {
  const positional: string[] = [];
  for (let i = 0; i < call.args.length; i++) {
    const t = call.args[i];
    if (t === "--") {
      positional.push(...call.args.slice(i + 1));
      break;
    }
    if (["--all", "--branches", "--mirror"].some((name) => isLong(t, name))) {
      return deny("git push --all / --mirror updates every branch including protected ones. Push a named branch instead.");
    }
    if (t.startsWith("-")) {
      if (PUSH_VALUE_OPTS.has(t)) i++;
      else if (
        ["--force", "--force-with-lease", "--delete", "--prune"].some((name) => isLong(t, name)) ||
        shortCluster(t, "f") ||
        shortCluster(t, "d")
      ) {
        return deny(FORCE_PUSH_MSG);
      }
      continue;
    }
    positional.push(t);
  }
  if (positional.length < 2) return deny(BARE_PUSH_MSG);

  for (const spec of positional.slice(1)) {
    // A variable, substitution, brace list (isDynamic) or glob character (`*`, `?`,
    // `[`) can expand to a protected branch.
    if (isDynamic(spec) || /[*?[]/.test(spec)) {
      return ask("The push target is built from a variable, substitution or pattern, so it cannot be checked. Proceed?");
    }
    // Refspec is [+]SRC[:DST]. A leading `+` forces the push, an empty SRC deletes DST,
    // and a lone `:` pushes every branch that exists on both sides. Only DST (after the
    // last `:`) names the branch that gets updated. `refs/heads/main` is the same
    // branch as `main`.
    if (spec.startsWith("+") || spec.startsWith(":")) return deny(FORCE_PUSH_MSG);
    let dst = spec.slice(spec.lastIndexOf(":") + 1).replace(/^refs\/heads\//, "");
    if (dst === "HEAD" || dst === "@") {
      const dir = resolveDir(call, state);
      if (dir === null || call.otherRepo) return ask(HEAD_PUSH_MSG);
      const branch = state.head === undefined ? ctx.currentBranch(dir) : state.head;
      if (!branch) return ask(HEAD_PUSH_MSG);
      dst = branch;
    }
    if (isProtectedBranch(dst)) return deny(PROTECTED_MSG);
  }
  return null;
}

// True when the pathspec covers the directory git runs in, or the whole repository.
function isWholeTree(spec: string, dir: string | null): boolean {
  // `*`, and the magic pathspecs for the repository root: `:`, `:/`, `:/*`, `:(top)`
  if (/^(\*|:|:\/\*?|:\(top\)\*?)$/.test(spec)) return true;
  // `$PWD`, `${PWD}`, or a substitution that prints the repository root
  if (/^\$(PWD|\{PWD\})\/?$/.test(spec) || spec.includes("--show-toplevel)")) return true;
  if (isDynamic(spec)) return false;
  const base = dir ?? "/nonexistent";
  return `${base}/`.startsWith(resolve(base, expandHome(spec)).replace(/\/?$/, "/"));
}

function checkCheckout(args: string[], dir: string | null, ctx: Context): Decision | null {
  const msg = deny("git checkout of files, or with -f, is blocked. Ask the user before discarding changes.");
  if (args.includes("--") || hasShort(args, "f") || hasLong(args, "--force", "--pathspec-from-file")) {
    return msg;
  }
  // These take a start point, so a second argument is not a file.
  if (hasShort(args, "b") || hasShort(args, "B") || hasShort(args, "t") || hasLong(args, "--orphan", "--track")) {
    return null;
  }
  const positional = args.filter((t) => t === "-" || !t.startsWith("-"));
  if (positional.length > 1) return msg; // TREE FILE...
  const [arg] = positional;
  if (arg === undefined || isDynamic(arg)) return null;
  return isWholeTree(arg, dir) || (dir !== null && ctx.isCheckoutFile(dir, arg)) ? msg : null;
}

function checkGit(argv: string[], ctx: Context, state: State): Decision | null {
  const call = parseGit(argv);
  const { sub, args } = call;
  const dir = resolveDir(call, state);
  if (sub !== null && isDynamic(sub)) {
    return ask("The git subcommand is built from a variable or substitution, so it cannot be checked. Proceed?");
  }
  switch (sub) {
    case "push":
      return checkPush(call, ctx, state);
    case "add":
    case "stage":
      if (
        hasLong(args, "--all") ||
        hasShort(args, "A") ||
        args.some((t) => !t.startsWith("-") && isWholeTree(t, dir))
      ) {
        return deny("git add -A / git add . is blocked. Specify file names explicitly.");
      }
      return null;
    case "reset":
      return hasLong(args, "--hard", "--merge")
        ? deny("git reset --hard / --merge is blocked. Ask the user before discarding changes.")
        : null;
    case "clean":
      return hasLong(args, "--force") ||
        hasShort(args, "f") ||
        call.config.some((c) => /^clean\.requireforce=/i.test(c))
        ? deny("git clean -f is blocked. Ask the user before removing untracked files.")
        : null;
    case "checkout":
      return checkCheckout(args, dir, ctx);
    case "restore": {
      const staged = hasLong(args, "--staged") || hasShort(args, "S");
      const worktree = hasLong(args, "--worktree") || hasShort(args, "W");
      return staged && !worktree
        ? null
        : deny("git restore is blocked, except with --staged alone. Ask the user before discarding changes.");
    }
    case "switch":
      return hasLong(args, "--force", "--discard-changes") || hasShort(args, "f")
        ? deny("git switch --discard-changes is blocked. Ask the user before discarding changes.")
        : null;
    case "stash":
      return args[0] === "drop" || args[0] === "clear"
        ? deny("git stash drop / clear is blocked. Ask the user before discarding stashes.")
        : null;
    case "rm":
      return (hasLong(args, "--force") || hasShort(args, "f")) && !hasLong(args, "--cached")
        ? deny("git rm -f is blocked. Ask the user before discarding changes.")
        : null;
    case "worktree":
      return args[0] === "remove" && (hasLong(args, "--force") || hasShort(args, "f"))
        ? ask("git worktree remove --force discards uncommitted changes in that worktree. Proceed?")
        : null;
    case "branch": {
      const force = hasLong(args, "--force") || hasShort(args, "f");
      const del = hasLong(args, "--delete") || hasShort(args, "d");
      return hasShort(args, "D") || (force && del)
        ? deny("git branch -D is blocked. Ask the user before force-deleting branches.")
        : null;
    }
    case "config": {
      // `git config alias.NAME VALUE` writes, without the value it reads.
      const i = args.findIndex((t) => /^alias\./i.test(t));
      const writes = i >= 0 && args[i + 1] !== undefined && args[0] !== "get" && !hasLong(args, "--get");
      return writes ? ask("A git alias can hide a blocked command from this check. Proceed?") : null;
    }
    default:
      return null;
  }
}

/** A git command line with its alias replaced, or the shell command of a `!` alias. */
type Unaliased = { argv: string[] } | { shell: string };

function unalias(argv: string[], ctx: Context, state: State): Unaliased {
  let current = argv;
  for (let n = 0; n < MAX_ALIAS_DEPTH; n++) {
    const call = parseGit(current);
    if (call.sub === null || isDynamic(call.sub)) break;
    const dir = resolveDir(call, state) ?? ctx.cwd;
    const alias = call.aliases.get(call.sub) ?? ctx.gitAlias(dir, call.sub);
    if (!alias) break;
    if (alias.startsWith("!")) return { shell: alias.slice(1) };
    // Global options before the alias (`-C DIR`) still apply.
    const global = current.slice(1, current.length - call.args.length - 1);
    const words = invocations(`git ${alias}`)[0] ?? ["git"];
    current = ["git", ...global, ...words.slice(1), ...call.args];
  }
  return { argv: current };
}

// Updates state for a command that moves to another directory or branch.
function track(argv: string[], state: State): void {
  const name = basename(argv[0]);
  if (name === "cd" || name === "pushd" || name === "chdir" || name === "popd") {
    const target = argv.slice(1).find((t) => t === "-" || !t.startsWith("-"));
    const known = name !== "popd" && target !== undefined && target !== "-";
    const path = known ? expandHome(target) : "";
    state.dir = !known || isDynamic(path) || state.dir === null ? null : resolve(state.dir, path);
    state.head = undefined;
  } else if (name === "git") {
    const { sub, args, dirs } = parseGit(argv);
    // git-wt can move the shell into the worktree it opens.
    if (sub === "wt") state.dir = null;
    if (sub !== "switch" && sub !== "checkout") return;
    // `switch -c NAME` / `checkout -b NAME` (or -C / -B) make a branch whose name is
    // known. Any other switch, or one in another directory, is not followed.
    const i = args.findIndex((t) => /^-[cCbB]$/.test(t));
    const created = i < 0 || dirs.length ? undefined : args[i + 1];
    state.head = created && !isDynamic(created) ? created : null;
  }
}

function checkGhApi(args: string[]): Decision | null {
  let method: string | null = null;
  let hasBody = false;
  let isGraphql = false;
  let query: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    // `--method=PUT`, `--method PUT`, `-X PUT`, `-XPUT`, `-iXPUT`: group 1 is the
    // attached value, empty when the next word holds it.
    const m = /^(?:--method(?:=|$)|-[a-z]*X=?)(.*)$/.exec(t);
    // Same shape for the options that add a body field, or the whole body.
    const f = /^(?:--(?:raw-field|field|input)(?:=|$)|-[a-z]*[fF]=?)(.*)$/.exec(t);
    if (m) {
      method = m[1] || (args[++i] ?? "");
    } else if (f) {
      hasBody = true;
      const value = f[1] || (args[++i] ?? "");
      if (value.startsWith("query=")) query = value.slice("query=".length);
    } else if (/^(-H|--header|-q|--jq|-t|--template|-p|--preview|--cache|--hostname)$/.test(t)) {
      i++;
    } else if (t === "graphql") {
      isGraphql = true;
    }
  }
  if (isGraphql) {
    // A query that is not written out (`$Q`, `$(cat q)`, `@file`, --input) is unknown.
    const readable = query !== null && !/^[$@]/.test(query);
    return readable && !/\bmutation\b/.test(query!)
      ? null
      : ask("This GraphQL call may change data on GitHub. Proceed?");
  }
  const effective = (method ?? (hasBody ? "POST" : "GET")).toUpperCase();
  return effective === "GET" || effective === "HEAD"
    ? null
    : ask(`gh api ${effective} changes data on GitHub. Proceed?`);
}

function checkGh(argv: string[]): Decision | null {
  const words: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith("-")) {
      if (GH_VALUE_OPTS.has(t)) i++;
      continue;
    }
    words.push(t);
  }
  for (const [group, action, reason] of GH_DENY) {
    if (words[0] === group && words[1] === action) return deny(reason);
  }
  const [group, action] = words;
  if (group === "api") return checkGhApi(argv.slice(argv.indexOf("api") + 1));
  if (group === "auth" && action === "status" && argv.some((t) => t === "-t" || t.startsWith("--show-token"))) {
    return deny("gh auth status --show-token prints a credential and is blocked.");
  }
  if (group === "repo" && action === "edit" && argv.some((t) => t.startsWith("--visibility"))) {
    return ask("This changes who can see the repository. Proceed?");
  }
  if (group === "alias" && (action === "set" || action === "import")) {
    return ask("A gh alias can hide a blocked command from this check. Proceed?");
  }
  return null;
}

function checkRead(argv: string[], ctx: Context, state: State): Decision | null {
  const name = basename(argv[0]);
  const takesPattern = PATTERN_READERS.has(name);
  if (!takesPattern && !READERS.has(name)) return null;
  let paths = argv.slice(1).filter((t) => !t.startsWith("-"));
  if (takesPattern && !argv.some((t) => t === "-e" || t === "-f")) paths = paths.slice(1);
  for (const p of paths.map(expandHome)) {
    if (!isDynamic(p) && ctx.isSecret(resolve(state.dir ?? ctx.cwd, p), ctx.cwd)) {
      return deny(`${p} is covered by a Read deny rule, so reading it through ${name} is blocked too.`);
    }
  }
  return null;
}

/** First deny wins; otherwise the first ask; otherwise null (allow). */
export function evaluate(cmd: string, ctx: Context): Decision | null {
  return evaluateIn(cmd, ctx, { dir: ctx.cwd, head: undefined }, 0);
}

function evaluateIn(cmd: string, ctx: Context, start: State, depth: number): Decision | null {
  let pending: Decision | null = null;
  const state = { ...start };
  // GIT_DIR and friends pick the repository, whatever the directory is.
  if (/\bGIT_(DIR|WORK_TREE|COMMON_DIR)\b/.test(cmd)) state.dir = null;
  let moved = false;
  for (const found of invocations(cmd)) {
    let argv = found;
    if (argv[0] === UNVERIFIABLE) {
      pending ??= ask(`${argv[1]}, so it cannot be checked. Proceed?`);
      continue;
    }
    const name = basename(argv[0]);
    // A `cd` in a subshell, pipeline or background job ends with it, and this walk does
    // not see where. Give up on the directory when one of those precedes the push.
    if (moved && name === "git" && state.dir !== null && hasScopes(cmd)) {
      if (startDirIsRiskier(ctx, start, state)) state.dir = null;
    }
    if (name === "git") {
      const real = unalias(argv, ctx, state);
      if ("shell" in real) {
        const inner =
          depth < MAX_ALIAS_DEPTH
            ? evaluateIn(real.shell, ctx, state, depth + 1)
            : ask("The git alias is nested too deeply to check. Proceed?");
        if (inner?.decision === "deny") return inner;
        pending ??= inner;
        continue;
      }
      argv = real.argv;
    }
    const result =
      name === "git"
        ? checkGit(argv, ctx, state)
        : name === "gh"
          ? checkGh(argv)
          : checkRead(argv, ctx, state);
    const before = state.dir;
    track(argv, state);
    moved ||= state.dir !== before;
    if (!result) continue;
    if (result.decision === "deny") return result;
    pending ??= result;
  }
  return pending;
}

// True when the text before the push has `(`, a backtick, `|`, or a lone `&` (not `&&`,
// `>&`, `&>`): the constructs that run commands in a subshell.
function hasScopes(cmd: string): boolean {
  return /[(`|]|(?<![&>])&(?![&>])/.test(cmd.split(/\bpush\b/)[0]);
}

// True when the starting directory is on a protected branch and the current one is not,
// so mistaking one for the other would let a push to the protected branch through.
function startDirIsRiskier(ctx: Context, start: State, state: State): boolean {
  const from = start.dir && ctx.currentBranch(start.dir);
  const to = state.dir && ctx.currentBranch(state.dir);
  return Boolean(from && isProtectedBranch(from) && !(to && isProtectedBranch(to)));
}

function git(dir: string, ...args: string[]): string | null {
  const proc = Bun.spawnSync(["git", "-c", "core.fsmonitor=false", "-C", dir, ...args], {
    stdout: "pipe",
    stderr: "ignore",
  });
  return proc.exitCode === 0 ? proc.stdout.toString().trim() : null;
}

/**
 * Matches paths against the `Read(...)` rules of permissions.deny, so the file list is
 * kept in settings.json only. Anchors follow the permissions docs: `//` is the
 * filesystem root, `~/` home, `./` the cwd, and a bare pattern any depth under the cwd.
 */
export function secretMatcher(deny: string[]): Context["isSecret"] {
  // Pattern `Read(PATH)`: group 1 is PATH.
  const patterns = deny.flatMap((rule) => /^Read\((.+)\)$/.exec(rule)?.[1] ?? []);
  return (path, cwd) =>
    patterns.some((p) => {
      const abs = p.startsWith("//")
        ? p.slice(1)
        : p.startsWith("~/")
          ? homedir() + p.slice(1)
          : p.startsWith("./")
            ? `${cwd}/${p.slice(2)}`
            : `${cwd}/**/${p.replace(/^(\*\*)?\//, "")}`;
      // `dir/**` covers the directory itself too, and a match covers what is under it.
      const base = abs.replace(/\/\*\*$/, "");
      return new Bun.Glob(base).match(path) || new Bun.Glob(`${base}/**`).match(path);
    });
}

async function realContext(cwd: string): Promise<Context> {
  const settings = Bun.file(new URL("../settings.json", import.meta.url).pathname);
  const rules = (await settings.exists()) ? ((await settings.json()).permissions?.deny ?? []) : [];
  return {
    cwd,
    currentBranch: (dir) => git(dir, "symbolic-ref", "--short", "-q", "HEAD") || null,
    gitAlias: (dir, name) => git(dir, "config", "--get", `alias.${name}`),
    isCheckoutFile: (dir, arg) =>
      existsSync(resolve(dir, arg)) && git(dir, "rev-parse", "--verify", "--quiet", arg) === null,
    isSecret: secretMatcher(rules),
  };
}

function respond(d: Decision): void {
  console.log(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: d.decision,
        permissionDecisionReason: d.reason,
      },
    })
  );
}

// Main: skip when imported as module (for testing)
if (import.meta.main) {
  try {
    const input = await Bun.stdin.json();
    const cmd = input.tool_input?.command ?? "";
    if (input.tool_name === "Bash" && cmd) {
      const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
      const result = evaluate(cmd, await realContext(cwd));
      if (result) respond(result);
    }
  } catch (err) {
    // A guard that crashes must not silently allow, nor lock the session out.
    respond(ask(`validate-bash failed to check this command (${String(err)}). Proceed?`));
  }
  process.exit(0);
}
