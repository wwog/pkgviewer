/**
 * Reads globally installed packages from the managers people use on a Mac.
 *
 * Every manager speaks through one interactive zsh, so the user's real PATH
 * (Homebrew, nvm, Cargo, ...) is available even when the app is started from
 * Finder. The commands, and the permission to run them, are declared in
 * nsh.json.
 */
import process from "process";
import {
  asArray,
  asNumber,
  asStrings,
  asText,
  errorText,
  isObject,
  type JsonObject,
  looseJSON,
  MISSING,
  runShell,
  type ShellResult,
  withLimit,
} from "./util";

export type ManagerId =
  | "brew"
  | "npm"
  | "pnpm"
  | "yarn"
  | "cargo"
  | "pipx"
  | "gem"
  | "go"
  | "composer"
  | "dotnet";

export interface ManagerMeta {
  id: ManagerId;
  name: string;
  short: string;
  color: string;
}

export interface PackageItem {
  /** Unique across managers (a manager can own two kinds with one name). */
  id: string;
  name: string;
  displayName?: string;
  version: string;
  manager: ManagerId;
  /** "Formula", "Cask", "npm package", ... — shown as the row's tag. */
  kind: string;
  description?: string;
  homepage?: string;
  /** Where the package (or its binaries) live on disk. */
  location?: string;
  binaries?: string[];
  /** Milliseconds since the epoch, when the manager records an install time. */
  installedAt?: number;
  /** A tap, repository or other provenance note. */
  source?: string;
}

export interface ManagerResult {
  manager: ManagerId;
  status: "ok" | "missing" | "error";
  packages: PackageItem[];
  error?: string;
  /** A note about what the list leaves out (system gems, for example). */
  note?: string;
}

export const MANAGERS: ManagerMeta[] = [
  { id: "brew", name: "Homebrew", short: "HB", color: "#D97706" },
  { id: "npm", name: "npm", short: "npm", color: "#CB3837" },
  { id: "pnpm", name: "pnpm", short: "pn", color: "#C2410C" },
  { id: "yarn", name: "Yarn", short: "Y", color: "#2C8EBB" },
  { id: "cargo", name: "Cargo", short: "Cr", color: "#B7410E" },
  { id: "pipx", name: "pipx", short: "Px", color: "#306998" },
  { id: "gem", name: "RubyGems", short: "Rb", color: "#B91C1C" },
  { id: "go", name: "Go", short: "Go", color: "#00ADD8" },
  { id: "composer", name: "Composer", short: "Co", color: "#885630" },
  { id: "dotnet", name: ".NET", short: "NET", color: "#512BD4" },
];

export const MANAGER_BY_ID: Record<ManagerId, ManagerMeta> = Object.fromEntries(
  MANAGERS.map((manager) => [manager.id, manager]),
) as Record<ManagerId, ManagerMeta>;

const YARN_DIR = "__PKGVIEW_YARN_DIR__";
const GEM_DIR = "__PKGVIEW_GEM_DIR__";
const COMPOSER_HOME = "__PKGVIEW_COMPOSER_HOME__";

const byName = (a: PackageItem, b: PackageItem) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

/* -------------------------------------------------------------------------- */
/* Homebrew                                                                   */
/* -------------------------------------------------------------------------- */

export function parseBrew(body: string): PackageItem[] {
  const data = looseJSON(body);
  if (!isObject(data)) throw new Error("Homebrew returned an unexpected document");
  const packages: PackageItem[] = [];

  for (const raw of asArray(data["formulae"])) {
    if (!isObject(raw)) continue;
    const name = asText(raw["name"]);
    if (!name) continue;
    const installed = asArray(raw["installed"]).filter(isObject);
    const versions = installed
      .map((entry) => asText(entry["version"]))
      .filter((entry): entry is string => Boolean(entry));
    const stable = isObject(raw["versions"]) ? asText(raw["versions"]["stable"]) : undefined;
    const sbom = installed.map((entry) => asText(entry["sbom"])).find(Boolean);
    const times = installed
      .map((entry) => asNumber(entry["time"]))
      .filter((entry): entry is number => entry !== undefined);
    const tap = asText(raw["tap"]);
    packages.push({
      id: `brew:formula:${name}`,
      name,
      version: versions.length > 0 ? versions[versions.length - 1] : (stable ?? "—"),
      manager: "brew",
      kind: "Formula",
      description: asText(raw["desc"]),
      homepage: asText(raw["homepage"]),
      location: sbom?.replace(/\/sbom\.spdx\.json$/, ""),
      installedAt: times.length > 0 ? Math.max(...times) * 1000 : undefined,
      source: tap,
    });
  }

  for (const raw of asArray(data["casks"])) {
    if (!isObject(raw)) continue;
    const token = asText(raw["token"]);
    if (!token) continue;
    const humanName = asStrings(raw["name"])[0];
    const artifacts = asArray(raw["artifacts"]).filter(isObject);
    const binaries = artifacts.flatMap((artifact) => asStrings(artifact["binary"]));
    let location: string | undefined;
    for (const artifact of artifacts) {
      const app = asStrings(artifact["app"])[0];
      if (app) {
        location = `/Applications/${app}`;
        break;
      }
    }
    if (!location) {
      for (const artifact of artifacts) {
        const binary = asStrings(artifact["binary"])[0];
        if (binary) {
          location = `/usr/local/bin/${binary}`;
          break;
        }
      }
    }
    const installedTime = asNumber(raw["installed_time"]);
    packages.push({
      id: `brew:cask:${token}`,
      name: token,
      displayName: humanName && humanName !== token ? humanName : undefined,
      version: asText(raw["installed"]) ?? asText(raw["version"]) ?? "—",
      manager: "brew",
      kind: "Cask",
      description: asText(raw["desc"]),
      homepage: asText(raw["homepage"]),
      location,
      binaries: binaries.length > 0 ? binaries : undefined,
      installedAt: installedTime ? installedTime * 1000 : undefined,
      source: "homebrew/cask",
    });
  }

  return packages;
}

/* -------------------------------------------------------------------------- */
/* npm                                                                        */
/* -------------------------------------------------------------------------- */

export function parseNpm(body: string): PackageItem[] {
  const data = looseJSON(body);
  if (!isObject(data)) throw new Error("npm returned an unexpected document");
  const root = asText(data["path"]);
  const dependencies = isObject(data["dependencies"]) ? data["dependencies"] : {};
  const packages: PackageItem[] = [];
  for (const [name, raw] of Object.entries(dependencies)) {
    if (!isObject(raw)) continue;
    const binField = raw["bin"];
    const binaries =
      typeof binField === "string"
        ? [name]
        : isObject(binField)
          ? Object.keys(binField)
          : [];
    packages.push({
      id: `npm:${name}`,
      name,
      version: asText(raw["version"]) ?? "—",
      manager: "npm",
      kind: "npm",
      description: asText(raw["description"]),
      homepage: asText(raw["homepage"]),
      location: root ? `${root}/node_modules/${name}` : undefined,
      binaries,
      source: asText(raw["resolved"]),
    });
  }
  return packages;
}

/* -------------------------------------------------------------------------- */
/* pnpm                                                                       */
/* -------------------------------------------------------------------------- */

export function parsePnpm(body: string): PackageItem[] {
  const data = looseJSON(body);
  const entries = Array.isArray(data) ? data : [data];
  const seen = new Set<string>();
  const packages: PackageItem[] = [];
  for (const entry of entries) {
    if (!isObject(entry)) continue;
    const root = asText(entry["path"]);
    const dependencies = isObject(entry["dependencies"]) ? entry["dependencies"] : {};
    for (const [name, raw] of Object.entries(dependencies)) {
      if (!isObject(raw)) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      const binField = raw["bin"];
      const binaries =
        typeof binField === "string"
          ? [name]
          : isObject(binField)
            ? Object.keys(binField)
            : [];
      packages.push({
        id: `pnpm:${name}`,
        name,
        version: asText(raw["version"]) ?? "—",
        manager: "pnpm",
        kind: "pnpm",
        location: root ? `${root}/node_modules/${name}` : undefined,
        binaries,
      });
    }
  }
  return packages;
}

/* -------------------------------------------------------------------------- */
/* Yarn Classic                                                               */
/* -------------------------------------------------------------------------- */

export function parseYarn(body: string): PackageItem[] {
  const [listPart, dirPart] = body.split(YARN_DIR);
  const globalDir = dirPart?.trim().split(/\r?\n/).find((line) => line.trim().length > 0)?.trim();
  const binaries = new Map<string, string[]>();

  const recordBinaries = (text: string) => {
    const match = text.match(/^"?(.+?)@([^@"]+)"? has binaries?:?/);
    if (!match) return;
    const names = text
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.replace(/^[\s-]+/, "").trim())
      .filter(Boolean);
    if (names.length > 0) binaries.set(`${match[1]}@${match[2]}`, names);
  };

  const found = new Map<string, PackageItem>();
  for (const line of (listPart ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith("{")) {
      try {
        const event = JSON.parse(trimmed) as JsonObject;
        if (event["type"] === "list" && isObject(event["data"])) {
          const data = event["data"];
          const label = asText(data["name"]) ?? asText(data["id"]);
          if (!label) continue;
          const at = label.lastIndexOf("@");
          const name = at > 0 ? label.slice(0, at) : label;
          const version = at > 0 ? label.slice(at + 1) : "—";
          found.set(name, {
            id: `yarn:${name}`,
            name,
            version,
            manager: "yarn",
            kind: "Yarn",
            location: globalDir ? `${globalDir}/node_modules/${name}` : undefined,
            binaries: binaries.get(`${name}@${version}`) ?? [],
          });
        } else if (event["type"] === "info" && typeof event["data"] === "string") {
          recordBinaries(event["data"]);
        }
      } catch {
        // A log line, not an event.
      }
      continue;
    }

    // Yarn 1's human output, in case --json is not supported.
    const info = trimmed.match(/^info "(.+?)@([^@"]+)" has binaries?:?/);
    if (info) {
      found.set(info[1], {
        id: `yarn:${info[1]}`,
        name: info[1],
        version: info[2],
        manager: "yarn",
        kind: "Yarn",
        location: globalDir ? `${globalDir}/node_modules/${info[1]}` : undefined,
        binaries: [],
      });
    }
  }
  for (const pkg of found.values()) {
    const names = binaries.get(`${pkg.name}@${pkg.version}`);
    if (names) pkg.binaries = names;
  }
  return [...found.values()];
}

/* -------------------------------------------------------------------------- */
/* Cargo                                                                      */
/* -------------------------------------------------------------------------- */

export function parseCargo(body: string): PackageItem[] {
  const packages: PackageItem[] = [];
  const home = process.env["HOME"] ?? "~";
  let current: PackageItem | null = null;

  const push = () => {
    if (!current) return;
    if (current.binaries && current.binaries.length === 0) delete current.binaries;
    packages.push(current);
  };

  for (const line of body.split(/\r?\n/)) {
    const head = line.match(/^(\S+) v([^\s]+?)(?:\s+\(([^)]*)\))?:$/);
    if (head) {
      push();
      current = {
        id: `cargo:${head[1]}`,
        name: head[1],
        version: head[2],
        manager: "cargo",
        kind: "Crate",
        location: `${home}/.cargo/bin`,
        binaries: [],
        source: head[3],
      };
      continue;
    }
    if (current && /^\s+\S/.test(line)) {
      current.binaries?.push(line.trim());
    }
  }
  push();
  return packages;
}

/* -------------------------------------------------------------------------- */
/* pipx                                                                       */
/* -------------------------------------------------------------------------- */

export function parsePipx(body: string): PackageItem[] {
  const data = looseJSON(body);
  if (!isObject(data)) throw new Error("pipx returned an unexpected document");
  const venvs = isObject(data["venvs"]) ? data["venvs"] : {};
  const packages: PackageItem[] = [];
  for (const [venvName, raw] of Object.entries(venvs)) {
    if (!isObject(raw)) continue;
    const metadata = isObject(raw["metadata"]) ? raw["metadata"] : {};
    const main = isObject(metadata["main_package"]) ? metadata["main_package"] : {};
    const name = asText(main["package"]) ?? venvName;
    const appPaths = asArray(main["app_paths"])
      .map((entry) => (isObject(entry) ? asText(entry["__Path__"]) : asText(entry)))
      .filter((entry): entry is string => Boolean(entry));
    const binDir = appPaths[0]?.replace(/\/[^/]+$/, "");
    packages.push({
      id: `pipx:${venvName}`,
      name,
      version: asText(main["package_version"]) ?? "—",
      manager: "pipx",
      kind: "pipx",
      location: binDir,
      binaries: asStrings(main["apps"]),
      source: asText(main["package_or_url"]),
    });
  }
  return packages;
}

/* -------------------------------------------------------------------------- */
/* RubyGems                                                                   */
/* -------------------------------------------------------------------------- */

export function parseGem(body: string): PackageItem[] {
  const [listPart, dirPart] = body.split(GEM_DIR);
  const gemDir = dirPart?.trim().split(/\r?\n/).find((line) => line.trim().length > 0)?.trim();
  // Apple's system Ruby ships gems for macOS itself (nokogiri, rake, ...).
  // They are not user packages and cannot be upgraded without sudo.
  if (gemDir?.startsWith("/Library/Ruby/") || gemDir?.startsWith("/System/Library/")) {
    return [];
  }
  const packages: PackageItem[] = [];
  for (const line of (listPart ?? "").split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_.+-]+) \(([^)]+)\)$/);
    if (!match) continue;
    const all = match[2].split(",").map((version) => version.trim()).filter(Boolean);
    const versions = all.filter((version) => !version.startsWith("default:"));
    // Default gems ship with Ruby itself; showing them would drown the list.
    if (versions.length === 0) continue;
    const version = versions[versions.length - 1];
    const name = match[1];
    packages.push({
      id: `gem:${name}`,
      name,
      version,
      manager: "gem",
      kind: "Gem",
      location: gemDir ? `${gemDir}/gems/${name}-${version}` : undefined,
      source: "RubyGems",
    });
  }
  return packages;
}

/* -------------------------------------------------------------------------- */
/* Go                                                                         */
/* -------------------------------------------------------------------------- */

export function parseGo(body: string): PackageItem[] {
  const packages: PackageItem[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("GO\t")) continue;
    const [, name, module, version, path] = line.split("\t");
    if (!name) continue;
    packages.push({
      id: `go:${name}`,
      name,
      version: version && version !== "(devel)" ? version : (version || "—"),
      manager: "go",
      kind: "Go",
      description: module || undefined,
      location: path || undefined,
      binaries: [name],
      source: module || undefined,
    });
  }
  return packages;
}

/* -------------------------------------------------------------------------- */
/* Composer                                                                   */
/* -------------------------------------------------------------------------- */

export function parseComposer(body: string): PackageItem[] {
  const [jsonPart, homePart] = body.split(COMPOSER_HOME);
  const home = homePart?.trim().split(/\r?\n/).find((line) => line.trim().length > 0)?.trim();
  const json = jsonPart?.trim() ?? "";
  if (!json) return [];
  const data = looseJSON(json);
  const installed =
    isObject(data) && Array.isArray(data["installed"])
      ? data["installed"]
      : isObject(data) && isObject(data["installed"])
        ? Object.entries(data["installed"]).map(([name, info]) =>
            isObject(info) ? { name, ...info } : { name, version: info },
          )
        : Array.isArray(data)
          ? data
          : [];
  const packages: PackageItem[] = [];
  for (const raw of installed) {
    if (!isObject(raw)) continue;
    const name = asText(raw["name"]);
    if (!name) continue;
    const sourceField = raw["source"];
    const source = isObject(sourceField) ? asText(sourceField["url"]) : asText(sourceField);
    const packageHome = home ? `${home}/vendor/${name}` : undefined;
    packages.push({
      id: `composer:${name}`,
      name,
      version: asText(raw["version"]) ?? "—",
      manager: "composer",
      kind: "Composer",
      description: asText(raw["description"]),
      homepage: asText(raw["homepage"]),
      location: packageHome,
      source,
    });
  }
  return packages;
}

/* -------------------------------------------------------------------------- */
/* .NET global tools                                                          */
/* -------------------------------------------------------------------------- */

export function parseDotnet(body: string): PackageItem[] {
  const packages: PackageItem[] = [];
  const home = process.env["HOME"] ?? "~";
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^Package\b/i.test(trimmed) || /^-+$/.test(trimmed)) continue;
    const match = trimmed.match(/^(\S+)\s+(\S+)(?:\s+(.*))?$/);
    if (!match) continue;
    const [, name, version, commandsField] = match;
    // "No tools are currently installed." and other prose are not tools.
    if (!/^[vV]?\d/.test(version)) continue;
    const commands = (commandsField ?? "")
      .split(",")
      .map((command) => command.trim())
      .filter(Boolean);
    packages.push({
      id: `dotnet:${name}`,
      name,
      version,
      manager: "dotnet",
      kind: ".NET",
      location: commands.length > 0 ? `${home}/.dotnet/tools` : undefined,
      binaries: commands.length > 0 ? commands : undefined,
    });
  }
  return packages;
}

/* -------------------------------------------------------------------------- */
/* Scanning                                                                   */
/* -------------------------------------------------------------------------- */

interface ScanOutput {
  missing?: boolean;
  packages?: PackageItem[];
  error?: string;
  note?: string;
}

function failure(label: string, result: ShellResult): ScanOutput | null {
  if (result.body.split(/\r?\n/).includes(MISSING)) return { missing: true };
  if (result.body.length === 0 && result.code !== 0) {
    return { error: result.stderr.split(/\r?\n/)[0] ?? `${label} exited with code ${result.code}` };
  }
  if (result.body.length === 0 && result.stderr.length > 0) {
    return { error: result.stderr.split(/\r?\n/)[0] };
  }
  return null;
}

async function scanBrew(): Promise<ScanOutput> {
  const result = await runShell(
    `if ! command -v brew >/dev/null 2>&1; then print -r -- '${MISSING}'; exit 0; fi
export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ANALYTICS=1 HOMEBREW_NO_ENV_HINTS=1
brew info --json=v2 --installed 2>/dev/null`,
    [],
    60000,
  );
  const early = failure("Homebrew", result);
  if (early) return early;
  try {
    return { packages: parseBrew(result.body) };
  } catch (error) {
    return { error: `Could not read Homebrew's output: ${errorText(error)}` };
  }
}

async function scanNpm(): Promise<ScanOutput> {
  const result = await runShell(
    `if ! command -v npm >/dev/null 2>&1; then print -r -- '${MISSING}'; exit 0; fi
npm ls -g --json --long --depth=0 2>/dev/null`,
    [],
    45000,
  );
  const early = failure("npm", result);
  if (early) return early;
  try {
    return { packages: parseNpm(result.body) };
  } catch (error) {
    return { error: `Could not read npm's output: ${errorText(error)}` };
  }
}

async function scanPnpm(): Promise<ScanOutput> {
  const result = await runShell(
    `if ! command -v pnpm >/dev/null 2>&1; then print -r -- '${MISSING}'; exit 0; fi
pnpm ls -g --json 2>/dev/null`,
    [],
    30000,
  );
  const early = failure("pnpm", result);
  if (early) return early;
  try {
    return { packages: parsePnpm(result.body) };
  } catch (error) {
    return { error: `Could not read pnpm's output: ${errorText(error)}` };
  }
}

async function scanYarn(): Promise<ScanOutput> {
  const result = await runShell(
    `if ! command -v yarn >/dev/null 2>&1; then print -r -- '${MISSING}'; exit 0; fi
yarn global list --json 2>/dev/null
print -r -- '${YARN_DIR}'
yarn global dir 2>/dev/null`,
    [],
    30000,
  );
  const early = failure("Yarn", result);
  if (early) return early;
  try {
    const packages = parseYarn(result.body);
    if (packages.length === 0 && result.stderr.length > 0) {
      return { error: result.stderr.split(/\r?\n/)[0] };
    }
    return { packages };
  } catch (error) {
    return { error: `Could not read Yarn's output: ${errorText(error)}` };
  }
}

async function scanCargo(): Promise<ScanOutput> {
  const result = await runShell(
    `if ! command -v cargo >/dev/null 2>&1; then print -r -- '${MISSING}'; exit 0; fi
cargo install --list 2>/dev/null`,
    [],
    30000,
  );
  const early = failure("Cargo", result);
  if (early) return early;
  try {
    return { packages: parseCargo(result.body) };
  } catch (error) {
    return { error: `Could not read Cargo's output: ${errorText(error)}` };
  }
}

async function scanPipx(): Promise<ScanOutput> {
  const result = await runShell(
    `if ! command -v pipx >/dev/null 2>&1; then print -r -- '${MISSING}'; exit 0; fi
pipx list --json 2>/dev/null`,
    [],
    30000,
  );
  const early = failure("pipx", result);
  if (early) return early;
  try {
    return { packages: parsePipx(result.body) };
  } catch (error) {
    return { error: `Could not read pipx's output: ${errorText(error)}` };
  }
}

async function scanGem(): Promise<ScanOutput> {
  const result = await runShell(
    `if ! command -v gem >/dev/null 2>&1; then print -r -- '${MISSING}'; exit 0; fi
gem list --local 2>/dev/null
print -r -- '${GEM_DIR}'
gem env gemdir 2>/dev/null`,
    [],
    30000,
  );
  const early = failure("RubyGems", result);
  if (early) return early;
  try {
    const gemDir = result.body.split(GEM_DIR)[1]?.trim().split(/\r?\n/).find((line) => line.trim().length > 0)?.trim();
    const systemRuby =
      gemDir?.startsWith("/Library/Ruby/") || gemDir?.startsWith("/System/Library/");
    return {
      packages: parseGem(result.body),
      note: systemRuby ? "Apple's system Ruby gems are hidden." : undefined,
    };
  } catch (error) {
    return { error: `Could not read RubyGems' output: ${errorText(error)}` };
  }
}

async function scanGo(): Promise<ScanOutput> {
  const result = await runShell(
    `if ! command -v go >/dev/null 2>&1; then print -r -- '${MISSING}'; exit 0; fi
bin="$(go env GOBIN 2>/dev/null)"
[ -n "$bin" ] || bin="$(go env GOPATH 2>/dev/null)/bin"
[ -d "$bin" ] || exit 0
for f in "$bin"/*(N); do
  [ -f "$f" ] || continue
  [ -x "$f" ] || continue
  base="\${f:t}"
  info="$(go version -m "$f" 2>/dev/null)"
  mod="$(print -r -- "$info" | awk '$1=="mod" {print $2; exit}')"
  ver="$(print -r -- "$info" | awk '$1=="mod" {print $3; exit}')"
  printf 'GO\\t%s\\t%s\\t%s\\t%s\\n' "$base" "$mod" "$ver" "$f"
done`,
    [],
    45000,
  );
  const early = failure("Go", result);
  if (early) return early;
  try {
    return { packages: parseGo(result.body) };
  } catch (error) {
    return { error: `Could not read Go's output: ${errorText(error)}` };
  }
}

async function scanComposer(): Promise<ScanOutput> {
  const result = await runShell(
    `if ! command -v composer >/dev/null 2>&1; then print -r -- '${MISSING}'; exit 0; fi
composer global show --format=json 2>/dev/null
print -r -- '${COMPOSER_HOME}'
composer global config home 2>/dev/null`,
    [],
    45000,
  );
  const early = failure("Composer", result);
  if (early) return early;
  try {
    return { packages: parseComposer(result.body) };
  } catch (error) {
    return { error: `Could not read Composer's output: ${errorText(error)}` };
  }
}

async function scanDotnet(): Promise<ScanOutput> {
  const result = await runShell(
    `if ! command -v dotnet >/dev/null 2>&1; then print -r -- '${MISSING}'; exit 0; fi
dotnet tool list --global 2>/dev/null`,
    [],
    45000,
  );
  const early = failure(".NET", result);
  if (early) return early;
  try {
    return { packages: parseDotnet(result.body) };
  } catch (error) {
    return { error: `Could not read .NET's output: ${errorText(error)}` };
  }
}

const SCANNERS: Record<ManagerId, () => Promise<ScanOutput>> = {
  brew: scanBrew,
  npm: scanNpm,
  pnpm: scanPnpm,
  yarn: scanYarn,
  cargo: scanCargo,
  pipx: scanPipx,
  gem: scanGem,
  go: scanGo,
  composer: scanComposer,
  dotnet: scanDotnet,
};

async function scanManager(manager: ManagerMeta): Promise<ManagerResult> {
  try {
    const output = await SCANNERS[manager.id]();
    if (output.missing) return { manager: manager.id, status: "missing", packages: [] };
    if (output.error) return { manager: manager.id, status: "error", packages: [], error: output.error };
    const packages = (output.packages ?? []).slice().sort(byName);
    return { manager: manager.id, status: "ok", packages, note: output.note };
  } catch (error) {
    return {
      manager: manager.id,
      status: "error",
      packages: [],
      error: errorText(error),
    };
  }
}

/** Reads every supported manager; each failure is reported, never thrown. */
export async function scanAllManagers(): Promise<ManagerResult[]> {
  return withLimit(MANAGERS, 5, scanManager);
}
