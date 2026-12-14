/** Shell execution and small helpers shared by the scanners and update actions. */
import process from "process";

const BEGIN = "__PKGVIEW_BEGIN__";
const END = "__PKGVIEW_END__";
const STATUS = "__PKGVIEW_STATUS__";

/** Printed by a manager's script when its command is not installed. */
export const MISSING = "__PKGVIEW_MISSING__";

export interface ShellResult {
  /** stdout, with the wrapper's markers removed. */
  body: string;
  stderr: string;
  code: number;
}

/**
 * Runs `script` in the user's interactive login shell, so the same PATH as
 * their terminal is available (Homebrew, nvm, Cargo, ...). Positional
 * arguments after the script are `$1`, `$2`, ...; use them instead of
 * interpolating package names into the shell source.
 */
export async function runShell(script: string, args: string[] = [], timeoutMs = 30000): Promise<ShellResult> {
  const wrapped = [
    `printf '\\n${BEGIN}\\n'`,
    script,
    `__pkgview_code=$?`,
    `printf '\\n${STATUS}%d\\n' "$__pkgview_code"`,
    `printf '\\n${END}\\n'`,
  ].join("\n");
  const result = await process.run("/bin/zsh", ["-ilc", wrapped, "package-viewer", ...args], { timeoutMs });
  const start = result.stdout.indexOf(BEGIN);
  const end = result.stdout.lastIndexOf(END);
  let body = start >= 0 && end > start ? result.stdout.slice(start + BEGIN.length, end) : result.stdout;
  let code = result.code ?? 0;
  const status = body.match(new RegExp(`\\n?${STATUS}(\\d+)\\s*$`));
  if (status) {
    code = Number(status[1]);
    body = body.slice(0, status.index).trim();
  }
  return { body: body.trim(), stderr: result.stderr.trim(), code };
}

export type JsonObject = Record<string, unknown>;

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export const asText = (value: unknown): string | undefined => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
};

export const asNumber = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
};

export const asStrings = (value: unknown): string[] =>
  asArray(value)
    .map(asText)
    .filter((item): item is string => Boolean(item));

/** Parses JSON, ignoring log lines a shell may print before it. */
export function looseJSON(body: string): unknown {
  const text = body.trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = text.search(/[\[{]/);
    const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw new Error("the manager did not return JSON");
  }
}

/** Runs `items` through `run` with at most `limit` in flight. */
export async function withLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await run(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Removes ANSI color and control sequences from command output. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007]*(\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");
}

/** The last `max` non-empty lines, each shortened, for an error banner. */
export function tailLines(text: string, max = 8): string {
  const lines = stripAnsi(text)
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  return lines
    .slice(-max)
    .map((line) => (line.length > 220 ? `${line.slice(0, 217)}...` : line))
    .join("\n");
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
