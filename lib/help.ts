/** Automatic command help when a package's inspector opens. */
import type { PackageItem } from "./packages";
import { errorText, runShell, stripAnsi } from "./util";

export interface HelpResult {
  status: "loading" | "ok" | "none" | "error";
  binary?: string;
  flag?: string;
  text?: string;
  error?: string;
}

const BIN = "@@PKGVIEW_HELP_BIN@@";
const FLAG = "@@PKGVIEW_HELP_FLAG@@";

/**
 * The commands worth asking for help, most specific first. Explicit binary
 * names from the manager come first; brew formulae and gems fall back to the
 * package name because their metadata does not list executables.
 */
export function helpCandidates(pkg: PackageItem): string[] {
  const out: string[] = [];
  const add = (value?: string) => {
    const name = value?.trim();
    if (name && !out.includes(name)) out.push(name);
  };

  for (const binary of pkg.binaries ?? []) add(binary);

  if (pkg.manager === "brew") {
    // Casks use the binaries declared by their artifacts, added above.
    if (pkg.kind === "Formula") {
      add(pkg.name);
      if (pkg.name.includes("@")) {
        // openssl@4 -> openssl4 and openssl; python@3.12 -> python3.12 and python.
        add(pkg.name.replace("@", ""));
        add(pkg.name.split("@")[0]);
      }
    }
  } else if (pkg.manager === "gem") {
    add(pkg.name);
  } else if (pkg.manager === "composer") {
    add(pkg.name);
    add(pkg.name.split("/").pop());
  } else if (
    (pkg.manager === "npm" || pkg.manager === "pnpm" || pkg.manager === "yarn") &&
    (pkg.binaries ?? []).length === 0
  ) {
    // pnpm and Yarn do not always report bin metadata.
    if (pkg.name.startsWith("@")) add(pkg.name.split("/").pop());
    else add(pkg.name);
  } else if (pkg.manager === "cargo" && (pkg.binaries ?? []).length === 0) {
    add(pkg.name);
  }

  return out.slice(0, 5);
}

/**
 * Runs `<binary> --help`, then `-h`, then `help`, on the first candidate that
 * exists on PATH. The command is capped at 12 KB and 10 seconds.
 */
export async function fetchHelp(candidates: string[]): Promise<HelpResult> {
  if (candidates.length === 0) return { status: "none" };
  const script = `found=0
for name in "$@"; do
  exe="$(whence -p "$name" 2>/dev/null)"
  [ -n "$exe" ] || continue
  for flag in --help -h help; do
    out=$("$exe" "$flag" 2>&1 | /usr/bin/head -c 12000)
    if [ -n "$out" ]; then
      printf '${BIN}%s\\n${FLAG}%s\\n' "$name" "$flag"
      printf '%s\\n' "$out"
      found=1
      break 2
    fi
  done
done
[ "$found" -eq 1 ] || exit 3`;

  try {
    const result = await runShell(script, candidates, 10000);
    if (result.code === 3) return { status: "none" };
    if (result.body.length === 0) {
      if (result.stderr.length > 0) {
        return { status: "error", error: result.stderr.split(/\r?\n/)[0] };
      }
      return { status: "none" };
    }
    return parseHelpOutput(result.body);
  } catch (error) {
    return { status: "error", error: errorText(error) };
  }
}

export function parseHelpOutput(body: string): HelpResult {
  const lines = body.split("\n");
  const binaryLine = lines.find((line) => line.startsWith(BIN));
  const flagLine = lines.find((line) => line.startsWith(FLAG));
  if (!binaryLine || !flagLine) return { status: "none" };

  const binary = binaryLine.slice(BIN.length).trim();
  const flag = flagLine.slice(FLAG.length).trim();
  const text = stripAnsi(
    lines
      .filter((line) => !line.startsWith(BIN) && !line.startsWith(FLAG))
      .join("\n"),
  )
    .replace(/\t/g, "    ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .trim();

  if (!binary || !text) return { status: "none" };
  return { status: "ok", binary, flag, text };
}
