## ⚠️ Unsigned build

This release is **ad-hoc signed and not notarized**. macOS Gatekeeper will block it after download. After installing `Package Viewer.app` to `/Applications`, run this once:

```sh
xattr -dr com.apple.quarantine "/Applications/Package Viewer.app"
```

Then open the app. If macOS still refuses, open **System Settings → Privacy & Security → Open Anyway** once.

## Install

```sh
ditto -x -k ~/Downloads/Package\ Viewer.zip /Applications
xattr -dr com.apple.quarantine "/Applications/Package Viewer.app"
open "/Applications/Package Viewer.app"
```

## Assets

- `Package Viewer.zip` — the app
- `Package Viewer.zip.sha256` — SHA-256 checksum

See the repository README for features, supported managers and source builds.
