# ECHO — Mirror public Git repositories to self-hosted GitLab

ECHO is a self-hosted Git mirroring tool that copies public repositories from GitHub, GitLab, Forgejo, Gitea and other HTTP(S) Git hosts into private projects on your own GitLab instance.

Mirror a library from GitHub to GitLab, then use **Sync all** to refresh it alongside your other dependencies. Sync branches and tags on demand from the web console or CLI. The dashboard shows 24 hours of sync history so you can spot failures, inspect the logs and retry.

![ECHO dashboard showing six demo mirrors, their 24-hour sync history, and a successful GitHub-to-GitLab sync](docs/echo-dashboard.png)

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

If you use an HTTPS reverse proxy, set `ECHO_ORIGIN` to the console URL, such as `https://echo.example.com`. Forward requests to port `4321` and preserve the Host, Origin and Authorization headers.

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
4. Check that **Connected as** shows the expected account.

### Create your first mirror

**Choose an unused project path.** Each sync can overwrite branches and tags in GitLab and delete any missing from the source. Keep independent backups if you need to recover deleted history.

Select **Add mirror** and fill in both fields. This example mirrors GitHub’s Hello-World repository into an existing `upstream` group.

| Field | Example |
| --- | --- |
| Public clone URL | `https://github.com/octocat/Hello-World.git` |
| GitLab project path | `upstream/hello-world` |

Replace `upstream` with your namespace. Select **Create and sync**. ECHO creates a private GitLab project. When **Mirrors** shows **Synced**, open the new project in GitLab and check that the default branch and latest commit match the source.

Keep the generated project description intact. ECHO uses it to verify the source on later runs. Issues, merge requests and Git LFS objects stay outside the mirror.

## Everyday use

- Select **Sync** for one mirror or **Sync all** for the whole list. There is no built-in schedule. **Synced** describes the last run.
- Select a mirror and press Enter to inspect a run. **Activity** shows runs across projects. Press F1 for keyboard shortcuts.
- **Edit mapping** changes the destination for future runs. **Remove mirror** stops tracking the mirror. Both actions keep the previous GitLab project.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| ECHO fails to start | Run `docker compose logs --tail=50 echo`. If port 4321 is busy, change `ECHO_PORT` and update the browser URL. |
| The console returns 403 | Match `ECHO_ORIGIN` to the browser’s scheme, hostname and port. For HTTP, use loopback or a private IPv4 address. |
| ECHO requests HTTPS for GitLab | Use the HTTPS base URL or check that `ECHO_HTTP_GITLAB` matches the HTTP base URL in **Destination**. |
| GitLab connection fails | Check the instance URL, token expiration and scopes. Use **Destination → Test connection** for a saved connection. |
| Project creation or push fails | Inspect the failed stage. Check the namespace, project permissions, existing project description and branch or tag protections. Select **Retry** after correcting the cause. |

After editing `.env`, run `docker compose up -d` again to apply the changes.

## Compose settings

See [the example environment file](.env.example) for a starting point.

| Variable | Default | Purpose |
| --- | --- | --- |
| `ECHO_IMAGE` | `ghcr.io/dwshuo/echo:latest` | Image to run, including the registry path and tag |
| `ECHO_DATA_DIR` | `./data/compose` | Persistent host directory mounted at `/data` |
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

- Under **Admin → Change password**, enter your current password, then enter the new one twice. Saving signs out other sessions. Use **Admin → Sign out** to end your own session.
- ECHO stores new passwords as salted Argon2id hashes in `/data/admin.password`. Keep the same host directory mounted at `/data` on updates. Replacing the container ends browser sessions, but your password stays the same. Sign in again after a restart or after 12 hours.
- Existing installations retain their previously generated password. If you still use the original generated password, retrieve it privately with `docker compose exec echo cat /data/admin.password` and change it in Admin. After a change that file contains a hash and cannot be used to look up the password.
- If you lose the password, restrict network access to your own workstation, stop the service, move only `admin.password` to a secure backup location, then start ECHO and complete setup again. Leave `token.key` and the database in place. Avoid reverting to builds that only understand plaintext passwords.

### Storage

The entrypoint prepares `/data` and starts Bun as UID 1000. The default host directory is `./data/compose`. Set `ECHO_DATA_DIR` to a dedicated directory to change it. Keep the admin password, SQLite database, token key and clones together. Stop the service before copying this directory for backup. Never share it between running instances.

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

At-rest token encryption uses the `token.key` file in `data/web`, next to the SQLite database and above the Git clone cache. Keep those files together when backing up the app. `MIRROR_PORT` and `MIRROR_DATA_DIR` override the defaults. Run one web process per data directory.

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

Run `bun run server.ts --demo` and open http://localhost:4367. The DEMO badge identifies a separate in-memory database with six sample mirrors. Retry, Sync all, and newly added mirrors simulate the sync stages locally. Restart the demo to restore the original data. The regular server uses port 4321.

## License

ECHO is free software under the [GNU Affero General Public License, version 3 only](LICENSE) (`AGPL-3.0-only`), a copyleft license.
