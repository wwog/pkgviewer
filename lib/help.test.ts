import { expect, test } from "nsh/test";
import { helpCandidates, parseHelpOutput } from "./help";
import type { PackageItem } from "./packages";

const pkg = (overrides: Partial<PackageItem>): PackageItem => ({
  id: "test:package",
  name: "package",
  version: "1.0.0",
  manager: "npm",
  kind: "npm",
  ...overrides,
});

test("help candidates prefer binaries and handle versioned brew names", () => {
  expect(helpCandidates(pkg({ manager: "npm", binaries: ["claude"] }))).toEqual(["claude"]);
  expect(helpCandidates(pkg({ manager: "brew", kind: "Formula", name: "openssl@4" }))).toEqual([
    "openssl@4",
    "openssl4",
    "openssl",
  ]);
  expect(helpCandidates(pkg({ manager: "gem", name: "rake", kind: "Gem" }))).toEqual(["rake"]);
  expect(helpCandidates(pkg({ manager: "composer", name: "laravel/installer", kind: "Composer" }))).toEqual([
    "laravel/installer",
    "installer",
  ]);
  expect(helpCandidates(pkg({ manager: "pnpm", name: "@scope/tool", binaries: [] }))).toEqual(["tool"]);
});

test("help output strips ansi, expands tabs and reads the command", () => {
  const result = parseHelpOutput(
    [
      "@@PKGVIEW_HELP_BIN@@trunk",
      "@@PKGVIEW_HELP_FLAG@@--help",
      "\u001b[1mUsage:\u001b[0m trunk [options]",
      "",
      "\t--version   print the version",
    ].join("\n"),
  );

  expect(result.status).toBe("ok");
  expect(result.binary).toBe("trunk");
  expect(result.flag).toBe("--help");
  expect(result.text).toContain("Usage: trunk [options]");
  expect(result.text).toContain("    --version   print the version");
});

test("help output without markers is ignored", () => {
  expect(parseHelpOutput("Usage: tool [options]").status).toBe("none");
});
