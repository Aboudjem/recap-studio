#!/usr/bin/env node
/**
 * `recap`: the cross-editor CLI for Recap Studio.
 *
 * Turns a RecapPageContent JSON into a self-contained dark-mode HTML page, or
 * scores it with the deterministic validator. Works in any terminal or editor,
 * with no Claude Code required. The editor's own AI produces the content JSON; this
 * CLI renders and checks it.
 *
 * Usage:
 *   recap demo                       first page in one command, no input needed
 *   recap example [-o content.json]  a starter content JSON to edit
 *   recap render <content.json> [-o out.html] [--theme dark|light|auto]
 *   recap validate <content.json>
 *   recap mcp                        serve the MCP tools over stdio
 *   recap --help | --version
 *
 * The repo ships this CLI as one dependency-free file, bin/recap.mjs, built by
 * scripts/build-bundle.mjs. That file is what an installed plugin, the .mcpb
 * bundle and `npx github:Aboudjem/recap-studio` all run.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from "node:fs";
import { dirname, resolve, basename, relative, join } from "node:path";
import { runServer } from "@recap-studio/mcp-server";
import { renderFromJson, serializeFromJson } from "@recap-studio/html-renderer";
import { parseRecapPageContent } from "@recap-studio/content-pipeline";
import { runValidation, reportMarkdown, reportJson, reportPasses } from "@recap-studio/validation";

/** Kept equal to the repo version by a test. */
const VERSION = "0.6.4";

/** The bundler inlines the example content here. Unbundled, it is read from the repo. */
declare const __RECAP_EXAMPLE__: string | undefined;

function exampleContent(): string {
  if (typeof __RECAP_EXAMPLE__ === "string") return __RECAP_EXAMPLE__;
  return readFileSync(new URL("../../../fixtures/topics/latest-ai-models.json", import.meta.url), "utf8");
}

/**
 * The command the user typed to start this CLI, so every hint we print can be
 * pasted back as is. An npx user has no `recap` on PATH, so a hint that says
 * `recap render` would fail for them.
 */
function invocation(scriptPath: string = process.argv[1] ?? "", cwd: string = process.cwd()): string {
  const p = scriptPath.replace(/\\/g, "/");
  if (p.includes("/_npx/")) return "npx -y github:Aboudjem/recap-studio";
  const base = p.split("/").pop() ?? "";
  if (base === "recap" || base === "recap-studio") return base;
  const rel = relative(cwd, scriptPath);
  const shown = rel && !rel.startsWith("..") ? rel : scriptPath;
  return `node ${/\s/.test(shown) ? JSON.stringify(shown) : shown}`;
}

const SELF = invocation();

const HELP = `recap ${VERSION}: self-contained dark-mode explainer pages.

USAGE
  ${SELF} demo [-o out.html | -o folder/]
      Render the built-in example and score it.
      The first page, with no input and no network.
  ${SELF} example [-o content.json]
      Write the built-in example content JSON, a starting point to edit
      (default: stdout).
  ${SELF} render <content.json> [options]
      Render to HTML, Markdown or plain text.
  ${SELF} validate <content.json> [options]
      Score content with the deterministic checks.
  ${SELF} mcp
      Serve the MCP tools over stdio.
  ${SELF} --help | --version
      Show this help, or print the version.

RENDER OPTIONS
  -o, --out <file>      Output path (default: <content-basename>.<ext>)
  --format <f>          html | md | txt   (default: html)
  --theme <t>           dark | light | auto   (default: dark, html only)
  --print               Render for paper: white ground, black text, page breaks
                        kept sane, source URLs printed. Every page prints
                        cleanly anyway; this makes the screen match the paper.
                        html only.

VALIDATE OPTIONS
  --json                Write the report as one JSON document on stdout. The
                        honesty note goes to stderr so a pipe to jq still parses.
  --fail-under <score>  Exit 1 when the overall score is below <score> (0 to 10).
                        This REPLACES the per-dimension threshold rule, which is
                        strict: it needs every dimension at "pass", so a "warn"
                        one point under target fails. A blocker still fails the
                        run whatever the score.

NOTES
  - The output HTML inlines all CSS, has zero JavaScript, and opens with a
    double-click. No server, works offline.
  - md and txt are the same page as plain files: no dependency, no styling,
    nothing to open them with but a text editor.
  - Content must match the RecapPageContent schema. Most editors' AIs can
    produce it; see the Recap Studio prompt pack.
`;

function fail(msg: string, code = 1): never {
  process.stderr.write(`recap: ${msg}\n`);
  process.exit(code);
}

function readJson(path: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(resolve(path), "utf8");
  } catch {
    return fail(`cannot read ${path}`, 2);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    return fail(`${path} is not valid JSON: ${(e as Error).message}`, 2);
  }
}

/** Long flags that take the next argument as their value. */
const VALUE_FLAGS: Record<string, string> = {
  "-o": "out",
  "--out": "out",
  "--theme": "theme",
  "--format": "format",
  "--fail-under": "failUnder",
};

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | true> } {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    // --key=value is the form CI configs and Makefiles reach for first.
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const name = eq > 2 ? a.slice(0, eq) : a;
    const valueKey = VALUE_FLAGS[name];
    if (valueKey) {
      const value = eq > 2 ? a.slice(eq + 1) : args[++i] ?? "";
      // Do not write to a default file or treat the next option as a filename.
      // Explicit --out=-name still supports paths starting with a dash.
      if (valueKey === "out" && (!value.trim() || (eq <= 2 && value.startsWith("-")))) {
        fail("-o/--out needs an output path. Supply a filename or omit the option to use the default.", 2);
      }
      flags[valueKey] = value;
    } else if (a.startsWith("--")) flags[name.slice(2)] = eq > 2 ? a.slice(eq + 1) : true;
    else positional.push(a);
  }
  return { positional, flags };
}

/**
 * Read --fail-under. Anything that is not a finite number in [0, 10] exits 2
 * rather than being coerced: Number("") is 0, which would silently turn the
 * gate into "always pass".
 */
function parseFailUnder(raw: string | true | undefined): number | null {
  if (raw === undefined) return null;
  if (raw === true || String(raw).trim() === "") {
    return fail("--fail-under needs a score between 0 and 10.", 2);
  }
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0 || n > 10) {
    return fail(`--fail-under must be a number between 0 and 10 (got "${String(raw)}")`, 2);
  }
  return n;
}

const EXT: Record<string, string> = { html: ".html", md: ".md", txt: ".txt" };

/**
 * Resolve an output path. When `-o` names a folder (one that exists, or a path
 * ending with a slash), write `fileName` inside it instead of failing with EISDIR.
 */
function resolveOut(flag: unknown, fileName: string): string {
  if (typeof flag !== "string" || !flag) return resolve(fileName);
  const out = resolve(flag);
  const isDir = /[\\/]$/.test(flag) || (existsSync(out) && statSync(out).isDirectory());
  return isDir ? join(out, fileName) : out;
}

function cmdRender(args: string[]): void {
  const { positional, flags } = parseFlags(args);
  const input = positional[0];
  if (!input) fail(`render needs a content JSON path. See \`${SELF} --help\`.`, 2);

  const format = typeof flags.format === "string" && flags.format ? flags.format : "html";
  if (!EXT[format]) fail(`--format must be html|md|txt (got "${format}")`, 2);

  const theme = typeof flags.theme === "string" && flags.theme ? flags.theme : "dark";
  if (!["dark", "light", "auto"].includes(theme)) fail(`--theme must be dark|light|auto (got "${theme}")`, 2);
  const print = flags.print === true;
  // Refuse rather than ignore: silently dropping a flag the user typed is how
  // people end up believing a --print PDF came out of a .txt file.
  if (format !== "html") {
    if (flags.theme !== undefined) fail(`--theme applies to --format html only (got --format ${format})`, 2);
    if (print) fail(`--print applies to --format html only (got --format ${format})`, 2);
  }

  let body: string;
  try {
    const json = readJson(input!);
    body =
      format === "html"
        ? renderFromJson(json, { theme: theme as "dark" | "light" | "auto", print })
        : serializeFromJson(json, format as "md" | "txt");
  } catch (e) {
    return fail(`content failed schema validation:\n${(e as Error).message}`, 2);
  }

  const out = resolveOut(flags.out, basename(input!).replace(/\.json$/i, "") + EXT[format]);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, body, "utf8");
  const kb = (Buffer.byteLength(body, "utf8") / 1024).toFixed(1);
  // "self-contained" is a claim about the HTML, so only the HTML makes it.
  const note = format === "html" ? ", self-contained, double-click to open" : "";
  process.stdout.write(`recap: wrote ${out} (${kb} KB${note})\n`);
}

const HONESTY_NOTE =
  "\nNote: these are deterministic heuristic checks (structure, citations, word counts, secret/fluff scans). They do NOT fetch sources or run an LLM. Run /recap in Claude Code for the full agent review.\n";

function cmdValidate(args: string[]): void {
  const { positional, flags } = parseFlags(args);
  const input = positional[0];
  if (!input) fail(`validate needs a content JSON path. See \`${SELF} --help\`.`, 2);
  const asJson = flags.json === true;
  const failUnder = parseFailUnder(flags.failUnder);
  let content;
  try {
    content = parseRecapPageContent(readJson(input!));
  } catch (e) {
    return fail(`content failed schema validation:\n${(e as Error).message}`, 2);
  }
  const report = runValidation(content);
  const passed = reportPasses(report, failUnder);

  if (asJson) {
    // Exactly one JSON document on stdout. The note goes to stderr so `| jq` works.
    process.stdout.write(JSON.stringify(reportJson(report, { version: VERSION, failUnder }), null, 2) + "\n");
    process.stderr.write(HONESTY_NOTE);
  } else {
    process.stdout.write(reportMarkdown(report, failUnder) + "\n");
    if (failUnder !== null) {
      // The Markdown table reports the threshold rule. Say which rule actually
      // decided the exit code, or a PASSED table next to exit 1 looks like a bug.
      process.stdout.write(
        `Gate: --fail-under ${failUnder}, overall ${report.overall}/10, blockers ${report.blockers.length}. Result: ${passed ? "PASS" : "FAIL"}\n`,
      );
    }
    process.stdout.write(HONESTY_NOTE);
  }
  process.exit(passed ? 0 : 1);
}

/** Write the built-in example content, to a file or to stdout. */
function cmdExample(args: string[]): void {
  const { flags } = parseFlags(args);
  const body = exampleContent();
  if (typeof flags.out === "string" && flags.out) {
    const out = resolve(flags.out);
    if (existsSync(out) && flags.force !== true) {
      fail(`${out} already exists. Pass --force to overwrite it.`, 2);
    }
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, body, "utf8");
    process.stdout.write(
      `recap: wrote ${out}\nNext: edit it, then run \`${SELF} validate ${flags.out}\` and \`${SELF} render ${flags.out}\`.\n`,
    );
    return;
  }
  process.stdout.write(body.endsWith("\n") ? body : body + "\n");
}

/**
 * The shortest path to a first page: render the built-in example and score it.
 * No input file, no network, no model. Verdict first, then what to do next.
 */
function cmdDemo(args: string[]): void {
  const { flags } = parseFlags(args);
  const json = JSON.parse(exampleContent()) as unknown;
  const html = renderFromJson(json, { theme: "dark" });
  const content = parseRecapPageContent(json);
  const report = runValidation(content);
  const out = resolveOut(flags.out, `recap-${content.slug}.html`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html, "utf8");
  const kb = (Buffer.byteLength(html, "utf8") / 1024).toFixed(1);
  const scripts = (html.match(/<script/gi) ?? []).length;
  process.stdout.write(
    [
      `Verdict: ${report.passedThresholds ? "PASS" : "FAIL"}. Wrote ${out}`,
      `Page: ${kb} KB, ${scripts} script tags, all CSS inlined. Score: ${report.overall}/10, ${report.blockers.length} blocker(s).`,
      "",
      "Next:",
      "- Open the file with a double-click. It works offline.",
      `- Make your own: \`${SELF} example -o content.json\`, edit it, then \`${SELF} render content.json\`.`,
      `- Score it before you send it: \`${SELF} validate content.json --fail-under 8\`.`,
      "",
    ].join("\n"),
  );
}

async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(HELP);
    return;
  }
  // `recap <command> --help` prints the help and never runs the command.
  if (rest.some((a) => a === "--help" || a === "-h")) {
    process.stdout.write(HELP);
    return;
  }
  if (cmd === "--version" || cmd === "-v") {
    process.stdout.write(VERSION + "\n");
    return;
  }
  if (cmd === "render") return cmdRender(rest);
  if (cmd === "validate") return cmdValidate(rest);
  if (cmd === "demo") return cmdDemo(rest);
  if (cmd === "example") return cmdExample(rest);
  if (cmd === "mcp") return runServer();
  fail(`unknown command "${cmd}". See \`${SELF} --help\`.`, 2);
}

void main(process.argv.slice(2));
