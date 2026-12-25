# Releasing

A `v*` tag push runs [`release.yml`](../.github/workflows/release.yml). It first runs the verify
job ([`windows.yml`](../.github/workflows/windows.yml): typecheck, tests, build, then the tests on
Windows, the same checks pull requests run); every publishing job needs it, so a tag that fails it publishes nothing. Then it
packages the addon with the [BigWigs packager](https://github.com/BigWigsMods/packager) (pinned by
commit), builds the prebuilt app zip on Windows, publishes both as one GitHub release, and calls
[`installer.yml`](../.github/workflows/installer.yml) (below). Configuration:
[`.pkgmeta`](../.pkgmeta).

The jobs that build have read-only access and hand their files on as workflow artifacts, with each
file's SHA-256 as a job output. The `publish` job has the write access and runs no npm and no
repository scripts: it checks the files against those hashes, writes `SHA256SUMS.txt`, attests the
files (see [Checksums and attestations](#checksums-and-attestations)), creates a draft release
holding all of them, compares the draft's files with the built ones, and publishes it as the last step.

## Dry run

Start `release.yml` by hand from a branch (Actions → Addon release → Run workflow, or
`gh workflow run release.yml --ref main`). Every manual run is a dry run: it does everything above
except the two steps that create and publish the release, and shows the files, hashes and notes in
the `publish` job's summary. The files are named after `git describe`, for example
`Familiar-v0.6.0-39-g2bfa69a-forever.zip`, and stay as artifacts for 7 days. Things to know:

* It attests its files too, so GitHub keeps a public attestation for them, naming the branch.
* It also calls `installer.yml`, which uploads nothing from a branch (with `SIGNING_READY` it signs).
* A dry run started from a tag is refused.
* On `main`, don't merge while it runs: the verify job shares its concurrency group with the push to
  `main`, and the newer run cancels the older one.

## Cut a release

1. Set the same version in `addon/Familiar/Familiar.toc` (`## Version: X.Y.Z`) and
   `companion/package.json` (`"version": "X.Y.Z"`). Plain numbers; no `beta` suffix.
   `scripts/build.mjs` builds the package.json version into `main.js` (`__FAMILIAR_VERSION__`).
2. Run the checks in [ci.md](ci.md), then commit and get it onto `main`. The pull request's
   Windows verify run uploads the app zip as an artifact (kept 3 days): try it on a PC without
   Node before tagging.
3. From `main`:

   ```sh
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```

The workflow fails before publishing anything if the verify job fails or the tag, the TOC and
`package.json` disagree. If it fails before the last `publish` step, there is at most a draft: use
**Re-run failed jobs**, which fills the same draft again. A published release is never changed: a
rerun of its `publish` job stops with an error. Open the release afterwards and check that all four
files are there.

## What the release contains

* `Familiar-vX.Y.Z-forever.zip`: the addon. One root folder, `Familiar/`, holding `Familiar.toc`,
  the Lua/XML files and `LICENSE`. The workflow fails unless that holds.
* `release.json`: metadata (file name, flavor `forever`, Interface numbers) that addon managers
  read. The packager writes it only when it uploads, and here it runs with `-d` (no upload), so
  `release.yml` writes the same file from the zip's `Familiar.toc`.
* `FamiliarApp-vX.Y.Z-windows.zip`: the app users download, prebuilt so it runs without Node or
  npm (about 150 MB, 355 MB unpacked). Root folder `Familiar/` with the repository layout, as
  `git archive` exports the tag, plus `companion/dist/`, the production `companion/node_modules/`
  and the stock Electron binary in `companion/node_modules/electron/dist/`. Dev tooling, source
  maps (the bundles' `dist/*.map` too), type declarations, docs and Electron locales other than
  en-US are pruned. Packages esbuild bundles into `dist/` (marked, DOMPurify, highlight.js, the ACP
  SDK, the Marcellus font) are devDependencies, so the production `node_modules` holds only koffi,
  zod and the Claude Agent SDK's other open-source dependencies. Anthropic's
  proprietary packages are left out: the Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`) and
  its Claude Code binary (`@anthropic-ai/claude-agent-sdk-win32-x64`); the SDK's open-source
  dependencies stay. `Run Familiar.cmd` runs `companion/fetch-claude.cjs` with the bundled
  Electron as Node, which downloads the versions `package-lock.json` pins for this PC from
  `https://registry.npmjs.org` only (about 112 MB, 250 MB unpacked), checks each against the
  lockfile's sha512 `integrity`, and moves them to the usual `node_modules` paths only once both
  are checked. It returns at once when those versions are in place, so an upgrade extracted over
  an old folder gets the new ones; it never runs at login (`--background`), and a failed
  download only means Claude doesn't work until a later run succeeds: until then the Familiars
  card and any Claude quest say "Not downloaded yet — run Run Familiar.cmd again …"
  (`companion/src/agents/claude-download.ts`). The marker
  `companion/.prebuilt` (version and `package-lock.json` hash) makes `Run Familiar.cmd` skip Node,
  npm and the build, and keeps `boot.cjs` from ever rebuilding. A Windows job runs
  [`companion/scripts/prebuilt.mjs`](../companion/scripts/prebuilt.mjs) `build`, then `check`:
  it extracts the zip to a temp folder, checks the required files and CRLF line endings in
  `Run Familiar.cmd`, fails if either Claude package is in the zip, and with every `node.exe` removed from
  PATH runs `electron.exe companion --self-test` there (koffi loads and makes a native call,
  `dist/main.js` and `Familiar.toc` exist, Claude Code is `skip`: not downloaded yet), then
  `fetch-claude.cjs` as the first run does (a real npm download), then the self-test again
  (`claude.exe --version` runs), imports the downloaded SDK, then runs the fetch once more,
  which must find everything in place. Only then
  is it uploaded. Its name must not start with
  `Familiar-`: the addon zip check expects exactly one `Familiar-*.zip`. To build and check one
  locally on Windows (Node 24): `node companion/scripts/prebuilt.mjs build <out>.zip`, then
  `... check <out>.zip`; `build` packs the committed `HEAD`, not uncommitted changes.
* `SHA256SUMS.txt`: SHA-256 of the app zip and the addon zip, written by the `publish` job.
* GitHub's automatic "Source code (zip)": not the supported download; the README points to the
  `FamiliarApp` zip.
* Notes: [`release-body.md`](release-body.md) (the GIF, `docs/media/familiar.gif`, or else
  `approval.png` when the tag has one; "Familiar in one minute"; the downloads), then the commit log
  since the previous tag. The workflow fills in the tag, version and repository. Edit the
  notes by hand afterwards as usual. While Familiar is in beta the workflow marks the release as a prerelease
  titled `Familiar X.Y.Z beta`. GitHub's `/releases/latest` (page and API) skips prereleases, so
  the in-app "Check for updates" (`companion/src/main/update.ts`) reads the releases list and
  takes the highest non-draft version.

## Addon managers

WowUp ("Install from URL") and CurseBreaker (`add https://github.com/Zeezy3z/familiar`) install
from the latest GitHub release using `release.json`. Whether each recognizes the `forever` flavor
and the WoW: Forever AddOns folder is not yet confirmed; test before pointing users at it. Some
managers skip prereleases unless a beta channel is selected. Manual install: unzip into
`<WoW: Forever>\Interface\AddOns\`.

## CurseForge and Wago (later)

The packager runs with `-d`, so it uploads nowhere. Uploading to these sites needs a step of its own.

1. Create the projects (moderation takes days). Say on both pages that the addon requires the
   Familiar companion app.
2. Add to `Familiar.toc`: `## X-Curse-Project-ID: <numeric id>` and `## X-Wago-ID: <Wago id>`.
3. Add repository secrets `CF_API_TOKEN` and `WAGO_API_TOKEN`, and a job in `release.yml` that
   uploads the built zip after `publish`.

WoWInterface does not support WoW: Forever yet.

## Checksums and attestations

`SHA256SUMS.txt` (above) is the checksum list the README sends users to. GitHub also computes a
SHA-256 digest for every uploaded release asset and shows it next to the asset on the release page
(also `gh release view vX.Y.Z --json assets` and the REST API's `digest` field). Verify with
`sha256sum` (or `Get-FileHash` on Windows). The automatic source archive is not an uploaded asset
and has no published digest.

From the first release after v0.6.0, the app zip, the addon zip and `release.json` also carry a build
provenance attestation: a signed record of the workflow, commit and tag that built them. Check a
download with the [GitHub CLI](https://cli.github.com):

```sh
gh attestation verify FamiliarApp-vX.Y.Z-windows.zip --repo Zeezy3z/familiar --source-ref refs/tags/vX.Y.Z
```

`--source-ref` makes sure the file came from that tag and not from a dry run. `SHA256SUMS.txt` and
the installer are not attested: `installer.yml` adds a line to the first and signs the second.

## Signed installer

[`installer.yml`](../.github/workflows/installer.yml) runs for every `v*` tag (called by
`release.yml` once the release is published) and on manual dispatch. It always packages the companion (`companion/electron-builder.yml`), checks the result with
[`companion/scripts/installer-check.mjs`](../companion/scripts/installer-check.mjs) and runs
`Familiar.exe --self-test` on it, but publishes nothing unsigned. It builds, signs and uploads the
per-user NSIS installer only when the repository variable `SIGNING_READY` is `true`. Signing uses
Azure Artifact Signing through GitHub OIDC, so there is no Azure secret key.
`companion/build/sign.cjs` signs every file electron-builder hands it and refuses any Claude Agent
SDK file. The job then checks the signatures of `Familiar.exe` and the installer. It has the signing
identity but read-only repository access, because electron-builder signs while it packages; on a tag
it hands the files and their SHA-256 to a `publish` job, which has the write access and runs no npm
and no repository scripts.

Like the app zip, the installer carries no Anthropic code. `electron-builder.yml` leaves out the
Claude Agent SDK and its Claude Code binary package; the SDK's open-source dependencies stay. The
build writes `companion/dist/claude-pins.json` from `package-lock.json` (`scripts/build.mjs`: name,
version, registry URL and sha512 of both win32-x64 packages), and it ships inside `app.asar` with
`fetch-claude.cjs`. On first run the installed app downloads exactly those versions from
`https://registry.npmjs.org` into `%LOCALAPPDATA%\Familiar\claude`, checks each against its sha512
and moves them into place only once both are checked (`fetchClaude({ root, pins })`, in the app,
with progress and **Retry** in the Familiars card). The `package` and `signed` jobs fail unless:

* `installer-check.mjs release/win-unpacked` finds no `@anthropic-ai/claude-agent-sdk*` folder
  and no `claude`/`claude.exe` anywhere under `release/win-unpacked`, neither as files nor inside
  `app.asar`, and finds `dist/claude-pins.json`, `fetch-claude.cjs` and `self-test.cjs` in
  `app.asar`;
* `Familiar.exe --self-test` reads the pins and reports `skip Claude Code (claude --version): not
  downloaded yet` (a fresh runner has no `%LOCALAPPDATA%\Familiar\claude`).

Uninstalling (`companion/build/installer.nsh`) removes the startup entry and the downloaded Claude
Code (`%LOCALAPPDATA%\Familiar\claude`); an update keeps both. `%APPDATA%\Familiar` (config, saved
quests, log) and the addon copied into WoW are always left in place.

**Publish the installer only when `SIGNING_READY` is `true`,** never an unsigned one. Set it after a
manual run of `installer.yml` on `main` has passed (step 5 below).

To turn it on:

1. In Azure, create an Artifact Signing account and certificate profile and finish identity
   validation. Create an app registration and give it the *Artifact Signing Certificate Profile
   Signer* role on the profile. Add a federated credential for GitHub Actions with entity type
   *Environment*, name `signing`, for this repository.
2. In GitHub, create the environment `signing` and limit it to `v*` tags (add `main` as well if
   you want manual signing runs).
3. Add these repository secrets: `AZURE_TENANT_ID` and `AZURE_CLIENT_ID` (the app registration).
4. Add these repository variables:
   * `AZURE_SIGNING_ENDPOINT`: the account's regional endpoint, for example
     `https://eus.codesigning.azure.net/`.
   * `AZURE_SIGNING_ACCOUNT`: the Artifact Signing account name.
   * `AZURE_SIGNING_PROFILE`: the certificate profile name.
   * `SIGNING_PUBLISHER`: the certificate's subject CN, exactly as it appears. Choose it once:
     once in-app updates exist, changing it breaks them for installed users.
5. Run the workflow once by hand with `SIGNING_READY` unset to confirm the package check and the
   self-test pass. Then
   set `SIGNING_READY` to `true`. A manual run signs and verifies but uploads nothing; the next
   tag adds `Familiar-Setup-X.Y.Z.exe`, its `.blockmap`, `latest.yml` and a `SHA256SUMS.txt` line.

It runs after `release.yml`'s `publish` job, which writes `SHA256SUMS.txt`; `installer.yml`'s own
`publish` job then adds its line and its files to the published release. If a job fails, use
**Re-run failed jobs**.

Local unsigned build, for testing only (never publish its output): from `companion/`, run
`npm run build`, then `npx electron-builder --win --dir`, then
`node scripts/installer-check.mjs release/win-unpacked` and
`release\win-unpacked\Familiar.exe --self-test` from Git Bash. With Smart App Control on, Windows
may refuse to run the freshly built, unsigned `Familiar.exe` ("An Application Control policy has
blocked this file"); CI's runner is the place to run it then. Don't start the packaged app
normally on a machine you use: it writes the startup entry and the WoW AddOns folder, and
downloads Claude Code into `%LOCALAPPDATA%\Familiar\claude`.
