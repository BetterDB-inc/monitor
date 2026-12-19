---
title: User Control
nav_order: 2.5
---

# User Control

On a self-hosted install, BetterDB Monitor can require sign-in and manage who
can do what: an owner, admins, and read-only members, plus invitations, an
activity log, personal MCP tokens, and optional Google/GitHub sign-in.

This page is the task-oriented guide. For the full list of the environment
variables mentioned here, see the
[Configuration Reference](configuration#security).

## Contents

- [First run: claiming the workspace](#first-run-claiming-the-workspace)
- [Creating the owner at startup](#creating-the-owner-at-startup)
- [Roles and what each can do](#roles-and-what-each-can-do)
- [Inviting people](#inviting-people)
- [Managing members](#managing-members)
- [Signing in with Google or GitHub](#signing-in-with-google-or-github)
- [Personal MCP tokens](#personal-mcp-tokens)
- [The activity log](#the-activity-log)
- [Running behind HTTPS](#running-behind-https)
- [Turning user control off](#turning-user-control-off)

## First run: claiming the workspace

When user control is on (the default), the first time you open the dashboard
you see a **register** screen instead of the app. The first account to register
becomes the **workspace owner** and holds the `admin` role. Public registration
then closes — everyone else joins by invitation.

Existing installs that upgrade with the default setting see the same register
screen on first load; whoever registers first claims ownership, so do this step
yourself right after upgrading. To skip this screen and have the owner created
when the monitor starts, see
[Creating the owner at startup](#creating-the-owner-at-startup).

Set a real `AUTH_SECRET` (at least 32 characters) before going to production,
especially when running more than one replica — otherwise sessions are
invalidated whenever the process that generated the secret restarts. See the
[Configuration Reference](configuration#security) for
details.

## Creating the owner at startup

An install that is reachable before anyone registers, such as one behind an
ingress, on a public host, or created by automation, can have its owner created
at startup instead. Then no visitor can claim it, and nobody has to register by
hand:

```bash
AUTH_BOOTSTRAP_EMAIL_FILE=/run/secrets/betterdb-bootstrap/email
AUTH_BOOTSTRAP_PASSWORD_FILE=/run/secrets/betterdb-bootstrap/password
```

With Docker Compose, keep the two values in files next to the compose file and
mount them as secrets. Add these lines to your existing service; its ports,
storage and other settings stay as they are:

```yaml
services:
  monitor:
    image: betterdb/monitor
    restart: unless-stopped
    environment:
      AUTH_BOOTSTRAP_EMAIL_FILE: /run/secrets/bootstrap_email
      AUTH_BOOTSTRAP_PASSWORD_FILE: /run/secrets/bootstrap_password
    secrets: [bootstrap_email, bootstrap_password]
secrets:
  bootstrap_email:
    file: ./bootstrap-email.txt
  bootstrap_password:
    file: ./bootstrap-password.txt
```

When the workspace has no users, the monitor creates this account as the
owner, with the `admin` role, before it starts accepting requests. The register
screen is then closed from the first request. The name shown in the app is
`AUTH_BOOTSTRAP_NAME`, or the part of the email before the `@`.

- **It seeds, it does not sync.** Once any user exists, the variables do
  nothing. Changing them later does not change the owner's password or create
  another account. The one exception is an owner that a failed start left
  half-created, without a password (possible with `turso` storage, which has no
  transactions): when it is the only user and at least a minute old, it is
  removed and created again, and the log says `Removed half-created bootstrap
  owner`. Until then startup fails with `has no password yet` and the time
  after which a restart clears it; Kubernetes, and Docker with a restart policy
  such as `unless-stopped`, get there on their own. If such an owner has a different email (the variable was
  changed after the failed start), startup fails and names it instead. Startup
  also fails, naming them, when no user can sign in and they are not that one
  half-created owner: several users (for example two instances with different
  emails that both failed part-way), or a single user who is not the owner.
  Nothing is deleted for you then.
- **Prefer the `_FILE` forms.** They read the value from a file, such as a
  mounted Kubernetes or Docker secret, so the password is not in the process
  environment. `AUTH_BOOTSTRAP_EMAIL` and `AUTH_BOOTSTRAP_PASSWORD` take the
  value directly. One trailing line ending is removed from the file and nothing
  else.
- **Startup fails** on every start, also once the owner exists, when only the
  email or only the password is set (or only `AUTH_BOOTSTRAP_NAME`), when both
  `X` and `X_FILE` are set, when a file cannot be read or is empty, or when user
  control is off (`WORKSPACE_DISABLED`). The email and password themselves are
  checked only when the owner is created: then startup also fails when the email
  is not a valid address or the password is not 8 to 128 characters long.
- **The files must be readable by the container's user** (UID 1001 in the
  image). A Docker Compose file secret keeps the host file's permissions, so a
  `0600` file owned by another user fails with `cannot read the file it names
  (EACCES)`.

### After the first start

With `sqlite`, `postgres` or `turso` storage the seeded password stays valid
until you change it. There is no screen for this yet, so change it through the
API: sign in, then call `change-password` with the session cookie. Use the
address the browser uses (`AUTH_PUBLIC_URL` when it is set; requests from any
other origin are refused). In production the auth routes are under `/api/auth`.
This reads both passwords without echoing them, and keeps them out of the shell
history and out of command lines other users can see. Run it in `bash` (not
`zsh`, whose `read` takes different options); it needs `jq`. A `401` means the
current password is wrong, a `403` that `URL` is not the browser's address, and
a `400` that the new password is not 8 to 128 characters long:

```bash
URL=https://monitor.example.com
read -rp 'Email: ' EMAIL
read -rsp 'Current password: ' CURRENT; echo
read -rsp 'New password: ' NEW; echo
export EMAIL CURRENT NEW
jq -n '{email: env.EMAIL, password: env.CURRENT}' |
  curl -sSf -o /dev/null -c cookies.txt -H "Origin: $URL" \
    -H 'Content-Type: application/json' -d @- "$URL/api/auth/sign-in/email" &&
jq -n '{currentPassword: env.CURRENT, newPassword: env.NEW, revokeOtherSessions: true}' |
  curl -sSf -o /dev/null -b cookies.txt -H "Origin: $URL" \
    -H 'Content-Type: application/json' -d @- "$URL/api/auth/change-password" &&
echo 'Password changed'
rm -f cookies.txt; unset EMAIL CURRENT NEW
```

Then remove the variables (or `auth.bootstrapAdmin.existingSecret` in the Helm
chart) first, and only then delete the secret. A `_FILE` variable that points at
a deleted file stops the next start, and a Kubernetes pod whose Secret is gone
never starts.

With `STORAGE_TYPE=memory` every start has no users, so the owner is created
again on every start with the secret's password, and a password changed through
the API lasts only until the next restart. Keep the variables and the secret in
place: without them, a restart goes back to the register screen and the first
visitor claims the workspace.

The Helm chart sets this up from an existing Secret with
`auth.bootstrapAdmin.existingSecret`.

## Roles and what each can do

| Capability | Owner | Admin | Member |
| --- | :---: | :---: | :---: |
| View dashboards, metrics, monitor tail, browser CLI (read commands) | ✓ | ✓ | ✓ |
| Add / edit / delete connections and any other mutation | ✓ | ✓ | — |
| Invite people, change roles, remove members | ✓ | ✓ | — |
| Read the activity log | ✓ | ✓ | — |
| Read server configuration (`GET /metrics/config`) | ✓ | ✓ | — |
| Run write / admin CLI commands (`CONFIG`, `ACL`, …) | ✓ | ✓ | — |
| Transfer ownership | ✓ | — | — |

**Members are read-only.** Every `POST`, `PUT`, `PATCH`, and `DELETE` answers
`403` for a member, except signing in/out and a small set of read-only `POST`
endpoints (vector similarity search, profiling, and full-text search, plus the
monitor session preflight check — these run a query but do not mutate data).

Two reads are admin-only because the server configuration they return can carry
credentials such as `requirepass` or `masterauth`: `GET /metrics/config` and
`GET /metrics/config/:parameter`.

**CLI and monitor sockets require a signed-in session** — an unauthenticated
socket is rejected before the WebSocket handshake completes. A member's CLI
session is restricted to read-only commands regardless of `BETTERDB_UNSAFE_CLI`:
`CONFIG`, `ACL`, `DEBUG`, and `CLIENT` are refused because they expose
configuration and credentials, and `SLOWLOG RESET`, `COMMANDLOG RESET`, and
`LATENCY RESET` are refused because they clear diagnostic state. Members can
read monitor capture sessions, including the live tail; captured values are
redacted only when `MONITOR_REDACT_VALUES=true`.

## Inviting people

The monitor sends no email — you invite people by generating a link and sharing
it however you like.

1. Open **Settings → Team** and choose **Invite**.
2. Enter the person's email and pick a role (`member` or `admin`).
3. Copy the one-time link that appears. It is
   `<AUTH_PUBLIC_URL>/invite/<token>` (or the current origin when
   `AUTH_PUBLIC_URL` is unset), and it is **shown only once** — the server keeps
   only a hash of it.
4. Send the link. It **expires after 7 days**.

When the invitee opens the link they see the invited email and role, set a name
and password, and are signed in with the role you chose.

You can revoke a pending invitation from the Team page. Re-inviting an email
whose earlier invitation was revoked, accepted, or expired issues a fresh link.

## Managing members

From **Settings → Team**, the owner can:

- **Change another member's role** between `member` and `admin`.
- **Remove a member**, which immediately ends their sessions.
- **Transfer ownership** to another member. The previous owner stays an admin.

Members can see the team's names and roles, but not each other's email
addresses.

> Role and membership changes take effect within about 30 seconds, because
> sessions are cached in a signed cookie for that window rather than
> re-checked on every request.

## Signing in with Google or GitHub

Self-hosted installs can show **Sign in with Google** and **Sign in with
GitHub** buttons on the login, register, and accept-invite screens. Sign-in is
handled by a page hosted at `AUTH_BROKER_URL` (defaults to
`https://betterdb.com`); your install only needs outbound browser access to that
origin, and nothing else leaves your network.

Accounts are matched **by email**. Google or GitHub sign-in works only for an
email that already belongs to a member, has a pending invitation, or arrives
while the workspace is empty (in which case that person becomes the owner).

Notes:

- **In production** (`NODE_ENV=production`), this requires `AUTH_PUBLIC_URL` to
  be set. Without it the buttons report as unavailable and the sign-in routes
  answer `404`, because the callback address sent to the broker must come from a
  configured origin, not from the request's `Host` header.
- The key that verifies these sign-ins ships embedded with the release that
  turns the feature on. Until then, set `AUTH_BROKER_PUBLIC_KEY` to enable it.
- To disable it entirely (for example on an air-gapped install), set
  `AUTH_BROKER_DISABLED=true`. The buttons are hidden and the routes answer
  `404`.

## Personal MCP tokens

To let an MCP client act as you, create a token under **Settings → MCP Tokens**
and pass it to the client as `BETTERDB_TOKEN`:

```bash
npx -y @betterdb/mcp@1.7.0
```

On self-hosted installs a token is **optional**: read tools work without one.
With a token, every call acts as you, and any changes it makes are recorded
under your name in the [activity log](#the-activity-log). You can revoke a token
at any time from the same screen.

See [Install → MCP](install/llm) and [Packages](packages) for the full tool
list.

## The activity log

Admins can review who did what from **Settings → Team → Activity**, or from
`GET /api/workspace/activity` (query params `actor`, `action`, `from`, `to`,
`cursor`, `limit` ≤ 100).

What gets recorded:

- Every `POST`, `PUT`, `PATCH`, and `DELETE` by a signed-in user, with the user,
  source IP, connection (`X-Connection-Id`), route, response status, and — where
  the route has one — the affected object (a connection id, invitation id,
  member id, or bulk-delete job id).
- Sign-ins, sign-outs, and invitation acceptances (`auth.login` /
  `auth.logout`).
- Every browser CLI command (`cli.command`) with the command name and argument
  count. Argument **values** are kept only for read commands — never for `AUTH`,
  `HELLO`, `CONFIG`, `ACL`, or `MIGRATE` — and at most the first 16 arguments of
  128 characters each.

Requests the server refuses with `401` or `403` are not recorded. Rows are kept
for `ACTIVITY_RETENTION_DAYS` (default `90`); older rows are pruned once a day
and at startup.

## Running behind HTTPS

Set `AUTH_PUBLIC_URL` to your public origin (for example
`https://monitor.example.com`) when serving over HTTPS, including behind a
TLS-terminating proxy. It pins the CSRF origin check and marks session cookies
`Secure`. If the API sits behind a proxy, also set `TRUST_PROXY` so client IPs,
rate limits, and the origin check see the browser-facing host. Both variables
are documented in full in the
[Configuration Reference](configuration#security).

## Turning user control off

Set `WORKSPACE_DISABLED=true` to run without user control: no login, no roles,
and no Team page. Use this only when the monitor is already behind your own
access controls, since anyone who can reach it then has full access.
