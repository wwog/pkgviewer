/**
 * Update checks and upgrade actions. Checks are read-only and run through the
 * same login shell as the scanners; actions run one at a time and are always
 * confirmed by the UI first.
 */
import {
  asArray,
  asText,
  errorText,
  isObject,
  looseJSON,
  runShell,
  tailLines,
  withLimit,
} from "./util";
import type { ManagerId, ManagerResult, PackageItem } from "./packages";

export type UpdateCheckStatus = "ok" | "unsupported" | "error";

export interface ManagerUpdates {
  manager: ManagerId;
  status: UpdateCheckStatus;
  /** Package id -> latest version. Only packages still installed are kept. */
  latest: Record<string, string>;
  error?: string;
}

interface Checker {
  script: string;
  timeoutMs: number;
  parse: (body: string) => Record<string, string>;
}

/* -------------------------------------------------------------------------- */
/* Outdated-output parsers                                                    */
/* -------------------------------------------------------------------------- */

export function parseBrewOutdated(body: string): Record<string, string> {
  const data = looseJSON(body);
  if (!isObject(data)) throw new Error("Homebrew returned an unexpected document");
  const latest: Record<string, string> = {};
  for (const raw of asArray(data["formulae"])) {
    if (!isObject(raw)) continue;
    const name = asText(raw["name"]);
    const version = asText(raw["current_version"]);
    if (name && version) latest[`brew:formula:${name}`] = version;
  }
  for (const raw of asArray(data["casks"])) {
    if (!isObject(raw)) continue;
    const token = asText(raw["token"]);
    const version = asText(raw["current_version"]);
    if (token && version) latest[`brew:cask:${token}`] = version;
  }
  return latest;
}

function parseNodeOutdated(body: string, manager: "npm" | "pnpm"): Record<string, string> {
  const data = looseJSON(body);
  if (!isObject(data)) throw new Error(`${manager} returned an unexpected document`);
  const latest: Record<string, string> = {};
  for (const [name, raw] of Object.entries(data)) {
    if (!isObject(raw)) continue;
    const version = asText(raw["latest"]);
    if (version) latest[`${manager}:${name}`] = version;
  }
  return latest;
}

export function parseNpmOutdated(body: string): Record<string, string> {
  return parseNodeOutdated(body, "npm");
}

export function parsePnpmOutdated(body: string): Record<string, string> {
  return parseNodeOutdated(body, "pnpm");
}

export function parseGemOutdated(body: string): Record<string, string> {
  const latest: Record<string, string> = {};
  for (const line of body.split(/\r?\n/)) {
    const match = line.trim().match(/^(\S+) \([^<]*<\s*([^)]+)\)$/);
    if (match) latest[`gem:${match[1]}`] = match[2].trim();
  }
  return latest;
}

export function parseComposerOutdated(body: string): Record<string, string> {
  const data = looseJSON(body);
  const latest: Record<string, string> = {};
  const collect = (name: string | undefined, raw: unknown) => {
    if (!name || !isObject(raw)) return;
    const version = asText(raw["latest"]);
    if (version) latest[`composer:${name}`] = version;
  };
  if (isObject(data) && Array.isArray(data["installed"])) {
    for (const raw of data["installed"]) {
      if (isObject(raw)) collect(asText(raw["name"]), raw);
    }
  } else if (isObject(data) && isObject(data["installed"])) {
    for (const [name, raw] of Object.entries(data["installed"])) collect(name, raw);
  } else if (Array.isArray(data)) {
    for (const raw of data) {
      if (isObject(raw)) collect(asText(raw["name"]), raw);
    }
  } else if (isObject(data)) {
    for (const [name, raw] of Object.entries(data)) collect(name, raw);
  }
  return latest;
}

const CHECKERS: Partial<Record<ManagerId, Checker>> = {
  brew: {
    script: `export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ANALYTICS=1 HOMEBREW_NO_ENV_HINTS=1
brew outdated --json=v2 2>/dev/null`,
    timeoutMs: 60000,
    parse: parseBrewOutdated,
  },
  npm: {
    script: "npm outdated -g --json --long 2>/dev/null",
    timeoutMs: 90000,
    parse: parseNpmOutdated,
  },
  pnpm: {
    script: "pnpm outdated -g --json 2>/dev/null",
    timeoutMs: 90000,
    parse: parsePnpmOutdated,
  },
  gem: {
    script: "gem outdated 2>/dev/null",
    timeoutMs: 90000,
    parse: parseGemOutdated,
  },
  composer: {
    script: "composer global outdated --format=json 2>/dev/null",
    timeoutMs: 90000,
    parse: parseComposerOutdated,
  },
};

export function supportsUpdateCheck(manager: ManagerId): boolean {
  return CHECKERS[manager] !== undefined;
}

/** Reads which installed packages have a newer version. */
export async function checkManagerUpdates(manager: ManagerId, packages: PackageItem[]): Promise<ManagerUpdates> {
  const checker = CHECKERS[manager];
  if (!checker) return { manager, status: "unsupported", latest: {} };
  if (packages.length === 0) return { manager, status: "ok", latest: {} };

  const result = await runShell(checker.script, [], checker.timeoutMs);
  if (result.body.length === 0 && result.code !== 0) {
    return {
      manager,
      status: "error",
      latest: {},
      error: result.stderr.split(/\r?\n/)[0] ?? `exited with code ${result.code}`,
    };
  }

  let latest: Record<string, string>;
  try {
    latest = checker.parse(result.body);
  } catch (error) {
    const detail = result.stderr.split(/\r?\n/)[0];
    return {
      manager,
      status: "error",
      latest: {},
      error: detail ?? `Could not read the update check: ${errorText(error)}`,
    };
  }

  const known = new Set(packages.map((pkg) => pkg.id));
  const filtered: Record<string, string> = {};
  for (const [id, version] of Object.entries(latest)) {
    if (known.has(id)) filtered[id] = version;
  }
  return { manager, status: "ok", latest: filtered };
}

/** Runs every installed manager's check with a small concurrency limit. */
export async function checkAllUpdates(results: ManagerResult[]): Promise<ManagerUpdates[]> {
  const installed = results.filter((result) => result.status === "ok");
  const first = await withLimit(installed, 3, (result) =>
    checkManagerUpdates(result.manager, result.packages),
  );
  const failed = first.filter((check) => check.status === "error");
  if (failed.length === 0) return first;

  // A Homebrew lock or a registry blip is usually gone a moment later.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const byManager = new Map(installed.map((result) => [result.manager, result]));
  const retried = await withLimit(failed, 2, async (check) => {
    const result = byManager.get(check.manager);
    return result ? checkManagerUpdates(check.manager, result.packages) : check;
  });
  const retryMap = new Map(retried.map((check) => [check.manager, check]));
  return first.map((check) => retryMap.get(check.manager) ?? check);
}

/* -------------------------------------------------------------------------- */
/* Upgrade actions                                                            */
/* -------------------------------------------------------------------------- */

export interface ActionSpec {
  label: string;
  /** Shown in the confirmation dialog. */
  description: string;
  script: string;
  args: string[];
  timeoutMs: number;
}

const MANAGER_ACTIONS: Partial<Record<ManagerId, ActionSpec>> = {
  brew: {
    label: "Update Homebrew",
    description: "Fetches the newest Homebrew and package metadata. Installed packages are not upgraded.",
    script: "brew update",
    args: [],
    timeoutMs: 600000,
  },
  npm: {
    label: "Update npm",
    description: "Installs the latest npm into the active Node installation with npm itself.",
    script: "npm install -g npm@latest",
    args: [],
    timeoutMs: 600000,
  },
  pnpm: {
    label: "Update pnpm",
    description: "Runs pnpm self-update. If pnpm came from Homebrew, upgrade it from Homebrew instead.",
    script: "pnpm self-update",
    args: [],
    timeoutMs: 600000,
  },
  yarn: {
    label: "Update Yarn",
    description: "Installs the latest Yarn Classic with npm. If Yarn came from Homebrew, upgrade it there instead.",
    script: "npm install -g yarn@1",
    args: [],
    timeoutMs: 600000,
  },
  cargo: {
    label: "Update Rust toolchain",
    description: "Runs rustup update, updating the Rust toolchain that provides Cargo.",
    script: "rustup update",
    args: [],
    timeoutMs: 900000,
  },
  composer: {
    label: "Update Composer",
    description: "Runs Composer's self-update.",
    script: "composer self-update",
    args: [],
    timeoutMs: 600000,
  },
};

export function managerAction(manager: ManagerId): ActionSpec | null {
  return MANAGER_ACTIONS[manager] ?? null;
}

/** The command that updates one package to its latest version. */
export function packageAction(pkg: PackageItem): ActionSpec | null {
  const label = `Update ${pkg.name}`;
  switch (pkg.manager) {
    case "brew": {
      const cask = pkg.kind === "Cask";
      return {
        label,
        description: `Refreshes Homebrew's metadata, then upgrades ${pkg.name}${cask ? " (cask)" : ""}.`,
        script: cask ? 'brew update && brew upgrade --cask "$1"' : 'brew update && brew upgrade "$1"',
        args: [pkg.name],
        timeoutMs: 900000,
      };
    }
    case "npm":
      return {
        label,
        description: `Installs ${pkg.name}@latest globally with npm.`,
        script: 'npm install -g "$1@latest"',
        args: [pkg.name],
        timeoutMs: 600000,
      };
    case "pnpm":
      return {
        label,
        description: `Installs ${pkg.name}@latest globally with pnpm.`,
        script: 'pnpm add -g "$1@latest"',
        args: [pkg.name],
        timeoutMs: 600000,
      };
    case "yarn":
      return {
        label,
        description: `Installs ${pkg.name}@latest globally with Yarn Classic.`,
        script: 'yarn global add "$1@latest"',
        args: [pkg.name],
        timeoutMs: 600000,
      };
    case "cargo":
      return {
        label,
        description: `Reinstalls ${pkg.name} from crates.io with cargo. Compilation may take a while.`,
        script: 'cargo install "$1" --force',
        args: [pkg.name],
        timeoutMs: 900000,
      };
    case "pipx":
      return {
        label,
        description: `Upgrades ${pkg.name} in its pipx environment.`,
        script: 'pipx upgrade "$1"',
        args: [pkg.name],
        timeoutMs: 600000,
      };
    case "gem":
      return {
        label,
        description: `Runs gem update ${pkg.name}. This may need write access to Ruby's gem directory.`,
        script: 'gem update "$1"',
        args: [pkg.name],
        timeoutMs: 600000,
      };
    case "go":
      if (!pkg.source) return null;
      return {
        label,
        description: `Runs go install ${pkg.source}@latest.`,
        script: 'go install "$1@latest"',
        args: [pkg.source],
        timeoutMs: 900000,
      };
    case "composer":
      return {
        label,
        description: `Runs composer global update ${pkg.name}.`,
        script: 'composer global update "$1"',
        args: [pkg.name],
        timeoutMs: 600000,
      };
    case "dotnet":
      return {
        label,
        description: `Runs dotnet tool update --global ${pkg.name}.`,
        script: 'dotnet tool update --global "$1"',
        args: [pkg.name],
        timeoutMs: 600000,
      };
  }
}

export interface ActionResult {
  ok: boolean;
  output: string;
}

/** Runs a confirmed action, returning a short tail of its output. */
export async function runAction(spec: ActionSpec): Promise<ActionResult> {
  try {
    const result = await runShell(spec.script, spec.args, spec.timeoutMs);
    const combined = [result.body, result.stderr].filter(Boolean).join("\n");
    const output = tailLines(combined, 10) || (result.code === 0 ? "Done." : `Exited with code ${result.code}.`);
    return { ok: result.code === 0, output };
  } catch (error) {
    return { ok: false, output: tailLines(errorText(error), 10) };
  }
}
