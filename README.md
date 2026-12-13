# ECHO

ECHO mirrors public Git repositories from GitHub, GitLab.com, Forgejo, and other HTTP(S) Git hosts into your own GitLab instance. Start a sync from the web console or CLI to copy branches and tags on demand. The console shows sync history and lets you retry failed syncs.

## Install with Docker Compose

You need Docker with Compose v2 or later and a GitLab instance for your mirrors.

### Option 1 — Use the public GHCR image (default)

Compose pulls `ghcr.io/dwshuo/echo:latest` from GitHub Container Registry (GHCR). The image runs on Linux AMD64. You can start ECHO without a source checkout, a GitHub login, or a local build.

Save [docker-compose.yaml](docker-compose.yaml) in a directory on your Docker host. Run these commands from that directory:

```sh
docker compose pull
docker compose up -d --wait
docker compose ps
```

No `.env` file is required for the defaults. Continue with [first sign-in](#first-sign-in).

**Switching an existing installation to GHCR?** Remove only the `ECHO_IMAGE` override from your `.env` file or shell. Keep your data directory and other settings. Run `docker compose config --images` to confirm the image before you update.

### Option 2 — Build with your own GitLab runners and registry

If you already run GitLab CI/CD, use the included [pipeline](.gitlab-ci.yml) to build and publish ECHO. It stores Docker images in the **GitLab Container Registry**. A job artifact store alone won't work.

#### Build the image in GitLab

1. Create a GitLab project for ECHO and enable its Container Registry.
2. Make sure a runner can run rootless BuildKit. The pipeline selects runners tagged `kubernetes` by default. If your runner uses a different tag, set the project CI/CD variable `ECHO_RUNNER_TAG` to that tag.
3. Push the ECHO source to your project's default branch. Wait for the `test` and `build-image` jobs to pass.
4. Open **Deploy → Container Registry** in the project. Copy the image path and choose a tag.

GitLab supplies the registry address and job credentials. Every branch or tag build publishes an image tagged with the full commit SHA. Only the default branch updates `latest`. The `build-cache` tag stores build layers.

#### Point Compose at your build

Save [docker-compose.yaml](docker-compose.yaml) on the Docker host. Create or edit `.env` in the same directory. Set `ECHO_IMAGE` to your GitLab registry path and tag to override GHCR. For example:

```dotenv
ECHO_IMAGE=registry.example.org/team/echo:latest
```

Use the registry host and port from your image path. For a private registry, sign in with an account or deploy token that has `read_registry` access. Replace the example host below with yours.

```sh
docker login registry.example.org
docker compose config --images
docker compose pull
docker compose up -d --wait
docker compose ps
```

Check that `docker compose config --images` shows your GitLab image and that `echo` becomes healthy. You can use the same Compose file for local builds, GitLab, and GHCR.

**HTTP registries.** The pipeline variable `REGISTRY_INSECURE` defaults to `auto`. It uses HTTP only when GitLab uses HTTP and the registry shares its hostname. Set it to `false` to require TLS or `true` for an HTTP-only registry. The Docker host must also permit HTTP for that specific registry. This setting is separate from `ECHO_HTTP_GITLAB`.

### Option 3: Build locally

Clone this repository or extract the source archive. In the project directory, create or edit `.env` and set the local image tag:

```dotenv
ECHO_IMAGE=localhost/echo:local
```

Build the image and start ECHO from that directory:

```sh
docker build -t localhost/echo:local .
docker compose up -d --wait
```

Keep the override in place for future local builds. Continue with [first sign-in](#first-sign-in).

### How GitHub image tags work

The [GitHub Actions workflow](.github/workflows/docker-publish.yml) runs the Dockerfile’s test stage before publishing the runtime image. Each successful build publishes a tag with the full commit SHA. Pushes to `main` also update `latest`. A Git tag like `v1.2.3` publishes the matching image tag without moving `latest`. To pin a build, set `ECHO_IMAGE` in `.env` to `ghcr.io/dwshuo/echo:<tag>`, replacing `<tag>` with the full commit SHA or release tag.

If you maintain a fork, the workflow uses your repository’s lowercase GHCR path and the built-in `GITHUB_TOKEN`. After the first publish, make the package public in its GitHub package settings if you want anonymous pulls. If you mirror from GitLab, make sure your release tags reach GitHub.

## First sign-in

Open [ECHO on localhost](http://127.0.0.1:4321) from the Docker host. If Docker runs on another machine, configure [LAN access](#deployment-settings) or open an SSH tunnel from your workstation with `ssh -L 4321:127.0.0.1:4321 user@server`.

**Keep access restricted until you set the admin password.** The first person to complete setup gets administrator access. Enter your new password twice and select **Create password**. If ECHO already has a password, sign in with it. See [password changes and recovery](#change-or-recover-the-admin-password) for help.

## Connect GitLab

1. Choose an existing GitLab group, subgroup, or personal namespace. Your account needs permission to create projects and push to them.
2. Create a GitLab personal access token with the `api` and `write_repository` scopes. This token lets ECHO manage mirrors. The Docker registry login is separate.
3. Open **Destination** and enter the GitLab instance URL, such as `https://gitlab.example.com`.
4. Enter the token and select **Connect GitLab**.

## Add your first mirror

**Use a dedicated GitLab project for each mirror.** ECHO force-updates branches and tags and deletes those missing from the source. Changes made only in GitLab can be lost.

1. Select **Add mirror**.
2. Paste the public HTTPS clone URL into **Public clone URL**.
3. Enter a new **GitLab project path**, such as `upstream/example`. The namespace must already exist. Let ECHO create the private project.
4. Select **Create and sync**. Check **Activity** for the result.

Keep the generated GitLab project description unchanged. ECHO checks it before each sync to confirm the source. GitLab branch and tag protections can block updates. ECHO does not copy issues, merge requests, or Git LFS objects.

## Manage mirrors

The Command Deck dashboard shows up to 64 runs from the last 24 hours for each current project path. Select a cartridge to see its latest result. Use the arrow keys to move between mirrors and Enter to inspect one. Press F1 on the dashboard for the operator guide, or click the labeled keys in the footer. The command bar also accepts Add mirror, Activity, Destination, Help, and Sync all.

The console supports **Sync** and **Sync all**, per-stage progress, retry, activity history, changing a project's destination path, and removing a mapping while keeping its GitLab project. Use `/` to focus search and `R` on a failed mirror's inspector to retry it. Syncs run when requested.

## Deployment settings

The defaults bind the console to loopback and store its data in `./data/compose`. To customize the deployment, copy [`.env.example`](.env.example) to `.env` beside `docker-compose.yaml` if you do not already have one. Keep the file private. Run `docker compose config` to check the resolved settings, then `docker compose up -d --wait` to apply them.

| Variable | Default | Purpose |
| --- | --- | --- |
| `ECHO_IMAGE` | `ghcr.io/dwshuo/echo:latest` | Local tag or full registry image reference |
| `ECHO_DATA_DIR` | `./data/compose` | Persistent host directory mounted at `/data` |
| `ECHO_BIND` | `127.0.0.1` | Host interface for the published port |
| `ECHO_PORT` | `4321` | Published TCP port |
| `ECHO_ORIGIN` | `http://127.0.0.1` with the published port | Exact browser origin, including scheme and any nonstandard port |
| `ECHO_HTTP_GITLAB` | Empty | Optional exact HTTP GitLab base URL for a trusted network |

For direct LAN access, set `ECHO_BIND=0.0.0.0`, choose the host port, and set `ECHO_ORIGIN` to the actual browser URL. HTTP origins must use loopback or a private IPv4 address. Restrict inbound access to trusted clients. For HTTPS, set the external origin and preserve Host, Origin and Authorization through the reverse proxy.

Use HTTPS for GitLab when possible. HTTP exposes credentials and repository traffic in transit. If your GitLab server requires HTTP, set `ECHO_HTTP_GITLAB` to its base URL and enter the same URL in Destination. This is independent of the Docker registry transport. Enter the GitLab token through the UI.

## Updates and backups

**Registry images.** From the existing Compose directory, run:

```sh
docker compose pull
docker compose up -d --wait
docker compose ps
```

For a rollback, set `ECHO_IMAGE` to a compatible image tagged with a previous commit SHA and repeat the commands.

**Local builds.** Get the new source and repeat the [local build](#option-3-build-locally) in the same directory. To run the build checks and Git integration tests, use `docker build --target test .`.

**Keep your data.** Use the same Compose project name and data directory. If you replace an older Compose file, first record the image, bind address, port, browser origin, GitLab HTTP exception, and data directory in `.env`. Compare `docker compose config` before and after the change.

### Change or recover the admin password

- Under **Admin → Change password**, enter your current password, then enter the new one twice. Saving signs out other sessions. Use **Admin → Sign out** to end your own session.
- ECHO stores new passwords as salted Argon2id hashes in `/data/admin.password`. Keep the same host directory mounted at `/data` on updates. Replacing the container ends browser sessions, but your password stays the same. Sign in again after a restart or after 12 hours.
- Existing installations retain their previously generated password. If you still use the original generated password, retrieve it privately with `docker compose exec echo cat /data/admin.password` and change it in Admin. After a change that file contains a hash and cannot be used to look up the password.
- If you lose the password, restrict network access to your own workstation, stop the service, move only `admin.password` to a secure backup location, then start ECHO and complete setup again. Leave `token.key` and the database in place. Avoid reverting to builds that only understand plaintext passwords.

### Storage

The entrypoint prepares `/data` and starts Bun as UID 1000. The default host directory is `./data/compose`. Set `ECHO_DATA_DIR` to a dedicated directory to change it. Keep the admin password, SQLite database, token key and clones together. Stop the service before copying this directory for backup. Never share it between running instances.

## Start the web app locally

Install Bun and Git 2.31 or later, then run this from the project directory:

```sh
bun run server.ts
```

Follow the [first sign-in](#first-sign-in) and [GitLab setup](#connect-gitlab) instructions above.

The server listens on loopback and is designed for one local operator. For a server on another machine, run the app there and forward the port with `ssh -L 4321:127.0.0.1:4321 user@server`. At-rest token encryption uses the `token.key` file in `data/web`, next to the SQLite database and above the Git clone cache. Keep those files together when backing up the app. `MIRROR_PORT` and `MIRROR_DATA_DIR` override the defaults. Run one web process per data directory.

## Run a mirror from the CLI

Install Bun and Git 2.31 or later. Copy `config.example.json` to `config.json` and replace the example URLs and project paths. Set `gitlabUrl` to the base URL of your instance. Create the target GitLab group or subgroup first, or use your own GitLab username as the namespace. Leave project creation to the app.

Set `GITLAB_TOKEN` through your environment or a local `.env` file. Use a GitLab personal access token with `api` and `write_repository` scopes and a user that can create and push projects in the chosen namespace. Use the GitLab HTTPS URL to protect the token in transit.

```bash
bun run cli.ts config.json upstream-mirrors/github-project
bun run cli.ts config.json
```

The first command runs one entry. The second runs every configured entry and continues through individual failures. A run prints one JSON result per repo and exits with status 1 if any entry fails. Run the same command again to refresh a mirror.

Projects are created private. Each project’s description records its source URL and must remain in place for future syncs to recognize the project. Branches and tags are force-updated and pruned, including branches and tags added directly to GitLab. GitLab branch and tag rules can reject these updates. GitLab project metadata and Git LFS objects are outside the Git transfer.

## Use the sync engine separately

Import `syncMirror(destination, mirror, dataDir)` from `src/mirror.ts` in a server-side handler or worker. Pass `{ url, token }` for the one GitLab destination and `{ source, project }` for the selected repo. The function resolves to the destination URL, project path, default branch, whether the project was created, and Git’s push output. It throws on failure. An optional fourth argument receives stage updates. Keep the token server-side and treat configured clone URLs and the GitLab instance URL as administrator inputs.

The worker fetches heads and tags into a bare cache, looks up or creates the project via GitLab’s API, pushes the permitted ref namespaces, and aligns the GitLab default branch with the source. Use one persistent cache directory for workers on the same host. A lock beside each cache prevents overlapping runs against the same configured target. After a crash, remove that target’s `.git.lock` file once you have confirmed its worker has stopped.

## Local demo

Run `bun run server.ts --demo` and open http://127.0.0.1:4367. The DEMO badge identifies a separate in-memory database with six sample mirrors. Retry, Sync all, and newly added mirrors simulate the sync stages locally. Restart the demo to restore the original data. The regular server uses port 4321.

## License

ECHO is free software under the [GNU Affero General Public License, version 3 only](LICENSE) (`AGPL-3.0-only`), a copyleft license.
