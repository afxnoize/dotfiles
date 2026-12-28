// Minimal shell tokenizer shared by the PreToolUse command guards.
//
// The hooks used to regex the raw command string, which misses anything that is
// not literally "<tool> <subcommand>" at the start of a line (`git -C . push`,
// `sudo aws ...`, `(git push ...)`, a command on the second line, ...).
// invocations() instead returns the argv of every simple command that would
// run, so rules can inspect arguments.
//
// It is a guard-rail for an agent that may be prompt-injected, not a shell
// emulator. Out of scope: aliases, functions, variable indirection (`$CLI ...`),
// and interpreter strings other than `sh -c` / `eval` (python -c, node -e, ...).

export type Argv = string[];

const MAX_DEPTH = 8;
const MAX_LEX_DEPTH = 40;
const MAX_ARGVS = 2000;
const MAX_ARITHMETIC = 2000; // characters; keeps repeated unclosed `((` linear

/**
 * argv[0] of the synthetic entry invocations() emits for code it cannot read
 * (a script built at runtime, one fed through stdin, nesting that is too deep).
 * argv[1] says why. Guards should ask the user instead of passing it.
 */
export const UNVERIFIABLE = "<unverifiable>";

// Commands that run their arguments as another command. Every suffix of such a
// command is also treated as a command start, so option values that belong to
// the wrapper (`sudo -u bob git push`) do not need per-wrapper parsing.
// noglob / nocorrect / repeat are zsh precommand modifiers; the Bash tool runs zsh.
const WRAPPERS = new Set([
  "sudo", "doas", "env", "command", "builtin", "exec", "time", "nohup", "nice",
  "ionice", "timeout", "stdbuf", "setsid", "xargs", "watch", "chrt", "taskset",
  "flock", "unbuffer", "rtk", "cage", "direnv", "mise", "noglob", "nocorrect",
  "repeat",
]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const KEYWORDS = new Set([
  "!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until",
  "coproc",
]);
// Words that open a construct whose body may run zero or many times.
const BLOCKS = new Set([
  "!", "{", "if", "while", "until", "for", "case", "select", "function", "repeat", "coproc",
]);
// A leading `NAME=value` word: NAME, optionally indexed (`a[1]=`) or appending
// (`PATH+=`). Only the part up to `=` is matched; the value is not looked at.
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

export function basename(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

/**
 * True when a token still holds something the shell would expand into other
 * text: `$...`, a backtick, or a brace list/range (`{a,b}`, `{1..3}`).
 *
 * Pattern: any `$` or backtick, or a `{...}` that contains `,` or `..`. A plain `{}`
 * (as in `find -exec ... {}`) or `{a}` is not expanded by the shell, so it stays static.
 */
export function isDynamic(token: string): boolean {
  return /[$`]|\{[^}]*(,|\.\.)[^}]*\}/.test(token);
}

// `$`, a backtick or `{` that stays literal in the word being built (inside '...',
// after a backslash, in $'...') is swapped for a private-use placeholder, so that
// isDynamic() only reacts to expansions the shell really performs: the script of
// `sh -c 'echo $HOME'` is fully known. restore() undoes the swap before a script is
// lexed again and before invocations() returns.
const LITERAL: Record<string, string> = { $: "", "`": "", "{": "" };
const UNLITERAL: Record<string, string> = { "": "$", "": "`", "": "{" };

// Swaps each of `$`, backtick and `{` for its placeholder.
function lit(s: string): string {
  return s.replace(/[$`{]/g, (c) => LITERAL[c]);
}

// Swaps the placeholders back. The character class below is the three private-use
// characters U+E000..U+E002 (they are invisible in most editors).
function restore(s: string): string {
  return s.replace(/[-]/g, (c) => UNLITERAL[c]);
}

// Decodes the escapes of a $'...' string so `$'\x6dain'` is seen as `main`.
function decodeAnsiC(body: string): string {
  const simple: Record<string, string> = {
    n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b",
    f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?",
  };
  // One match is one escape: `\` followed by one of, in this order (so `\x41` is hex,
  // not the letter x): `\xHH` (1-2 hex digits), `\uHHHH` (1-4), `\UHHHHHHHH` (1-8),
  // `\NNN` octal (1-3 digits), or any other single character (`s` flag, so a newline
  // too), which is looked up in `simple`. The groups arrive as hex, u4, u8, oct, ch;
  // `g` replaces every escape. Unknown escapes and code points above U+10FFFF are
  // left as written.
  return body.replace(
    /\\(?:x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|([0-7]{1,3})|(.))/gs,
    (m, hex, u4, u8, oct, ch) => {
      if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16));
      if (u4 !== undefined) return String.fromCodePoint(parseInt(u4, 16));
      if (u8 !== undefined) {
        const cp = parseInt(u8, 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
      }
      if (oct !== undefined) return String.fromCharCode(parseInt(oct, 8) & 0xff);
      return simple[ch] ?? m;
    }
  );
}

/** A shell process: a `cd` in it does not outlive it. */
export interface Scope {
  parent: Scope | null;
  /** The command piped into the whole subshell. */
  pipedFrom?: Command;
}

/** Where a command stands, which tells whether its effects reach later commands. */
export interface Position {
  scope: Scope;
  /** What joins it to the command before it. */
  op: ";" | "&&" | "||";
  /** In a pipeline or in the background: its effects may be lost. */
  detached: boolean;
  /** Inside or after an `if`, a loop, a function body and the like. */
  inBlock: boolean;
}

/** One simple command as lexed, before wrappers and `sh -c` are followed. */
interface Command extends Position {
  argv: Argv;
  /** The command whose stdout is piped into this one. */
  pipedFrom?: Command;
  /** Files its stdout or stderr is redirected to. */
  writes: string[];
}

let scope: Scope = { parent: null }; // of the script being lexed

const unreadable = (reason: string): Command => ({
  argv: [UNVERIFIABLE, reason], writes: [], scope, op: ";", detached: false, inBlock: false,
});
const UNTERMINATED = "the command has an unterminated quote or heredoc";

interface Heredoc {
  delim: string;
  strip: boolean;
  expand: boolean;
}

function readBacktick(src: string, start: number): [string, number] {
  let i = start + 1;
  let inner = "";
  while (i < src.length && src[i] !== "`") {
    if (src[i] === "\\" && i + 1 < src.length) {
      const n = src[i + 1];
      inner += "$`\\".includes(n) ? n : "\\" + n;
      i += 2;
      continue;
    }
    inner += src[i];
    i++;
  }
  return [inner, i + 1];
}

// Reads `${...}` starting at the `$` and returns the index after its `}`. Spaces, `#`
// and quotes in it do not end the word around it; substitutions in it execute.
// Inside double quotes a single quote is an ordinary character.
function lexParam(src: string, start: number, out: Command[], quoted: boolean): number {
  let i = start + 2;
  while (i < src.length && src[i] !== "}") {
    const c = src[i];
    if (c === "\\") {
      i += 2;
    } else if (c === "'" && !quoted) {
      const j = src.indexOf("'", i + 1);
      i = j < 0 ? src.length : j + 1;
    } else if (c === '"') {
      i = lexDouble(src, i + 1, out, () => {});
    } else if (c === "$" && src[i + 1] === "{") {
      i = lexParam(src, i, out, quoted);
    } else if (c === "$" && src[i + 1] === "(") {
      i = lexScript(src, i + 2, out, true);
    } else if (c === "`") {
      const [inner, next] = readBacktick(src, i);
      lexScript(inner, 0, out, false);
      i = next;
    } else {
      i++;
    }
  }
  return i + 1;
}

// Reads a double-quoted string body starting after the opening quote.
// Command substitutions inside it execute, so they are lexed too.
function lexDouble(
  src: string,
  start: number,
  out: Command[],
  append: (s: string) => void
): number {
  let i = start;
  while (i < src.length && src[i] !== '"') {
    const c = src[i];
    if (c === "\\" && i + 1 < src.length) {
      const n = src[i + 1];
      if (n !== "\n") append('$`"\\'.includes(n) ? lit(n) : "\\" + n);
      i += 2;
      continue;
    }
    if (c === "$" && src[i + 1] === "(") {
      const end = lexScript(src, i + 2, out, true);
      append(src.slice(i, end));
      i = end;
      continue;
    }
    if (c === "`") {
      const [inner, next] = readBacktick(src, i);
      lexScript(inner, 0, out, false);
      append(src.slice(i, next));
      i = next;
      continue;
    }
    if (c === "$" && src[i + 1] === "{") {
      const end = lexParam(src, i, out, true);
      append(src.slice(i, end));
      i = end;
      continue;
    }
    append(c);
    i++;
  }
  if (i >= src.length) out.push(unreadable(UNTERMINATED));
  return i + 1;
}

// Unquoted heredoc bodies still expand `$(...)` and backticks.
function lexExpansions(body: string, out: Command[]): void {
  let i = 0;
  while (i < body.length) {
    if (body[i] === "\\") {
      i += 2;
    } else if (body[i] === "$" && body[i + 1] === "(") {
      i = lexScript(body, i + 2, out, true);
    } else if (body[i] === "`") {
      const [inner, next] = readBacktick(body, i);
      lexScript(inner, 0, out, false);
      i = next;
    } else {
      i++;
    }
  }
}

function readHeredocs(src: string, start: number, pending: Heredoc[], out: Command[]): number {
  let i = start;
  for (const h of pending) {
    let body = "";
    let closed = false;
    while (i < src.length) {
      const nl = src.indexOf("\n", i);
      const end = nl < 0 ? src.length : nl;
      const line = src.slice(i, end);
      i = nl < 0 ? src.length : nl + 1;
      // `<<-` ignores leading tabs (tabs only) when looking for the closing delimiter.
      if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) {
        closed = true;
        break;
      }
      body += line + "\n";
    }
    // A delimiter that never comes may be one that was misread, in which case the
    // "body" is really commands.
    if (!closed) out.push(unreadable(UNTERMINATED));
    if (h.expand) lexExpansions(body, out);
  }
  pending.length = 0;
  return i;
}

// Index after the `))` that closes the `((` at start, or null when the two opening
// parentheses are not closed together.
function arithmeticEnd(src: string, start: number): number | null {
  let depth = 0;
  let innerClose = -1;
  const limit = Math.min(src.length, start + MAX_ARITHMETIC);
  for (let j = start; j < limit; j++) {
    if (src[j] === "(") {
      depth++;
    } else if (src[j] === ")") {
      depth--;
      if (depth === 1 && innerClose < 0) innerClose = j;
      if (depth === 0) return innerClose === j - 1 ? j + 1 : null;
    }
  }
  return null;
}

let lexDepth = 0;

// Lexes src from `start`, pushing each simple command's words to `out`.
// Returns the index after the closing `)` when closeOnParen, else src.length.
// Nested substitutions recurse, so the depth is capped. Each runs in a scope of its own
// unless `own` is given.
function lexScript(
  src: string,
  start: number,
  out: Command[],
  closeOnParen: boolean,
  own: Scope = { parent: scope }
): number {
  if (lexDepth >= MAX_LEX_DEPTH) {
    out.push(unreadable("command nesting is too deep to check"));
    return src.length;
  }
  lexDepth++;
  const outer = scope;
  scope = own;
  try {
    return lexScriptBody(src, start, out, closeOnParen);
  } finally {
    scope = outer;
    lexDepth--;
  }
}

function lexScriptBody(src: string, start: number, out: Command[], closeOnParen: boolean): number {
  let i = start;
  let argv: string[] = [];
  let word = "";
  let inWord = false;
  let redirect: "none" | "write" | "other" = "none"; // what the next word is, if a target
  let writes: string[] = [];
  let pipedFrom: Command | undefined;
  let op: Position["op"] = ";";
  let joined = false; // right after `&&`, `||` or `|`, where a newline ends nothing
  const blocks = new WeakSet<Scope>(); // scopes in which a block has opened
  let list: Command[] = []; // the `a && b | c` list being read, for a trailing `&`
  const base = scope;
  const cases: Scope[] = []; // where a `case` is open: there, `)` ends a pattern
  const heredocs: Heredoc[] = [];

  const endWord = () => {
    if (inWord) {
      if (redirect === "write") writes.push(word);
      else if (redirect === "none") argv.push(word);
      redirect = "none";
    }
    word = "";
    inWord = false;
  };
  const endCmd = (next: Position["op"] | "|" | "&" = ";") => {
    endWord();
    let cmd: Command | undefined;
    if (argv.length) {
      if (BLOCKS.has(argv[0])) blocks.add(scope);
      if (argv[0] === "case") cases.push(scope);
      if (argv[0] === "esac") cases.pop();
      const detached = pipedFrom !== undefined || next === "|";
      cmd = { argv, pipedFrom, writes, scope, op, detached, inBlock: blocks.has(scope) };
      out.push(cmd);
      list.push(cmd);
    }
    if (next === "&") for (const c of list) c.detached = true;
    if (next === ";" || next === "&") list = [];
    // After `(...) |` the last command of the subshell stands for it.
    pipedFrom = next === "|" ? (cmd ?? out.at(-1)) : undefined;
    op = next === "&&" || next === "||" ? next : ";";
    joined = next !== ";" && next !== "&";
    argv = [];
    writes = [];
    redirect = "none";
  };

  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];

    if (c === "\\") {
      if (n === "\n") {
        i += 2;
      } else if (n !== undefined) {
        word += lit(n);
        inWord = true;
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      if (j < 0) out.push(unreadable(UNTERMINATED));
      const end = j < 0 ? src.length : j;
      word += lit(src.slice(i + 1, end));
      inWord = true;
      i = end + 1;
      continue;
    }
    if (c === "$" && n === "'") {
      let j = i + 2;
      while (j < src.length && src[j] !== "'") j += src[j] === "\\" ? 2 : 1;
      word += lit(decodeAnsiC(src.slice(i + 2, j)));
      inWord = true;
      i = j + 1;
      continue;
    }
    if (c === '"') {
      i = lexDouble(src, i + 1, out, (s) => (word += s));
      inWord = true;
      continue;
    }
    if (c === "`") {
      const [inner, next] = readBacktick(src, i);
      lexScript(inner, 0, out, false);
      word += src.slice(i, next);
      inWord = true;
      i = next;
      continue;
    }
    if (c === "$" && n === "{") {
      const end = lexParam(src, i, out, false);
      word += src.slice(i, end);
      inWord = true;
      i = end;
      continue;
    }
    if ((c === "$" || c === "<" || c === ">" || (c === "=" && !inWord)) && n === "(") {
      // $(...) command substitution, <(...) / >(...) / zsh =(...) process substitution
      const end = lexScript(src, i + 2, out, true);
      word += src.slice(i, end);
      inWord = true;
      i = end;
      continue;
    }
    if (c === "(" && n === "(" && !inWord) {
      // ((...)) arithmetic command: its `<<` is a shift, not a heredoc. Only
      // substitutions inside it can run commands. When the inner `(` closes before
      // the last `)`, as in `((a); (b))`, it is a subshell and is lexed below.
      const end = arithmeticEnd(src, i);
      if (end !== null) {
        lexExpansions(src.slice(i, end), out);
        i = end;
        continue;
      }
    }
    // zsh glob flag such as `(#i)`: up to three parts, `(#`, anything but blanks and
    // parentheses, `)`. Its `#` does not start a comment.
    const globFlag = c === "(" ? /^\(#[^\s()]*\)/.exec(src.slice(i, i + 32)) : null;
    if (globFlag) {
      word += globFlag[0];
      inWord = true;
      i += globFlag[0].length;
      continue;
    }
    if (c === "(") {
      if (inWord || argv.length) endCmd();
      scope = { parent: scope, pipedFrom };
      pipedFrom = undefined;
      joined = false;
      i++;
      continue;
    }
    if (c === ")") {
      endWord();
      const inCase = argv[0] === "case" || (cases.at(-1) === scope && argv[0] !== "esac");
      if (inCase && argv.length) {
        // The words are `case WORD in PATTERN` or `PATTERN`, not a command.
        if (argv[0] === "case") endCmd();
        argv = [];
        pipedFrom = undefined;
        i++;
        continue;
      }
      endCmd();
      if (scope !== base) scope = scope.parent!;
      else if (closeOnParen) return i + 1;
      i++;
      continue;
    }
    if (c === "<" || c === ">" || (c === "&" && n === ">")) {
      // A bare number before the operator is a file descriptor, not an argument
      // (`2>/dev/null`: the word `2` is all digits).
      if (inWord && /^\d+$/.test(word)) {
        word = "";
        inWord = false;
      } else {
        endWord();
      }
      let j = i;
      if (src[j] === "&") j++;
      const op = src[j];
      j++;
      if (op === "<" && src[j] === "<" && src[j + 1] === "<") {
        j += 2; // here-string: the next word is data
        redirect = "other";
      } else if (op === "<" && src[j] === "<") {
        j++;
        const strip = src[j] === "-";
        if (strip) j++;
        while (src[j] === " " || src[j] === "\t") j++;
        // The delimiter word runs up to whitespace or a shell operator (`;&|()<>`),
        // which may appear inside quotes (`<<'E O F'`). If any part is quoted
        // (`<<'EOF'`, `<<"EOF"`, `<<\EOF`), the body is not expanded.
        let delim = "";
        let expand = true;
        while (j < src.length && !/[\s;&|()<>]/.test(src[j])) {
          const q = src[j];
          if (q === "'" || q === '"') {
            const close = src.indexOf(q, j + 1);
            const end = close < 0 ? src.length : close;
            delim += src.slice(j + 1, end);
            j = end + 1;
            expand = false;
          } else if (q === "\\") {
            delim += src[j + 1] ?? "";
            j += 2;
            expand = false;
          } else {
            delim += q;
            j++;
          }
        }
        heredocs.push({ delim, strip, expand });
      } else {
        if (src[j] === op) j++; // >> or <<
        if (src[j] === "&" || src[j] === "|") j++; // >& <& >|
        redirect = op === ">" ? "write" : "other";
      }
      i = j;
      continue;
    }
    if (c === "\n") {
      if (!joined || inWord || argv.length) endCmd();
      i++;
      if (heredocs.length) i = readHeredocs(src, i, heredocs, out);
      continue;
    }
    if ((c === "|" || c === "&") && n === c) {
      endCmd(c === "|" ? "||" : "&&");
      i += 2;
      continue;
    }
    if (c === ";" || c === "|" || c === "&") {
      endCmd(c);
      i++;
      if (c === "|" && n === "&") i++; // `|&` pipes stderr too
      continue;
    }
    if (c === " " || c === "\t") {
      endWord();
      i++;
      continue;
    }
    if (c === "#" && !inWord) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    word += c;
    inWord = true;
    i++;
  }
  endCmd();
  return src.length;
}

function stripPrefix(argv: Argv): Argv {
  let k = 0;
  while (k < argv.length) {
    if (argv[k] === "function") {
      k += 2; // `function NAME`; the body follows as `{ ...`
    } else if (KEYWORDS.has(argv[k]) || ENV_ASSIGN.test(argv[k])) {
      k++;
    } else {
      break;
    }
  }
  return argv.slice(k);
}

type ShellInvocation =
  | { kind: "script"; script: string } // sh -c SCRIPT
  | { kind: "stdin" } // reads the script from stdin (pipe, heredoc, here-string)
  | { kind: "generated" } // sh <(...)
  | { kind: "file" }; // sh FILE

function shellInvocation(argv: Argv): ShellInvocation {
  let i = 1;
  for (; i < argv.length; i++) {
    const t = argv[i];
    // `-c`, alone or clustered with other short flags (`-lc`, `-ec`): the next word is
    // the script. Same shape as shortCluster() in validate-bash.ts; `--long` options
    // never match.
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(t)) {
      return argv[i + 1] === undefined ? { kind: "stdin" } : { kind: "script", script: argv[i + 1] };
    }
    if (t === "--version" || t === "--help") return { kind: "file" };
    // `-s`, alone or clustered: stdin is the script, and the other words are its arguments.
    if (/^-[A-Za-z]*s[A-Za-z]*$/.test(t)) return { kind: "stdin" };
    if (t === "-o" || t === "-O" || t === "+o" || t === "+O") {
      i++;
      continue;
    }
    if (t === "--") {
      i++;
      break;
    }
    if (!t.startsWith("-") && !t.startsWith("+")) break;
  }
  if (i >= argv.length) return { kind: "stdin" };
  // `bash <(...)`, `zsh =(...)`, `bash /dev/stdin`: the script is another command's output
  return /^([<=]\(|\/dev\/(stdin|fd\/))/.test(argv[i]) ? { kind: "generated" } : { kind: "file" };
}

/** A command that would run, and where it stands in the command line. */
export interface Invocation {
  argv: Argv;
  at: Position;
  /**
   * False for the tail of a wrapper's arguments that is not the command it runs, as far
   * as we can tell: `diff .env` in `rtk git diff .env`.
   */
  direct: boolean;
}

function unverifiable(reason: string, out: Invocation[], at: Position): void {
  if (out.length < MAX_ARGVS) out.push({ argv: [UNVERIFIABLE, reason], at, direct: true });
}

// Options of a wrapper that take the next word, as short letters.
const WRAPPER_VALUE_OPTS: Record<string, string> = {
  sudo: "ughpCTrtDR", doas: "uC", env: "uC", nice: "n", ionice: "cnpPu", timeout: "ks",
  stdbuf: "ioe", xargs: "aEIdLnPs", watch: "n", flock: "wE", exec: "a", time: "fo",
};
// Words a wrapper takes before the command: `timeout 5 CMD`, `direnv exec DIR CMD`.
const WRAPPER_OPERANDS: Record<string, number> = {
  timeout: 1, flock: 1, taskset: 1, chrt: 1, repeat: 1, direnv: 2,
};

// rtk subcommands that run the words after them.
const RTK_RUNNERS = new Set(["proxy", "err", "test", "summary", "run", "bypass"]);
const ANYWHERE = "anywhere";

/**
 * Index of the command that a wrapper runs, -1 when there is none, or ANYWHERE when an
 * option leaves open which word that is.
 */
function wrappedIndex(a: Argv): number | typeof ANYWHERE {
  const name = basename(a[0]);
  if (name === "command" && /^-[vV]/.test(a[1] ?? "")) return -1; // only looks it up
  if (name === "mise" || name === "cage" || name === "direnv") {
    const end = a.indexOf("--");
    if (end > 0) return end + 1;
    if (name === "mise" && /^(x|exec)$/.test(a[1] ?? "")) return ANYWHERE; // TOOL... CMD
  }
  let operands = WRAPPER_OPERANDS[name] ?? 0;
  for (let i = 1; i < a.length; i++) {
    const t = a[i];
    if (t === "--") return i + 1;
    if (t.startsWith("-")) {
      const takesValue = WRAPPER_VALUE_OPTS[name]?.includes(t[1]);
      if (t.length === 2) {
        if (takesValue) i++;
      } else if (/^--[^=]+$/.test(t) || (!takesValue && /^-[A-Za-z0-9]+$/.test(t))) {
        return ANYWHERE; // `--user bob`, `-nu bob`: the next word may be a value
      }
    } else if (name === "rtk" && RTK_RUNNERS.has(t)) {
      continue;
    } else if (!ENV_ASSIGN.test(t) && operands-- <= 0) {
      return i;
    }
  }
  return -1;
}

// `env -S 'git push'` splits its value into a command, and the words after it follow.
function expandEnvSplit(argv: Argv, depth: number, out: Invocation[], at: Position): void {
  for (let i = 1; i < argv.length; i++) {
    // Group 1 is the value when it is attached: `--split-string=VALUE`, or `-SVALUE`
    // with other short flags allowed before the S (`-iSVALUE`).
    const m = /^(?:--split-string(?:=|$)|-[A-Za-z]*?S)(.*)$/s.exec(argv[i]);
    if (!m) continue;
    const rest = m[1] ? [m[1], ...argv.slice(i + 1)] : argv.slice(i + 1);
    const script = rest.join(" ");
    if (isDynamic(script)) unverifiable("env -S runs a command built at runtime", out, at);
    collect(restore(script), depth + 1, out, true, at.scope);
    return;
  }
}

const DOWNLOADERS = new Set(["curl", "wget"]);
// Interpreters that run stdin when they get no script, mapped to the short options
// that supply the program some other way (`python3 -c`, `-m`; `node -e`, `-p`).
const INTERPRETERS: Array<[RegExp, string]> = [
  [/^python[0-9.]*$/, "cm"], // python, python3, python3.12
  [/^(node|bun|deno|perl|ruby|php)$/, "eEpr"],
];

// Options of those and of shells that take the next word.
const PROGRAM_VALUE_OPTS = new Set(["-W", "-X", "-o", "-O", "+o", "+O"]);

const isGenerated = (word: string) => /^[<=]\(/.test(word);
// A substitution that calls curl or wget: `$(` or a backtick, then the name as a word.
const fetchesInline = (word: string) => /(\$\(|`).*\b(curl|wget)\b/s.test(word);

/**
 * What an interpreter or shell runs: a file, "-" for stdin, or null when argv is not
 * an interpreter or has its program inline.
 */
function programOf(argv: Argv): string | null {
  const name = basename(argv[0]);
  const isSource = name === "source" || name === ".";
  const isShell = SHELLS.has(name) || isSource;
  const inline = isShell ? "c" : INTERPRETERS.find(([re]) => re.test(name))?.[1];
  if (inline === undefined) return argv[0];
  for (let i = 1; i < argv.length; i++) {
    const t = argv[i];
    if (t === "-" || /^\/dev\/(stdin|fd\/0)$/.test(t)) return "-";
    if (PROGRAM_VALUE_OPTS.has(t)) {
      i++;
      continue;
    }
    if (t === "run" && !isShell) continue; // bun run FILE, deno run FILE
    if (/^--(eval|print|version|help)\b/.test(t)) return null;
    if (!t.startsWith("-")) return t;
    if (!t.startsWith("--") && [...inline].some((c) => t.includes(c))) return null;
  }
  return isSource ? null : "-";
}

/** Files a curl / wget invocation saves to. */
function downloadTargets(argv: Argv): string[] {
  const name = basename(argv[0]);
  if (!DOWNLOADERS.has(name)) return [];
  const files: string[] = [];
  const urls: string[] = [];
  let remoteName = name === "wget";
  // curl saves to `-o FILE` / `--output FILE`, wget to `-O FILE` /
  // `--output-document FILE`. The value may be attached, and the short option may end
  // a cluster (`-fsSLo FILE`). Group 1 is the attached value.
  const output =
    name === "curl"
      ? /^(?:--output(?:=|$)|-[A-Za-z#]*?o)(.*)$/
      : /^(?:--output-document(?:=|$)|-[A-Za-z]*?O)(.*)$/;
  for (let i = 1; i < argv.length; i++) {
    const t = argv[i];
    const m = output.exec(t);
    if (m) {
      files.push(m[1] || (argv[++i] ?? ""));
      remoteName = false;
    } else if (name === "curl" && (t === "--remote-name" || /^-[A-Za-z]*O/.test(t))) {
      remoteName = true;
    } else if (!t.startsWith("-")) {
      urls.push(t);
    }
  }
  // Without a file name, the last path segment of the URL is used (query removed).
  if (remoteName) files.push(...urls.map((u) => basename(u.replace(/[?#].*$/, ""))));
  return files.filter((f) => f !== "-"); // `-O -` writes to stdout
}

const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/**
 * Adds the invocation `argv` starts, and those it runs in turn (the wrapped
 * command, the script of `sh -c` / `eval`).
 *
 * direct: see Invocation.
 * nested: argv comes from a script that `sh -c` / `eval` was given. Its text is
 * known, but a command name built at runtime in it (`sh -c '"$@"' _ git push`) is
 * as unreadable as a script built at runtime.
 */
function expand(
  argv: Argv,
  depth: number,
  out: Invocation[],
  seen: Set<string>,
  nested: boolean,
  direct: boolean,
  at: Position
): void {
  if (out.length >= MAX_ARGVS) return;
  if (depth > MAX_DEPTH) {
    unverifiable("command nesting is too deep to check", out, at);
    return;
  }
  let a = stripPrefix(argv);
  if (a.length === 0) return;
  // zsh expands `=git` to the path of git
  if (a[0].length > 1 && a[0].startsWith("=")) a = [a[0].slice(1), ...a.slice(1)];
  const key = (direct ? "d" : "s") + (nested ? "n" : "t") + "\0" + a.join("\0");
  if (seen.has(key)) return;
  seen.add(key);
  out.push({ argv: a, at, direct });
  // zsh short forms run a command right after a condition or a brace, with no
  // separator: `if [[ -n x ]] git push`, `if [[ -n x ]] { git push }`.
  a.forEach((t, i) => {
    if (i > 0 && (t === "]]" || t === "{" || t === "}")) {
      expand(a.slice(i + 1), depth + 1, out, seen, nested, true, at);
    }
  });
  if (nested && isDynamic(a[0])) {
    unverifiable("a nested shell script runs a command built at runtime", out, at);
  }
  const name = basename(a[0]);
  if (WRAPPERS.has(name)) {
    if (name === "env" && direct) expandEnvSplit(a, depth, out, at);
    const command = direct ? wrappedIndex(a) : -1;
    for (let i = 1; i < a.length; i++) {
      expand(a.slice(i), depth + 1, out, seen, nested, command === ANYWHERE || i === command, at);
    }
  } else if (name === "find") {
    for (let i = 1; i < a.length; i++) {
      if (!FIND_EXEC.has(a[i])) continue;
      const stop = a.findIndex((t, k) => k > i && (t === ";" || t === "+"));
      expand(a.slice(i + 1, stop < 0 ? undefined : stop), depth + 1, out, seen, nested, true, at);
    }
  } else if (SHELLS.has(name)) {
    const sh = shellInvocation(a);
    if (sh.kind === "script") {
      if (isDynamic(sh.script)) unverifiable(`${name} -c runs a script built at runtime`, out, at);
      collect(restore(sh.script), depth + 1, out, true, { parent: at.scope });
    } else if (direct && sh.kind === "stdin") {
      unverifiable(`${name} reads its script from stdin`, out, at);
    } else if (direct && sh.kind === "generated") {
      unverifiable(`${name} runs a script that is generated at runtime`, out, at);
    }
  } else if (name === "eval") {
    const script = a.slice(1).join(" ");
    if (isDynamic(script)) unverifiable("eval runs a script built at runtime", out, at);
    collect(restore(script), depth + 1, out, true, at.scope);
  } else if (name === "source" || name === ".") {
    if (a.slice(1).some((t) => /^[<=]\(/.test(t) || isDynamic(t))) {
      unverifiable(`${name} loads a script that is generated at runtime`, out, at);
    }
  }
}

// Lexes src in the scope `own` and adds the invocations of its commands.
function collect(src: string, depth: number, out: Invocation[], nested: boolean, own: Scope): void {
  if (depth > MAX_DEPTH) {
    unverifiable("command nesting is too deep to check", out, { ...unreadable(""), scope: own });
    return;
  }
  const cmds: Command[] = [];
  lexScript(src, 0, cmds, false, own);
  const downloaded = new Set<string>(); // base names, so that `-P DIR` and `cd` do not matter
  for (const c of cmds) {
    const first = out.length;
    expand(c.argv, depth, out, new Set(), nested, true, c);

    const runs = out.slice(first).filter((r) => r.direct && r.argv[0] !== UNVERIFIABLE);
    const fetched = pipesDownload(c);
    for (const { argv } of runs) {
      const name = basename(argv[0]);
      const program = programOf(argv);
      if (program === null) {
        if (argv.some(fetchesInline)) unverifiable(`${name} runs downloaded code`, out, c);
      } else if (program === "-") {
        if (fetched) unverifiable("an interpreter runs downloaded code from stdin", out, c);
      } else if (isGenerated(program)) {
        unverifiable(`${name} runs a script that is generated at runtime`, out, c);
      } else if (downloaded.has(basename(program))) {
        unverifiable("the command runs a file it downloaded", out, c);
      }
    }
    const files = runs.flatMap((r) => downloadTargets(r.argv));
    if (fetched || runs.some((r) => DOWNLOADERS.has(basename(r.argv[0])))) files.push(...c.writes);
    if (fetched) {
      const tee = runs.find((r) => basename(r.argv[0]) === "tee");
      files.push(...(tee?.argv.slice(1).filter((t) => !t.startsWith("-")) ?? []));
    }
    for (const f of files) downloaded.add(basename(f));
  }
}

function pipesDownload(c: Command): boolean {
  let up = c.pipedFrom;
  for (let s: Scope | null = c.scope; !up && s; s = s.parent) up = s.pipedFrom;
  if (!up) return false;
  return up.argv.some((t) => DOWNLOADERS.has(basename(t))) || pipesDownload(up);
}

/**
 * Every command invocation in a shell command string, in order: all simple
 * commands, those inside `$(...)`, backticks, subshells and `sh -c` / `eval`
 * strings, and the command behind env assignments and wrappers like sudo.
 * Code that cannot be read statically (a script built at runtime, one piped
 * into a shell, an unterminated quote, too-deep nesting) shows up as [UNVERIFIABLE, reason].
 * Never throws for ordinary input; unparseable input degrades to fewer results.
 */
export function positioned(src: string): Invocation[] {
  const out: Invocation[] = [];
  const own: Scope = { parent: null };
  collect(src, 0, out, false, own);
  if (out.length >= MAX_ARGVS) {
    const at: Position = { scope: own, op: ";", detached: false, inBlock: false };
    out.push({ argv: [UNVERIFIABLE, "the command line is too long to check"], at, direct: true });
  }
  return out.map((r) => ({ ...r, argv: r.argv.map(restore) }));
}

/** The argv of each invocation, for rules that do not depend on the position. */
export function invocations(src: string): Argv[] {
  return positioned(src).map((r) => r.argv);
}
