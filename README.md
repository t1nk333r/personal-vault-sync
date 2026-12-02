# Personal Vault Sync

An Obsidian plugin that keeps one vault in sync across iPhone, Android and desktop, using storage you
already run: **S3-compatible** (Garage, R2, B2, MinIO, AWS), **WebDAV** (Nextcloud and others), a
**GitHub** repository, or **CouchDB**.

It is meant for personal use, and there are two ways to use it:

- **Published plugin + setup code.** Install the release from this repository into any vault, with
  [BRAT](https://github.com/TfTHacker/obsidian42-brat), then scan a QR code from the
  [configurator](https://t1nk333r.github.io/personal-vault-sync/) to connect it. Releases and the
  configurator contain no credentials.
- **Your own build with credentials baked in.** Put your connection settings in `.env`, build, and
  copy the plugin to each device. It syncs with no setup.

## How it works

- **Three-way sync.** Every file is compared on this device, on the remote, and in a snapshot taken
  at the end of the last successful sync. That tells an edit apart from a delete, and a change on one
  side from a change on both. The snapshot is `sync-state.json` in the plugin's folder, one per device.
- **Conflicts keep both versions.** If a note changed on two devices, the device that notices keeps
  its own version under the original name. The other version is saved next to it as
  `Name (conflict 2026-12-01 153012).md`, and the copy syncs everywhere like any other file. A name
  that would pass the file systems' 255-byte limit is shortened to fit.
- **Safety stops.** A sync stops and changes nothing in three cases: the remote is suddenly empty,
  this vault is suddenly empty, or the sync would delete more files than the safety limit (25 by
  default). A side that holds only settings files counts as empty. Typical causes are a wrong bucket,
  a wiped server or a half-copied vault. The notice says what to do. If it really was intended, run
  **Force sync**. To upload this vault into a new or emptied remote, run **Reset sync history** on one
  device. The others notice that the remote was replaced and merge with it, keeping both versions of
  notes that differ, instead of applying their old history to it. The marker that tells them is
  `.personal-vault-sync/epoch.json` on the remote. Reset is refused while a sync is running.
- **Interrupted syncs pick up where they stopped.** Progress is saved every 10 seconds, so a sync cut
  short (the app closed, the phone went to sleep) does not redo the files it already transferred.
  Files are held in memory while they move, so at most 16 MB is in flight at once and a larger file
  moves on its own; attachments do not exhaust a phone's memory.
- **Edits made during a sync are kept.** A note you change on this device while a sync is running is
  left for the next sync instead of being overwritten or deleted.
- **A new device merges, it never deletes.** With no sync history, files that exist on only one side
  are copied to the other. Files that are identical on both sides are left alone. Files that differ
  become conflict copies.
- **What never syncs:**
  - the plugin's own folder, which holds the credentials, its `data.json` and the sync history;
  - hidden files and folders;
  - `.trash/`, `.git/`, `node_modules/`, `.DS_Store`, `Thumbs.db`, `desktop.ini`, and the `Icon`
    file Finder adds for a custom folder icon;
  - a remote file with a folder named `.` or `..` in its path, which could otherwise be written outside
    the vault. It is listed in the notice as skipped.

  The config folder (`.obsidian`) is skipped too, unless you turn on **Settings, themes and plugins**
  under What to sync. Even then, `workspace.json`, `workspace-mobile.json` and `cache/` stay per
  device. A device that has not synced its settings before takes the ones the other devices already
  use, and keeps its own versions as conflict copies, so a new phone's defaults do not turn off your
  plugins and theme elsewhere.
- **When it syncs:**
  - automatically: shortly after Obsidian starts, every 5 minutes, and when the app comes back to
    the foreground on a phone;
  - optionally: a few seconds after you stop typing;
  - manually: from the ribbon icon, the status bar (desktop), or the **Sync now** command.

  Automatic syncs wait while the plugin's settings tab is open. After the storage settings change,
  they also wait until you run **Sync now** once, so a typo in a bucket name does not start a sync with
  the wrong place.

Commands: **Sync now**, **Force sync (skip safety checks)**, **Reset sync history**, **Show setup code
for another device**, **Import setup link**.

## Quick start with Garage

1. **On the Garage server:** create a bucket and a key for the phones.

   ```sh
   garage bucket create obsidian
   garage key create obsidian-phones          # prints the Key ID (GK…) and Secret key
   garage bucket allow --read --write obsidian --key obsidian-phones
   ```

2. **Here:** fill in `.env` and build.

   ```sh
   npm install
   cp .env.example .env        # set S3_ENDPOINT, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY
   npm run build               # dist/plugin/ (credentials baked in) and dist/setup.html
   npm run starter-vault       # dist/starter-vault/Vault/ and Vault.zip
   ```

   `S3_REGION` must match `s3_region` in `garage.toml` (Garage's default is `garage`). Keep
   `S3_PATH_STYLE=true`. Use `npm run starter-vault -- --name "My Notes"` to choose the vault name.

3. **Install on each device** (see below). Sync the device that already has your notes first: it
   uploads them. The other devices start from the empty starter vault and download everything on
   their first sync.

### Garage notes

- **The endpoint is Garage's S3 API** (`api_bind_addr` in `garage.toml`, usually behind a reverse
  proxy such as `https://s3.example.com`). The Garage web UI and the website-hosting endpoint
  (`[s3_web]`) do not work as the sync endpoint, though website hosting can serve the setup page
  (see [Publishing the setup page](#publishing-the-setup-page-on-garage)).
- **Use `https://`** with a certificate the phone trusts. Phones may refuse plain `http://`.
- **If the server has a private address,** phones reach it only on your LAN or over a VPN such as
  WireGuard or Tailscale. Away from home, automatic syncs fail with a single notice rather than one
  every few minutes, and the next sync after you reconnect catches up.
- **CORS is not needed.** The plugin sends its requests through Obsidian's own HTTP client.

Garage v2.1.0 is covered by the integration tests.

## Installing on each device

### Into a vault you already have (BRAT)

[BRAT](https://github.com/TfTHacker/obsidian42-brat) installs plugins from a GitHub repository's
releases and keeps them updated. The [configurator](https://t1nk333r.github.io/personal-vault-sync/)
shows both steps as QR codes, so on a computer you can scan them with the phone.

1. In Obsidian, open Settings → Community plugins, turn community plugins on, and install and enable
   **BRAT** (or open `obsidian://show-plugin?id=obsidian42-brat`, which goes straight to it).
2. Open `obsidian://brat?plugin=t1nk333r/personal-vault-sync` on the device. BRAT opens with the
   repository filled in. Tap **Add plugin**, then check that Personal Vault Sync is enabled under
   Community plugins.
3. Connect it by scanning a setup code (see
   [Setting up phones without baked credentials](#setting-up-phones-without-baked-credentials)).

Without the link, run **BRAT: Plugins: Add a beta plugin for testing** from the command palette and
enter `t1nk333r/personal-vault-sync`. The release is built without credentials, so a setup code is always
needed.

### As a new vault (starter vault)

The **starter vault** is an empty vault with the plugin already installed and enabled. It is the easy
route on phones, especially iPhone, where the Files app hides the `.obsidian` folder. Each release has
a credential-free `Vault.zip`, and the configurator links to one. `npm run starter-vault` makes one
from your own build, with your credentials if you baked them in.

**iPhone / iPad**

1. Install Obsidian and open it once, so its folder exists in Files.
2. AirDrop `Vault.zip` to the phone, or download it from the configurator. Open it in Files to unzip
   it.
3. Move the `Vault` folder to **On My iPhone → Obsidian**. Keep the vault out of iCloud Drive, or two
   sync systems will fight over it.
4. In Obsidian, open the vault and choose **Trust author and enable plugins**.

Without AirDrop, connect the phone to a Mac, open it in Finder → Files and drag the folder onto
Obsidian.

**Android**

1. Copy `Vault.zip` to the phone, or download it from the configurator. Extract it, for example
   with Files by Google.
2. In Obsidian, choose **Open folder as vault**, pick the folder and trust the plugin.

### By hand (desktop)

Copy `main.js` and `manifest.json` (from a release, or `dist/plugin/` after a build) into
`<vault>/.obsidian/plugins/personal-vault-sync/`, then enable **Personal Vault Sync** under
Settings → Community plugins.

## Setting up phones without baked credentials

If you installed a release, or would rather not copy a file with credentials around, use setup codes:

1. Install a plugin with no credentials: a release (through BRAT or the starter vault), or your own
   `npm run build:no-env`.
2. Open the [configurator](https://t1nk333r.github.io/personal-vault-sync/), or `dist/setup.html`
   from your build. It is a single file and makes no network requests, wherever it is served from:
   nothing you type leaves the browser.
   Fill in the connection, add a **passphrase**, and it shows a QR code and an
   `obsidian://personal-vault-sync?…` link. The passphrase needs the page opened over `https://` or
   from a file: on a plain `http://` page the browser offers no encryption, and the page says so.
3. Scan the code with the phone's camera and open the link in Obsidian. Enter the passphrase and
   confirm the settings it shows you, including where the vault will be sent. If the camera will not
   open the link, copy it and use **Import setup link** instead. When the settings are too long for a
   QR code (usually a long exclude list), the page offers only the link: send it to the phone, for
   example in a note or a message to yourself.

Encrypted links from the current configurator need plugin 0.1.1 or later. If a phone says the
passphrase is wrong although it is right, update the plugin in BRAT first.

A device that is already set up can make a code for the next one: Settings → Personal Vault Sync →
**Show setup code**. A code without a passphrase contains your credentials in readable form. With a
passphrase it is encrypted (AES-GCM, key from PBKDF2-SHA256 with 600,000 iterations).

`setup.html` can also export the same settings as a `.env` file for `npm run build`.

### Publishing the setup page on Garage

The configurator is already on GitHub Pages. To serve your own copy, for example one that can reach
only your LAN, Garage can host a bucket as a website. Phones then open the setup page and download the
starter vault in Safari or Chrome.

```sh
# On the Garage server: a bucket served as a website, and a key that may write to it
garage bucket create vault-setup
garage bucket website --allow vault-setup
garage key create site-publisher
garage bucket allow --read --write vault-setup --key site-publisher

# Here: site.env holds S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY for site-publisher
npm run build:no-env
npm run publish-site -- --bucket vault-setup --env site.env
```

The page is then at, for example, `https://vault-setup.web.example.com/` (the bucket name followed by
`root_domain` from `[s3_web]` in `garage.toml`). Garage serves websites over plain HTTP, so put a
reverse proxy with HTTPS in front: without it, the page cannot add a passphrase. It uploads two
files: `index.html` (the setup page) and `Vault.zip` (the starter vault). When the page is served
from a website, it links to the zip.

Anyone who can reach the website can download these files. That is why `publish-site` refuses to
upload a plugin built with credentials, and why it is worth a separate key. Do not give the phones'
key write access to this bucket: a lost phone could then replace the plugin that the other devices
download. `site.env` is git-ignored like `.env`.

## Settings

Every setting can be changed in the plugin's settings tab, which has Test connection and service
presets. They can also be baked in through `.env`. Settings changed on a device are stored in that
device's `data.json` and win over baked ones. WebDAV and CouchDB passwords are kept exactly as typed,
spaces included; other fields are trimmed.

| `.env` variable                                         | Default               | Meaning                                                              |
| ------------------------------------------------------- | --------------------- | -------------------------------------------------------------------- |
| `SYNC_BACKEND`                                          | (the one configured)  | `s3`, `webdav`, `github` or `couchdb`                                |
| `S3_ENDPOINT`                                           |                       | Service URL without the bucket                                       |
| `S3_REGION`                                             | `us-east-1`           | Garage: `s3_region` from `garage.toml`                               |
| `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` |                       |                                                                      |
| `S3_PREFIX`                                             | (none)                | Folder in the bucket, so one bucket can hold several vaults (no `.` or `..` folders) |
| `S3_PATH_STYLE`                                         | `true`                | `endpoint/bucket/key`; needed by Garage, MinIO, most self-hosted     |
| `WEBDAV_URL`, `WEBDAV_USERNAME`, `WEBDAV_PASSWORD`      |                       | Folder URL for the vault; created if missing                         |
| `GITHUB_TOKEN`, `GITHUB_OWNER`, `GITHUB_REPO`           |                       | See the GitHub notes below                                           |
| `GITHUB_BRANCH`                                         | `main`                |                                                                      |
| `GITHUB_PREFIX`                                         | (none)                | Folder in the repository                                             |
| `COUCHDB_URL`, `COUCHDB_USERNAME`, `COUCHDB_PASSWORD`   |                       |                                                                      |
| `COUCHDB_DATABASE`                                      | `obsidian-vault-sync` | Created if missing                                                   |
| `SYNC_INTERVAL_MINUTES`                                 | `5`                   | 0 turns the timer off                                                |
| `SYNC_ON_STARTUP`                                       | `true`                |                                                                      |
| `SYNC_ON_RESUME`                                        | `true`                | When the app returns to the foreground                               |
| `SYNC_ON_CHANGE_DELAY_SECONDS`                          | `0`                   | Sync this long after the last edit; 0 turns it off                   |
| `SYNC_CONFIG_DIR`                                       | `false`               | Also sync `.obsidian` (themes, other plugins, settings)              |
| `SYNC_EXCLUDE`                                          | (none)                | Patterns, one per line, e.g. `"Private/\n*.mp4"`                     |
| `SYNC_MAX_FILE_SIZE_MB`                                 | `50`                  | Larger files are skipped and listed in the notice                    |
| `SYNC_DELETE_SAFETY_LIMIT`                              | `25`                  | Stop before deleting more than this in one sync; 0 turns it off      |

`SYNC_CONFIG_DIR` also syncs the other plugins' `data.json` files, including any secrets they store.

### Excluding files

Patterns work like `.gitignore` lines, applied to paths inside the vault. Lines starting with `#`
are comments.

| Pattern          | Leaves out                                                        |
| ---------------- | ----------------------------------------------------------------- |
| `Private/`       | every folder named `Private`, at any depth                        |
| `/Private/`      | only the top-level `Private` folder                               |
| `*.mp4`          | every `.mp4` file, at any depth                                   |
| `Archive/*.pdf`  | PDFs directly in the top-level `Archive` (an inner `/` anchors)   |
| `**/drafts/*.md` | notes directly in any folder named `drafts`, including top level  |
| `Inbox/**`       | everything under the top-level `Inbox`                            |
| `[Pp]rivate/`    | every folder named `Private` or `private`                         |

Two `.gitignore` features work differently, and the settings tab and setup page point out lines that
use them: a line starting with `!` does not bring files back (it leaves out a file named `!...`), and a
backslash separates folders like `/` instead of escaping the next character.

Excluding a path only stops syncing it from now on. Copies already on other devices or on the remote
are left as they are.

## Backend notes

- **S3:** works with any S3-compatible service; the settings tab has presets for Garage, Cloudflare
  R2, Backblaze B2, Amazon S3 and MinIO. Give the key access to the one bucket only. Phone clocks that
  drift are corrected automatically, on Garage as well as AWS.
  - Writes and deletes are conditional: if another device changed the file in between, this sync
    leaves it for the next one instead of overwriting it. AWS, MinIO and R2 enforce this on the
    server. Garage does not enforce them, so the plugin checks a file's version right before replacing
    or deleting it. A small window remains: two devices writing the same file at the same moment, or
    creating the same new file, can both succeed, and the later write wins without a conflict copy.
  - A web page where the S3 API should be (for example Garage's website endpoint) is refused with a
    clear error, instead of looking like an empty bucket.
- **WebDAV:** use the URL of the vault's folder, for example
  `https://cloud.example.com/remote.php/dav/files/me/Vault` on Nextcloud. Missing folders are created.
  Use an app password where the server offers one. A reverse proxy that serves the folder under
  another path works too.
- **GitHub:**
  - Use a **private** repository that already exists; it may be empty.
  - Use a fine-grained token limited to that repository, with Contents: read and write.
  - Each sync becomes a commit named `Obsidian <device> (<vault name>): vault sync (N updated, M
    deleted)`, for example `Obsidian iOS (Notes): vault sync (3 updated, 0 deleted)`, so you get full
    history. The first sync into an empty repository adds an `initial vault sync` commit before it.
  - Large syncs are committed every 50 files. GitHub allows about 80 such requests a minute, so a
    large first upload can hit its rate limit. What was committed is kept, and syncing pauses until
    GitHub allows more, then resumes by itself.
  - With a folder in the repository (`GITHUB_PREFIX`), only that folder is read and changed.
  - This backend has not been run against GitHub yet. Its integration test is opt-in, because it
    writes to a real repository (see Development).
- **CouchDB:** one document per file, with the content as an attachment. The database is created if
  missing. It is **not** compatible with Self-hosted LiveSync databases, so do not point it at one.

## Security

- **A build made from `.env` contains your credentials in plain text.** Anyone with `main.js`, the
  starter vault or the zip can use them. The build prints a warning, and the first line of `main.js`
  says which secrets it contains. Move these files directly to your own devices and delete the
  copies afterwards.
- `.env` (and any `*.env`), `dist/` and `test/.tmp/` are git-ignored. Never commit them, and publish
  only a credential-free build (`publish-site` and `check-public` check).
- GitHub releases and the GitHub Pages site are built by GitHub Actions with `build:no-env`, from
  this repository only, so they never see your `.env`.
- The build reads only the `.env` file, never your shell environment.
- Give each credential the least access that works: one bucket, one repository, one database.
- **If a phone is lost,** revoke its key, for example with `garage key delete obsidian-phones`. Then
  build with a new one.
- Credentials and the sync history stay inside the plugin's folder, which never syncs.
- There is **no end-to-end encryption.** The storage server sees your notes, so use storage you
  trust and HTTPS.
- **Sync is not a backup.** A delete or a bad edit syncs to every device. Turn on bucket versioning
  or snapshots on the server, or keep separate backups.

## Development

```sh
npm run build                     # dist/plugin/ with ./.env baked in, and dist/setup.html
npm run build:no-env              # without credentials
npm run build -- --env other.env  # bake another file
npm run dev                       # rebuild on change (re-run after editing .env)
npm run starter-vault             # dist/starter-vault/Vault/ and Vault.zip from the last build
npm run publish-site -- --bucket B  # setup page + starter vault to a Garage website bucket
npm run check-public              # dist/ has no credentials and the versions agree
npm run typecheck
npm test                          # unit tests
npm run test:backends             # integration tests against servers in Docker
```

`test:backends` needs Docker and starts throwaway containers on 127.0.0.1: rclone WebDAV, rclone S3,
Garage v2.1.0 and CouchDB 3. GitHub runs only if you opt in, because it writes to a real
repository:

```sh
TEST_GITHUB_TOKEN=… TEST_GITHUB_REPO=owner/repo [TEST_GITHUB_BRANCH=main] npm run test:backends
```

It writes into an `integration-<timestamp>` folder in that repository and leaves it there.

### Releases and GitHub Pages

Three workflows in `.github/workflows/` build with `build:no-env` and run `check-public` first:

- **CI** runs the type check, the unit tests and a build on pull requests and branches.
- **Pages** publishes the configurator (`index.html`) and a starter vault (`Vault.zip`) to
  <https://t1nk333r.github.io/personal-vault-sync/> on every push to `main`.
- **Release** publishes `main.js`, `manifest.json` and `Vault.zip` when a version tag is pushed.

To release, bump the version and push the tag:

```sh
npm version patch                 # or minor; also updates manifest.json and tags e.g. 0.1.1
git push --follow-tags
```

BRAT compares the release tag with the version in `manifest.json`, so tags have no `v` prefix
(`.npmrc` sets that) and the Release workflow refuses a tag that does not match. A tag with a hyphen,
such as `0.2.0-beta.1`, becomes a pre-release.

Layout:

- `src/engine.ts`: the sync logic.
- `src/backends/`: one file per storage.
- `src/main.ts`: the plugin.
- `webapp/`: the setup page.
- `scripts/`: the build, starter-vault, publish-site, check-public and version-bump scripts.
- `.github/workflows/`: CI, GitHub Pages and releases.

The plugin uses only Obsidian's APIs (`requestUrl`, the vault adapter), so it runs on mobile.
