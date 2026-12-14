# Package Viewer

A native, frameless macOS app that shows every package installed globally on your Mac — and keeps it up to date. Built with [Native Shell (nsh)](https://nsh.dev/): the window, lists, text fields, scrolling, menus, dialogs and hover states are AppKit views, not a web page.

> [!WARNING]
> **The downloadable release is ad-hoc signed and not notarized.** macOS Gatekeeper will block it with “damaged” or “cannot be verified”. You must remove the quarantine flag once after installing, otherwise the app will not open.

```sh
xattr -dr com.apple.quarantine "/Applications/Package Viewer.app"
```

## Install the unsigned release

1. Download `Package Viewer.zip` from this repository's **Releases** page (`Package Viewer.zip.sha256` is the checksum).
2. Install it and clear the quarantine flag:

```sh
ditto -x -k ~/Downloads/Package\ Viewer.zip /Applications
xattr -dr com.apple.quarantine "/Applications/Package Viewer.app"
open "/Applications/Package Viewer.app"
```

If the zip or app is somewhere else, point the commands at its actual path. If macOS still refuses, open **System Settings → Privacy & Security → Open Anyway** once.

> This is an ad-hoc signature, not an Apple Developer ID signature and not notarized. The command above removes macOS's quarantine flag for this download. A source build is ad-hoc signed as well.

![Package Viewer](docs/screenshot.png)

## Features

- **Frameless native window** with app-drawn traffic lights, a draggable title bar, rounded corners and a system shadow. Double-clicking the title bar zooms; the dots close, minimize and zoom.
- **10 package managers** in one list, with missing managers dimmed at the bottom.
- **Ranked by installed package count** — the managers with the most packages come first; the same order groups the All Packages view. The Updates view ranks by number of updates.
- **Update checking** with an Updates view, per-manager update counts, a title-bar status pill, and **⌘U**.
- **Upgrade packages from the inspector**; **manager updates live in the manager's own view** (Homebrew, npm, …). The Manager field in the inspector links to that view. Every action is confirmed with a native alert first. While an upgrade runs, the title bar and package row show the package updating, the activity banner names the package and manager, and the detail card says Homebrew is upgrading it.
- **Search** names, versions, descriptions, binaries, paths and sources.
- **Detail inspector** with version, latest version, manager, install path, exposed binaries, source, homepage and update actions.
- **Open in Finder** from the Location field: package directories open in Finder; binaries and `.app` bundles are revealed without launching them.
- **Automatic command help** when details open: runs `<binary> --help`, then `-h`, then `help`, and shows a cached 12-line preview with **Show all**.
- Live progress, success and error banners for upgrades, including the tail of the command output.
- **Theme switcher** in the title bar: three icons for **Auto**, **Light** and **Dark**; **View > Appearance** selects one directly. The choice is saved and restored on launch.
- Native menu: **⌘R** refresh, **⌘U** check for updates, **⌘F** search.

### Dark mode

![Package Viewer in dark mode](docs/screenshot-dark.png)

### Detail actions

![Command help and Open in Finder](docs/screenshot-help.png)

Opening a package starts its command help automatically. The app asks the first usable command `<binary> --help`, falls back to `-h` and then `help`, strips ANSI colors, and caches the result per package version. The inspector shows the first 12 lines with **Show all / Show less**; a failure shows **Retry** instead of a broken block. Help is only attempted when the package has a known binary, or a Homebrew/gem/Composer name that resolves on `PATH` — GUI apps and casks without a CLI simply do not show the section. Each command is capped at 10 seconds and 12 KB, and the 180 ms debounce means quickly browsing packages does not start a shell for every row.

The **Open in Finder** button next to Location opens a package directory, or reveals a binary or `.app` bundle in its folder instead of launching it.

The **Manager** field is a link: pressing it closes the inspector and shows that manager's view, where its own **Update Homebrew / Update npm / …** button lives.

### Theme

At the top right, three icon segments switch the theme directly: **◐ Auto**, **☀︎ Light** and **☾ Dark**. **Auto** follows macOS. The same options with checkmarks are in **View > Appearance**. The choice is stored in the app's storage and restored on the next launch.

## What it reads

| Manager | Installed packages | Update check | Upgrade one package | Manager itself |
| --- | --- | --- | --- | --- |
| **Homebrew** | `brew info --json=v2 --installed` (formulae and casks) | `brew outdated --json=v2` | `brew update && brew upgrade [--cask] <pkg>` | `brew update` |
| **npm** | `npm ls -g --json --long` | `npm outdated -g --json` | `npm install -g <pkg>@latest` | `npm install -g npm@latest` |
| **pnpm** | `pnpm ls -g --json` | `pnpm outdated -g --json` | `pnpm add -g <pkg>@latest` | `pnpm self-update` (or Homebrew if pnpm came from Homebrew) |
| **Yarn Classic** | `yarn global list --json` | — | `yarn global add <pkg>@latest` | `npm install -g yarn@1` (or Homebrew if detected) |
| **Cargo** | `cargo install --list` | — | `cargo install <pkg> --force` | `rustup update` |
| **pipx** | `pipx list --json` | — | `pipx upgrade <pkg>` | — |
| **RubyGems** | `gem list --local` (Apple's system gems are hidden) | `gem outdated` | `gem update <pkg>` | — |
| **Go** | scans `GOBIN`, else `GOPATH/bin`, and reads `go version -m` | — | `go install <module>@latest` | — |
| **Composer** | `composer global show --format=json` | `composer global outdated --format=json` | `composer global update <pkg>` | `composer self-update` |
| **.NET tools** | `dotnet tool list --global` | — | `dotnet tool update -g <tool>` | — |

**About update checks.** Homebrew, npm, pnpm, RubyGems and Composer expose a non-interactive "what is outdated?" command, so these managers get real update badges and counts. Cargo, pipx, Yarn Classic, Go and .NET tools do not expose a reliable one; their bars say **update check not available**, and their inspector still offers **Upgrade to latest**, which installs the newest version directly. This is deliberate: no fake "up to date" claims.

**Manager updates.** The package inspector only updates the selected package. To update a manager itself, select **Homebrew**, **npm**, or another manager in the sidebar: its bar exposes that manager's update button (Homebrew, npm, pnpm, Yarn Classic, the Rust toolchain via `rustup update`, and Composer). The Manager field in a package's inspector is a link to that manager view. pnpm and Yarn are upgraded through Homebrew automatically when the app sees them installed from a Homebrew formula. Other managers have no safe, non-interactive self-update (for example `gem update --system` needs sudo), so no button is shown.

![Updating Homebrew from its manager view](docs/screenshot-manager.png)

**Safety.** No action runs without confirmation. The app never invokes `sudo`; if a manager needs permissions, its error is shown and nothing else is changed. Only one upgrade runs at a time. The update checks are read-only, retry once after a transient failure, and never block the package list.

## Run it

Requirements: macOS 14+, Xcode command line tools, and nsh:

```sh
brew install longbridge/tap/nsh
# or: curl -fsSL https://nsh.dev/install.sh | sh
```

```sh
cd pkgviewer
nsh run . --target macos
```

## Package a `.app`

```sh
nsh package . --target macos --out dist
open "dist/Package Viewer.app"
```

The package is ad-hoc signed. Pass `--sign "Developer ID Application: …"` to sign it with your identity.

## CI/CD and releases

- [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs `nsh check .`, `nsh test .` and `nsh build .` on pushes to `main`, pull requests and manual runs.
- [`.github/workflows/release.yml`](.github/workflows/release.yml) runs on tags matching `v*` (or manually with an existing tag), tests, builds the arm64 `.app`, writes `Package Viewer.zip` and `Package Viewer.zip.sha256`, uploads them as workflow artifacts, and creates or updates the GitHub Release.

Release a version after bumping `version` in `nsh.json`:

```sh
git tag v2.2.4
git push origin v2.2.4
```

The workflow fails if the tag does not match `nsh.json` (`v2.2.4` ↔ `"version": "2.2.4"`). The release assets are `Package Viewer.zip` and its SHA-256 file; the release body repeats the unsigned-install warning. Generated on the `macos-15` Apple Silicon runner, so the app is arm64.

## How it works

- `App.tsx` — the frameless shell, custom title bar, sidebar, virtualized package list, manager bar, updates view, inspector, dialogs, activity banner and menu.
- `lib/packages.ts` — the 10 scanners and their parsers.
- `lib/updates.ts` — update-check parsers, check execution/retry, and package/manager upgrade actions.
- `lib/help.ts` — command-help candidates, the `--help` / `-h` / `help` runner, and output parsing.
- `lib/util.ts` — the login-shell runner, JSON helpers, concurrency pool and output cleanup.
- `lib/packages.test.ts`, `lib/updates.test.ts`, `lib/help.test.ts` — 19 parser/action tests (`nsh test .`).

### Permissions

`nsh.json` declares:

```json
"application": true,
"process": { "execute": ["/bin/zsh"] },
"openUrl": { "schemes": ["https", "http"] }
```

Every manager command, update check and upgrade goes through an **interactive login shell** (`zsh -ilc`), so the app sees the same `PATH` as your terminal — including Homebrew, nvm, Cargo and pnpm — even when launched from Finder. Package names are passed as positional shell arguments (`"$1"`), never interpolated into the script source.

### Performance

- The package list is a virtualized native `List`; only rows near the viewport exist on screen.
- Scans run five managers at a time, so ten login shells do not all start at once.
- Update checks run **after** the first scan, off the critical path, with three checks in flight; the package list stays usable while they run.
- A check started from an effect is queued outside that effect's ownership, so switching views while checking cannot cancel it.
- Update data is kept in memory; a Refresh only re-reads installed packages, and an explicit Check (or a successful upgrade) refreshes the update data.
- Command help is debounced by 180 ms, capped at 10 seconds and 12 KB, cached per package version, and detached from the inspector effect so changing selection cannot cancel it.
- Ranking and filtering are computed from the in-memory package array; the UI does not re-scan while you type.

## Notes and limitations

- Yarn Berry no longer has global installs; only Yarn Classic is supported.
- Apple's system Ruby gems (`/Library/Ruby`, `/System/Library`) are hidden. They are part of macOS, and updating them needs sudo. Homebrew Ruby gems are shown.
- Cargo, pipx, Yarn Classic, Go and .NET tools offer direct upgrades but no version check, as noted above.
- Bun's global store has no documented global-list command at the time of writing, so Bun is not included.
- Homebrew formulae include dependencies, as `brew list` does; casks appear with their app names and `/Applications` paths.
- RubyGems and some Cargo/pipx actions may need write access to their install directories; failures are reported in the activity banner.
