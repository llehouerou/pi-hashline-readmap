import { createBashTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { buildCollapsedPreview, clampLinesToWidth, getExpandHint, isRendererExpanded, renderToolLabel, summaryLine } from "./tui-render-utils.js";
import { resolvePreviewLines } from "./hashline-settings.js";
import {
  buildRequiredNullParameterError,
  normalizeToolParameters,
} from "./normalize-tool-params.js";

type BuiltInFactory = (cwd: string, options?: { shellPath?: string }) => any;

// `ls` and `find` are deferred (ruling 0008), so bash lists files and its text names neither tool.
const BASH_DESCRIPTION = "Run tests, builds, git, package managers, external CLIs, and file listings; do not use for repo file reading/searching/editing (use read, grep, edit, or write). Scripts receive native raw output, exit_code, and native truncation/full_output_path/full_output_error; the model reads Pi's output with ANSI codes stripped plus any hint. Nonzero exits remain native values on structured-output hosts.";
const BASH_PROMPT_SNIPPET = "Bash for tests/builds/git/pkg/external CLIs and listing files. Don't use cat/head/tail, grep/rg, sed/awk/perl/python rewrites, or > heredocs/tee for repo files; use read/grep/edit/write. A scripted append at a file's end (a dated entry, even one placed before a closing last line) is fine; edits inside a file go through edit with fresh anchors.";
const BASH_PROMPT_GUIDELINES = [
  "Use bash for tests, builds, git, package managers, external CLIs, and listing files.",
  "Do not use bash cat/head/tail/grep/rg/sed/awk for repo files.",
  "Use read/grep/edit/write for repo file reads, searches and edits.",
];
const BASH_PARAMETERS = Type.Object({
  command: Type.String({ description: "Test/build/git/pkg/external/listing command; not repo file read/search/edit." }),
  timeout: Type.Optional(Type.Number({ description: "Timeout seconds" })),
});

const BASH_CALL_PREVIEW_STEPS = 10;

/**
 * Split a shell command into display steps: one per top-level line, and one
 * per top-level `&&`, `||` or `;` (operator kept at the end of its step).
 * Quotes, backslash escapes, parentheses (subshells, `$(...)`) and heredoc
 * bodies are respected, so `echo "a && b"` or `x=$(a; b)` stay whole, and a
 * newline inside them (multi-line commit message, `\` continuation, `<<EOF`
 * body) stays inside its step. Display only — not a shell parser.
 */
export function splitShellSteps(command: string): string[] {
  const steps: string[] = [];
  let current = "";
  let quote: string | null = null;
  let depth = 0;
  let heredocs: string[] = [];
  const push = () => {
    if (current.trim()) steps.push(current.trim());
    current = "";
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + command[++i];
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\n" && heredocs.length > 0) {
      // Swallow each pending heredoc body up to its terminator line.
      let end = i;
      for (const delimiter of heredocs) {
        while (end < command.length) {
          const nl = command.indexOf("\n", end + 1);
          const lineEnd = nl === -1 ? command.length : nl;
          const line = command.slice(end + 1, lineEnd);
          end = lineEnd;
          if (line.trim() === delimiter) break;
        }
      }
      current += command.slice(i, end);
      heredocs = [];
      i = end - 1;
      continue;
    }
    if (ch === "\n" && depth === 0) {
      push();
      continue;
    }
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<" && command[i - 1] !== "<") {
      const match = /^<<-?[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([^\s;&|<>()]+))/.exec(command.slice(i));
      if (match) {
        heredocs.push(match[1] ?? match[2] ?? match[3]!);
        current += match[0];
        i += match[0].length - 1;
        continue;
      }
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (depth === 0 && heredocs.length === 0) {
      const two = command.slice(i, i + 2);
      if (two === "&&" || two === "||" || (ch === ";" && two !== ";;")) {
        current += ch === ";" ? ch : two;
        if (ch !== ";") i++;
        push();
        while (command[i + 1] === " " || command[i + 1] === "\t") i++;
        continue;
      }
    }
    current += ch;
  }
  push();
  return steps;
}

export function registerBashRendererTool(pi: Pick<ExtensionAPI, "registerTool">, options: { cwd?: string; shellPath?: string; createBuiltInBashTool?: BuiltInFactory } = {}): any {
  const cache = new Map<string, any>();
  const createBuiltInBashTool = options.createBuiltInBashTool ?? ((cwd: string, opts?: { shellPath?: string }) => createBashTool(cwd, { shellPath: opts?.shellPath }));
  const getBuiltIn = (cwd: string) => {
    let tool = cache.get(cwd);
    if (!tool) {
      tool = createBuiltInBashTool(cwd, { shellPath: options.shellPath });
      cache.set(cwd, tool);
    }
    return tool;
  };
  const tool = {
    name: "bash",
    label: "bash",
    description: BASH_DESCRIPTION,
    promptSnippet: BASH_PROMPT_SNIPPET,
    promptGuidelines: BASH_PROMPT_GUIDELINES,
    parameters: BASH_PARAMETERS,
    constrainedSampling: { type: "json_schema", strict: "prefer" } as const,
    get outputSchema() {
      return getBuiltIn(options.cwd ?? process.cwd()).outputSchema;
    },
    async execute(toolCallId: string, params: any, signal?: AbortSignal, onUpdate?: any, ctx: any = {}) {
      const normalized = normalizeToolParameters(BASH_PARAMETERS, params);
      if (normalized.requiredNull) {
        return buildRequiredNullParameterError("bash", normalized.requiredNull);
      }
      const cwd = ctx?.cwd ?? options.cwd ?? process.cwd();
      return getBuiltIn(cwd).execute(
        toolCallId,
        normalized.value,
        signal,
        onUpdate,
        ctx,
      );
    },
    renderCall(args: any, theme: any, context: any = {}) {
      const steps = splitShellSteps(String(args?.command ?? ""));
      const expanded = isRendererExpanded(undefined, context);
      const shown = expanded ? steps : steps.slice(0, BASH_CALL_PREVIEW_STEPS);
      const indent = " ".repeat("bash ".length);
      const lines = shown.flatMap((step, i) => {
        const stepLines = step.split("\n");
        const visible = expanded ? stepLines : [stepLines[0] + (stepLines.length > 1 ? " …" : "")];
        return visible.map((line, j) => (i === 0 && j === 0 ? `${renderToolLabel(theme, "bash")} ` : indent) + theme.fg("muted", line));
      });
      if (lines.length === 0) lines.push(renderToolLabel(theme, "bash"));
      const hidden = steps.length - shown.length;
      if (hidden > 0) lines.push(indent + theme.fg("muted", `… (${hidden} more${getExpandHint()})`));
      return new Text(clampLinesToWidth(lines, context.width).join("\n"), 0, 0);
    },
    renderResult(result: any, optionsArg: any, _theme: any, context: any = {}) {
      const expanded = isRendererExpanded(optionsArg, context);
      const width = context.width ?? optionsArg?.width;
      const text = result.content?.find((item: any) => item.type === "text")?.text ?? "";
      // The host passes durationMs only for a final result, as the built-in bash row's "Took" line reads it.
      const took = context.durationMs === undefined ? "" : ` • Took ${formatToolDuration(context.durationMs)}`;
      if (result.isError || context.isError) {
        const head = text.split("\n")[0];
        const first = head || "command failed";
        const rest = expanded ? text.slice(head.length) : "";
        return new Text(clampLinesToWidth([summaryLine(first + took) + rest], width).join("\n"), 0, 0);
      }
      if (!text.trim()) return new Text(summaryLine(`command completed (no output)${took}`), 0, 0);
      const lineCount = text.split("\n").filter(Boolean).length;
      const returned = `${lineCount} ${lineCount === 1 ? "line" : "lines"} returned${took}`;
      if (expanded) {
        const rendered = `${summaryLine(returned)}\n${text}`;
        return new Text(clampLinesToWidth(rendered.split("\n"), width).join("\n"), 0, 0);
      }
      const preview = buildCollapsedPreview(text, resolvePreviewLines(), width);
      const summary = summaryLine(returned, { hidden: preview.lines.length === 0 });
      const out = [summary, ...(preview.hint ? [preview.hint] : []), ...preview.lines];
      return new Text(clampLinesToWidth(out, width).join("\n"), 0, 0);
    },
  };
  pi.registerTool(tool as any);
  return tool;
}

/** Copy of Pi's `formatToolDuration` (core/tools/render-utils.js), which its package root does not export. */
function formatToolDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const totalSeconds = Math.floor(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const remainder = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${remainder}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}
