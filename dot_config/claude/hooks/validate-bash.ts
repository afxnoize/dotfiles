#!/usr/bin/env bun
// Validate Bash commands via PreToolUse hook.
// Blocks dangerous git/gh operations and commands that print secret files. Rules inspect the argv of each command
// found by shell-parse.ts instead of regexing the raw string, so global options
// (`git -C . push`), wrappers (`sudo git push`), subshells and chained commands
// are all seen.

import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  basename, invocations, isDynamic, positioned, UNVERIFIABLE,
  type Invocation, type Position, type Scope,
} from "./shell-parse";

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
  /** Root of the working tree dir is in, or null. */
  topLevel: (dir: string) => string | null;
  /** True when `name` is a branch or another revision at dir. */
  isRevision: (dir: string, name: string) => boolean;
  /** True when permissions.deny has a Read rule for the absolute path. */
  isSecret: (path: string, cwd: string) => boolean;
}

/** Where a command may run. */
interface Place {
  dir: string | null; // null: cannot be told
  /**
   * Branches that earlier commands switched to, by repository root; null: cannot be
   * told. The key ANY_REPO means a switch in a repository that cannot be told.
   */
  heads: Record<string, string | null>;
  /** GIT_DIR or a similar variable picks the repository, whatever dir is. */
  foreign: boolean;
}

/** The places a shell process can be in, as not every `cd` or `git switch` succeeds or even runs. */
interface State {
  now: Place[]; // while the current `&&` chain holds
  broken: Place[]; // additional ones once it may have stopped early
  at?: Position; // of the last command seen
}

const ANY_REPO = "*";
const MAX_PLACES = 16;
const NOWHERE: Place = { dir: null, heads: {}, foreign: true };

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

// Git ignores an alias that has the name of a builtin. These are the ones with a rule.
const CHECKED_BUILTINS = new Set([
  "push", "add", "stage", "reset", "clean", "checkout", "restore", "switch", "stash", "rm",
  "worktree", "branch", "config", "credential",
]);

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
  "cat", "tac", "nl", "head", "tail", "less", "more", "bat", "cut", "sort", "uniq", "paste",
  "rev", "diff", "cmp", "xxd", "od", "hexdump", "strings", "base64", "dd", "cp", "scp", "rsync",
  "tar", "zip", "read",
]);
// Their options that take a file name in the next word which is not read. The values of
// other options (`head -n 5`) do no harm when they are taken for files.
const SKIP_FILE_OPTS = ["--exclude", "--include", "--filter", "-x"];
const GREP_OPTS = [
  "-A", "-B", "-C", "-m", "-d", "-D", "-e", "-f", "--include", "--exclude", "--exclude-dir",
  "--regexp", "--file",
];
// Same, but the first operand is a pattern or a program, unless one of PATTERN_OPTS gives
// it. All options that take the next word are listed, so as to find that operand.
const PATTERN_READERS: Record<string, string[]> = {
  grep: GREP_OPTS, egrep: GREP_OPTS, fgrep: GREP_OPTS,
  rg: [
    "-A", "-B", "-C", "-m", "-g", "-t", "-T", "-e", "-f", "-r", "-j", "-M", "-E", "--glob",
    "--iglob", "--type", "--type-not", "--regexp", "--file",
  ],
  sed: ["-e", "-f", "-l", "--expression", "--file"],
  awk: ["-F", "-v", "-f"], gawk: ["-F", "-v", "-f"], jq: ["-f", "--indent", "-L"], yq: [],
};
const PATTERN_OPTS = ["-e", "-f", "--regexp", "--expression", "--file"];

const isReader = (name: string) =>
  READERS.has(name) || Object.hasOwn(PATTERN_READERS, name);

const MAX_ALIAS_DEPTH = 5;

const deny = (reason: string): Decision => ({ decision: "deny", reason });
const ask = (reason: string): Decision => ({ decision: "ask", reason });

// True when `token` is a cluster of short options that contains `letter`:
// "-f", "-fd", "-df" and "-4f" match for "f"; "--force" and "-C=f" do not. The pattern
// is `-`, any letters or digits, `letter`, the same again, end of token. Case-sensitive
// (-D is not -d). Callers pass a fixed letter, so it is safe to put into the pattern.
function shortCluster(token: string, letter: string): boolean {
  return new RegExp(`^-[A-Za-z0-9]*${letter}[A-Za-z0-9]*$`).test(token);
}

// True when `token` is the long option `name`, with or without `=value`, or one of the
// abbreviations git may accept (`--forc`, and `--f` where no other option starts so).
function isLong(token: string, name: string): boolean {
  const head = token.split("=")[0];
  return head.length >= 3 && name.startsWith(head);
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

// Replaces what a path often starts with, when its value is known. Followed by `/` or
// the end, one of: `~`, `$HOME`, `${HOME}` (group 1); `$PWD`, `${PWD}`, `$(pwd)`
// (group 2); `$(git rev-parse --show-toplevel)`.
function expandStart(path: string, dir: string | null, ctx: Context): string {
  return path.replace(
    /^(?:(~|\$HOME|\$\{HOME\})|(\$PWD|\$\{PWD\}|\$\(pwd\))|\$\(git rev-parse --show-toplevel\))(?=\/|$)/,
    (all, home, pwd) => {
      if (home) return homedir();
      if (dir === null) return all;
      return pwd ? dir : rootOf(dir, ctx);
    }
  );
}

/** The absolute path, or null when it cannot be told. */
function resolvePath(path: string, dir: string | null, ctx: Context): string | null {
  const p = expandStart(path, dir, ctx);
  if (isDynamic(p)) return null;
  if (p.startsWith("/")) return resolve(p);
  return dir === null ? null : resolve(dir, p);
}

function rootOf(dir: string, ctx: Context): string {
  return ctx.topLevel(dir) ?? dir;
}

function resolveDir(call: GitCall, place: Place, ctx: Context): string | null {
  return call.dirs.reduce<string | null>((dir, d) => resolvePath(d, dir, ctx), place.dir);
}

/** The branch HEAD is on for `call`, or null when it cannot be told. */
function headOf(call: GitCall, place: Place, ctx: Context): string | null {
  const dir = resolveDir(call, place, ctx);
  if (dir === null || call.otherRepo || place.foreign || ANY_REPO in place.heads) return null;
  const root = rootOf(dir, ctx);
  return root in place.heads ? place.heads[root] : ctx.currentBranch(dir);
}

function checkPush(call: GitCall, ctx: Context, place: Place): Decision | null {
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

  let pending: Decision | null = null;
  for (const spec of positional.slice(1)) {
    // A variable, substitution, brace list (isDynamic) or glob character (`*`, `?`,
    // `[`) can expand to a protected branch.
    if (isDynamic(spec) || /[*?[]/.test(spec)) {
      pending ??= ask("The push target is built from a variable, substitution or pattern, so it cannot be checked. Proceed?");
      continue;
    }
    // Refspec is [+]SRC[:DST]. A leading `+` forces the push, an empty SRC deletes DST,
    // and a lone `:` pushes every branch that exists on both sides. Only DST (after the
    // last `:`) names the branch that gets updated. `refs/heads/main` and `heads/main`
    // are the same branch as `main`.
    if (spec.startsWith("+") || spec.startsWith(":")) return deny(FORCE_PUSH_MSG);
    let dst = spec.slice(spec.lastIndexOf(":") + 1).replace(/^(refs\/)?heads\//, "");
    // `@{-1}`, `@{u}`: git replaces it with a branch name.
    if (dst.includes("@{")) {
      pending ??= ask(HEAD_PUSH_MSG);
      continue;
    }
    if (dst === "HEAD" || dst === "@") {
      const branch = headOf(call, place, ctx);
      if (!branch) {
        pending ??= ask(HEAD_PUSH_MSG);
        continue;
      }
      dst = branch;
    }
    if (isProtectedBranch(dst)) return deny(PROTECTED_MSG);
  }
  return pending;
}

// True when the pathspecs cover the directory git runs in, or the whole repository.
function coversTree(specs: string[], dir: string | null, ctx: Context): boolean {
  const here = dir ?? "/unknown";
  let onlyExcludes = specs.length > 0;
  for (const spec of specs) {
    // Magic pathspec: `:(top,glob)REST` (group 1), or `:/REST`, `:!REST`, `:^REST` and a
    // lone `:` (group 2 is the signs). Group 3 is REST.
    const m = /^:(?:\(([^)]*)\)|([!^/]*))(.*)$/s.exec(spec);
    const magic = m ? (m[1] ?? m[2]) : "";
    if (/exclude|[!^]/.test(magic)) continue;
    onlyExcludes = false;
    let rest = m ? m[3] : spec;
    // `*`, `./*` and `**/*` name everything in the directory before them.
    while (/(^|\/)\*+$/.test(rest)) rest = rest.replace(/\/?\*+$/, "");
    // `/*` is the filesystem root, not the empty (current) directory.
    if (rest === "" && spec.startsWith("/")) rest = "/";
    const base = /top|\//.test(magic) ? rootOf(here, ctx) : here;
    const path = resolvePath(rest, base, ctx);
    if (path !== null && `${here}/`.startsWith(path.replace(/\/?$/, "/"))) return true;
  }
  return onlyExcludes; // git then starts from everything
}

function checkCheckout(args: string[], dir: string | null, ctx: Context): Decision | null {
  const msg = deny("git checkout of files, or with -f, is blocked. Ask the user before discarding changes.");
  // `-f`, alone or in a cluster, but not in a name attached to -b / -B / -t (`-bfix`).
  const forced = args.some((t) => /^-[^-bBt]*f/.test(t));
  if (args.includes("--") || forced || hasLong(args, "--force", "--pathspec-from-file")) return msg;
  // These take a start point, so a second argument is not a file.
  if (args.some((t) => /^-[^-]*[bBt]/.test(t)) || hasLong(args, "--orphan", "--track")) return null;
  const positional = args.filter((t) => t === "-" || !t.startsWith("-"));
  if (positional.length > 1) return msg; // TREE FILE...
  const [arg] = positional;
  if (arg === undefined) return null;
  // No branch name has a glob character or starts with `:`.
  if (coversTree([arg], dir, ctx) || /^:|[*?[]/.test(arg)) return msg;
  if (isDynamic(arg) || arg === "-" || ctx.isRevision(dir ?? ctx.cwd, arg)) return null;
  if (dir === null) return ask("This may be a file, and git checkout FILE discards its changes. Proceed?");
  return existsSync(resolve(dir, arg)) ? msg : null;
}

function checkGit(argv: string[], ctx: Context, place: Place): Decision | null {
  const call = parseGit(argv);
  const { sub, args } = call;
  const dir = resolveDir(call, place, ctx);
  if (sub !== null && isDynamic(sub)) {
    return ask("The git subcommand is built from a variable or substitution, so it cannot be checked. Proceed?");
  }
  switch (sub) {
    case "push":
      return checkPush(call, ctx, place);
    case "add":
    case "stage":
      if (
        hasLong(args, "--all") ||
        hasShort(args, "A") ||
        coversTree(args.filter((t) => !t.startsWith("-")), dir, ctx)
      ) {
        return deny("git add -A / git add . is blocked. Specify file names explicitly.");
      }
      return null;
    case "reset":
      return hasLong(args, "--hard", "--merge")
        ? deny("git reset --hard / --merge is blocked. Ask the user before discarding changes.")
        : null;
    case "clean":
      if (hasShort(args, "n") || hasLong(args, "--dry-run")) return null;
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
    case "wt":
      return hasShort(args, "D")
        ? ask("git wt -D discards uncommitted changes in the worktree and unmerged commits of its branch. Proceed?")
        : null;
    case "credential":
      return args[0] === "fill" ? ask("git credential fill prints a credential. Proceed?") : null;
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

// 'WORD' for a shell script, with each single quote in it written as '\''.
const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

function unalias(argv: string[], ctx: Context, place: Place): Unaliased {
  let current = argv;
  for (let n = 0; n < MAX_ALIAS_DEPTH; n++) {
    const call = parseGit(current);
    if (call.sub === null || isDynamic(call.sub) || CHECKED_BUILTINS.has(call.sub)) break;
    const dir = resolveDir(call, place, ctx) ?? ctx.cwd;
    const alias = call.aliases.get(call.sub) ?? ctx.gitAlias(dir, call.sub);
    if (!alias) break;
    if (alias.startsWith("!")) {
      // Git appends the arguments. A function in the alias gets them as "$@", $@ or $*.
      const args = call.args.map(quote).join(" ");
      return { shell: `${alias.slice(1).replace(/"\$@"|\$[@*]/g, () => args)} ${args}` };
    }
    // Global options before the alias (`-C DIR`) still apply.
    const global = current.slice(1, current.length - call.args.length - 1);
    const words = invocations(`git ${alias}`)[0] ?? ["git"];
    current = ["git", ...global, ...words.slice(1), ...call.args];
  }
  return { argv: current };
}

/** Where the shell is once argv has succeeded in `place`; `place` itself if it did not move. */
function placeAfter(argv: string[], place: Place, ctx: Context): Place {
  const name = basename(argv[0]);
  if (name === "popd") return { ...place, dir: null };
  if (name === "cd" || name === "pushd" || name === "chdir") {
    const target = argv.slice(1).find((t) => t === "-" || !t.startsWith("-"));
    if (target === undefined && name !== "pushd") return { ...place, dir: homedir() };
    const known = target !== undefined && target !== "-";
    return { ...place, dir: known ? resolvePath(target, place.dir, ctx) : null };
  }
  // `env -C DIR git ...`: DIR is not followed.
  if (name === "env" && argv.some((t) => t === "-C" || t.startsWith("--chdir"))) {
    return { ...place, dir: null };
  }
  if (name !== "git") return place;

  const call = parseGit(argv);
  const { sub, args } = call;
  // git-wt can move the shell into the worktree it opens.
  if (sub === "wt" && args.some((t) => !t.startsWith("-"))) return { ...place, dir: null };
  const renames =
    sub === "branch" && (hasShort(args, "m") || hasShort(args, "M") || hasLong(args, "--move"));
  if (sub !== "switch" && sub !== "checkout" && !renames) return place;
  // `switch -c NAME`, `-qc NAME`, `--create NAME`, `checkout -b NAME` and the forcing
  // forms make a branch whose name is known. Any other switch is not followed.
  const i = args.findIndex((t) => /^-[a-z]*[cCbB]$|^--(force-)?create$/.test(t));
  const created = i < 0 || renames ? undefined : args[i + 1];
  const dir = resolveDir(call, place, ctx);
  const root = dir === null || call.otherRepo ? ANY_REPO : rootOf(dir, ctx);
  const head = created && !isDynamic(created) ? created : null;
  return { ...place, heads: { ...place.heads, [root]: head } };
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
  if (group === "auth" && action === "status" && (hasShort(argv, "t") || hasLong(argv, "--show-token"))) {
    return deny("gh auth status --show-token prints a credential and is blocked.");
  }
  // `-h HOST` is not in GH_VALUE_OPTS (elsewhere it is --help), so look at every word.
  if (group === "config" && action === "get" && words.includes("oauth_token")) {
    return deny("gh config get oauth_token prints a credential and is blocked.");
  }
  if (group === "repo" && action === "edit" && argv.some((t) => t.startsWith("--visibility"))) {
    return ask("This changes who can see the repository. Proceed?");
  }
  if (group === "alias" && (action === "set" || action === "import")) {
    return ask("A gh alias can hide a blocked command from this check. Proceed?");
  }
  return null;
}

/** Operands of a reader: what is left without options, their values and the pattern. */
function filesRead(argv: string[]): string[] {
  const name = basename(argv[0]);
  const isPatternReader = Object.hasOwn(PATTERN_READERS, name);
  const valued = isPatternReader ? PATTERN_READERS[name] : SKIP_FILE_OPTS;
  // True when `t` is the option `opt`, or a cluster of short options that ends with it.
  const is = (t: string, opt: string) =>
    t === opt || (opt.length === 2 && /^-[A-Za-z]+$/.test(t) && t.endsWith(opt[1]));
  const files: string[] = [];
  let hasPattern = !isPatternReader;
  for (let i = 1; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith("-")) {
      if (name !== "dd") files.push(t);
      else if (t.startsWith("if=")) files.push(t.slice("if=".length));
      continue;
    }
    const option = t.split("=")[0];
    hasPattern ||= PATTERN_OPTS.some((o) => valued.includes(o) && is(option, o));
    if (valued.some((o) => is(t, o))) i++;
  }
  return hasPattern ? files : files.slice(1);
}

/** Files whose content curl sends: `-T FILE`, `-d @FILE`, `-F name=@FILE`. */
function filesSent(argv: string[]): string[] {
  return argv.flatMap((t, i) => {
    if (/^(-[A-Za-z]*T|--upload-file)$/.test(argv[i - 1] ?? "")) return [t]; // `-T`, `-sT`
    // An optional attached -d / -F, an optional field name up to `=`, then `@` and the
    // path (group 1), which ends before curl's `;type=...`.
    return /^(?:-[dF])?(?:[^@=]*=)?@([^;]+)/.exec(t)?.[1] ?? [];
  });
}

/** Paths whose content the command shows, copies or sends, as far as it is a known one. */
function pathsRead(argv: string[]): string[] {
  const name = basename(argv[0]);
  if (name === "curl") return filesSent(argv);
  if (name === "find") {
    // `find DIR... -exec cat {} +` reads what is under each DIR.
    const readsFiles = argv.some(
      (t, i) => i > 0 && /^-(exec|ok)(dir)?$/.test(argv[i - 1]) && isReader(basename(t))
    );
    const args = argv.slice(1).filter((t) => !/^-[HLP]$/.test(t)); // these precede DIR
    return readsFiles ? args.slice(0, args.findIndex((t) => /^[-(!]/.test(t))) : [];
  }
  return isReader(name) ? filesRead(argv) : [];
}

// Files that a glob in the last segment of the path matches. Like the shell, `*` does not
// match a leading dot.
function expandGlob(path: string): string[] {
  const pattern = basename(path);
  if (!/[*?[]/.test(pattern)) return [path];
  const dir = dirname(path);
  if (!isDirectory(dir)) return [];
  const glob = new Bun.Glob(pattern);
  return readdirSync(dir)
    .filter((f) => (!f.startsWith(".") || pattern.startsWith(".")) && glob.match(f))
    .map((f) => resolve(dir, f));
}

function checkRead(argv: string[], ctx: Context, place: Place): Decision | null {
  for (const p of pathsRead(argv)) {
    const path = resolvePath(p, place.dir ?? ctx.cwd, ctx);
    if (path !== null && expandGlob(path).some((f) => ctx.isSecret(f, ctx.cwd))) {
      return deny(`${p} is covered by a Read deny rule, so reading it through ${basename(argv[0])} is blocked too.`);
    }
  }
  return null;
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** First deny wins; otherwise the first ask; otherwise null (allow). */
export function evaluate(cmd: string, ctx: Context): Decision | null {
  return evaluateIn(cmd, ctx, [{ dir: ctx.cwd, heads: {}, foreign: false }], 0).decision;
}

interface Outcome {
  decision: Decision | null;
  /** Where the shell may be afterwards. */
  after: Place[];
}

function evaluateIn(cmd: string, ctx: Context, start: Place[], depth: number): Outcome {
  let pending: Decision | null = null;
  // GIT_DIR and friends pick the repository, whatever the directory is.
  if (/\bGIT_(DIR|WORK_TREE|COMMON_DIR)\b/.test(cmd)) {
    start = start.map((place) => ({ ...place, foreign: true }));
  }
  const states = new Map<Scope, State>();
  let root: State | undefined;
  for (const found of positioned(cmd)) {
    if (found.argv[0] === UNVERIFIABLE) {
      pending ??= ask(`${found.argv[1]}, so it cannot be checked. Proceed?`);
      continue;
    }
    const state = stateAt(found.at, states, start);
    root ??= states.values().next().value; // stateAt() adds the outermost scope first
    const steps = state.now.map((place) => step(found, ctx, place, depth));
    const result = combine(steps.map((s) => s.decision));
    if (result?.decision === "deny") return { decision: result, after: start };
    pending ??= result;
    const after = steps.flatMap((s) => s.after);
    if (after.length !== state.now.length || after.some((place, i) => place !== state.now[i])) {
      spreadHeads(found.at.scope, states, after);
      move(state, found, after);
    }
  }
  return { decision: pending, after: root ? union(root.now, root.broken) : start };
}

// A branch switched in a subshell stays switched: unlike the directory, it belongs to the
// repository. So the scopes around it get the heads of `after` as a possibility.
function spreadHeads(scope: Scope, states: Map<Scope, State>, after: Place[]): void {
  for (let up = scope.parent; up; up = up.parent) {
    const outer = states.get(up)!;
    const moved = outer.now.flatMap((place) =>
      after.map((a) => ({ ...place, heads: { ...place.heads, ...a.heads } }))
    );
    outer.now = union(outer.now, moved);
  }
}

/** The state of the command's scope, brought up to date with how the command is joined. */
function stateAt(at: Position, states: Map<Scope, State>, start: Place[]): State {
  const known = states.has(at.scope);
  const state = stateOf(at.scope, at.op, states, start);
  if (known && state.at !== at && at.op !== "&&") {
    state.now = union(state.now, state.broken);
    state.broken = [];
  }
  state.at = at;
  return state;
}

/** The state of a scope. A new one, entered through `op`, starts where the one around it is. */
function stateOf(scope: Scope, op: Position["op"], states: Map<Scope, State>, start: Place[]): State {
  let state = states.get(scope);
  if (!state) {
    const outer = scope.parent && stateOf(scope.parent, op, states, start);
    const now = !outer ? start : op === "&&" ? outer.now : union(outer.now, outer.broken);
    state = { now, broken: [] };
    states.set(scope, state);
  }
  return state;
}

/** Records that the scope moves to `after`, if the command runs and succeeds. */
function move(state: State, { argv, at }: Invocation, after: Place[]): void {
  if (at.detached || at.op === "||") {
    state.now = union(state.now, after);
    return;
  }
  // A `cd` to a directory that exists succeeds, and one that starts a list always runs.
  const certain =
    at.op === ";" &&
    !at.inBlock &&
    basename(argv[0]) === "cd" &&
    after.every((p) => p.dir !== null && isDirectory(p.dir));
  if (!certain) state.broken = union(state.broken, state.now);
  state.now = union(after, []);
}

function union(a: Place[], b: Place[]): Place[] {
  const all = [...new Map([...a, ...b].map((p) => [JSON.stringify(p), p])).values()];
  return all.length > MAX_PLACES ? [NOWHERE] : all;
}

/** One decision for a command that may run in several places. */
function combine(decisions: Array<Decision | null>): Decision | null {
  const denied = decisions.find((d) => d?.decision === "deny");
  if (!denied) return decisions.find((d) => d !== null) ?? null;
  if (decisions.every((d) => d?.decision === "deny")) return denied;
  return ask(`This is safe only if the earlier cd or branch switch runs and succeeds. Otherwise: ${denied.reason} Proceed?`);
}

/** Checks one command in one place, and says where the shell is after it. */
function step(
  { argv, direct }: Invocation,
  ctx: Context,
  place: Place,
  depth: number
): Outcome {
  const name = basename(argv[0]);
  // A word such as `cd` in the arguments of a wrapped command does not move the shell.
  const after = (words: string[]) => [direct ? placeAfter(words, place, ctx) : place];
  if (name === "gh") return { decision: checkGh(argv), after: [place] };
  if (name !== "git") return { decision: direct ? checkRead(argv, ctx, place) : null, after: after(argv) };
  const real = unalias(argv, ctx, place);
  if ("argv" in real) {
    return { decision: checkGit(real.argv, ctx, place), after: after(real.argv) };
  }
  if (depth >= MAX_ALIAS_DEPTH) {
    return { decision: ask("The git alias is nested too deeply to check. Proceed?"), after: [place] };
  }
  const inner = evaluateIn(real.shell, ctx, [place], depth + 1);
  // The alias runs in a shell of its own, so only a branch it switched to remains.
  const switched = inner.after.map((p) => (p.heads === place.heads ? place : { ...place, heads: p.heads }));
  return { decision: inner.decision, after: [...new Set(switched)] };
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
  // Escapes glob characters, as a directory such as `[slug]` is not a pattern.
  const literal = (dir: string) => dir.replace(/[\\*?[\]{}!]/g, "\\$&");
  return (path, cwd) =>
    patterns.some((p) => {
      const abs = p.startsWith("//")
        ? p.slice(1)
        : p.startsWith("~/")
          ? literal(homedir()) + p.slice(1)
          : p.startsWith("./")
            ? `${literal(cwd)}/${p.slice(2)}`
            : `${literal(cwd)}/**/${p.replace(/^(\*\*)?\//, "")}`;
      // `dir/**` covers the directory itself too, and a match covers what is under it.
      const base = abs.replace(/\/\*\*$/, "");
      return new Bun.Glob(base).match(path) || new Bun.Glob(`${base}/**`).match(path);
    });
}

// Remembers the answers: they do not change while one command line is checked.
function memo<A extends string[], R>(f: (...args: A) => R): (...args: A) => R {
  const seen = new Map<string, R>();
  return (...args) => {
    const key = args.join("\0");
    if (!seen.has(key)) seen.set(key, f(...args));
    return seen.get(key)!;
  };
}

async function realContext(cwd: string): Promise<Context> {
  const settings = Bun.file(new URL("../settings.json", import.meta.url).pathname);
  const rules = (await settings.exists()) ? ((await settings.json()).permissions?.deny ?? []) : [];
  return {
    cwd,
    currentBranch: memo((dir) => git(dir, "symbolic-ref", "--short", "-q", "HEAD") || null),
    gitAlias: memo((dir, name) => git(dir, "config", "--get", `alias.${name}`)),
    topLevel: memo((dir) => git(dir, "rev-parse", "--show-toplevel") || null),
    isRevision: memo(
      (dir, name) => git(dir, "rev-parse", "--verify", "--quiet", "--end-of-options", name) !== null
    ),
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
