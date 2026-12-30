---
title: Troubleshooting
nav_order: 6
---

# Troubleshooting Guide

Common issues and solutions for BetterDB Monitor.

## Connection Issues

### "Connection refused" error

**Symptoms:** BetterDB cannot connect to your Valkey/Redis instance.

**Solutions:**

1. Verify the host is reachable: `ping your-valkey-host`
2. Check the port is open: `nc -zv your-valkey-host 6379`
3. If using Docker, ensure network connectivity:
   - Use `--network host` for localhost connections
   - Or use the container's IP/hostname on the Docker network
4. Verify credentials if ACL is enabled. See [Minimum ACL](minimum-acl) for the permissions BetterDB needs.

### "NOAUTH Authentication required"

**Symptoms:** Connection fails with authentication error.

**Solutions:**

1. Set `DB_PASSWORD` environment variable
2. If using ACL with username: set both `DB_USERNAME` and `DB_PASSWORD`
3. Verify credentials work with CLI: `valkey-cli -h host -p port -a password PING`

## Storage Issues

### "STORAGE_URL is required for PostgreSQL storage"

**Symptoms:** App fails to start with PostgreSQL storage type.

**Solutions:**

1. Ensure `STORAGE_URL` is set when using `STORAGE_TYPE=postgres`
2. Format: `postgresql://user:password@host:port/database`
3. Verify PostgreSQL is accessible from the container

### "Local SQLite files require the better-sqlite3 native module"

**Symptoms:** `STORAGE_TYPE=sqlite` fails to start in Docker.

**Solutions:**

- The `better-sqlite3` native module is stripped from the `latest` (no-AI) image for size optimization
- Use `STORAGE_TYPE=turso` with a remote `STORAGE_URL` for SQLite semantics in Docker, or `STORAGE_TYPE=postgres` / `STORAGE_TYPE=memory`
- Local file storage is available in local development (`pnpm dev`) and in the AI image

### "STORAGE_URL is required for Turso storage"

**Symptoms:** `STORAGE_TYPE=turso` refuses to start.

**Solutions:**

1. Set `STORAGE_URL` to your libSQL endpoint, e.g. `libsql://your-db-your-org.turso.io`
2. Set `STORAGE_AUTH_TOKEN` - it is required whenever `STORAGE_URL` starts with `libsql://`
3. Confirm the token is valid: `turso db tokens create <database>`

### Turso starts, then every query fails to authenticate

**Symptoms:** `STORAGE_TYPE=turso` boots without complaint, then each storage read or write returns an auth error.

**Cause:** the auth token is only required at startup for `libsql://` URLs. `https://` and `http://` stay optional so a self-hosted or local `sqld` can run unauthenticated, so a hosted `https://` URL with a missing or empty `STORAGE_AUTH_TOKEN` passes validation and fails on the first query.

**Solutions:**

1. Set `STORAGE_AUTH_TOKEN`, or switch `STORAGE_URL` to the `libsql://` form so the missing token is caught at startup
2. Confirm the token is valid: `turso db tokens create <database>`

## Docker Issues

### Container marked as unhealthy

**Symptoms:** `docker ps` shows container as unhealthy.

**Solutions:**

1. Check if the app started: `docker logs betterdb-monitor`
2. Verify port mapping matches PORT env var
3. Health check expects a response at `/api/health/live`
4. Wait for start period (5 seconds) to complete

### "Port already in use"

**Symptoms:** Container fails to start due to port conflict.

**Solutions:**

1. Change the port: `-p 8080:8080 -e PORT=8080`
2. Find what's using the port: `lsof -i :3001`
3. Stop conflicting service or use different port

## Prometheus/Metrics Issues

### Metrics endpoint returns empty

**Symptoms:** `/api/prometheus/metrics` returns minimal data.

**Solutions:**

1. Wait for first poll cycle (metrics populate after ~5 seconds)
2. Verify database connection is healthy
3. Check logs for polling errors

### Missing Valkey-specific metrics

**Symptoms:** `betterdb_commandlog_*` metrics not appearing.

**Explanation:** Valkey-specific metrics only populate when:

- Connected to Valkey (not Redis)
- The specific feature is available for that version
- Data exists (e.g., COMMANDLOG has entries)

## Getting Help

If your issue isn't listed here:

1. Check the [GitHub Issues](https://github.com/BetterDB-inc/monitor/issues) for similar problems
2. Open a new issue with:
   - BetterDB version
   - Database type and version
   - Error messages and logs
   - Steps to reproduce
3. For urgent issues, email support@betterdb.com
