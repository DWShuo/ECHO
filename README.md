# ECHO — Mirror public Git repositories to self-hosted GitLab

ECHO is a self-hosted Git mirroring tool that copies public repositories from GitHub, GitLab, Forgejo, Gitea and other HTTP(S) Git hosts into your own GitLab instance. Mirror an entire repository, follow its default branch or sync just the branches you need.

Schedule automatic updates from the web console or sync on demand from the console or CLI. ECHO skips the Git object transfer when the source and destination already match. You can limit how much disk space ECHO keeps for local copies.

[Quick start](#quick-start-with-docker-compose) · [Branch selection](#choose-what-to-mirror) · [Scheduling](#schedule-automatic-syncs) · [Storage](#see-what-is-using-disk-space) · [Status API](#read-only-status-api)

![Mirrors dashboard showing five synced repositories, one failed push, 24 hours of history and the next scheduled sync](docs/echo-dashboard.png)

The screenshots use sample data. [View the mobile dashboard](docs/echo-dashboard-mobile.png) or [try the local demo](#local-demo).

## Quick start with Docker Compose

This walkthrough uses the public ECHO image for Linux AMD64. You need Docker with Compose v2 or later and a GitLab account that can create projects and push to them. You can skip building an image, configuring a registry and installing Bun.

[Configure access](#configure-access) · [Start ECHO](#start-echo) · [Connect GitLab](#connect-gitlab) · [Create your first mirror](#create-your-first-mirror) · [Troubleshooting](#troubleshooting)

### Configure access

Save [docker-compose.yaml](docker-compose.yaml) in a new directory on your Docker host. Run all Compose commands from that directory. If you already cloned ECHO, use the repository directory.

Docker Compose publishes ECHO on all IPv4 interfaces (`0.0.0.0`) on port `4321` by default. For a homelab, leave `ECHO_BIND` as is.

Create `.env` beside `docker-compose.yaml` and set `ECHO_ORIGIN` to the URL you’ll open in your browser. Replace `192.168.1.10` with your Docker host’s LAN IP.

```dotenv
ECHO_ORIGIN=http://192.168.1.10:4321
```

If you use an HTTPS reverse proxy, set `ECHO_ORIGIN` to the console URL, such as `https://echo.example.com`. Forward requests to port `4321` and preserve the Host and Origin headers.

#### Where does the GitLab URL go?

| Your self-hosted GitLab instance | In `.env` | In ECHO under **Destination → GitLab instance URL** |
| --- | --- | --- |
| HTTPS (recommended) | Leave `ECHO_HTTP_GITLAB` empty | `https://gitlab.example.com` |
| HTTP on a trusted network | Add `ECHO_HTTP_GITLAB=http://192.168.1.20` | `http://192.168.1.20` |

Replace the examples with your GitLab base URL. Include any nonstandard port and omit the repository path. The HTTP setting allows that one destination. You still enter the URL and token in the console. HTTP exposes the token and repository traffic in transit.

### Start ECHO

```sh
docker compose up -d
docker compose ps
```

Once the `echo` service is healthy, open the URL you set in `ECHO_ORIGIN`. Enter a new administrator password twice and select **Create password**. Save it for future sign-ins.

### Connect GitLab

1. In GitLab, choose an existing group, subgroup or personal namespace for your mirrors. For example, create a group named `upstream` or use your GitLab username.
2. Create a personal access token with the `api` and `write_repository` scopes. The account needs permission to create and push projects in that namespace.
3. In ECHO, open **Destination**. Enter your **GitLab instance URL** and **Personal access token**, then select **Connect GitLab**.
4. Under **Connection status**, check that the status is **Connected** and **Account** shows the expected GitLab user. Under **Mirror defaults**, choose a default namespace and select **Save defaults**.

[View the connected Destination screen and mirror defaults](docs/echo-destination.png)

### Create your first mirror

1. Select **Add mirror** and paste the public clone URL, for example `https://github.com/octocat/Hello-World.git`. ECHO lists branches and counts tags without cloning the repository.
2. Choose a GitLab namespace. ECHO fills in the project name from the URL. For example, selecting the `upstream` group gives you `upstream/Hello-World`. You can type a different name or select **Auto** to restore the suggestion.
3. Choose the [branches, tags and visibility](#choose-what-to-mirror). Select **Create and sync**, review the summary and confirm. ECHO creates the project for you. Choose an unused path so the mirror has a dedicated project.
4. Once the mirror shows **Synced**, open the GitLab project from the inspector and check the default branch and latest commit.

Keep the generated project description intact. ECHO uses it to verify the source on later runs. Issues, merge requests and Git LFS objects stay outside the mirror.

### Choose what to mirror

In this example, ECHO will copy `main` and `develop` into the private GitLab project `upstream/beacon`. The other branches and all tags stay on the source.

![Add mirror with two branches selected, main as the GitLab default, tags off and private visibility](docs/echo-add.png)

| Setting | Behavior |
| --- | --- |
| **All branches** (default) | Includes new source branches on subsequent syncs. |
| **Default only** | Follows the source default branch. If the default changes, ECHO keeps the old GitLab branch and starts tracking the new one. |
| **Selected** | Search and check one or more branches. Choose the GitLab default if you select several. A missing selection stops the run before ECHO updates GitLab. |
| **Mirror tags** (on by default) | Includes all tags. Tags can pull in history from branches you excluded. Turn this off for the smallest branch-only mirror. |
| **Visibility** | Choose **Private** (default), **Internal** or **Public**. GitLab permissions, group visibility and instance policy still apply. Wider access requires confirmation. |

For example, to mirror only `main` even if the upstream default changes, choose **Selected**, check `main` and switch **Mirror tags** off. ECHO fetches that branch and its reachable history. Changing the tracked references invalidates the old local cache. Keeping excluded branches in GitLab still uses space there.

Save your preferred namespace, automatic naming, branch mode, tags and visibility under **Destination → Mirror defaults**. These defaults apply to new mirrors only. With **Selected**, choose the specific names when adding each repository.

### Change an existing mirror

Open the inspector, select **Edit mirror**, adjust the settings and select [**Review changes**](docs/echo-edit.png). Excluded branches and tags stay in GitLab by default. To remove the listed copies, enable removal and type the exact project path. ECHO checks each previously synced commit or tag ID before deletion. If GitLab changed one, review the settings again. A new project path leaves the old project intact. Visibility changes affect the entire project, including any retained history.

**A mirror can overwrite history.** Source updates can force-update tracked references. Removing a tracked source branch in **All branches** mode or deleting a tracked tag with tags enabled can also remove its GitLab copy. GitLab protection rules may block updates. Keep independent backups.

Existing installations keep their original full-sync behavior until you apply settings to a mirror. Legacy full sync can prune destination-only branches and tags. After upgrading, a successful sync records which references ECHO manages. Without that record, the editor keeps existing GitLab copies when narrowing the scope. Clearing the cache preserves the tracking record.

## Everyday use

- Select **Sync** for one mirror or **Sync all** for the whole list. **Synced** describes the last run.
- Select a mirror and press Enter to open the [mirror inspector](docs/echo-inspector.png). Choose a run to see which step failed. [**Activity**](docs/echo-activity.png) shows runs across projects. Press F1 on the Mirrors screen for keyboard shortcuts.
- **Edit mirror** can change the destination and queue a sync. **Remove mirror** stops tracking the mirror. Both actions keep the previous GitLab project.

### Schedule automatic syncs

Automation starts **off** on new installations and when upgrading from a version without scheduling. Later upgrades preserve saved schedules. To turn it on, open **Schedule**, enable **Automatic sync**, choose an interval and select **Save schedule**. The web server runs the scheduler even with the browser closed. It shares ECHO’s SQLite database and worker pool. The CLI remains on demand.

![Schedule with a six-hour default, an hourly override for relay and a manual-only schedule for core](docs/echo-schedule.png)

- The default is **every 6 hours**. Choose 15 minutes, hourly, every 6 hours, daily, weekly or a custom interval from 1 to 43,200 whole minutes. Daily and weekly mean 24 and 168 elapsed hours. The console displays deadlines in your browser’s time zone.
- Each new mirror inherits the global schedule. Under **Mirror schedules**, find a project and select **Edit**. Set a different interval or **Manual only** and save. You can also open its schedule from the inspector. Manual only still permits **Sync** and **Sync all**.
- **Stagger start times** spreads first runs over up to a quarter of the interval, capped at 30 minutes. With the default settings, first runs start between 6 hours and 6 hours 30 minutes after enabling. Later runs keep their interval. Changing the interval or staggering restarts affected timers.
- ECHO checks for due work every five seconds. Busy mirrors cannot run twice at once. Scheduled syncs use the same branch, tag and cache settings as manual runs. Unchanged mirrors skip Git object transfer.
- Failed automatic runs retry after 1, 2 and 4 minutes by default. Choose **Off** or up to five retries (8 and 16 minutes for the last two). A successful manual sync clears a pending retry. After the retry cycle, the regular interval resumes.
- Pausing automation lets active jobs finish and clears pending timers. Re-enabling starts fresh timers. Restarting the server preserves deadlines and attempts, with one catch-up run per overdue mirror as capacity becomes available.

Check **Activity** or the inspector to see whether a run was manual, scheduled or a retry. Automatic runs can overwrite or remove tracked references just like manual runs.

### See what is using disk space

Open **Storage → Overview** to find the largest local copies. Select a repository to see when ECHO last detected a source change and how it fetched the latest update. On mobile, the details expand under the selected row.

![Storage overview with the selected repository and its local cache size](docs/echo-storage.png)

- To free space, select **Clear** beside the size and confirm. This removes only the local copy. The GitLab project, mapping and run history stay intact. Wait for queued and active syncs to finish first.
- **Trends** shows seven days of cache usage and the latest 30 cache events. History starts when you upgrade. The hit rate counts successful transfers that reused a local copy. Unchanged checks and default-branch-only updates are excluded.
- **View mirror** opens the run log. Git reports rounded pack sizes for some transfers. A dash means the size is unknown.
- **Settings** shows the active limits, rebuild mode and worker count. To change them, edit [the Compose settings](#compose-settings) in `.env` and run `docker compose up -d`.

[Mobile overview](docs/echo-storage-mobile.png) · [Trends](docs/echo-trends.png) · [Mobile trends](docs/echo-trends-mobile.png) · [Upgrade notes and benchmark results](docs/storage-upgrade.md)

## Read-only status API

Anyone who can reach ECHO can read this endpoint without a token or login, including from another website. It reports sync counts, disk usage, GitLab connectivity and active alerts. Mirror alerts include the GitLab project path. Admin operations still require sign-in.

Poll `GET /api/v1/status` every 30 seconds. Replace the example URL with the address you use to open ECHO. Compose reads `.env` automatically, but a separate shell running curl needs its own value.

```sh
ECHO_ORIGIN=http://192.168.1.10:4321
curl -fsS "$ECHO_ORIGIN/api/v1/status"
```

The [status API reference](docs/milestone-6.md) covers the response, alert codes and how retries count toward the success rate. No additional port or container is required.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| ECHO fails to start | Run `docker compose logs --tail=50 echo`. If port 4321 is busy, change `ECHO_PORT` and update the port in `ECHO_ORIGIN` and your browser URL. |
| The console returns 403 | Match `ECHO_ORIGIN` to the browser’s scheme, hostname and port. For HTTP, use loopback or a private IPv4 address. |
| ECHO requests HTTPS for GitLab | Use the HTTPS base URL or check that `ECHO_HTTP_GITLAB` matches the HTTP base URL in **Destination**. |
| GitLab connection fails | Check the instance URL, token expiration and scopes. Use **Destination → Test connection** for a saved connection. |
| Project creation or push fails | Inspect the failed stage. Check the namespace, project permissions, existing project description and branch or tag protections. Select **Retry** after correcting the cause. |
| Cache is empty after a successful sync | An unchanged mirror needs no local copy. Check the size and age limits under **Storage → Settings** if you expected ECHO to keep a changed repository. |
| Sync runs out of disk space | Check **Disk free** on the cache volume. Temporary workspaces need space beyond the retention budget. Clear unused copies or reduce `ECHO_SYNC_WORKERS` to run fewer transfers at once. |

After editing `.env`, run `docker compose up -d` again to apply the changes.

## Compose settings

See [the example environment file](.env.example) for a starting point.

| Variable | Default | Purpose |
| --- | --- | --- |
| `ECHO_IMAGE` | `ghcr.io/dwshuo/echo:latest` | Image to run, including the registry path and tag |
| `ECHO_DATA_DIR` | `./data/compose` | Persistent host directory mounted at `/data` |
| `ECHO_CACHE_DIR` | `./cache` | Dedicated host directory mounted at `/cache` |
| `ECHO_CACHE_SIZE` | `20GB` | Retained Git data budget. Use `0` to keep no repositories or `unlimited` to disable both limits. |
| `ECHO_CACHE_MAX_AGE` | `30d` | Expire inactive repositories after a duration such as `12h` or `30d`. Use `unlimited` to enforce only the size budget. |
| `ECHO_CACHE_REBUILD` | `auto` | Choose where to rebuild an evicted repository. Options are `auto`, `gitlab` and `upstream`. |
| `ECHO_SYNC_WORKERS` | `3` | Number of parallel sync jobs per process, from 1 to 32. Set to `1` for sequential runs. |
| `ECHO_BIND` | `0.0.0.0` | Publishes ECHO on all IPv4 interfaces by default. |
| `ECHO_PORT` | `4321` | Port to open on the Docker host |
| `ECHO_ORIGIN` | Localhost on the published port | URL you use to open ECHO in your browser, including scheme and any nonstandard port, without a path |
| `ECHO_HTTP_GITLAB` | Empty | Base URL of your self-hosted GitLab instance if it uses HTTP, e.g. `http://192.168.1.20`. Leave empty for HTTPS. |

## Updates and backups

To update to the newest image for your configured tag, run the following command from the Compose directory.

```sh
docker compose pull && docker compose up -d
```

To roll back, set `ECHO_IMAGE` to a compatible image tagged with a previous commit SHA and run the same command.

**Keep your data.** Keep the same data directory across updates. If you replace an older Compose file, first save any custom settings in `.env` so the new file uses the same image, network settings, and storage.

### Change or recover the admin password

- Under [**Admin → Change password**](docs/echo-admin.png), enter your current password, then enter the new one twice. Saving signs out other sessions. Use **Admin → Sign out** to end your own session.
- ECHO stores new passwords as salted Argon2id hashes in `/data/admin.password`. Keep the same host directory mounted at `/data` on updates. Replacing the container ends browser sessions, but your password stays the same. Sign in again after a restart or after 12 hours.
- Existing installations retain their previously generated password. If you still use the original generated password, retrieve it privately with `docker compose exec echo cat /data/admin.password` and change it in Admin. After a change that file contains a hash and cannot be used to look up the password.
- If you lose the password, restrict network access to your own workstation, stop the service, move only `admin.password` to a secure backup location, then start ECHO and complete setup again. Leave `token.key` and the database in place. Avoid reverting to builds that only understand plaintext passwords.

### Storage

**Back up the application data.** Stop ECHO before copying `./data/compose` (mounted at `/data`). Keep the SQLite database, `token.key` and `admin.password` together. Use a separate backup for GitLab itself. The container prepares both mounts for UID 1000.

**The repository cache is disposable.** Give each installation its own cache directory. Use **Admin → Clear cache** between syncs to reclaim space. This keeps your mappings, history and GitLab projects. You can also remove the cache while ECHO is stopped. ECHO recreates it automatically.

Before transferring Git objects, ECHO checks the source branches and tags against GitLab. Matching references need no clone, even with an empty cache. ECHO can correct a default branch change on its own. When references differ, ECHO fetches incrementally from the source if a cached copy exists.

- ECHO favors frequently changing repositories that take longer to fetch relative to their size. Unchanged checks do not extend retention. The web server also checks for expired or abandoned entries at startup and hourly when idle.
- The budget covers retained repositories. Leave additional free space for Git operations. Temporary workspaces live on the cache volume so ECHO can retain a completed fetch without duplicating it. Even with a zero budget, a sync needs room for the repository and a small cache index.
- **Upgrading from an earlier version?** Keep the same `ECHO_DATA_DIR` and add the new cache mount. ECHO preserves existing history and builds a fresh cache as repositories change. Previous versions stored bare repositories in `/data/clones`. ECHO leaves this legacy directory untouched. After verifying the upgrade, stop ECHO and remove the old clones if you want to reclaim that space. Exclude them from application backups.

### Rebuilding an evicted repository

If your GitLab server is on the LAN, ECHO can download its existing copy and fetch just the missing changes from the public source. This saves internet bandwidth at the cost of a local transfer. The public source still determines the final branches and tags.

| Rebuild mode | When ECHO uses GitLab |
| --- | --- |
| `auto` | GitLab looks local and the source looks remote. ECHO recognizes private IPv4 addresses, localhost, loopback addresses `127.0.0.1` and `::1`, and names ending in `.lan`, `.local` or `.home.arpa`. |
| `gitlab` | Prefer GitLab whenever its copy can be verified. Useful for an internal server with a custom DNS name. |
| `upstream` | Always fetch missing repositories directly from the source. |

ECHO keeps a small fingerprint of the last verified source URL and branch and tag IDs, even with zero retention. **Clear cache** removes repositories and keeps those fingerprints. If you remove the entire cache directory, ECHO learns them again at the next successful check.

ECHO checks the GitLab project identity before syncing. A missing fingerprint, changed destination refs or failed seed transfer causes a fresh upstream fetch. An identity mismatch stops the sync. The run log shows the rebuild stages. ECHO also checks cached Git object connectivity before reuse and rebuilds when that check fails.

### Tuning parallel syncs

**Sync all** and CLI batches use the same worker limit. Jobs finish independently and the CLI prints results in completion order. A second request for an active project cannot start another copy. Lower the worker count if your Docker host has limited disk space or your GitLab server is busy.

ECHO checks for 64 MiB of free space per active workspace before admitting another transfer. This is a minimum check. Simultaneous large fetches can require much more disk space.

## Build with GitLab CI and your own registry

If you already run GitLab CI/CD, use the included [pipeline](.gitlab-ci.yml) to build and publish ECHO. It stores Docker images in the **GitLab Container Registry**. A job artifact store alone won't work.

### Build the image in GitLab

1. Create a GitLab project for ECHO and enable its Container Registry.
2. Make sure a runner can run rootless BuildKit. The pipeline selects runners tagged `kubernetes` by default. If your runner uses a different tag, set the project CI/CD variable `ECHO_RUNNER_TAG` to that tag.
3. Push the ECHO source to your project's default branch. Wait for the `test` and `build-image` jobs to pass.
4. Open **Deploy → Container Registry** in the project. Copy the image path and choose a tag.

GitLab supplies the registry address and job credentials. Every branch or tag build publishes an image tagged with the full commit SHA. Only the default branch updates `latest`. The `build-cache` tag stores build layers.

### Point Compose at your build

Set `ECHO_IMAGE` in `.env` beside `docker-compose.yaml` to the image path and tag you copied from GitLab. For example, your entry might look like this.

```dotenv
ECHO_IMAGE=registry.example.org/team/echo:latest
```

For a private registry, make sure the Docker host is signed in to the registry with `read_registry` access. Then start ECHO.

```sh
docker compose up -d
```

Continue with [Start ECHO](#start-echo).

**HTTP registries.** The pipeline variable `REGISTRY_INSECURE` defaults to `auto`. It uses HTTP only when GitLab uses HTTP and the registry shares its hostname. Set it to `false` to require TLS or `true` for an HTTP-only registry. The Docker host must also permit HTTP for that specific registry. This setting is separate from `ECHO_HTTP_GITLAB`.

## GitHub image tags

The [GitHub Actions workflow](.github/workflows/docker-publish.yml) runs the Dockerfile’s test stage before publishing the runtime image. Each successful build publishes a tag with the full commit SHA. Pushes to `main` also update `latest`. A Git tag like `v1.2.3` publishes the matching image tag without moving `latest`. To pin a build, set `ECHO_IMAGE` in `.env` to `ghcr.io/dwshuo/echo:<tag>`, replacing `<tag>` with the full commit SHA or release tag.

If you maintain a fork, the workflow uses your repository’s lowercase GHCR path and the built-in `GITHUB_TOKEN`. After the first publish, make the package public in its GitHub package settings if you want anonymous pulls. If you mirror from GitLab, make sure your release tags reach GitHub.

## Local development with Bun

Install Bun and Git 2.31 or later, then run this from the project directory.

```sh
bun run server.ts
```

Follow the password setup instructions at [Start ECHO](#start-echo) using the local URL http://localhost:4321. Skip the Docker commands and continue with [Connect GitLab](#connect-gitlab).

At-rest token encryption uses the `token.key` file in `data/web`, next to the SQLite database. The default cache for local development is `data/web-cache`. Keep those files together when backing up the app. `MIRROR_PORT` and `MIRROR_DATA_DIR` override the defaults. Run one web process per data directory.

## Run a mirror from the CLI

Install Bun and Git 2.31 or later. Copy `config.example.json` to `config.json` and replace the example URLs and project paths. Set `gitlabUrl` to the base URL of your instance. Create the target GitLab group or subgroup first, or use your own GitLab username as the namespace. Leave project creation to the app.

Set `GITLAB_TOKEN` through your environment or a local `.env` file. Use a GitLab personal access token with `api` and `write_repository` scopes and a user that can create and push projects in the chosen namespace. Use the GitLab HTTPS URL to protect the token in transit.

```bash
bun run cli.ts config.json upstream-mirrors/github-project
bun run cli.ts config.json
```

The CLI uses `ECHO_CACHE_DIR` when set. Otherwise it stores its cache under the configuration file’s `dataDir` (default `data`). Use a separate cache directory from the web console. The same size and age settings apply.

The first command runs one entry. The second runs every configured entry and continues through individual failures. A run prints one JSON result per repo and exits with status 1 if any entry fails. Run the same command again to refresh a mirror.

Each entry can include optional `settings`. For example, this entry tracks two branches and skips tags.

```json
{
  "source": "https://github.com/example/tool.git",
  "project": "upstream/tool",
  "settings": {
    "mode": "selected",
    "branches": ["main", "release/v2"],
    "defaultBranch": "main",
    "tags": false,
    "visibility": "private"
  }
}
```

Use `all`, `default` or `selected` for `mode`. Only `selected` needs `branches`. With one selected branch, ECHO uses it as the default. The CLI uses `visibility` (`private`, `internal` or `public`) only when creating a project. It leaves existing visibility alone. Preserve the project description and the tracking database `managed.sqlite3` in `dataDir`. The CLI keeps excluded references on scope changes. Original full mirrors without a selective history still force-update and prune all branches and tags, including destination-only references.

## Use the sync engine separately

Import `syncMirror(destination, mirror, dataDir)` from `src/mirror.ts` in a server-side handler or worker. Pass `{ url, token }` for the one GitLab destination and `{ source, project }` for the selected repo. The function resolves to the destination URL, project path, default branch, whether the project was created, and Git’s push output. It throws on failure. An optional fourth argument receives stage updates. For selective mirrors, persist the managed record provided to the sixth argument (a callback) and pass it back as the fifth argument on the next run for the same source and target. Keep the token server-side and treat configured clone URLs and the GitLab instance URL as administrator inputs.

The third argument is the directory for disposable Git data. The result includes an `outcome` of `initial`, `updated` or `unchanged`. For parallel calls, pass one shared `RepositoryCache` instance as the third argument and limit concurrency with `WorkerPool` from `src/workers.ts`. Only one process can write to a cache at a time. On startup, the web and CLI entry points reconcile interrupted workspaces and the cache index. Embedded callers can use `await new RepositoryCache(dataDir).maintain()` from `src/cache.ts` before processing their queue.

## Local demo

Run `bun run server.ts --demo` and open http://localhost:4367. The DEMO badge identifies a separate in-memory database with six sample mirrors. Retry, Sync all, and newly added mirrors simulate the sync stages locally. Restart the demo to restore the original data. The regular server uses port 4321. The demo uses a simulated GitLab destination and omits the public status API.

## License

ECHO is free software under the [GNU Affero General Public License, version 3 only](LICENSE) (`AGPL-3.0-only`), a copyleft license.
