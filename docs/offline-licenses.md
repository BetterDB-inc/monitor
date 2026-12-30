# Offline & Air-Gapped Licenses

BetterDB Monitor verifies licenses with **signed entitlement tokens** (RS256 JWTs).
Every successful online license check returns a token the monitor verifies locally
against public keys embedded in the binary and persists to `data/license.jwt` — a
tamper-proof fallback that keeps your tier active for up to 7 days if
betterdb.com is unreachable.

For environments with **no internet access at all**, Pro and Enterprise customers
can download an **offline license token**, so license checks need no network.

## Customer flow (air-gapped)

1. Register at [betterdb.com](https://www.betterdb.com), then navigate to
   [betterdb.com/account/licenses](https://www.betterdb.com/account/licenses).
2. Click **Download .jwt** (or **Copy token**) on your license. The token is valid
   until your license expires (perpetual licenses: 366 days, then re-download).
3. Treat your offline license like a password. Transfer it securely and use it only on installations your license covers.
4. Activate it one of three ways:
   - **UI**: Settings → License → “Air-gapped environment? Activate an offline license”
     → paste or upload.
   - **Env (token)**: `BETTERDB_OFFLINE_LICENSE=eyJhbGciOiJSUzI1NiIs...`
   - **Env (file)**: `BETTERDB_OFFLINE_LICENSE_FILE=/run/secrets/betterdb-license.jwt`
     (ideal for Docker/Kubernetes secret mounts; default location is
     `data/license-offline.jwt`).
   - **Helm**: create a Secret from the `.jwt` and set
     `license.offline.existingSecret` — the chart mounts it and wires up the
     env var for you. See the [Kubernetes guide](kubernetes#air-gapped-licensing).

> **Persistence:** in containers, mount a volume at the persisted-state dir —
> `/app/data` by default (the container's `<workdir>/data`), or wherever you
> point `BETTERDB_DATA_DIR`. Otherwise the UI-activated offline license and the
> signed-token outage grace are lost on every restart/upgrade. **The container runs
> as UID 1001** — a freshly-mounted volume is root-owned, so persistence fails with
> `EACCES … license.jwt`. Make it writable once:
> `docker run --rm -v betterdb-data:/d alpine chown 1001:1001 /d`.
> The Helm chart handles this for you: `persistence.enabled=true` mounts a PVC
> at `/app/data` and sets `fsGroup: 1001`, so no manual chown is needed.

When an offline license is present and no license key is configured, neither
`BETTERDB_LICENSE_KEY` nor one activated in the UI (`data/license.key`),
license checks, telemetry, and update pings are all disabled. The CVE scan
still fetches advisories from the internet: set `CVE_ENABLED=false` to stop it
on a host with no internet access. Google and GitHub sign-in still sends the
browser to betterdb.com: set `AUTH_BROKER_DISABLED=true` to hide those buttons.
The monitor logs a warning 30 days before the
token expires, an error at 7 days, and reverts to Community tier after expiry.

## Verification precedence

Paid tiers require a signed entitlement token.

1. Fresh online check (token verified locally, then persisted)
2. In-memory cache (`LICENSE_CACHE_TTL_MS`, default 1 h)
3. Persisted signed entitlement `data/license.jwt` (valid ≤ 7 days after last check)
4. Offline license token (env string → env file path → `data/license-offline.jwt`)
5. Community tier
