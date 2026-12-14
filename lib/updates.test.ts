import { expect, test } from "nsh/test";
import {
  managerAction,
  packageAction,
  parseBrewOutdated,
  parseComposerOutdated,
  parseGemOutdated,
  parseNpmOutdated,
  parsePnpmOutdated,
  supportsUpdateCheck,
} from "./updates";
import type { PackageItem } from "./packages";

const pkg = (overrides: Partial<PackageItem>): PackageItem => ({
  id: "npm:example",
  name: "example",
  version: "1.0.0",
  manager: "npm",
  kind: "npm",
  ...overrides,
});

test("brew outdated maps formulae and casks", () => {
  const latest = parseBrewOutdated(
    JSON.stringify({
      formulae: [{ name: "pnpm", installed_versions: ["12.26.0"], current_version: "12.29.0" }],
      casks: [{ token: "claude", current_version: "1.2.0" }],
    }),
  );

  expect(latest).toEqual({
    "brew:formula:pnpm": "12.29.0",
    "brew:cask:claude": "1.2.0",
  });
});

test("node outdated parsers map npm and pnpm ids", () => {
  const body = JSON.stringify({
    "@anthropic-ai/claude-code": { current: "2.1.337", latest: "2.1.346" },
    eslint: { current: "9.0.0", latest: "9.1.0" },
  });

  expect(parseNpmOutdated(body)).toEqual({
    "npm:@anthropic-ai/claude-code": "2.1.346",
    "npm:eslint": "9.1.0",
  });
  expect(parsePnpmOutdated(body)["pnpm:eslint"]).toBe("9.1.0");
});

test("gem outdated reads current and latest versions", () => {
  const latest = parseGemOutdated(
    ["rake (13.0.6 < 13.1.0)", "bigdecimal (1.4.1 < 4.1.4)", "not a gem line"].join("\n"),
  );

  expect(latest).toEqual({ "gem:rake": "13.1.0", "gem:bigdecimal": "4.1.4" });
});

test("composer outdated reads installed lists and object maps", () => {
  expect(
    parseComposerOutdated(
      JSON.stringify({
        installed: [{ name: "laravel/installer", version: "v5.0.0", latest: "v5.1.0" }],
      }),
    ),
  ).toEqual({ "composer:laravel/installer": "v5.1.0" });

  expect(
    parseComposerOutdated(
      JSON.stringify({ "vendor/tool": { current: "1.0.0", latest: "2.0.0" } }),
    ),
  ).toEqual({ "composer:vendor/tool": "2.0.0" });
});

test("actions: brew, npm, cask, go and unsupported checks", () => {
  const brew = packageAction(pkg({ manager: "brew", kind: "Formula", name: "trunk" }));
  expect(brew?.script).toContain("brew upgrade");
  expect(brew?.args).toEqual(["trunk"]);

  const cask = packageAction(pkg({ manager: "brew", kind: "Cask", name: "claude" }));
  expect(cask?.script).toContain("--cask");

  const npm = packageAction(pkg({ name: "@scope/tool" }));
  expect(npm?.script).toBe('npm install -g "$1@latest"');
  expect(npm?.args).toEqual(["@scope/tool"]);

  expect(packageAction(pkg({ manager: "go", name: "tool", source: undefined }))).toBeNull();
  expect(packageAction(pkg({ manager: "go", name: "tool", source: "example.com/tool" }))?.args).toEqual([
    "example.com/tool",
  ]);

  expect(managerAction("brew")?.label).toBe("Update Homebrew");
  expect(managerAction("gem")).toBeNull();
  expect(supportsUpdateCheck("brew")).toBe(true);
  expect(supportsUpdateCheck("go")).toBe(false);
});
