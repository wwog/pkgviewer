import { expect, test } from "nsh/test";
import {
  parseBrew,
  parseCargo,
  parseComposer,
  parseDotnet,
  parseGem,
  parseGo,
  parseNpm,
  parsePipx,
  parsePnpm,
  parseYarn,
} from "./packages";

test("brew reads formulae and casks", () => {
  const packages = parseBrew(
    JSON.stringify({
      formulae: [
        {
          name: "claude-code",
          desc: "Claude in the terminal",
          homepage: "https://github.com/anthropics/claude-code",
          versions: { stable: "1.0.0" },
          installed: [
            {
              version: "1.0.0",
              time: 1700000000,
              sbom: "/opt/homebrew/Cellar/claude-code/1.0.0/sbom.spdx.json",
            },
          ],
          tap: "homebrew/core",
        },
      ],
      casks: [
        {
          token: "claude",
          name: ["Claude"],
          desc: "Claude desktop",
          homepage: "https://claude.ai",
          version: "0.7.0",
          installed: "0.7.0",
          installed_time: 1700000000,
          artifacts: [{ app: ["Claude.app"] }, { binary: ["claude"] }],
        },
      ],
    }),
  );

  expect(packages).toHaveLength(2);
  expect(packages[0]).toMatchObject({
    name: "claude-code",
    version: "1.0.0",
    kind: "Formula",
    location: "/opt/homebrew/Cellar/claude-code/1.0.0",
    source: "homebrew/core",
  });
  expect(packages[1]).toMatchObject({
    name: "claude",
    displayName: "Claude",
    kind: "Cask",
    location: "/Applications/Claude.app",
    binaries: ["claude"],
  });
});

test("npm reads global dependencies and their binaries", () => {
  const packages = parseNpm(
    JSON.stringify({
      path: "/Users/me/.nvm/versions/node/v22.0.0/lib",
      dependencies: {
        "@anthropic-ai/claude-code": {
          version: "2.1.0",
          description: "Claude in the terminal",
          homepage: "https://github.com/anthropics/claude-code",
          bin: { claude: "cli.js" },
        },
        typescript: { version: "5.7.2", bin: "tsc" },
      },
    }),
  );

  expect(packages).toHaveLength(2);
  expect(packages[0]).toMatchObject({
    name: "@anthropic-ai/claude-code",
    version: "2.1.0",
    binaries: ["claude"],
    location: "/Users/me/.nvm/versions/node/v22.0.0/lib/node_modules/@anthropic-ai/claude-code",
  });
  expect(packages[1].binaries).toEqual(["typescript"]);
});

test("pnpm merges global projects without duplicates", () => {
  const packages = parsePnpm(
    JSON.stringify([
      {
        path: "/Users/me/Library/pnpm/global/v11",
        dependencies: { "@antfu/ni": { version: "25.0.0" } },
      },
      {
        path: "/Users/me/Library/pnpm/global/v11",
        dependencies: { "@antfu/ni": { version: "25.0.0" }, eslint: { version: "9.17.0" } },
      },
    ]),
  );

  expect(packages).toHaveLength(2);
  expect(packages.map((pkg) => pkg.name)).toEqual(["@antfu/ni", "eslint"]);
});

test("yarn reads its JSON events and binaries", () => {
  const packages = parseYarn(
    [
      '{"type":"list","data":{"toplevel":true,"name":"@scope/tool@1.2.3","children":{}}}',
      '{"type":"info","data":"\\"@scope/tool@1.2.3\\" has binaries:\\n - tool"}',
      "__PKGVIEW_YARN_DIR__",
      "/Users/me/.config/yarn/global",
    ].join("\n"),
  );

  expect(packages).toHaveLength(1);
  expect(packages[0]).toMatchObject({
    name: "@scope/tool",
    version: "1.2.3",
    binaries: ["tool"],
    location: "/Users/me/.config/yarn/global/node_modules/@scope/tool",
  });
});

test("cargo reads crates, versions, sources and binaries", () => {
  const packages = parseCargo(
    [
      "wasm-bindgen-cli v0.2.130:",
      "    wasm-bindgen",
      "    wasm-bindgen-test-runner",
      "ripgrep v14.1.0 (https://github.com/BurntSushi/ripgrep#abc):",
      "    rg",
    ].join("\n"),
  );

  expect(packages).toHaveLength(2);
  expect(packages[0]).toMatchObject({
    name: "wasm-bindgen-cli",
    version: "0.2.130",
    binaries: ["wasm-bindgen", "wasm-bindgen-test-runner"],
  });
  expect(packages[1]).toMatchObject({ name: "ripgrep", version: "14.1.0", binaries: ["rg"] });
});

test("pipx reads venv metadata and app paths", () => {
  const packages = parsePipx(
    JSON.stringify({
      pipx_spec_version: "0.1",
      venvs: {
        black: {
          metadata: {
            main_package: {
              package: "black",
              package_version: "24.4.2",
              apps: ["black", "blackd"],
              app_paths: [
                { __type__: "Path", __Path__: "/Users/me/.local/bin/black" },
                { __type__: "Path", __Path__: "/Users/me/.local/bin/blackd" },
              ],
              package_or_url: "black",
            },
          },
        },
      },
    }),
  );

  expect(packages).toHaveLength(1);
  expect(packages[0]).toMatchObject({
    name: "black",
    version: "24.4.2",
    binaries: ["black", "blackd"],
    location: "/Users/me/.local/bin",
  });
});

test("gem lists user gems and skips Ruby's default ones", () => {
  const packages = parseGem(
    [
      "bigdecimal (default: 1.4.1)",
      "CFPropertyList (2.3.6)",
      "rake (13.0.6, 13.1.0)",
      "__PKGVIEW_GEM_DIR__",
      "/opt/homebrew/lib/ruby/gems/3.3.0",
    ].join("\n"),
  );

  expect(packages).toHaveLength(2);
  expect(packages[0]).toMatchObject({
    name: "CFPropertyList",
    version: "2.3.6",
    location: "/opt/homebrew/lib/ruby/gems/3.3.0/gems/CFPropertyList-2.3.6",
  });
  expect(packages[1]).toMatchObject({ name: "rake", version: "13.1.0" });
});

test("go reads binaries, module paths and versions", () => {
  const packages = parseGo(
    [
      "GO\tgopls\tgolang.org/x/tools/gopls\tv0.17.1\t/Users/me/go/bin/gopls",
      "GO\tstaticcheck\thonnef.co/go/tools/cmd/staticcheck\tv0.5.1\t/Users/me/go/bin/staticcheck",
    ].join("\n"),
  );

  expect(packages).toHaveLength(2);
  expect(packages[0]).toMatchObject({
    name: "gopls",
    version: "v0.17.1",
    kind: "Go",
    location: "/Users/me/go/bin/gopls",
    source: "golang.org/x/tools/gopls",
    binaries: ["gopls"],
  });
});

test("composer reads global packages and their home", () => {
  const packages = parseComposer(
    [
      JSON.stringify({
        installed: [
          {
            name: "laravel/installer",
            version: "v5.0.0",
            description: "Laravel installer",
            homepage: "https://laravel.com",
            source: { type: "git", url: "https://github.com/laravel/installer.git" },
          },
        ],
      }),
      "__PKGVIEW_COMPOSER_HOME__",
      "/Users/me/.composer",
    ].join("\n"),
  );

  expect(packages).toHaveLength(1);
  expect(packages[0]).toMatchObject({
    name: "laravel/installer",
    version: "v5.0.0",
    location: "/Users/me/.composer/vendor/laravel/installer",
    source: "https://github.com/laravel/installer.git",
  });
});

test("dotnet reads global tools and skips prose", () => {
  const packages = parseDotnet(
    [
      "Package Id      Version      Commands",
      "--------------------------------------",
      "dotnet-ef       9.0.0        dotnet-ef",
      "dotnet-format   8.0.0        dotnet-format, dotnet-format-helper",
      "No tools are currently installed.",
    ].join("\n"),
  );

  expect(packages).toHaveLength(2);
  expect(packages[0]).toMatchObject({
    name: "dotnet-ef",
    version: "9.0.0",
    binaries: ["dotnet-ef"],
  });
  expect(packages[1].binaries).toEqual(["dotnet-format", "dotnet-format-helper"]);
});

test("gem hides Apple's system Ruby gems", () => {
  const packages = parseGem(
    ["rake (13.0.6)", "CFPropertyList (2.3.6)", "__PKGVIEW_GEM_DIR__", "/Library/Ruby/Gems/2.6.0"].join("\n"),
  );
  expect(packages).toHaveLength(0);
});
