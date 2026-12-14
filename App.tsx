import {
  cleanup,
  colorScheme,
  computed,
  effect,
  type InputRef,
  type JSX,
  List,
  type ListRef,
  mount,
  openUrl,
  platform,
  Scroll,
  setColorScheme,
  signal,
  Storage,
  Text,
  untracked,
  View,
} from "nsh";
import { AlertDialog, Input } from "nsh/base";
import { currentWindow, Menu, type MenuItem, type WindowRef } from "nsh/desktop";
import process from "process";
import {
  MANAGER_BY_ID,
  MANAGERS,
  type ManagerId,
  type ManagerMeta,
  type ManagerResult,
  type PackageItem,
  scanAllManagers,
} from "./lib/packages";
import {
  type ActionSpec,
  checkAllUpdates,
  managerAction,
  packageAction,
  runAction,
  supportsUpdateCheck,
  type UpdateCheckStatus,
} from "./lib/updates";
import { fetchHelp, helpCandidates, type HelpResult } from "./lib/help";
import { errorText, runShell } from "./lib/util";

type Filter = "all" | "updates" | ManagerId;
type ThemePreference = "system" | "light" | "dark";
type NavStatus = ManagerResult["status"] | "loading";
type CheckState = UpdateCheckStatus | "checking";

type ActivityTarget =
  | { kind: "package"; manager: ManagerId; packageId: string; packageName: string }
  | { kind: "manager"; manager: ManagerId };

interface Activity {
  status: "running" | "success" | "error";
  title: string;
  detail?: string;
  target?: ActivityTarget;
}

interface SectionRow {
  kind: "section";
  id: string;
  manager: ManagerId;
  count: number;
  updates: number;
}

interface PackageRow {
  kind: "package";
  id: string;
  pkg: PackageItem;
}

type Row = SectionRow | PackageRow;

/* -------------------------------------------------------------------------- */
/* State                                                                      */
/* -------------------------------------------------------------------------- */

const filter = signal<Filter>("all");
const query = signal("");
const selectedId = signal<string | null>(null);
const scanResults = signal<ManagerResult[] | null>(null);
const loading = signal(true);
const refreshing = signal(false);
const updatedAt = signal<number | null>(null);

const latestVersions = signal<Record<string, string>>({});
const checkStates = signal<Partial<Record<ManagerId, CheckState>>>({});
const checkErrors = signal<Partial<Record<ManagerId, string>>>({});
const checkingUpdates = signal(false);
const updatesCheckedAt = signal<number | null>(null);
const activity = signal<Activity | null>(null);
const themePreference = signal<ThemePreference>("system");
let themeLoaded = false;
const helpCache = signal<Record<string, HelpResult>>({});
const expandedHelp = signal<Record<string, boolean>>({});

let searchInput: InputRef | null = null;
let listRef: ListRef | null = null;
let scanRequest = 0;
let checkRequest = 0;
let successTimer: number | null = null;

/* -------------------------------------------------------------------------- */
/* Scans and checks                                                           */
/* -------------------------------------------------------------------------- */

async function refreshPackages(): Promise<ManagerResult[] | null> {
  if (refreshing() || isBusy()) return scanResults();
  const request = ++scanRequest;
  refreshing.set(true);
  if (!scanResults()) loading.set(true);
  try {
    const scanned = await scanAllManagers();
    if (request !== scanRequest) return scanResults();
    scanResults.set(scanned);
    updatedAt.set(Date.now());
    const current = selectedId();
    if (current && !scanned.some((result) => result.packages.some((pkg) => pkg.id === current))) {
      selectedId.set(null);
    }
    return scanned;
  } catch (error) {
    if (request !== scanRequest) return null;
    const message = errorText(error);
    scanResults.set(
      MANAGERS.map((manager) => ({
        manager: manager.id,
        status: "error" as const,
        packages: [],
        error: message,
      })),
    );
    return null;
  } finally {
    if (request === scanRequest) {
      loading.set(false);
      refreshing.set(false);
    }
  }
}

async function checkForUpdates(force = false) {
  if (checkingUpdates() || isBusy() || refreshing()) return;
  const results = scanResults();
  if (!results) return;
  if (!force && updatesCheckedAt()) return;

  const request = ++checkRequest;
  checkingUpdates.set(true);
  const starting: Partial<Record<ManagerId, CheckState>> = {};
  for (const result of results) {
    if (result.status === "ok") {
      starting[result.manager] = supportsUpdateCheck(result.manager) ? "checking" : "unsupported";
    }
  }
  checkStates.set(starting);
  checkErrors.set({});

  try {
    const checks = await checkAllUpdates(results);
    if (request !== checkRequest) return;
    const latest: Record<string, string> = {};
    const states: Partial<Record<ManagerId, UpdateCheckStatus>> = {};
    const errors: Partial<Record<ManagerId, string>> = {};
    for (const check of checks) {
      states[check.manager] = check.status;
      if (check.status === "ok") Object.assign(latest, check.latest);
      if (check.error) errors[check.manager] = check.error;
    }
    latestVersions.set(latest);
    checkStates.set(states);
    checkErrors.set(errors);
  } catch (error) {
    if (request !== checkRequest) return;
    const states: Partial<Record<ManagerId, UpdateCheckStatus>> = {};
    const errors: Partial<Record<ManagerId, string>> = {};
    for (const result of results) {
      if (result.status === "ok") {
        states[result.manager] = "error";
        errors[result.manager] = errorText(error);
      }
    }
    checkStates.set(states);
    checkErrors.set(errors);
  } finally {
    if (request === checkRequest) {
      checkingUpdates.set(false);
      updatesCheckedAt.set(Date.now());
    }
  }
}

/** Starts a check from a timer, outside the effect that asked for it. */
function queueUpdateCheck(force = false) {
  setTimeout(() => {
    void checkForUpdates(force);
  }, 0);
}

/* -------------------------------------------------------------------------- */
/* Derived state                                                              */
/* -------------------------------------------------------------------------- */

const HOME = process.env["HOME"] ?? "";

function shortHome(path: string): string {
  return HOME && path.startsWith(HOME) ? `~${path.slice(HOME.length)}` : path;
}

function formatCount(value: number): string {
  return new Intl.NumberFormat(undefined).format(value);
}

function formatTime(value: number): string {
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(value));
}

function formatDate(value: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(value));
}

function normalizedVersion(version: string): string {
  return version.trim().replace(/^v(?=\d)/i, "");
}

function sameVersion(a: string, b: string): boolean {
  return normalizedVersion(a) === normalizedVersion(b);
}

function isBusy(): boolean {
  return activity()?.status === "running";
}

function packageUpdating(pkg: PackageItem | null): boolean {
  if (!pkg) return false;
  const current = activity();
  return (
    current?.status === "running" &&
    current.target?.kind === "package" &&
    current.target.packageId === pkg.id
  );
}

function managerUpdating(manager: ManagerId): boolean {
  const current = activity();
  return (
    current?.status === "running" &&
    current.target?.kind === "manager" &&
    current.target.manager === manager
  );
}

const THEME_OPTIONS: { id: ThemePreference; icon: string; label: string }[] = [
  { id: "system", icon: "◐", label: "Auto" },
  { id: "light", icon: "☀︎", label: "Light" },
  { id: "dark", icon: "☾", label: "Dark" },
];

function amberInk(): string {
  return colorScheme() === "dark" ? "#FBBF24" : "#B45309";
}

function greenInk(): string {
  return colorScheme() === "dark" ? "#4ADE80" : "#15803D";
}

function redInk(): string {
  return colorScheme() === "dark" ? "#F87171" : "#B91C1C";
}

function mutedInk(): string {
  return colorScheme() === "dark" ? "#A1A1AA" : "#6B7280";
}

function openHomepage(url: string) {
  try {
    void openUrl(url).catch(() => {});
  } catch {
    // An unusable homepage is not worth interrupting the app for.
  }
}

function matchesPackage(pkg: PackageItem, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const meta = MANAGER_BY_ID[pkg.manager];
  const haystack = [
    pkg.name,
    pkg.displayName,
    pkg.version,
    pkg.description,
    pkg.kind,
    pkg.location,
    pkg.source,
    meta.name,
    ...(pkg.binaries ?? []),
  ]
    .filter((part): part is string => Boolean(part))
    .join(" ")
    .toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

/** Latest versions for packages that are still installed and still differ. */
const updateMap = computed<Record<string, string>>(() => {
  const latest = latestVersions();
  const installed = new Map<string, PackageItem>();
  for (const result of scanResults() ?? []) {
    for (const pkg of result.packages) installed.set(pkg.id, pkg);
  }
  const out: Record<string, string> = {};
  for (const [id, version] of Object.entries(latest)) {
    const pkg = installed.get(id);
    if (pkg && !sameVersion(pkg.version, version)) out[id] = version;
  }
  return out;
});

const updateCount = computed(() => Object.keys(updateMap()).length);
const totalCount = computed(() =>
  (scanResults() ?? []).reduce((sum, result) => sum + result.packages.length, 0),
);
const managerCount = computed(
  () => (scanResults() ?? []).filter((result) => result.status === "ok").length,
);
const checksFailed = computed(() =>
  (scanResults() ?? []).some(
    (result) => result.status === "ok" && checkStates()[result.manager] === "error",
  ),
);
const checkedManagers = computed(
  () => (scanResults() ?? []).filter((result) => result.status === "ok" && checkStates()[result.manager] === "ok"),
);
const uncheckedManagers = computed(() =>
  (scanResults() ?? [])
    .filter((result) => result.status === "ok" && !supportsUpdateCheck(result.manager))
    .map((result) => MANAGER_BY_ID[result.manager].name),
);
const failedCheckNames = computed(() =>
  (scanResults() ?? [])
    .filter((result) => result.status === "ok" && checkStates()[result.manager] === "error")
    .map((result) => MANAGER_BY_ID[result.manager].name),
);

function latestFor(pkg: PackageItem): string | undefined {
  return updateMap()[pkg.id];
}

function updateCountFor(manager: ManagerId): number {
  const result = (scanResults() ?? []).find((entry) => entry.manager === manager);
  if (!result) return 0;
  const latest = updateMap();
  return result.packages.reduce((sum, pkg) => sum + (latest[pkg.id] ? 1 : 0), 0);
}

function checkStateFor(manager: ManagerId): CheckState | "idle" {
  return checkStates()[manager] ?? "idle";
}

const orderedManagers = computed<ManagerMeta[]>(() => {
  const results = scanResults();
  if (!results) return MANAGERS;
  const rank = (manager: ManagerMeta): number => {
    const result = results.find((entry) => entry.manager === manager.id);
    if (result?.status === "ok") return 0;
    if (result?.status === "error") return 1;
    return 2;
  };
  return MANAGERS.slice().sort((a, b) => {
    const rankDiff = rank(a) - rank(b);
    if (rankDiff !== 0) return rankDiff;
    const ra = results.find((entry) => entry.manager === a.id);
    const rb = results.find((entry) => entry.manager === b.id);
    if (ra?.status === "ok" && rb?.status === "ok") {
      return rb.packages.length - ra.packages.length || a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    }
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
});

interface Group {
  manager: ManagerMeta;
  result: ManagerResult;
  packages: PackageItem[];
  updates: number;
}

const groups = computed<Group[]>(() => {
  const all = scanResults() ?? [];
  const terms = query()
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const current = filter();
  const latest = updateMap();
  const out: Group[] = [];

  for (const manager of MANAGERS) {
    if (current !== "all" && current !== "updates" && current !== manager.id) continue;
    const result = all.find((entry) => entry.manager === manager.id);
    if (!result || result.status === "missing") continue;
    let packages = result.packages.filter((pkg) => matchesPackage(pkg, terms));
    if (current === "updates") packages = packages.filter((pkg) => latest[pkg.id]);
    if (packages.length === 0) continue;
    out.push({
      manager,
      result,
      packages,
      updates: packages.reduce((sum, pkg) => sum + (latest[pkg.id] ? 1 : 0), 0),
    });
  }

  out.sort((a, b) => {
    if (current === "updates") {
      const diff = b.updates - a.updates;
      if (diff !== 0) return diff;
    } else {
      const diff = b.packages.length - a.packages.length;
      if (diff !== 0) return diff;
    }
    return a.manager.name.toLowerCase().localeCompare(b.manager.name.toLowerCase());
  });
  return out;
});

const rows = computed<Row[]>(() => {
  const out: Row[] = [];
  const current = filter();
  for (const group of groups()) {
    if (current === "all" || current === "updates") {
      out.push({
        kind: "section",
        id: `section:${group.manager.id}`,
        manager: group.manager.id,
        count: group.packages.length,
        updates: group.updates,
      });
    }
    for (const pkg of group.packages) out.push({ kind: "package", id: pkg.id, pkg });
  }
  return out;
});

const selectedPackage = computed<PackageItem | null>(() => {
  const id = selectedId();
  if (!id) return null;
  for (const result of scanResults() ?? []) {
    for (const pkg of result.packages) if (pkg.id === id) return pkg;
  }
  return null;
});

const headerTitle = computed(() => {
  const current = filter();
  if (current === "all") return "All Packages";
  if (current === "updates") return "Updates";
  return MANAGER_BY_ID[current].name;
});

const updatesHeadline = computed(() => {
  if (checkingUpdates()) return "Checking for updates…";
  if (!updatesCheckedAt()) return "Not checked yet";
  if (managerCount() === 0) return "No managers installed";
  const count = updateCount();
  if (count > 0) {
    return `${formatCount(count)} update${count === 1 ? "" : "s"} available${checksFailed() ? " · some checks failed" : ""}`;
  }
  if (checksFailed()) return "Some update checks failed";
  if (checkedManagers().length === 0 && uncheckedManagers().length > 0) return "No update checks available";
  return "Everything is up to date";
});

const headerSubtitle = computed(() => {
  if (loading() && !scanResults()) return "Scanning installed packages…";
  const current = filter();
  if (current === "updates") return updatesHeadline();
  const total = totalCount();
  const managers = managerCount();
  if (current === "all") {
    let text = `${formatCount(total)} package${total === 1 ? "" : "s"} from ${managers} manager${managers === 1 ? "" : "s"}`;
    if (updateCount() > 0) text += ` · ${formatCount(updateCount())} update${updateCount() === 1 ? "" : "s"}`;
    return text;
  }
  const result = (scanResults() ?? []).find((entry) => entry.manager === current);
  if (!result) return "Scanning…";
  if (result.status === "missing") return "Not installed";
  if (result.status === "error") return "Could not be read";
  let text = `${formatCount(result.packages.length)} package${result.packages.length === 1 ? "" : "s"} installed`;
  const updates = updateCountFor(current);
  if (updates > 0) text += ` · ${formatCount(updates)} update${updates === 1 ? "" : "s"}`;
  return text;
});

const updatesBarText = computed(() => {
  if (checkingUpdates()) return "Checking for updates…";
  if (!updatesCheckedAt()) return "Updates not checked";
  if (managerCount() === 0) return "No managers installed";
  const count = updateCount();
  const failed = failedCheckNames();
  if (count > 0) {
    let text = `${formatCount(count)} update${count === 1 ? "" : "s"} available`;
    if (failed.length > 0) text += " · some checks failed";
    else if (uncheckedManagers().length > 0) text += ` · ${uncheckedManagers().length} manager${uncheckedManagers().length === 1 ? "" : "s"} not checked`;
    return text;
  }
  if (failed.length > 0) {
    return `Some update checks failed${failed.length > 0 ? `: ${failed.join(", ")}` : ""}`;
  }
  if (uncheckedManagers().length > 0 && checkedManagers().length === 0) {
    return "No update checks available for the installed managers";
  }
  if (uncheckedManagers().length > 0) {
    return `All checked packages are up to date · ${uncheckedManagers().length} manager${uncheckedManagers().length === 1 ? "" : "s"} not checked`;
  }
  return "All packages are up to date";
});

const updatesBarColor = computed(() => {
  if (checkingUpdates()) return "#D97706";
  if (!updatesCheckedAt()) return "#8E8E93";
  if (updateCount() > 0) return "#D97706";
  if (checksFailed()) return "#DC2626";
  if (checkedManagers().length === 0) return "#8E8E93";
  return "#16A34A";
});

interface EmptyState {
  title: string;
  body: string;
  action?: "clear" | "all" | "check";
}

const emptyState = computed<EmptyState>(() => {
  const current = filter();
  const text = query().trim();
  if (text) {
    return {
      title: current === "updates" ? `No updates match “${text}”` : `No packages match “${text}”`,
      body: "Try another package name, binary, description, or manager.",
      action: "clear",
    };
  }

  if (current === "updates") {
    if (checkingUpdates()) {
      return {
        title: "Checking for updates",
        body: "Reading the latest versions from Homebrew, npm, pnpm, RubyGems and Composer.",
      };
    }
    if (!updatesCheckedAt()) {
      return {
        title: "Updates not checked",
        body: "Check your managers to see which installed packages have newer versions.",
        action: "check",
      };
    }
    const count = updateCount();
    if (count > 0) {
      return {
        title: "No matching updates",
        body: "Try another package name or clear the search.",
        action: "clear",
      };
    }
    if (checksFailed()) {
      const failed = failedCheckNames();
      const firstError = Object.values(checkErrors())[0];
      return {
        title: "No updates found",
        body: `Some managers could not be checked${failed.length > 0 ? `: ${failed.join(", ")}` : ""}.${firstError ? ` ${firstError}` : ""} Use Check Again to retry.`,
        action: "check",
      };
    }
    const unchecked = uncheckedManagers();
    if (unchecked.length > 0 && checkedManagers().length === 0) {
      return {
        title: "No update checks available",
        body: `Update checks are not available for ${unchecked.join(", ")}. Their inspector still offers a direct upgrade to the latest version.`,
        action: "check",
      };
    }
    if (unchecked.length > 0) {
      return {
        title: "Everything checked is up to date",
        body: `No newer versions were found. Update checks are not available for ${unchecked.join(", ")}.`,
        action: "check",
      };
    }
    return {
      title: "Everything is up to date",
      body: "No newer versions were found for your installed packages.",
      action: "check",
    };
  }

  if (current !== "all") {
    const meta = MANAGER_BY_ID[current];
    const result = (scanResults() ?? []).find((entry) => entry.manager === current);
    if (result?.status === "missing") {
      return {
        title: `${meta.name} is not installed`,
        body: `The ${meta.name} command was not found on your PATH. Install it, then refresh.`,
        action: "all",
      };
    }
    if (result?.status === "error") {
      return {
        title: `Could not read ${meta.name}`,
        body: result.error ?? "The package manager exited with an error.",
        action: "all",
      };
    }
    return {
      title: `No ${meta.name} packages`,
      body: result?.note ?? "Nothing is installed globally with this manager yet.",
      action: "all",
    };
  }

  const scanned = scanResults() ?? [];
  const found = scanned.filter((result) => result.status === "ok");
  if (scanned.length > 0 && found.length === 0) {
    if (scanned.some((result) => result.status === "error")) {
      return {
        title: "Couldn't read your package managers",
        body: "The managers responded with errors. The details above say what happened; refresh to try again.",
      };
    }
    return {
      title: "No package managers found",
      body: "Homebrew, npm, pnpm, Yarn, Cargo, pipx, RubyGems, Go, Composer and .NET were not detected on this Mac.",
    };
  }
  return {
    title: "No packages found",
    body: "Your managers are available, but no global packages are installed yet.",
  };
});

const updateFooterText = computed(() => {
  if (checkingUpdates()) return "Checking for updates…";
  if (!updatesCheckedAt()) return "Updates not checked";
  if (managerCount() === 0) return "No managers installed";
  const count = updateCount();
  if (count > 0) {
    return `${formatCount(count)} update${count === 1 ? "" : "s"} available${checksFailed() ? " · some checks failed" : ""}`;
  }
  if (checksFailed()) return "Some update checks failed";
  if (checkedManagers().length === 0 && uncheckedManagers().length > 0) return "No update checks available";
  return "All packages up to date";
});

const updateFooterColor = computed(() => {
  if (checkingUpdates()) return "#F59E0B";
  if (!updatesCheckedAt()) return "#A1A1AA";
  if (updateCount() > 0) return "#D97706";
  if (checksFailed()) return "#DC2626";
  if (checkedManagers().length === 0 && uncheckedManagers().length > 0) return "#A1A1AA";
  return "#22C55E";
});

function statusFor(id: Filter): NavStatus {
  if (id === "all" || id === "updates") return scanResults() ? "ok" : "loading";
  const result = (scanResults() ?? []).find((entry) => entry.manager === id);
  return result?.status ?? "loading";
}

function countFor(id: Filter): string {
  if (id === "all") return scanResults() ? formatCount(totalCount()) : "…";
  if (id === "updates") {
    if (checkingUpdates() && !updatesCheckedAt()) return "…";
    if (!updatesCheckedAt()) return "—";
    if (updateCount() > 0) return formatCount(updateCount());
    if (checksFailed()) return "!";
    if (checkedManagers().length === 0 && uncheckedManagers().length > 0) return "—";
    return "0";
  }
  const result = (scanResults() ?? []).find((entry) => entry.manager === id);
  if (!result) return "…";
  if (result.status === "missing") return "—";
  if (result.status === "error") return "!";
  return formatCount(result.packages.length);
}

function rowKey(row: Row): string {
  return row.kind === "section" ? `section:${row.manager}` : `package:${row.id}`;
}

function managerLine(pkg: PackageItem): string {
  const meta = MANAGER_BY_ID[pkg.manager];
  return meta.name.toLowerCase() === pkg.kind.toLowerCase() ? meta.name : `${meta.name} · ${pkg.kind}`;
}

function subtitleFor(pkg: PackageItem): string {
  if (pkg.description) return pkg.description;
  if (pkg.binaries && pkg.binaries.length > 0) return `Binaries: ${pkg.binaries.join(", ")}`;
  if (pkg.displayName) return pkg.displayName;
  if (pkg.location) return shortHome(pkg.location);
  return "No description";
}

function managerBarText(): string {
  const current = filter();
  if (current === "all" || current === "updates") return "";
  const meta = MANAGER_BY_ID[current];
  const result = (scanResults() ?? []).find((entry) => entry.manager === current);
  if (!result) return "Scanning…";
  if (result.status === "missing") return `${meta.name} is not installed`;
  if (result.status === "error") return `Could not read ${meta.name}`;
  if (managerUpdating(current)) return `Updating ${meta.name} itself…`;
  if (result.note && result.packages.length === 0) return result.note;
  const count = result.packages.length;
  const updates = updateCountFor(current);
  const state = checkStateFor(current);
  let text = `${formatCount(count)} package${count === 1 ? "" : "s"}`;
  if (state === "checking") text += " · checking for updates…";
  else if (state === "unsupported") text += " · update check not available";
  else if (state === "error") return `Update check failed: ${checkErrors()[current] ?? "unknown error"}`;
  else if (state === "idle") text += " · updates not checked";
  else if (updates > 0) text += ` · ${formatCount(updates)} update${updates === 1 ? "" : "s"} available`;
  else text += " · up to date";
  return text;
}

function managerBarColor(): string {
  const current = filter();
  if (current === "all" || current === "updates") return "#8E8E93";
  const result = (scanResults() ?? []).find((entry) => entry.manager === current);
  if (!result) return "#8E8E93";
  if (result.status === "missing") return "#A1A1AA";
  if (result.status === "error") return "#DC2626";
  if (managerUpdating(current)) return "#D97706";
  const state = checkStateFor(current);
  if (state === "checking") return "#D97706";
  if (state === "error") return "#DC2626";
  if (updateCountFor(current) > 0) return "#D97706";
  if (state === "unsupported" || state === "idle") return "#8E8E93";
  return "#16A34A";
}

/* -------------------------------------------------------------------------- */
/* Actions                                                                    */
/* -------------------------------------------------------------------------- */

async function runConfirmed(action: ActionSpec, description?: string, target?: ActivityTarget) {
  if (isBusy()) return;
  let answer: { action?: string | null } | null = null;
  try {
    answer = await AlertDialog.show({
      title: `${action.label}?`,
      description: description ?? action.description,
      actions: [
        { id: "cancel", label: "Cancel", role: "cancel" },
        { id: "update", label: "Update", role: "default" },
      ],
    });
  } catch {
    return;
  }
  if (answer.action !== "update") return;

  if (successTimer !== null) {
    clearTimeout(successTimer);
    successTimer = null;
  }
  const subject = action.label.startsWith("Update ") ? action.label.slice(7) : action.label;
  const managerName = target ? MANAGER_BY_ID[target.manager].name : subject;
  const runningTitle =
    target?.kind === "package"
      ? `Updating ${target.packageName} via ${managerName}…`
      : target?.kind === "manager"
        ? `Updating ${managerName} itself…`
        : `Updating ${subject}…`;
  const successTitle =
    target?.kind === "package"
      ? `${target.packageName} updated via ${managerName}`
      : target?.kind === "manager"
        ? `${managerName} updated`
        : `${subject} updated`;
  const failureTitle =
    target?.kind === "package"
      ? `Couldn't update ${target.packageName}`
      : target?.kind === "manager"
        ? `Couldn't update ${managerName} itself`
        : `${action.label} failed`;

  activity.set({
    status: "running",
    title: runningTitle,
    detail: description ?? action.description,
    target,
  });

  const result = await runAction(action);
  if (result.ok) {
    activity.set({
      status: "success",
      title: successTitle,
      detail: result.output,
      target,
    });
    const scanned = await refreshPackages();
    if (scanned) queueUpdateCheck(true);
    successTimer = setTimeout(() => {
      if (activity()?.status === "success") activity.set(null);
      successTimer = null;
    }, 6000);
  } else {
    activity.set({
      status: "error",
      title: failureTitle,
      detail: result.output,
      target,
    });
  }
}

function updatePackage(pkg: PackageItem) {
  const action = packageAction(pkg);
  if (!action) return;
  const latest = latestFor(pkg);
  const description = latest
    ? `${action.description} Latest version: ${latest}.`
    : action.description;
  void runConfirmed(action, description, {
    kind: "package",
    manager: pkg.manager,
    packageId: pkg.id,
    packageName: pkg.name,
  });
}

/** Homebrew-managed pnpm/Yarn should be upgraded through Homebrew. */
function effectiveManagerAction(manager: ManagerId): ActionSpec | null {
  if (manager === "pnpm" || manager === "yarn") {
    const name = MANAGER_BY_ID[manager].name.toLowerCase();
    const brew = (scanResults() ?? []).find((entry) => entry.manager === "brew");
    const formula = brew?.packages.find((pkg) => pkg.kind === "Formula" && pkg.name === name);
    if (formula) {
      return {
        label: `Update ${MANAGER_BY_ID[manager].name}`,
        description: `Upgrades ${MANAGER_BY_ID[manager].name} with Homebrew, since it is installed from Homebrew.`,
        script: 'brew update && brew upgrade "$1"',
        args: [formula.name],
        timeoutMs: 900000,
      };
    }
  }
  return managerAction(manager);
}

function updateManager(manager: ManagerId) {
  const action = effectiveManagerAction(manager);
  if (action) void runConfirmed(action, undefined, { kind: "manager", manager });
}

function helpKey(pkg: PackageItem): string {
  return `${pkg.id}@${pkg.version}`;
}

async function loadHelp(pkg: PackageItem, key: string, candidates: string[]) {
  const result = await fetchHelp(candidates);
  helpCache.update((cache) => ({ ...cache, [key]: result }));
}

function retryHelp(pkg: PackageItem) {
  const key = helpKey(pkg);
  helpCache.update((cache) => {
    const next = { ...cache };
    delete next[key];
    return next;
  });
}

function previewHelp(text: string): string {
  const lines = text.split("\n");
  if (lines.length <= 12) return text;
  return `${lines.slice(0, 12).join("\n")}\n…`;
}

function toggleHelpExpanded(key: string) {
  expandedHelp.update((state) => ({ ...state, [key]: !state[key] }));
}

async function openLocation(path: string) {
  try {
    const result = await runShell(
      'case "$1" in *.app|*.app/) /usr/bin/open -R "$1";; *) if [ -d "$1" ]; then /usr/bin/open "$1"; else /usr/bin/open -R "$1"; fi;; esac',
      [path],
      15000,
    );
    if (result.code !== 0) {
      activity.set({
        status: "error",
        title: "Couldn't open location",
        detail: result.stderr || `open exited with code ${result.code}`,
      });
    }
  } catch (error) {
    activity.set({
      status: "error",
      title: "Couldn't open location",
      detail: errorText(error),
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Small pieces                                                               */
/* -------------------------------------------------------------------------- */

function BrandMark(props: { size?: number }) {
  const size = props.size ?? 20;
  const tile = size <= 22 ? 4 : 6;
  const gap = size <= 22 ? 1.5 : 2;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size <= 22 ? 5 : 8,
        backgroundColor: "#1C1C1F",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <View style={{ width: tile * 2 + gap, height: tile * 2 + gap, flexDirection: "row", flexWrap: "wrap", gap }}>
        {[0, 1, 2, 3].map((index) => (
          <View
            style={{
              width: tile,
              height: tile,
              borderRadius: tile * 0.25,
              backgroundColor: "#FFFFFF",
              opacity: index === 3 ? 0.55 : 1,
            }}
          />
        ))}
      </View>
    </View>
  );
}

function ManagerBadge(props: { manager: () => ManagerMeta; size?: number }) {
  const size = props.size ?? 30;
  const meta = () => props.manager();
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.28),
        backgroundColor: meta().color,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <Text
        style={{
          color: "#FFFFFF",
          fontSize: size <= 20 ? 7.5 : size <= 26 ? 9 : 10,
          fontWeight: "700",
          letterSpacing: -0.2,
        }}
      >
        {meta().short}
      </Text>
    </View>
  );
}

function AllBadge(props: { size?: number }) {
  const size = props.size ?? 18;
  const cell = size <= 20 ? 3 : 5;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: 5,
        backgroundColor: "rgba(120,120,128,0.18)",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <View style={{ width: cell * 2 + 2, height: cell * 2 + 2, flexDirection: "row", flexWrap: "wrap", gap: 2 }}>
        {[0, 1, 2, 3].map((index) => (
          <View style={{ width: cell, height: cell, borderRadius: 1, backgroundColor: "#8E8E93" }} />
        ))}
      </View>
    </View>
  );
}

function UpdatesBadge(props: { size?: number }) {
  const size = props.size ?? 18;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.28),
        backgroundColor: "rgba(217,119,6,0.16)",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <Text style={{ fontSize: size <= 20 ? 11 : 17, fontWeight: "700", color: "#D97706" }}>↑</Text>
    </View>
  );
}

function TrafficLight(props: { color: string; label: string; onPress: () => void }) {
  return (
    <View
      role="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      hoverStyle={{ backgroundColor: "rgba(120,120,128,0.16)" }}
      style={{ width: 18, height: 18, borderRadius: 9, alignItems: "center", justifyContent: "center" }}
    >
      <View
        style={{
          width: 12,
          height: 12,
          borderRadius: 6,
          backgroundColor: props.color,
          borderWidth: 0.5,
          borderColor: "rgba(0,0,0,0.14)",
        }}
      />
    </View>
  );
}

function toggleZoom(win: WindowRef) {
  const state = win.state();
  win.setMode(state?.mode === "maximized" ? "normal" : "maximized");
}

function ThemeSwitch() {
  return (
    <View
      style={{
        height: 22,
        flexDirection: "row",
        alignItems: "center",
        padding: 2,
        borderRadius: 11,
        backgroundColor: "rgba(120,120,128,0.12)",
        gap: 1,
      }}
    >
      <Each of={THEME_OPTIONS} key={(option) => option.id}>
        {(option) => (
          <View
            role="button"
            accessibilityLabel={`${option().label} theme`}
            accessibilityState={{ selected: themePreference() === option().id }}
            onPress={() => themePreference.set(option().id)}
            hoverStyle={{ backgroundColor: "rgba(120,120,128,0.16)" }}
            style={{
              width: 24,
              height: 18,
              borderRadius: 9,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor:
                themePreference() === option().id ? "rgba(120,120,128,0.22)" : "transparent",
            }}
          >
            <Text
              class={themePreference() === option().id ? "text-foreground" : "text-muted-foreground"}
              style={{ fontSize: 12, fontWeight: "600", lineHeight: 14 }}
            >
              {option().icon}
            </Text>
          </View>
        )}
      </Each>
    </View>
  );
}

function UpdateStatusPill() {
  const running = () => {
    const current = activity();
    if (current?.status !== "running") return null;
    if (current.target?.kind === "package") return `Updating ${current.target.packageName}…`;
    if (current.target?.kind === "manager") {
      return `Updating ${MANAGER_BY_ID[current.target.manager].name}…`;
    }
    return "Updating…";
  };
  const visible = () => running() !== null || checkingUpdates() || updatesCheckedAt() !== null;
  const text = () => {
    const active = running();
    if (active) return active;
    if (checkingUpdates()) return "Checking…";
    const count = updateCount();
    if (count > 0) return `${formatCount(count)} update${count === 1 ? "" : "s"}`;
    if (checksFailed()) return "Check failed";
    if (managerCount() === 0) return "No managers";
    if (checkedManagers().length === 0 && uncheckedManagers().length > 0) return "No checks";
    return "Up to date";
  };
  const foreground = () => {
    if (running() || checkingUpdates() || updateCount() > 0) return amberInk();
    if (checksFailed()) return redInk();
    if (checkedManagers().length === 0) return mutedInk();
    return greenInk();
  };
  const background = () => {
    if (running() || checkingUpdates() || updateCount() > 0) return "rgba(217,119,6,0.14)";
    if (checksFailed()) return "rgba(220,38,38,0.12)";
    if (checkedManagers().length === 0) return "rgba(120,120,128,0.12)";
    return "rgba(22,163,74,0.12)";
  };
  return (
    <If when={visible()}>
      <View
        role="button"
        accessibilityLabel="Show updates"
        onPress={() => {
          filter.set("updates");
          selectedId.set(null);
        }}
        style={{
          height: 22,
          paddingHorizontal: 9,
          borderRadius: 11,
          backgroundColor: background(),
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ fontSize: 10.5, fontWeight: "600", color: foreground(), numberOfLines: 1 }}>
          {text()}
        </Text>
      </View>
    </If>
  );
}

function TitleBar(props: { win: WindowRef }) {
  return (
    <View
      class="bg-sidebar border-b border-sidebar-border"
      desktop={{ windowDrag: true }}
      style={{ height: 44, flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 14 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
        <TrafficLight color="#FF5F57" label="Close window" onPress={() => props.win.close()} />
        <TrafficLight color="#FEBC2E" label="Minimize window" onPress={() => props.win.minimize()} />
        <TrafficLight color="#28C840" label="Zoom window" onPress={() => toggleZoom(props.win)} />
      </View>
      <View style={{ width: 1, height: 15, backgroundColor: "rgba(120,120,128,0.28)", marginHorizontal: 4 }} />
      <BrandMark size={20} />
      <Text class="text-sidebar-foreground" style={{ fontSize: 12.5, fontWeight: "600", numberOfLines: 1 }}>
        Package Viewer
      </Text>
      <View style={{ flex: 1 }} />
      <ThemeSwitch />
      <UpdateStatusPill />
    </View>
  );
}

function NavRow(props: { id: Filter; label: string; manager?: ManagerMeta }) {
  const isUpdates = props.id === "updates";
  const missing = () => props.manager !== undefined && statusFor(props.id) === "missing";
  const managerUpdates = () => (props.manager ? updateCountFor(props.manager.id) : 0);

  return (
    <View
      role="button"
      testID={`nav:${props.id}`}
      accessibilityLabel={`Show ${props.label}`}
      onPress={() => {
        filter.set(props.id);
        selectedId.set(null);
      }}
      class="mx-2 rounded-md hover:bg-sidebar-accent active:opacity-80"
      classList={{
        "bg-sidebar-accent": filter() === props.id,
        "opacity-50": missing(),
      }}
      style={{ height: 32, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 7 }}
    >
      {props.manager ? (
        <ManagerBadge manager={() => props.manager!} size={18} />
      ) : isUpdates ? (
        <UpdatesBadge size={18} />
      ) : (
        <AllBadge size={18} />
      )}
      <Text
        class={filter() === props.id ? "text-sidebar-accent-foreground" : "text-sidebar-foreground"}
        style={{
          flex: 1,
          fontSize: 12.5,
          fontWeight: filter() === props.id ? "600" : "400",
          numberOfLines: 1,
        }}
      >
        {props.label}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <If when={props.manager !== undefined && checkStateFor(props.manager.id) === "error"}>
          <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: "#DC2626" }} />
        </If>
        <If when={missing() === false && managerUpdates() > 0}>
          <View
            style={{
              minWidth: 14,
              height: 14,
              borderRadius: 4,
              backgroundColor: "rgba(217,119,6,0.16)",
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: 3,
            }}
          >
            <Text style={{ fontSize: 9, fontWeight: "700", color: amberInk() }}>{managerUpdates()}</Text>
          </View>
        </If>
        <Text
          class="text-muted-foreground"
          style={{ fontSize: 10.5, fontVariant: ["tabular-nums"], textAlign: "right" }}
        >
          {countFor(props.id)}
        </Text>
      </View>
    </View>
  );
}

const footerScanColor = computed(() => {
  if (loading() || !scanResults()) return "#F59E0B";
  if ((scanResults() ?? []).some((result) => result.status === "error")) return "#DC2626";
  return "#22C55E";
});

function SidebarFooter() {
  return (
    <View class="border-t border-sidebar-border" style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 3 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: footerScanColor() }} />
        <Text class="text-muted-foreground" style={{ fontSize: 10.5, numberOfLines: 1 }}>
          {loading()
            ? "Scanning…"
            : updatedAt()
              ? `Updated ${formatTime(updatedAt()!)}`
              : "Not scanned"}
        </Text>
      </View>
      <Text class="text-muted-foreground" style={{ fontSize: 10.5, numberOfLines: 1 }}>
        {`${formatCount(totalCount())} packages · ${managerCount()} of ${MANAGERS.length} managers`}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: updateFooterColor() }} />
        <Text class="text-muted-foreground" style={{ fontSize: 10.5, numberOfLines: 1 }}>
          {updateFooterText()}
        </Text>
      </View>
    </View>
  );
}

function Sidebar() {
  return (
    <View class="bg-sidebar border-r border-sidebar-border" style={{ width: 232, flexDirection: "column" }}>
      <View style={{ paddingHorizontal: 15, paddingTop: 14, paddingBottom: 6 }}>
        <Text class="text-muted-foreground" style={{ fontSize: 9.5, fontWeight: "700", letterSpacing: 0.7 }}>
          PACKAGE MANAGERS
        </Text>
      </View>

      <View style={{ gap: 2 }}>
        <NavRow id="all" label="All Packages" />
        <NavRow id="updates" label="Updates" />
        <Each of={orderedManagers()} key={(manager) => manager.id}>
          {(manager) => <NavRow id={manager().id} label={manager().name} manager={manager()} />}
        </Each>
      </View>

      <View style={{ flex: 1 }} />
      <SidebarFooter />
    </View>
  );
}

function Header() {
  return (
    <View
      class="border-b border-border"
      style={{ height: 58, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16 }}
    >
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text class="text-foreground" style={{ fontSize: 15, fontWeight: "600", numberOfLines: 1 }}>
          {headerTitle()}
        </Text>
        <Text class="text-muted-foreground" style={{ fontSize: 10.5, numberOfLines: 1 }}>
          {headerSubtitle()}
        </Text>
      </View>

      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 170, minWidth: 120, maxWidth: 260 }}>
        <Input
          testID="search"
          ref={(node) => {
            searchInput = node;
          }}
          value={query()}
          onChange={({ value }) => {
            query.set(value);
            selectedId.set(null);
          }}
          placeholder={filter() === "updates" ? "Search updates" : "Search packages"}
          class="rounded-lg border border-border bg-card text-foreground placeholder:text-muted-foreground"
          style={{ height: 30, fontSize: 12.5, paddingHorizontal: 10 }}
        />
      </View>

      <View
        role="button"
        testID="refresh"
        accessibilityLabel="Refresh installed packages"
        disabled={refreshing() || isBusy()}
        onPress={() => {
          void refreshPackages();
        }}
        class="rounded-lg border border-border bg-card hover:bg-muted active:opacity-75"
        classList={{ "opacity-60": refreshing() || isBusy() }}
        style={{ width: 92, height: 30, alignItems: "center", justifyContent: "center" }}
      >
        <Text class="text-foreground" style={{ fontSize: 11.5, fontWeight: "500", numberOfLines: 1 }}>
          {refreshing() ? "Refreshing…" : "Refresh"}
        </Text>
      </View>
    </View>
  );
}

function BarButton(props: { label: string; onPress: () => void; disabled?: () => boolean }) {
  const disabled = () => props.disabled?.() ?? false;
  return (
    <View
      role="button"
      disabled={disabled()}
      onPress={() => {
        if (!disabled()) props.onPress();
      }}
      class="rounded-md border border-border bg-card hover:bg-muted active:opacity-75"
      classList={{ "opacity-50": disabled() }}
      style={{ height: 24, paddingHorizontal: 9, alignItems: "center", justifyContent: "center", flexShrink: 0 }}
    >
      <Text class="text-foreground" style={{ fontSize: 10.5, fontWeight: "500", numberOfLines: 1 }}>
        {props.label}
      </Text>
    </View>
  );
}

function ManagerBarManager() {
  const manager = () => {
    const current = filter();
    return current === "all" || current === "updates" ? null : MANAGER_BY_ID[current];
  };
  const result = () => {
    const meta = manager();
    return meta ? (scanResults() ?? []).find((entry) => entry.manager === meta.id) : undefined;
  };
  const action = () => {
    const meta = manager();
    return meta ? effectiveManagerAction(meta.id) : null;
  };
  const checkable = () => {
    const meta = manager();
    return meta !== null && result()?.status === "ok" && supportsUpdateCheck(meta.id);
  };
  const updating = () => {
    const meta = manager();
    return meta !== null && managerUpdating(meta.id);
  };

  return (
    <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
      <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 7, minWidth: 0 }}>
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: managerBarColor() }} />
        <Text class="text-muted-foreground" style={{ fontSize: 10.5, numberOfLines: 1 }}>
          {managerBarText()}
        </Text>
      </View>

      <If when={checkable()}>
        <BarButton
          label="Check"
          onPress={() => {
            queueUpdateCheck(true);
          }}
          disabled={() => checkingUpdates() || isBusy()}
        />
      </If>

      <If when={action()}>
        <View
          role="button"
          disabled={isBusy() || checkingUpdates()}
          onPress={() => {
            const meta = manager();
            if (meta) updateManager(meta.id);
          }}
          class="rounded-md border border-border bg-card hover:bg-muted active:opacity-75"
          classList={{ "opacity-60": checkingUpdates() }}
          style={{ height: 24, paddingHorizontal: 9, alignItems: "center", justifyContent: "center", flexShrink: 0 }}
        >
          <Text class="text-foreground" style={{ fontSize: 10.5, fontWeight: "500", numberOfLines: 1 }}>
            {updating() ? "Updating…" : (action()?.label ?? "")}
          </Text>
        </View>
      </If>
    </View>
  );
}

function ManagerBar() {
  return (
    <View
      class="border-b border-border bg-background"
      style={{ height: 36, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16 }}
    >
      <If when={filter() === "updates"} else={<ManagerBarManager />}>
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 7, minWidth: 0 }}>
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: updatesBarColor() }} />
            <Text class="text-muted-foreground" style={{ fontSize: 10.5, numberOfLines: 1 }}>
              {updatesBarText()}
            </Text>
          </View>
          <BarButton
            label="Check Again"
            onPress={() => {
              queueUpdateCheck(true);
            }}
            disabled={() => checkingUpdates() || isBusy()}
          />
        </View>
      </If>
    </View>
  );
}

function ActivityBanner() {
  return (
    <If when={activity()}>
      {(state) => (
        <View
          class="border-b border-border"
          style={{
            paddingHorizontal: 16,
            paddingVertical: 8,
            gap: 2,
            backgroundColor:
              state().status === "success"
                ? "rgba(22,163,74,0.07)"
                : state().status === "error"
                  ? "rgba(220,38,38,0.07)"
                  : "rgba(217,119,6,0.07)",
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                backgroundColor:
                  state().status === "success" ? "#16A34A" : state().status === "error" ? "#DC2626" : "#D97706",
              }}
            />
            <Text class="text-foreground" style={{ flex: 1, fontSize: 11, fontWeight: "600", numberOfLines: 1 }}>
              {state().title}
            </Text>
            <If when={state().status !== "running"}>
              <View
                role="button"
                accessibilityLabel="Dismiss"
                onPress={() => activity.set(null)}
                class="rounded-md hover:bg-muted"
                style={{ width: 20, height: 20, alignItems: "center", justifyContent: "center" }}
              >
                <Text class="text-muted-foreground" style={{ fontSize: 14 }}>
                  ×
                </Text>
              </View>
            </If>
          </View>
          <If when={state().detail}>
            <Text
              class="text-muted-foreground"
              style={{
                fontSize: 10,
                fontFamily: state().status === "error" ? "Menlo" : undefined,
                lineHeight: 14,
                numberOfLines: 6,
              }}
            >
              {state().detail}
            </Text>
          </If>
        </View>
      )}
    </If>
  );
}

function IssueBanner() {
  return (
    <If when={(scanResults() ?? []).some((result) => result.status === "error")}>
      <View class="border-b border-border bg-muted" style={{ paddingHorizontal: 16, paddingVertical: 7, gap: 1 }}>
        <Text class="text-foreground" style={{ fontSize: 10.5, fontWeight: "600" }}>
          Some managers could not be read
        </Text>
        <Each
          of={(scanResults() ?? []).filter((result) => result.status === "error")}
          key={(result) => result.manager}
        >
          {(result) => (
            <Text class="text-muted-foreground" style={{ fontSize: 10, numberOfLines: 1 }}>
              {`${MANAGER_BY_ID[result().manager].name}: ${result().error ?? "unknown error"}`}
            </Text>
          )}
        </Each>
      </View>
    </If>
  );
}

function SectionHeader(props: { row: () => Row }) {
  const section = () => {
    const row = props.row();
    return row.kind === "section" ? row : null;
  };
  const meta = () => {
    const value = section();
    return value ? MANAGER_BY_ID[value.manager] : MANAGER_BY_ID.brew;
  };
  const updates = () => section()?.updates ?? 0;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 7,
        paddingTop: 14,
        paddingBottom: 6,
        paddingHorizontal: 9,
      }}
    >
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: meta().color, flexShrink: 0 }} />
      <Text class="text-muted-foreground" style={{ fontSize: 9.5, fontWeight: "700", letterSpacing: 0.7 }}>
        {meta().name.toUpperCase()}
      </Text>
      <Text class="text-muted-foreground" style={{ fontSize: 9.5, fontVariant: ["tabular-nums"] }}>
        {section()?.count ?? 0}
      </Text>
      <If when={updates() > 0}>
        <View
          style={{
            borderRadius: 4,
            paddingHorizontal: 5,
            paddingVertical: 1,
            backgroundColor: "rgba(217,119,6,0.14)",
          }}
        >
          <Text style={{ fontSize: 9, fontWeight: "700", color: amberInk() }}>
            {`${updates()} update${updates() === 1 ? "" : "s"}`}
          </Text>
        </View>
      </If>
      <View class="bg-border" style={{ flex: 1, height: 1, marginLeft: 3 }} />
    </View>
  );
}

function PackageRowView(props: { row: () => Row }) {
  const pkg = () => {
    const row = props.row();
    return row.kind === "package" ? row.pkg : null;
  };
  const meta = () => {
    const value = pkg();
    return value ? MANAGER_BY_ID[value.manager] : MANAGER_BY_ID.brew;
  };
  const latest = () => {
    const value = pkg();
    return value ? latestFor(value) : undefined;
  };
  const selected = () => {
    const value = pkg();
    return value !== null && selectedId() === value.id;
  };
  const updating = () => packageUpdating(pkg());

  return (
    <View
      role="button"
      testID={`pkg:${pkg()?.id ?? ""}`}
      accessibilityLabel={
        pkg()
          ? `${pkg()!.name}, version ${pkg()!.version}, from ${meta().name}${updating() ? ", updating" : ""}`
          : ""
      }
      onPress={() => {
        const value = pkg();
        if (!value) return;
        selectedId.set(selectedId() === value.id ? null : value.id);
      }}
      class="rounded-lg hover:bg-muted active:bg-accent"
      classList={{ "bg-accent": selected() }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 11,
        paddingHorizontal: 10,
        paddingVertical: 8,
        minHeight: 52,
      }}
    >
      <ManagerBadge manager={meta} size={30} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
          <Text
            class="text-foreground"
            style={{ fontSize: 13, fontWeight: "600", numberOfLines: 1, flexShrink: 1 }}
          >
            {pkg()?.name ?? ""}
          </Text>
          <View
            style={{
              borderRadius: 4,
              paddingHorizontal: 5,
              paddingVertical: 1,
              backgroundColor: "rgba(120,120,128,0.12)",
              flexShrink: 0,
            }}
          >
            <Text class="text-muted-foreground" style={{ fontSize: 10, fontFamily: "Menlo", numberOfLines: 1 }}>
              {pkg()?.version ?? ""}
            </Text>
          </View>
          <If when={updating()}>
            <View
              style={{
                borderRadius: 4,
                paddingHorizontal: 5,
                paddingVertical: 1,
                backgroundColor: "rgba(217,119,6,0.14)",
                flexShrink: 0,
              }}
            >
              <Text
                style={{
                  fontSize: 9.5,
                  fontWeight: "600",
                  color: amberInk(),
                  numberOfLines: 1,
                }}
              >
                Updating…
              </Text>
            </View>
          </If>
          <If when={!updating() && latest()}>
            {(version) => (
              <View
                style={{
                  borderRadius: 4,
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                  backgroundColor: "rgba(217,119,6,0.14)",
                  flexShrink: 0,
                }}
              >
                <Text
                  style={{
                    fontSize: 9.5,
                    fontWeight: "600",
                    color: amberInk(),
                    fontFamily: "Menlo",
                    numberOfLines: 1,
                  }}
                >
                  {`↑ ${version()}`}
                </Text>
              </View>
            )}
          </If>
        </View>
        <Text class="text-muted-foreground" style={{ fontSize: 11.5, numberOfLines: 1 }}>
          {pkg() ? subtitleFor(pkg()!) : ""}
        </Text>
      </View>
      <Text
        class="text-muted-foreground"
        style={{ fontSize: 9.5, fontWeight: "600", letterSpacing: 0.4, flexShrink: 0 }}
      >
        {(pkg()?.kind ?? "").toUpperCase()}
      </Text>
    </View>
  );
}

function RowView(props: { row: () => Row }) {
  return (
    <If when={props.row().kind === "section"} else={<PackageRowView row={props.row} />}>
      <SectionHeader row={props.row} />
    </If>
  );
}

function LoadingState() {
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 9, padding: 30 }}>
      <AllBadge size={34} />
      <Text class="text-foreground" style={{ fontSize: 13.5, fontWeight: "600" }}>
        Scanning installed packages
      </Text>
      <Text
        class="text-muted-foreground"
        style={{ fontSize: 11, textAlign: "center", maxWidth: 440, lineHeight: 16 }}
      >
        Reading Homebrew, npm, pnpm, Yarn, Cargo, pipx, RubyGems, Go, Composer and .NET from your login shell.
      </Text>
    </View>
  );
}

function EmptyView() {
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 8, padding: 30 }}>
      <If when={filter() === "updates"} else={<AllBadge size={34} />}>
        <UpdatesBadge size={34} />
      </If>
      <Text
        class="text-foreground"
        style={{ fontSize: 13.5, fontWeight: "600", textAlign: "center", numberOfLines: 2 }}
      >
        {emptyState().title}
      </Text>
      <Text
        class="text-muted-foreground"
        style={{ fontSize: 11, textAlign: "center", maxWidth: 420, lineHeight: 16, numberOfLines: 4 }}
      >
        {emptyState().body}
      </Text>
      <If when={emptyState().action === "clear"}>
        <View
          role="button"
          onPress={() => {
            query.set("");
            searchInput?.focus();
          }}
          class="rounded-md border border-border bg-card hover:bg-muted"
          style={{ height: 28, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", marginTop: 2 }}
        >
          <Text class="text-foreground" style={{ fontSize: 11.5 }}>
            Clear search
          </Text>
        </View>
      </If>
      <If when={emptyState().action === "all"}>
        <View
          role="button"
          onPress={() => {
            filter.set("all");
            selectedId.set(null);
          }}
          class="rounded-md border border-border bg-card hover:bg-muted"
          style={{ height: 28, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", marginTop: 2 }}
        >
          <Text class="text-foreground" style={{ fontSize: 11.5 }}>
            Show all packages
          </Text>
        </View>
      </If>
      <If when={emptyState().action === "check"}>
        <View
          role="button"
          disabled={checkingUpdates() || isBusy()}
          onPress={() => {
            queueUpdateCheck(true);
          }}
          class="rounded-md border border-border bg-card hover:bg-muted"
          classList={{ "opacity-50": checkingUpdates() || isBusy() }}
          style={{ height: 28, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", marginTop: 2 }}
        >
          <Text class="text-foreground" style={{ fontSize: 11.5 }}>
            {checkingUpdates() ? "Checking…" : "Check for Updates"}
          </Text>
        </View>
      </If>
    </View>
  );
}

function Content() {
  return (
    <View style={{ flex: 1, minWidth: 0, flexDirection: "column" }}>
      <If when={loading() && !scanResults()}>
        <LoadingState />
      </If>
      <If when={!loading() || scanResults()}>
        <View style={{ flex: 1, minHeight: 0, flexDirection: "column" }}>
          <IssueBanner />
          <View style={{ flex: 1, minHeight: 0 }}>
            <If when={rows().length > 0}>
              <List
                ref={(node) => {
                  listRef = node;
                }}
                testID="packages"
                each={rows()}
                keyExtractor={rowKey}
                estimatedItemSize={56}
                style={{ flex: 1 }}
                contentStyle={{ paddingHorizontal: 12, paddingTop: 2, paddingBottom: 16 }}
              >
                {(row) => <RowView row={row} />}
              </List>
            </If>
            <If when={rows().length === 0}>
              <EmptyView />
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}

function Field(props: { label: string; children: JSX.Element }) {
  return (
    <View style={{ gap: 3 }}>
      <Text class="text-muted-foreground" style={{ fontSize: 9.5, fontWeight: "700", letterSpacing: 0.55 }}>
        {props.label.toUpperCase()}
      </Text>
      {props.children}
    </View>
  );
}

function HelpSection(props: { pkg: () => PackageItem }) {
  const key = () => helpKey(props.pkg());
  const state = () => helpCache()[key()];
  const expanded = () => expandedHelp()[key()] ?? false;
  const visible = () => {
    const value = state();
    return value && value.status !== "none" ? value : null;
  };

  return (
    <If when={visible()}>
      {(value) => (
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text
              class="text-muted-foreground"
              style={{ fontSize: 9.5, fontWeight: "700", letterSpacing: 0.55 }}
            >
              COMMAND HELP
            </Text>
            <If when={value().status === "ok"}>
              <Text
                class="text-muted-foreground"
                style={{ fontSize: 9, fontFamily: "Menlo", numberOfLines: 1 }}
              >
                {`${value().binary} ${value().flag}`}
              </Text>
            </If>
          </View>

          <If when={value().status === "loading"}>
            <Text class="text-muted-foreground" style={{ fontSize: 10.5 }}>
              Reading command help…
            </Text>
          </If>

          <If when={value().status === "error"}>
            <View style={{ gap: 5 }}>
              <Text class="text-muted-foreground" style={{ fontSize: 10.5 }}>
                Help unavailable.
              </Text>
              <View
                role="button"
                onPress={() => retryHelp(props.pkg())}
                class="rounded-md border border-border hover:bg-muted"
                style={{
                  height: 24,
                  paddingHorizontal: 8,
                  alignItems: "center",
                  justifyContent: "center",
                  alignSelf: "flex-start",
                }}
              >
                <Text class="text-foreground" style={{ fontSize: 10.5, fontWeight: "500" }}>
                  Retry
                </Text>
              </View>
            </View>
          </If>

          <If when={value().status === "ok"}>
            <View style={{ gap: 5 }}>
              <View class="bg-muted" style={{ borderRadius: 6, padding: 8 }}>
                <Text
                  class="text-foreground"
                  style={{ fontFamily: "Menlo", fontSize: 9.5, lineHeight: 14 }}
                >
                  {expanded() ? value().text : previewHelp(value().text ?? "")}
                </Text>
              </View>
              <If when={(value().text ?? "").split("\n").length > 12}>
                <View
                  role="button"
                  onPress={() => toggleHelpExpanded(key())}
                  class="rounded-md border border-border hover:bg-muted"
                  style={{
                    height: 24,
                    paddingHorizontal: 8,
                    alignItems: "center",
                    justifyContent: "center",
                    alignSelf: "flex-start",
                  }}
                >
                  <Text class="text-foreground" style={{ fontSize: 10.5, fontWeight: "500" }}>
                    {expanded() ? "Show less" : "Show all"}
                  </Text>
                </View>
              </If>
            </View>
          </If>
        </View>
      )}
    </If>
  );
}

function Inspector(props: { pkg: () => PackageItem }) {
  const pkg = () => props.pkg();
  const latest = () => latestFor(pkg());
  const action = () => packageAction(pkg());
  const updating = () => packageUpdating(pkg());
  const checkState = () => checkStateFor(pkg().manager);

  return (
    <View testID="inspector" class="bg-card border-l border-border" style={{ width: 300, flexDirection: "column" }}>
      <Scroll testID="inspector-scroll" style={{ flex: 1 }} contentInset={{ top: 18, bottom: 20 }}>
        <View style={{ paddingHorizontal: 18, gap: 14 }}>
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
            <ManagerBadge manager={() => MANAGER_BY_ID[pkg().manager]} size={42} />
            <View style={{ flex: 1, minWidth: 0, gap: 3, paddingTop: 1 }}>
              <Text
                class="text-foreground"
                style={{ fontSize: 15.5, fontWeight: "650", numberOfLines: 2, lineHeight: 20 }}
              >
                {pkg().name}
              </Text>
              <Text class="text-muted-foreground" style={{ fontSize: 10.5, numberOfLines: 1 }}>
                {managerLine(pkg())}
              </Text>
            </View>
            <View
              role="button"
              accessibilityLabel="Close details"
              onPress={() => selectedId.set(null)}
              class="rounded-md hover:bg-muted"
              style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}
            >
              <Text class="text-muted-foreground" style={{ fontSize: 16 }}>
                ×
              </Text>
            </View>
          </View>

          <If when={latest()}>
            {(version) => (
              <View
                style={{
                  borderWidth: 1,
                  borderColor: "rgba(217,119,6,0.36)",
                  backgroundColor: "rgba(217,119,6,0.08)",
                  borderRadius: 8,
                  padding: 10,
                  gap: 6,
                }}
              >
                <Text style={{ fontSize: 9.5, fontWeight: "700", letterSpacing: 0.55, color: amberInk() }}>
                  {updating()
                    ? `UPDATING VIA ${MANAGER_BY_ID[pkg().manager].name.toUpperCase()}`
                    : "UPDATE AVAILABLE"}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text class="text-muted-foreground" style={{ fontSize: 11.5, fontFamily: "Menlo" }}>
                    {pkg().version}
                  </Text>
                  <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                    →
                  </Text>
                  <Text class="text-foreground" style={{ fontSize: 11.5, fontFamily: "Menlo", fontWeight: "600" }}>
                    {version()}
                  </Text>
                </View>
                <If when={updating()}>
                  <Text class="text-muted-foreground" style={{ fontSize: 9.5, lineHeight: 14 }}>
                    {`${MANAGER_BY_ID[pkg().manager].name} is upgrading this package.`}
                  </Text>
                </If>
                <If when={action()}>
                  <View
                    role="button"
                    disabled={isBusy() || checkingUpdates()}
                    onPress={() => updatePackage(pkg())}
                    classList={{ "opacity-60": checkingUpdates() }}
                    style={{
                      height: 28,
                      borderRadius: 6,
                      backgroundColor: "#D97706",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Text style={{ fontSize: 11.5, fontWeight: "600", color: "#FFFFFF" }}>
                      {updating() ? "Updating…" : "Update now"}
                    </Text>
                  </View>
                </If>
              </View>
            )}
          </If>

          <If when={!latest() && checkState() === "checking"}>
            <Text class="text-muted-foreground" style={{ fontSize: 10.5 }}>
              Checking for updates…
            </Text>
          </If>
          <If when={!latest() && checkState() === "ok"}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: "#22C55E" }} />
              <Text class="text-muted-foreground" style={{ fontSize: 10.5 }}>
                Up to date
              </Text>
            </View>
          </If>
          <If
            when={
              !latest() &&
              action() &&
              (checkState() === "unsupported" || checkState() === "error" || checkState() === "idle")
            }
          >
            <View style={{ gap: 6 }}>
              <Text class="text-muted-foreground" style={{ fontSize: 10.5, lineHeight: 15 }}>
                {updating()
                  ? `${MANAGER_BY_ID[pkg().manager].name} is upgrading this package.`
                  : checkState() === "error"
                    ? "The update check failed. You can still install the latest version directly."
                    : checkState() === "idle"
                      ? "Updates have not been checked yet. You can install the latest version directly."
                      : "This manager does not provide an update check. The button installs the latest version."}
              </Text>
              <View
                role="button"
                disabled={isBusy() || checkingUpdates()}
                onPress={() => updatePackage(pkg())}
                class="rounded-md border border-border bg-card hover:bg-muted"
                classList={{ "opacity-60": checkingUpdates() }}
                style={{ height: 27, alignItems: "center", justifyContent: "center" }}
              >
                <Text class="text-foreground" style={{ fontSize: 11, fontWeight: "500" }}>
                  {updating() ? "Updating…" : "Upgrade to latest"}
                </Text>
              </View>
            </View>
          </If>

          <If when={pkg().description}>
            <Text class="text-muted-foreground" style={{ fontSize: 11.5, lineHeight: 17 }}>
              {pkg().description}
            </Text>
          </If>

          <View style={{ gap: 12 }}>
            <Field label="Version">
              <Text class="text-foreground" style={{ fontSize: 12, fontFamily: "Menlo" }}>
                {pkg().version}
              </Text>
            </Field>
            <Field label="Manager">
              <View
                role="button"
                accessibilityLabel={`Show ${MANAGER_BY_ID[pkg().manager].name} packages`}
                onPress={() => {
                  filter.set(pkg().manager);
                  selectedId.set(null);
                }}
                hoverStyle={{ opacity: 0.7 }}
                style={{ flexDirection: "row", alignItems: "center", gap: 5, alignSelf: "flex-start" }}
              >
                <Text class="text-foreground" style={{ fontSize: 12 }}>
                  {MANAGER_BY_ID[pkg().manager].name}
                </Text>
                <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                  ›
                </Text>
              </View>
            </Field>
            <If when={pkg().displayName}>
              <Field label="App name">
                <Text class="text-foreground" style={{ fontSize: 12 }}>
                  {pkg().displayName}
                </Text>
              </Field>
            </If>
            <If when={pkg().installedAt}>
              <Field label="Installed">
                <Text class="text-foreground" style={{ fontSize: 12 }}>
                  {formatDate(pkg().installedAt!)}
                </Text>
              </Field>
            </If>
            <If when={pkg().location}>
              <Field label="Location">
                <View style={{ gap: 5 }}>
                  <Text
                    class="text-foreground"
                    style={{ fontSize: 10.5, fontFamily: "Menlo", lineHeight: 15, numberOfLines: 4 }}
                  >
                    {shortHome(pkg().location!)}
                  </Text>
                  <View
                    role="button"
                    accessibilityLabel="Open location in Finder"
                    onPress={() => void openLocation(pkg().location!)}
                    class="rounded-md border border-border hover:bg-muted active:opacity-75"
                    style={{
                      height: 24,
                      paddingHorizontal: 8,
                      alignItems: "center",
                      justifyContent: "center",
                      alignSelf: "flex-start",
                    }}
                  >
                    <Text class="text-foreground" style={{ fontSize: 10.5, fontWeight: "500" }}>
                      Open in Finder
                    </Text>
                  </View>
                </View>
              </Field>
            </If>
            <If when={(pkg().binaries ?? []).length > 0}>
              <Field label="Binaries">
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                  <Each of={pkg().binaries ?? []} key={(binary) => binary}>
                    {(binary) => (
                      <View class="bg-muted" style={{ borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 }}>
                        <Text class="text-foreground" style={{ fontSize: 10, fontFamily: "Menlo" }}>
                          {binary()}
                        </Text>
                      </View>
                    )}
                  </Each>
                </View>
              </Field>
            </If>
            <If when={pkg().source}>
              <Field label="Source">
                <Text
                  class="text-muted-foreground"
                  style={{ fontSize: 10.5, fontFamily: "Menlo", lineHeight: 15, numberOfLines: 3 }}
                >
                  {pkg().source}
                </Text>
              </Field>
            </If>
          </View>

          <If when={pkg().homepage}>
            <View
              role="button"
              onPress={() => openHomepage(pkg().homepage!)}
              class="rounded-lg border border-border hover:bg-muted active:opacity-75"
              style={{ height: 31, alignItems: "center", justifyContent: "center" }}
            >
              <Text class="text-foreground" style={{ fontSize: 11.5, fontWeight: "500" }}>
                Open Homepage
              </Text>
            </View>
          </If>


          <HelpSection pkg={pkg} />
        </View>
      </Scroll>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* App                                                                        */
/* -------------------------------------------------------------------------- */

function App() {
  const win = currentWindow();

  effect(() => {
    untracked(async () => {
      try {
        const saved = await Storage.getItem("theme");
        if (saved === "system" || saved === "light" || saved === "dark") {
          themePreference.set(saved);
        }
      } catch {
        // Storage is optional; the system appearance still works.
      } finally {
        themeLoaded = true;
      }
    });
  });

  effect(() => {
    const preference = themePreference();
    setColorScheme(preference);
    if (themeLoaded) {
      untracked(() => {
        void Storage.setItem("theme", preference).catch(() => {});
      });
    }
  });

  effect(() => {
    untracked(async () => {
      const scanned = await refreshPackages();
      if (scanned) queueUpdateCheck(false);
    });
  });

  effect(() => {
    const current = filter();
    const results = scanResults();
    const checked = updatesCheckedAt();
    if (current !== "updates" || !results || checked) return;
    // Read `checkingUpdates` only untracked: starting a check must not make
    // this effect re-run, because a re-run would clean up the process it owns.
    untracked(() => {
      if (!checkingUpdates()) queueUpdateCheck(false);
    });
  });

  effect(() => {
    filter();
    query();
    untracked(() => {
      listRef?.scrollTo({ y: 0, animated: false });
    });
  });

  effect(() => {
    const pkg = selectedPackage();
    if (!pkg) return;
    const key = helpKey(pkg);
    if (helpCache()[key]) return;
    const candidates = helpCandidates(pkg);
    if (candidates.length === 0) return;
    // Let quick browsing settle on one package before starting a shell.
    const timer = setTimeout(() => {
      if (selectedId() !== pkg.id) return;
      if (helpCache()[key]) return;
      helpCache.set({ ...helpCache(), [key]: { status: "loading" } });
      void loadHelp(pkg, key, candidates);
    }, 180);
    cleanup(() => clearTimeout(timer));
  });

  effect(() => {
    const theme = themePreference();
    const items: (MenuItem | false)[] = [
      platform.os === "macos" && {
        label: "Package Viewer",
        submenu: [
          { role: "about" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "File",
        submenu: [{ role: "close" }],
      },
      {
        label: "Packages",
        submenu: [
          {
            label: "Refresh Packages",
            shortcut: "mod+r",
            onSelect: () => {
              void refreshPackages();
            },
          },
          {
            label: "Check for Updates",
            shortcut: "mod+u",
            onSelect: () => {
              queueUpdateCheck(true);
            },
          },
          { type: "separator" },
          {
            label: "Show All Packages",
            onSelect: () => {
              filter.set("all");
              selectedId.set(null);
            },
          },
          {
            label: "Show Updates",
            onSelect: () => {
              filter.set("updates");
              selectedId.set(null);
            },
          },
        ],
      },
      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
          { type: "separator" },
          {
            label: "Search Packages",
            shortcut: "mod+f",
            onSelect: () => {
              searchInput?.focus();
            },
          },
        ],
      },
      {
        label: "View",
        submenu: [
          {
            label: "Appearance",
            submenu: [
              {
                label: "Auto",
                checked: theme === "system",
                onSelect: () => themePreference.set("system"),
              },
              {
                label: "Light",
                checked: theme === "light",
                onSelect: () => themePreference.set("light"),
              },
              {
                label: "Dark",
                checked: theme === "dark",
                onSelect: () => themePreference.set("dark"),
              },
            ],
          },
        ],
      },
      {
        label: "Window",
        submenu: [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "toggleFullScreen" }],
      },
    ];
    Menu.setApplicationMenu(items);
  });

  return (
    <View style={{ flex: 1, backgroundColor: "transparent" }}>
      <View
        class="bg-background border border-border"
        style={{ flex: 1, flexDirection: "column", borderRadius: 12, overflow: "hidden" }}
      >
        <TitleBar win={win} />
        <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
          <Sidebar />
          <View style={{ flex: 1, minWidth: 0, flexDirection: "column" }}>
            <Header />
            <If when={filter() !== "all"}>
              <ManagerBar />
            </If>
            <ActivityBanner />
            <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
              <Content />
              <If when={selectedPackage()}>
                {(pkg) => <Inspector pkg={pkg} />}
              </If>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}

mount(App);
