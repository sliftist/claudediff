#!/usr/bin/env node
"use strict";

/**
 * Claude Code Stop hook.
 *
 * Scans the conversation transcript for every file Claude created, edited, or
 * deleted in response to the latest prompt, and prints a git-style stat block
 * broken down per function.
 *
 * The "before" text for each file is found via the transcript's own file-history-snapshot records: Claude Code logs one right after every user prompt, mapping each tracked file to the backup (~/.claude/file-history/<session>/<sha256(abs-path).slice(0,16)>@v<N>) that captures the file's content as of that prompt. Files first touched mid-turn are added by later isSnapshotUpdate records whose backup is taken before the first modification — so either way, the first mapping at or after the last user prompt is the file's pre-turn content. Diffing that against the file on disk yields exactly what this turn changed; web-tree-sitter then provides function ranges to bucket the changed lines. When no snapshot exists for a file, falls back to a file-level stat from the raw tool-call line counts.
 *
 * Manual run for testing:  node git-diff-stat.js <path-to-transcript.jsonl>
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const Parser = require("web-tree-sitter");
const { diffLines } = require("diff");

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

const WASM_DIR = path.join(__dirname, "node_modules", "tree-sitter-wasms", "out");

const TS_FUNCS = new Set([
  "function_declaration", "function_expression",
  "method_definition", "method_signature",
  "arrow_function",
  "generator_function_declaration", "generator_function",
  "function_signature",
]);
const TS_CLASSES = new Set(["class_declaration", "interface_declaration"]);

const JS_FUNCS = new Set([
  "function_declaration", "function_expression",
  "method_definition", "arrow_function",
  "generator_function_declaration", "generator_function",
]);
const JS_CLASSES = new Set(["class_declaration"]);

const LANG_CONFIG = {
  ".ts":   { wasm: "tree-sitter-typescript.wasm", funcs: TS_FUNCS, classes: TS_CLASSES },
  ".tsx":  { wasm: "tree-sitter-tsx.wasm",        funcs: TS_FUNCS, classes: TS_CLASSES },
  ".js":   { wasm: "tree-sitter-javascript.wasm", funcs: JS_FUNCS, classes: JS_CLASSES },
  ".jsx":  { wasm: "tree-sitter-javascript.wasm", funcs: JS_FUNCS, classes: JS_CLASSES },
  ".mjs":  { wasm: "tree-sitter-javascript.wasm", funcs: JS_FUNCS, classes: JS_CLASSES },
  ".cjs":  { wasm: "tree-sitter-javascript.wasm", funcs: JS_FUNCS, classes: JS_CLASSES },
  ".py":   { wasm: "tree-sitter-python.wasm",     funcs: new Set(["function_definition"]),                     classes: new Set(["class_definition"]) },
  ".c":    { wasm: "tree-sitter-c.wasm",          funcs: new Set(["function_definition"]),                     classes: new Set() },
  ".h":    { wasm: "tree-sitter-c.wasm",          funcs: new Set(["function_definition"]),                     classes: new Set() },
  ".cpp":  { wasm: "tree-sitter-cpp.wasm",        funcs: new Set(["function_definition"]),                     classes: new Set(["class_specifier", "struct_specifier"]) },
  ".cc":   { wasm: "tree-sitter-cpp.wasm",        funcs: new Set(["function_definition"]),                     classes: new Set(["class_specifier", "struct_specifier"]) },
  ".cxx":  { wasm: "tree-sitter-cpp.wasm",        funcs: new Set(["function_definition"]),                     classes: new Set(["class_specifier", "struct_specifier"]) },
  ".hpp":  { wasm: "tree-sitter-cpp.wasm",        funcs: new Set(["function_definition"]),                     classes: new Set(["class_specifier", "struct_specifier"]) },
  ".hh":   { wasm: "tree-sitter-cpp.wasm",        funcs: new Set(["function_definition"]),                     classes: new Set(["class_specifier", "struct_specifier"]) },
  ".go":   { wasm: "tree-sitter-go.wasm",         funcs: new Set(["function_declaration", "method_declaration"]), classes: new Set() },
  ".rs":   { wasm: "tree-sitter-rust.wasm",       funcs: new Set(["function_item"]),                           classes: new Set(["impl_item"]) },
  ".java": { wasm: "tree-sitter-java.wasm",       funcs: new Set(["method_declaration", "constructor_declaration"]), classes: new Set(["class_declaration", "interface_declaration"]) },
  ".rb":   { wasm: "tree-sitter-ruby.wasm",       funcs: new Set(["method", "singleton_method"]),              classes: new Set(["class", "module"]) },
  ".php":  { wasm: "tree-sitter-php.wasm",        funcs: new Set(["function_definition", "method_declaration"]), classes: new Set(["class_declaration"]) },
  ".sh":   { wasm: "tree-sitter-bash.wasm",       funcs: new Set(["function_definition"]),                     classes: new Set() },
  ".bash": { wasm: "tree-sitter-bash.wasm",       funcs: new Set(["function_definition"]),                     classes: new Set() },
  ".lua":  { wasm: "tree-sitter-lua.wasm",        funcs: new Set(["function_declaration", "function_definition"]), classes: new Set() },
  ".kt":   { wasm: "tree-sitter-kotlin.wasm",     funcs: new Set(["function_declaration"]),                    classes: new Set(["class_declaration", "object_declaration"]) },
  ".swift": { wasm: "tree-sitter-swift.wasm",     funcs: new Set(["function_declaration", "init_declaration"]), classes: new Set(["class_declaration", "protocol_declaration"]) },
  ".cs":   { wasm: "tree-sitter-c_sharp.wasm",    funcs: new Set(["method_declaration", "constructor_declaration"]), classes: new Set(["class_declaration", "interface_declaration", "struct_declaration"]) },
};

const langCache = new Map(); // wasm filename -> loaded Language
let initPromise = null;
let cachedParser = null;

async function ensureInit() {
  if (!initPromise) {
    initPromise = Parser.init().then(() => {
      cachedParser = new Parser();
    });
  }
  return initPromise;
}

async function getParser() {
  await ensureInit();
  return cachedParser;
}

async function getLanguage(wasm) {
  await ensureInit();
  if (langCache.has(wasm)) return langCache.get(wasm);
  const file = path.join(WASM_DIR, wasm);
  if (!fs.existsSync(file)) return undefined;
  const lang = await Parser.Language.load(file);
  langCache.set(wasm, lang);
  return lang;
}

async function main() {
  const input = readHookInput();
  const transcriptPath = input.transcript_path || process.argv[2];
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return;
  const sessionId = input.session_id || extractSessionId(transcriptPath);

  const { files, snap } = changesFrom(transcriptPath);
  if (files.length === 0) return;

  const entries = [];
  for (const f of files) entries.push(...(await breakdown(f, sessionId, snap)));
  if (entries.length === 0) return;

  entries.sort((a, b) => {
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (!a.fn) return -1;
    if (!b.fn) return 1;
    return a.fn.localeCompare(b.fn);
  });

  process.stdout.write(
    JSON.stringify({ systemMessage: "Files changed:\n" + render(entries) })
  );
}

function readHookInput() {
  try {
    if (process.stdin.isTTY) return {};
    return JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}

function extractSessionId(transcriptPath) {
  const base = path.basename(transcriptPath, ".jsonl");
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(base)) {
    return base;
  }
  return null;
}

// --- transcript helpers ---------------------------------------------------

function lineCount(s) {
  if (typeof s !== "string" || s === "") return 0;
  return s.split("\n").length - (s.endsWith("\n") ? 1 : 0);
}

function isUserPrompt(obj) {
  if (!obj || obj.isSidechain || obj.type !== "user" || !obj.message) return false;
  const content = obj.message.content;
  if (typeof content === "string") return true;
  if (Array.isArray(content)) {
    return content.some((c) => !c || typeof c !== "object" || c.type !== "tool_result");
  }
  return false;
}

function tokenizeShell(s) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    tokens.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  }
  return tokens;
}

function rmTargetsFrom(command) {
  const targets = [];
  for (const part of command.split(/\|\||&&|[;\n|]/)) {
    const tokens = tokenizeShell(part.trim());
    if (tokens.length === 0) continue;
    const cmd = tokens[0];
    if (cmd !== "rm" && !cmd.endsWith("/rm")) continue;
    for (const tok of tokens.slice(1)) {
      if (tok.startsWith("-")) continue;
      if (/[*?[\]]/.test(tok)) continue;
      targets.push(tok);
    }
  }
  return targets;
}

function changesFrom(transcriptPath) {
  const records = [];
  for (const line of fs.readFileSync(transcriptPath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { records.push(JSON.parse(trimmed)); } catch {}
  }

  let start = 0;
  for (let i = records.length - 1; i >= 0; i--) {
    if (isUserPrompt(records[i])) { start = i; break; }
  }

  // First backup mapping per file at or after the last user prompt = the file's content when the prompt was submitted (see header comment). Keyed by the sha256(abs-path) prefix of the backup filename.
  const snap = { seen: false, byHash: new Map() };
  for (let i = start; i < records.length; i++) {
    const r = records[i];
    if (!r || r.type !== "file-history-snapshot" || !r.snapshot) continue;
    snap.seen = true;
    const backups = r.snapshot.trackedFileBackups || {};
    for (const key of Object.keys(backups)) {
      const name = backups[key] && backups[key].backupFileName;
      if (typeof name !== "string") continue;
      const hash = name.split("@")[0];
      if (!snap.byHash.has(hash)) snap.byHash.set(hash, name);
    }
  }

  const cwd = process.cwd();
  const abs = (p) => {
    if (p.startsWith("~/")) p = path.join(os.homedir(), p.slice(2));
    return path.isAbsolute(p) ? p : path.resolve(cwd, p);
  };

  const stats = new Map();
  const at = (p, op) => {
    const key = abs(p);
    if (!stats.has(key)) {
      stats.set(key, { absPath: key, added: 0, removed: 0, firstOp: op, deleted: false });
    }
    return stats.get(key);
  };

  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== "object") return;

    if (node.type === "tool_use" && node.input) {
      const inp = node.input;
      if (node.name === "Write" && typeof inp.file_path === "string") {
        const e = at(inp.file_path, "Write");
        e.added += lineCount(inp.content);
        e.deleted = false;
      } else if (node.name === "Edit" && typeof inp.file_path === "string") {
        const e = at(inp.file_path, "Edit");
        e.removed += lineCount(inp.old_string);
        e.added += lineCount(inp.new_string);
        e.deleted = false;
      } else if (node.name === "MultiEdit" && typeof inp.file_path === "string") {
        const e = at(inp.file_path, "Edit");
        for (const ed of inp.edits || []) {
          e.removed += lineCount(ed.old_string);
          e.added += lineCount(ed.new_string);
        }
        e.deleted = false;
      } else if (node.name === "NotebookEdit" && typeof inp.notebook_path === "string") {
        const e = at(inp.notebook_path, "Edit");
        e.added += lineCount(inp.new_source);
        e.deleted = false;
      } else if (node.name === "Bash" && typeof inp.command === "string") {
        for (const tgt of rmTargetsFrom(inp.command)) at(tgt, "rm").deleted = true;
      }
    }

    for (const key of Object.keys(node)) walk(node[key]);
  };
  for (let i = start; i < records.length; i++) walk(records[i]);

  const out = [];
  for (const e of stats.values()) {
    if (!e.deleted && e.added === 0 && e.removed === 0) continue;
    let display = path.relative(cwd, e.absPath);
    if (!display || display.startsWith("..")) display = path.basename(e.absPath);
    out.push({ ...e, display });
  }
  return { files: out, snap };
}

// --- snapshot lookup -------------------------------------------------------

// Pre-turn content of the file, or undefined when it can't be determined reliably.
function readBeforeContent(f, sessionId, snap) {
  if (!sessionId || !snap.seen) return undefined;
  const hash = crypto.createHash("sha256").update(f.absPath).digest("hex").slice(0, 16);
  const backupName = snap.byHash.get(hash);
  if (!backupName) {
    // Claude Code backs up any pre-existing file before its first modification, so a file with no backup mapping that a Write produced was created this turn. For edits with no mapping (snapshots pruned, or a subagent edit the parent transcript doesn't track) we can't know the base text.
    return f.firstOp === "Write" ? "" : undefined;
  }
  const backupPath = path.join(os.homedir(), ".claude", "file-history", sessionId, backupName);
  if (!fs.existsSync(backupPath)) return undefined;
  return fs.readFileSync(backupPath, "utf8");
}

// --- diff (line numbers) ---------------------------------------------------

function diffLineNumbers(before, after) {
  const changes = diffLines(before, after);
  const added = [];
  const removed = [];
  let oldLine = 1, newLine = 1;
  for (const c of changes) {
    if (c.added) {
      for (let i = 0; i < c.count; i++) added.push(newLine + i);
      newLine += c.count;
    } else if (c.removed) {
      for (let i = 0; i < c.count; i++) removed.push(oldLine + i);
      oldLine += c.count;
    } else {
      oldLine += c.count;
      newLine += c.count;
    }
  }
  return { added, removed };
}

// --- tree-sitter function discovery ---------------------------------------

function nodeName(node) {
  const nm = node.childForFieldName("name");
  if (nm) return nm.text;

  // Anonymous function — derive name from enclosing pattern.
  const p = node.parent;
  if (!p) return null;
  if (p.type === "variable_declarator" || p.type === "assignment_pattern") {
    const n = p.childForFieldName("name");
    if (n) return n.text;
  }
  if (p.type === "assignment_expression" || p.type === "augmented_assignment_expression") {
    const l = p.childForFieldName("left");
    if (l) return l.text;
  }
  if (p.type === "pair" || p.type === "property_assignment") {
    const k = p.childForFieldName("key");
    if (k) return k.text;
  }
  if (p.type === "field_definition" || p.type === "public_field_definition") {
    const k = p.childForFieldName("property") || p.childForFieldName("name");
    if (k) return k.text;
  }
  return null;
}

function findFunctions(root, cfg) {
  const out = [];
  const visit = (node, classStack) => {
    if (cfg.classes.has(node.type)) {
      const className = nodeName(node) || "<anon>";
      const newStack = classStack.concat([className]);
      for (let i = 0; i < node.namedChildCount; i++) {
        visit(node.namedChild(i), newStack);
      }
      return;
    }
    if (cfg.funcs.has(node.type)) {
      const name = nodeName(node);
      if (name) {
        out.push({
          name,
          scope: classStack.join("."),
          line: node.startPosition.row + 1,
          end: node.endPosition.row + 1,
        });
      }
      // Recurse into the body so nested functions are also captured.
      for (let i = 0; i < node.namedChildCount; i++) {
        visit(node.namedChild(i), classStack);
      }
      return;
    }
    for (let i = 0; i < node.namedChildCount; i++) {
      visit(node.namedChild(i), classStack);
    }
  };
  visit(root, []);
  return out;
}

async function parseFunctions(content, ext) {
  const cfg = LANG_CONFIG[ext];
  if (!cfg) return undefined;
  const lang = await getLanguage(cfg.wasm);
  if (!lang) return undefined;
  const parser = await getParser();
  parser.setLanguage(lang);
  const tree = parser.parse(content);
  try {
    return findFunctions(tree.rootNode, cfg);
  } finally {
    tree.delete();
  }
}

function functionAt(funcs, lineNo) {
  // Innermost function containing lineNo = smallest span.
  let best = null;
  for (const f of funcs) {
    if (f.line > lineNo || f.end < lineNo) continue;
    const span = f.end - f.line;
    if (!best || span < best.end - best.line) best = f;
  }
  if (!best) return "";
  return best.scope ? best.scope + "." + best.name : best.name;
}

// --- per-file breakdown ----------------------------------------------------

async function breakdown(f, sessionId, snap) {
  if (f.deleted) {
    return [{ file: f.display, fn: "", added: 0, removed: 0, deleted: true }];
  }

  // Last resort: report the raw tool-call line counts at file level. These over-count when edits overlap, so only used when the real pre-turn content is unavailable.
  const fallback = () => [{
    file: f.display, fn: "",
    added: f.added, removed: f.removed, deleted: false,
  }];

  if (!fs.existsSync(f.absPath)) return fallback();

  const beforeContent = readBeforeContent(f, sessionId, snap);
  if (beforeContent === undefined) return fallback();

  const afterContent = fs.readFileSync(f.absPath, "utf8");
  const diff = diffLineNumbers(beforeContent, afterContent);
  if (diff.added.length === 0 && diff.removed.length === 0) return [];

  const ext = path.extname(f.absPath).toLowerCase();
  const beforeFns = await parseFunctions(beforeContent, ext);
  const afterFns = await parseFunctions(afterContent, ext);

  if (beforeFns === undefined || afterFns === undefined) {
    // Unsupported language — still report the accurate net line counts.
    return [{ file: f.display, fn: "", added: diff.added.length, removed: diff.removed.length, deleted: false }];
  }

  const buckets = new Map();
  const get = (fn) => {
    if (!buckets.has(fn)) buckets.set(fn, { added: 0, removed: 0 });
    return buckets.get(fn);
  };
  for (const n of diff.added) get(functionAt(afterFns, n)).added += 1;
  for (const n of diff.removed) get(functionAt(beforeFns, n)).removed += 1;

  const out = [];
  for (const [fn, e] of buckets) {
    out.push({ file: f.display, fn, added: e.added, removed: e.removed, deleted: false });
  }
  return out;
}

// --- rendering -------------------------------------------------------------

function render(entries) {
  const TERM_WIDTH = 80;
  const displayPath = (e) => (e.fn ? e.file + ":" + e.fn : e.file);
  const label = (e) => (e.deleted ? "deleted" : String(e.added + e.removed));
  const maxPath = Math.max(...entries.map((e) => displayPath(e).length));
  const maxLabel = Math.max(...entries.map((e) => label(e).length));
  const maxTotal = Math.max(1, ...entries.map((e) => (e.deleted ? 0 : e.added + e.removed)));
  const graphWidth = Math.max(10, TERM_WIDTH - 1 - maxPath - 3 - maxLabel - 1);
  const scale = maxTotal > graphWidth ? graphWidth / maxTotal : 1;

  let totalAdded = 0;
  let totalRemoved = 0;
  let deletedCount = 0;
  const fileSet = new Set();
  const lines = [];

  for (const e of entries) {
    fileSet.add(e.file);
    const namePart = " " + displayPath(e).padEnd(maxPath) + " | ";

    if (e.deleted) {
      deletedCount++;
      lines.push(namePart + RED + "deleted".padStart(maxLabel) + RESET);
      continue;
    }

    totalAdded += e.added;
    totalRemoved += e.removed;

    let plus = e.added === 0 ? 0 : Math.max(1, Math.round(e.added * scale));
    let minus = e.removed === 0 ? 0 : Math.max(1, Math.round(e.removed * scale));
    if (plus + minus > graphWidth) {
      if (plus >= minus) plus = graphWidth - minus;
      else minus = graphWidth - plus;
    }

    const bar = GREEN + "+".repeat(plus) + RED + "-".repeat(minus) + RESET;
    const count = String(e.added + e.removed).padStart(maxLabel);
    lines.push(namePart + count + " " + bar);
  }

  lines.push(summaryLine(fileSet.size, totalAdded, totalRemoved, deletedCount));
  return lines.join("\n");
}

function summaryLine(fileCount, added, removed, deleted) {
  let s = ` ${fileCount} ${fileCount === 1 ? "file" : "files"} changed`;
  if (added) s += `, ${added} ${added === 1 ? "insertion" : "insertions"}(+)`;
  if (removed) s += `, ${removed} ${removed === 1 ? "deletion" : "deletions"}(-)`;
  if (deleted) s += `, ${deleted} ${deleted === 1 ? "file" : "files"} deleted`;
  return s;
}

main().catch(() => { /* never let a hook break the session */ });
