# Fleet overview

The **Fleet** page shows every Valkey and Redis connection on one screen, so you can see at a glance whether all of them are healthy.

For each connection it shows the status, uptime, memory used against `maxmemory`, operations per second, connected clients, replication role and when it was last seen. Memory % is empty when `maxmemory` is 0 (no limit). A connection that does not answer within 5 seconds is shown as down or unknown, with the error, and does not hold up the others.

The page refreshes every 15 seconds, and pauses while the tab is hidden. You can filter by status, search by name or host, and sort by name, memory % or operations per second. Click a row, or press Enter on an instance name, to open it in the Dashboard. If a refresh fails, the page keeps the last data on screen with a note and tries again.

The same data is available from `GET /api/fleet/summary`: an overall status (`healthy`, `degraded`, `unhealthy` or `waiting`) and the values above for each connection. It covers every connection at once, so it takes no `X-Connection-Id` header, and its answer is cached for 15 seconds.

For alerting, use the per-connection Prometheus metrics `betterdb_memory_used_bytes`, `betterdb_connected_clients` and `betterdb_instantaneous_ops_per_sec`.
