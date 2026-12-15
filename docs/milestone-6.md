# Milestone 6 — Read-only status API

Poll `GET /api/v1/status` every 30 seconds at the configured ECHO origin. No token or login is required. The endpoint allows cross-origin reads. Anyone who can reach ECHO can see the operational data and project paths in active alerts. The API is unavailable in demo mode.

A successful request returns HTTP 200 and JSON even if ECHO reports a critical condition. The dashboard determines loss of contact from failed requests. ECHO does not send webhooks.

## Example response

This illustrative snapshot shows a source failure while another job is running.

```json
{
  "version": "1.0",
  "updated_at": "2026-12-15T17:15:00.000Z",
  "status": "degraded",
  "gitlab_connected": true,
  "mirrors": { "total": 128, "synced": 127, "failed": 1 },
  "sync": {
    "running": 1,
    "queued": 0,
    "success_rate_24h": 99.8,
    "last_success_at": "2026-12-15T17:14:00.000Z",
    "next_sync_at": "2026-12-15T18:00:00.000Z",
    "scheduler_enabled": true
  },
  "storage": { "used_bytes": 77309411328, "total_bytes": 107374182400 },
  "alerts": [
    {
      "severity": "warning",
      "code": "mirror.source.unavailable",
      "repository": "upstream/atlas",
      "message": "Could not reach the source repository",
      "timestamp": "2026-12-15T17:10:00.000Z"
    }
  ]
}
```

## Reading the snapshot

- All timestamps are ISO 8601 UTC. `updated_at` is the snapshot generation time.
- `mirrors.total` counts all current mappings, including manual-only mirrors. The most recent completed run for each mapping determines synced and failed counts. New mirrors without a completed run count only toward total. Queued and running jobs do not erase a previous failure.
- `sync.running` and `sync.queued` count active jobs. The rolling 24-hour percentage counts completed manual runs and final automatic outcomes by finish time. Pending retries and superseded attempts are excluded. A successful retry counts as one success. The rate is null when there are no final outcomes.
- `last_success_at` covers all retained history. `next_sync_at` is the earliest deadline for a mirror without an active job, including scheduled retries. Both can be null.
- ECHO checks the configured GitLab account and cache filesystem at startup and every 60 seconds. Polling does not run Git commands or make GitLab requests. GitLab connectivity reflects authenticated access. Measurements are null until available or after two minutes without a fresh sample. Open incidents remain until recovery.
- Storage measures the filesystem containing the repository cache. Calculate utilization as 100 × used_bytes / total_bytes when both values are available. Thresholds use space available to the ECHO process, which may exclude reserved blocks.

## Operational state and alerts

Status precedence is `critical` (any critical alert), `degraded` (warnings), `syncing` (running or queued jobs), then `healthy` if automation is enabled or `disabled` otherwise.

| Code | Severity | Condition |
| --- | --- | --- |
| mirror.sync.failed | warning | A sync failed without a more specific classification |
| mirror.source.unavailable | warning | Source access failed during discovery or fetch |
| mirror.retry.exhausted | critical | The final configured retry failed |
| gitlab.unavailable | critical | The GitLab account check failed |
| authentication.failed | critical | GitLab returned 401 or 403 |
| storage.low | warning | Available disk space is below 10% |
| storage.critical | critical | Available disk space is below 5% |

The alerts array is empty when no incidents are open. Each mirror has at most one alert. Its repository is the GitLab project path. Its timestamp is the first failed completion since the last success, even across retries and restarts. Success or removal clears the alert. Historical attempts remain in Activity. Global alerts use a null repository and preserve onset across severity changes. No raw command output, clone URLs or credentials are included.
