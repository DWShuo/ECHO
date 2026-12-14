# Repository storage and sync changes (unreleased)

ECHO checks branch and tag IDs before downloading objects. On a change it can reuse a local copy, rebuild from a verified GitLab project or fetch directly from the public source. The default configuration keeps up to 20 GB for reuse, expires inactive copies after 30 days and runs up to three syncs in parallel.

The new **Storage** screen shows retained copies, available disk space, cache activity and transfer history. The web console stores metrics in the application database. Clearing a cached repository keeps its history. ECHO cannot reconstruct transfer sizes from older runs.

## Upgrade a Compose installation

1. Save the current image tag, Compose file and `.env`. Stop ECHO with `docker compose stop echo`. Back up the entire application data directory, including the database, token key and admin password file.
2. Use the updated Compose file with the matching image. Keep the existing data mount. Set `ECHO_CACHE_DIR` to a dedicated directory with room for simultaneous Git operations. The default is `./cache`. Leave the old `/data/clones` directory in place for now.
3. Run `docker compose config -q` and then `docker compose up -d`. Sign in and verify your destination, mappings and run history. Sync one mirror and check the result in GitLab. An unchanged project can show **Uncached** indefinitely.
4. After verification, stop ECHO before removing any obsolete copies in the old clones directory. Keep the rest of the application data. Start ECHO again with `docker compose up -d`.

To roll back, stop ECHO, restore the original image, configuration and pre-upgrade data backup together, then restart. Restoring the backup discards application changes made since the backup. GitLab projects have their own backup lifecycle.

For minimal retained storage, use `ECHO_CACHE_SIZE=0`. ECHO still needs a temporary workspace for changed repositories. If disk space is tight, start with `ECHO_SYNC_WORKERS=1`. See [rebuild modes](../README.md#rebuilding-an-evicted-repository) for LAN and remote GitLab setups.

## Local validation

The following commands build the test stage and run optional workloads against disposable local fixtures. The test stage bundles both entry points and the browser code, runs integration tests, then runs the unit tests.

```sh
docker build --target test -t echo-test .
docker run --rm --network none -e ECHO_SCALE=1 -e ECHO_BENCHMARK=1 echo-test bun tests/integration.ts
docker run --rm --network none -e ECHO_LARGE=1 echo-test bun tests/integration.ts
```

These measurements used Bun 1.3.11 in a Linux ARM64 container, a local Git HTTP backend and a simulated GitLab API. Each mapping in the scale test shared the same underlying fixture repositories. Each run checked real Git references without requesting packs or pushing objects. Times are single runs.

| Unchanged mirrors | One worker | Three workers |
| ---: | ---: | ---: |
| 10 | 178 ms | 95 ms |
| 100 | 1.59 s | 0.72 s |
| 500 | 7.57 s | 3.59 s |
| 1,000 | 15.09 s | 7.21 s |

At 1,000 mirrors, peak resident memory for the measured CLI process rose from about 255 MiB to 360 MiB with three workers. CPU time rose from 7.21 s to 7.85 s. These figures exclude other container processes.

### Rebuilding with no retained copy

An 8 MiB repository received an empty commit. The fixture delayed upstream responses in proportion to payload size to simulate a 50 Mbps connection. GitLab stayed local. Each time below is the median of three runs.

| Upstream condition | Direct fetch | Rebuild from GitLab |
| --- | ---: | ---: |
| No added delay | 340 ms | 349 ms |
| Simulated 50 Mbps | 1,737 ms | 350 ms |

With the delay, rebuilding shifted about 8 MiB of downloads to GitLab and reduced upstream object responses to under 500 bytes per run. Counts cover Git upload-pack object response bodies only. A large new commit would require more upstream data. Actual results depend on repository history, server load and network speed.

A separate 64 MiB fixture synced with a 10 MB retention limit and left no retained repository. Recovery checks covered interrupted syncs, disk exhaustion, unavailable servers, corrupt cache data and fallback after a failed GitLab rebuild.

The runtime keeps the existing AGPL-3.0-only license and adds no package dependencies. Both CI definitions use the Docker test stage. Hosted pipelines, registry publishing and live GitLab performance remain unverified.
