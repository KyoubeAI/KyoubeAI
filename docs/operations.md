# Operating KyoubeAI

Everything below assumes you are in the repository root, where `docker-compose.yml` lives, and
that your `.env` holds the same secrets the stack was started with. The scripts use plain
`docker compose`, so they act on the default project — the one `docker compose up -d` created. See
[Targeting a non-default stack](#targeting-a-non-default-stack) to point them somewhere else.

## The published image on GHCR

Only for deployments that run the prebuilt image (`KYOUBE_IMAGE=ghcr.io/kyoubeai/kyoubeai`)
rather than building from source.

**After the first release run, make the package public.** A package first published by a workflow's
`secrets.GITHUB_TOKEN` is **private**, so `docker compose pull` answers `denied` for everyone —
the author included. Fix it once, in the owner's **Packages** list (for this repository, the KyoubeAI
organization's): open the `kyoubeai` package → **Package settings** → **Change visibility** → *Public*.

To keep it private instead, every machine that pulls must authenticate first, with a token that
carries `read:packages`:

```bash
echo "$GITHUB_TOKEN" | docker login ghcr.io -u <github-username> --password-stdin
```

**Pull as its own step, and read the result.** `docker-compose.yml` keeps a `build:` block next to
`image:`, so a `docker compose up -d` after a failed pull quietly builds the image from source and
tags the result with the GHCR name — the deployment comes up, but it is not the published image.
Run the pull on its own so a `denied` is visible:

```bash
docker compose pull        # must succeed on its own
docker compose up -d
```

## Reaching KyoubeAI from other machines

KyoubeAI listens on every network interface, so other machines can already reach it on port 3100.
Tell it the address people will use:

1. Set `KYOUBE_PUBLIC_URL` in `.env` to the exact address people type, such as
   `http://192.168.1.10:3100` or `https://kyoube.example.com`. Sign-in and the `kyoube setup` link are
   built from it, so a wrong value sends people to the wrong host.
2. Behind a reverse proxy or tunnel on the same Docker network (Caddy, Traefik, nginx or cloudflared),
   also set `TRUST_PROXY=uniquelocal`.
3. For an instance on the internet, put TLS in front and set `KYOUBE_DEPLOYMENT_EXPOSURE=public`.
   `kyoube doctor` fails a public instance whose address does not start with `https://`.
   Also set `KYOUBE_AUTH_DISABLE_SIGN_UP=true` once everyone has an account, unless something in front
   of the instance already limits who reaches it. It stops anyone creating an account, including people
   accepting an invite. To add someone later, set it to `false`, run `docker compose up -d`, let them
   join, then set it back.
4. Apply the changes with `docker compose up -d`.

To use a port other than 3100, set `KYOUBE_PORT` and put the same port in `KYOUBE_PUBLIC_URL`. On a
`localhost` or `127.0.0.1` address, also set `BETTER_AUTH_TRUSTED_ORIGINS` to that origin (for
example `http://localhost:3199`). The core maps a loopback address back to its internal port and
would otherwise reject sign-ins from the new one.

## Volumes and what lives where

Two named volumes hold every piece of state that is not in the image. Losing either one loses real
data; losing both is the disaster the backup script exists for.

| Where | What is in it |
|---|---|
| `pgdata` (the `db` service) | The whole PostgreSQL cluster: the `kyoubeai` database (the core's), the `kyoube` database, and the cluster-level roles. |
| `kyoubeai-home` (mounted at `/kyoubeai` in `app`, which is also `HOME`) | The board API key, every agent harness's credentials, and agent workspaces. |

Inside the cluster:

- **`kyoubeai`** — the upstream core's database: users, sessions, companies, agents, projects,
  the activity log, board API keys, and the installed-plugin registry. Owned by the `kyoubeai`
  superuser, which is also the compose `POSTGRES_USER`.
- **`kyoube`** — the Kyoube organisation database, owned by the `kyoube` login role. It holds
  `kyoube_meta` (the plugin's own migrations, company registry, settings, apps, and the `audit`
  table) plus one schema per company, `c_<hex>`, where `<hex>` is the company UUID without dashes.
- **Cluster roles** — the `kyoube` login role (created by `docker/postgres-init/01-kyoube.sh` on the
  first start of a fresh `pgdata` volume) and one `NOLOGIN` role per company, `kyoube_c_<hex>`,
  created by the apps plugin at runtime. Each `c_<hex>` schema and every table in it is **owned by
  its `kyoube_c_<hex>` role**; the plugin does all company DDL and DML under `SET ROLE`, which is
  what keeps one company's data out of another's reach.

  Roles are cluster-level, so they are in **neither** per-database dump. That is why
  `scripts/backup.sh` writes a separate `roles.sql` — see [Restore](#restore).

Inside `/kyoubeai` (the `kyoubeai-home` volume):

| Path | What is in it |
|---|---|
| `kyoube/board-key.json` | The instance-admin board API key `kyoube setup` stored, mode `600`, owned by `node`. Plugin installs and upgrades use it. |
| `kyoube/rules-token` | The agent rules loop's secret, mode `600`, owned by `node`, created by `kyoube agent-rules`. It proves the loop's calls to the agent-rules and group routes and to Studio's `/ask-levels` (`docs/agent-rules.md`). Delete it to rotate; the next pass creates a new one. |
| `kyoube/license.key` | The licence key, if one is applied, mode `600` (`docs/licensing.md`). |
| `kyoube/instance-id` | This instance's ID, created once. Send it to KyoubeAI for a key that works on this instance only. |
| `kyoube/license-users.json` | The Licence page's user list, mode `600`, refreshed every minute. |
| `kyoube/config.json` | Rendered from the container environment by the entrypoint on every start. Disposable. |
| `.claude/.credentials.json` | Claude Code login. |
| `.codex/` | Codex's configuration and login. |
| `.pi/` | pi's configuration and login. |
| `.hermes/` | Hermes Agent's configuration, sessions and memory (`HERMES_HOME=/kyoubeai/.hermes`), and the program itself once you install it. |
| `.local/` | Harnesses and other programs you install (`.local/bin` is first on the `PATH` of the server, every agent run and every Terminal shell), and what their installers keep beside them. |
| `.kyoube/apt-packages.txt` | The system packages kept across recreates; `apt-restore.log` and `apt-restore.status` beside it say how the last restore at start-up went. |
| `.cache/` | Download caches: apt's packages and index, so kept packages can come back without a network. Not backed up, and neither is `.npm/`, npm's cache. |
| `instances/default/projects/<companyId>/<projectId>/` | Each project's managed working folder (`_default`, or the repository name for a cloned repo): what its agents have written, and what the project's **Files** tab shows and edits. |
| `instances/default/data/storage/<companyId>/skill-packages/<id>/` | The core's file storage. Since core 2026.1117.0 (KyoubeAI 1.19) the files of each skill version (`files.tar.gz`, `manifest.json`) live here: the core copies them in, checks them, and then empties that version's files in PostgreSQL, which keeps a pointer and a checksum. The versions of the core's bundled skills keep their files in the database, and so does each skill's current text. It also holds the core's other uploaded files (attachments, assets). **It is part of the home backup, and a database restored without it has skills that point at nothing**, so back the two up together (`scripts/backup.sh` does). |
| `instances/default/skills/<companyId>/` | The skills' working copies, rebuilt from the file storage above when missing. Included in the backup, not needed in it. |
| `instances/default/workspaces/<agentId>/` | An agent's own default working directory, used for runs with no project folder. |
| `instances/default/secrets/master.key` | The core's secrets master key, mode `600`. It encrypts the secrets the core stores and, from 1.15 (core 2026.1023.0), each agent's private signing key. Back it up with the databases and restore them together: with another key, the stored secrets cannot be read and agent runs fail. Never rotate it by deleting it. |
| `instances/default/ai-local-logins/<attempt>/` | A browser sign-in in progress (a Claude or Codex subscription): the CLI's login folder for that attempt, mode `700`. The core moves the credential into the connection when you click **Connect** and removes the folder. |

The core keeps its file storage on this volume (`PAPERCLIP_STORAGE_PROVIDER` unset, which means
`local_disk`). An install changed to the core's S3 storage (not something KyoubeAI sets up or
passes through `.env`; it takes a compose override) keeps the skill packages in the bucket instead,
and **`scripts/backup.sh` does not copy a bucket**: back it up with the bucket's own versioning or
replication, and restore the database and the bucket from the same moment.

## Backups

```bash
bash scripts/backup.sh
```

Writes `backups/<UTC timestamp>/` (override the parent with `BACKUP_DIR=/mnt/backups`) containing:

| File | What it is |
|---|---|
| `kyoubeai.dump` | `pg_dump -Fc` of the `kyoubeai` database |
| `kyoube.dump` | `pg_dump -Fc` of the `kyoube` database |
| `roles.sql` | The `kyoube` login role and every `kyoube_c_<hex>` company role |
| `kyoubeai-home.tgz` | The `/kyoubeai` volume, ownership and modes preserved, without the download caches (`.cache`, `.npm`) |
| `MANIFEST` | Three `key=value` lines: `kyoubeai_version`, `core_version` (read from the app container's image) and `created_utc` |
| `SHA256SUMS` | Checksums of the five files above, by relative name |

`roles.sql` is `pg_dumpall --roles-only --no-role-passwords` filtered down to the statements that
mention only Kyoube roles — the `CREATE ROLE` / `ALTER ROLE` lines for `kyoube` and each
`kyoube_c_<hex>`, and the `GRANT <company role> TO kyoube` memberships that let the login role
`SET ROLE` into them. The `kyoubeai` superuser and the built-in `pg_*` roles are dropped: a restore
must never redefine the cluster's superuser. **No password is in the file** —
`--no-role-passwords` leaves the hash out, and `scripts/restore.sh` re-applies the password from the
`db` container's own `KYOUBE_DB_PASSWORD` instead.

The backup runs with the stack up. Each dump is internally consistent (`pg_dump` uses a
repeatable-read snapshot), but the two are taken one after the other, seconds apart, and `/kyoubeai`
is archived live afterwards — so the three pieces are not a single point in time. In practice the one
thing that can fall between the two dumps is a company created in `kyoubeai` whose `c_<hex>` schema
does not yet exist in `kyoube`; that self-heals, because the plugin provisions the schema and its
role on first use (`ensureCompany`). If you want the whole set to be point-in-time consistent —
worth it before an upgrade, unnecessary for a nightly — stop the app first:

```bash
docker compose stop app && bash scripts/backup.sh && docker compose start app
```

What a live archive of `/kyoubeai` guarantees: every file that stayed put while `tar` read it is
archived whole, with its owner and mode. A file that changed while it was read is archived as `tar`
read it, which can mix old and new content, and one removed before it was read is left out. `tar`
names each one (`file changed as we read it`, `File removed before we read it`), and `backup.sh` then
ends with `backup: the home volume was archived while the app was running; files or folders that
changed or were removed while tar read them: N.` That line is a notice, not a failure: the backup is
usable, but those N entries are not from one moment. Anything else `tar` reports fails the backup, with
`tar`'s own lines shown and no `backup written to` line; above all `File shrank by … bytes; padding
with zeros`, a file `tar` would have filled out with zeros. Run the backup again, or stop the app first.

`backups/` is git-ignored. The dumps contain everything: user records, agent credentials and the
board API key. Treat a backup directory as being as sensitive as `.env`: the script creates it mode 700 and
every file in it mode 600, so only the user who ran it can read it (run it, and `restore.sh`, as the same user).

### A nightly cron entry

Cron runs with a nearly empty environment and from `$HOME`, so give it the absolute path to the
repository and to `docker`, and keep a log:

```cron
# m h  dom mon dow  command
17 3 * * *  cd /srv/kyoubeai && PATH=/usr/bin:/bin BACKUP_DIR=/var/backups/kyoubeai \
  /bin/bash scripts/backup.sh >> /var/log/kyoubeai-backup.log 2>&1
```

Verify it once by hand, as the user cron will run it as, before trusting it:

```bash
sudo -u <that user> env BACKUP_DIR=/var/backups/kyoubeai bash /srv/kyoubeai/scripts/backup.sh
```

That user needs to be in the `docker` group. Prune old directories separately, for example
`find /var/backups/kyoubeai -mindepth 1 -maxdepth 1 -type d -mtime +30 -exec rm -rf {} +`.

### Off-site copies

A backup on the same disk as `pgdata` does not survive the failure it exists for. Copy each
directory somewhere else — another machine, object storage, an external disk — and verify it there:

```bash
rsync -a --delete /var/backups/kyoubeai/ backup-host:/srv/kyoubeai-backups/
# on the other side, before you trust it:
cd /srv/kyoubeai-backups/20260906T031700Z && sha256sum -c SHA256SUMS   # on macOS: shasum -a 256 -c SHA256SUMS
```

`SHA256SUMS` uses relative names precisely so it still verifies after the directory has been moved.
Encrypt at rest if the destination is not yours (`age`, `gpg`, or your object store's SSE).

Since 1.19.0 the database runs under a memory cap of 2 GiB a process, and `backup.sh` and
`restore.sh` run `pg_dump`, `pg_dumpall`, `pg_restore` and `psql` inside its container, under that
cap. Ordinary data needs far less (70 MB a process at most, measured), but one value over about
350 MB, such as a task document a company import brought, cannot be restored under the cap: raise it in
`docker-compose.override.yml` first ([Resource limits](#resource-limits)).

## Restore

```bash
bash scripts/restore.sh backups/20260906T031700Z
```

**The app is stopped for the duration** and both databases and the home volume are replaced
wholesale. Anything written since the backup is gone. The script prints the compose project it is
about to overwrite before it touches anything.

It runs in this order, and the order matters:

1. `sha256sum -c SHA256SUMS` (`shasum -a 256 -c` where there is no `sha256sum`, as on macOS), then
   the version check, then `docker compose stop app`. A backup whose `kyoubeai_version` is newer than
   the image that would be started is refused (its databases were migrated by the newer release),
   naming both versions, unless you pass `--force-version`. A backup with no `MANIFEST` (made before
   1.18.3), or a version that is not plain dotted numbers (a source build says `dev`), is restored
   with a warning. That check is in the `restore.sh` of 1.18.3 and later. After `./update.sh
   --rollback` to 1.18.2 the checkout's `restore.sh` is 1.18.2's, which checks no version, so never
   restore a backup taken on 1.19 or later there
   ([1.19.0 is a rollback floor](upgrading.md#1190-is-a-rollback-floor)).
2. **Roles first.** `roles.sql` is applied with `ON_ERROR_STOP=0`, because a role that already
   exists is expected — `kyoube` is recreated by `docker/postgres-init/01-kyoube.sh` on any fresh
   volume, and on a same-cluster restore every company role is still there. Then
   `ALTER ROLE kyoube PASSWORD …` re-applies the password, read inside the `db` container from its
   own `KYOUBE_DB_PASSWORD` by psql itself (`\getenv`, PostgreSQL 15 or later) — the same mechanism the
   init script uses, so the secret is on no command line and never reaches the host's process list or
   the script's output. The app's
   `KYOUBE_DATABASE_URL` therefore keeps working after a restore onto a brand-new cluster.
3. **`kyoubeai`**, restored `--no-owner`: everything in that database belongs to the superuser.
4. **`kyoube`**, restored **with** its owners, so each `c_<hex>` schema and all its tables go back to
   their `kyoube_c_<hex>` role; then `ALTER DATABASE kyoube OWNER TO kyoube`.
5. `REVOKE CONNECT ON DATABASE kyoubeai FROM PUBLIC` and the same for `kyoube`. `CREATE DATABASE`
   grants `CONNECT` to `PUBLIC` by default and these two ACLs are set by the init script, so they
   are in neither dump.
6. The `/kyoubeai` volume is emptied and the tarball unpacked into it, then
   `docker compose start app`. The download caches are not in a backup, so on a new machine the kept
   system packages are downloaded again at the first start; without a network they stay listed and the
   next start tries again (`kyoube doctor` reports it).

Each database is restored into a `<name>_restore_tmp` database first and only swapped in once
`pg_restore` has succeeded (`--exit-on-error`), so a failed restore leaves that database untouched.
The swap is per database rather than across both: if the `kyoube` restore fails after `kyoubeai`
has been swapped in, fix the cause and re-run the script with the same directory.

A restore that fails part-way leaves the app **stopped**, deliberately — starting it against
half-replaced state is worse than an outage. Fix the cause, re-run the same command, and only
`docker compose start app` by hand if you have decided to abandon the restore.

**Same-cluster vs fresh-cluster.** Restoring over a running deployment (an operator mistake, a bad
migration) and restoring onto an empty machine are the same command, and steps 2, 4 and 5 are what
makes that true. On the same cluster the roles are still present and the `roles.sql` errors are
harmless noise. On a fresh cluster — a new host, a destroyed `pgdata` volume — the company roles do
not exist: without step 2 every `GRANT` in `kyoube.dump` fails, and without step 4 the schemas come
back owned by the `kyoubeai` superuser. The plugin would then re-create the roles on its next
request but they would own nothing, and the first `SET ROLE` DDL would fail. `scripts/smoke.sh`
rehearses exactly this: it takes a backup, runs `docker compose down -v` to destroy both volumes,
brings the stack back up empty, restores, and then asserts the pre-disaster board token still works
and that a company role can still create a table.

**On a fresh host, bring the stack up before restoring.** `restore.sh` acts on containers that
already exist — it stops the app, runs `psql` and `pg_restore` inside the `db` container, and refills
the home volume through the app container — so there is a step 0:

```bash
git clone <your fork> kyoubeai && cd kyoubeai
cp .env.example .env         # the SAME secrets as the backed-up deployment,
                             # above all BETTER_AUTH_SECRET and KYOUBE_DB_PASSWORD
docker compose up -d --build
docker compose ps            # wait until `db` reads healthy
bash scripts/restore.sh /path/to/backups/20260906T031700Z
```

Let the first `up` finish before restoring: `db` must be **healthy**, which is when
`docker/postgres-init/01-kyoube.sh` has run and created the `kyoube` role and database. The app
comes up empty and unclaimed — leave it that way, do not sign up, the restore is about to replace it
wholesale. Restoring against a stack that was never brought up stops before it touches anything,
with `restore: the 'db' service is not running; start it before restoring`.

`BETTER_AUTH_SECRET` matters as much as the backup does: sessions and board API keys in the restored
`kyoubeai` database were issued under the old secret, and a new one invalidates them all.

After the restore, check it:

```bash
docker compose exec app kyoube doctor
curl -fsS http://localhost:3100/api/health
```

### Targeting a non-default stack

Neither script takes a `-p` or `--env-file` flag; both run plain `docker compose` and inherit
`COMPOSE_PROJECT_NAME` and `COMPOSE_ENV_FILES` from the environment. To act on a second deployment
side by side with your own:

```bash
COMPOSE_PROJECT_NAME=kyoube-staging COMPOSE_ENV_FILES=./staging.env bash scripts/backup.sh
COMPOSE_PROJECT_NAME=kyoube-staging COMPOSE_ENV_FILES=./staging.env \
  bash scripts/restore.sh backups/20260906T031700Z
```

Both variables must be right: the project name selects the containers and volumes, and the env
files supply `POSTGRES_PASSWORD`, `KYOUBE_DB_PASSWORD` and the rest that `docker-compose.yml`
requires. Getting them wrong is how you restore a backup over the wrong instance, so read the
`project '<name>'` line the scripts print.

Both scripts `tar` the home volume in a throwaway container of the app container's own image (the
image it was created from, running or stopped), so they need no download and work on a host with no
registry access. They run it as root through its `/bin/sh`, not its entrypoint, with only the system
directories on its `PATH` (nothing in the volume's `.local/bin` runs, see SECURITY.md), and first check
that it can run `tar` and `gzip`: if it cannot, they stop before changing anything and say so. Set
`KYOUBE_BACKUP_IMAGE` to use another image with both (it is downloaded if it is not on the machine).
On a fresh host the image is the one `docker compose up -d` created the app from, which is the one the
restore starts. `./update.sh --rollback` recreates the app on the image it returns to before it runs
that release's own `restore.sh`, which in older releases uses `alpine:3.20` unless
`KYOUBE_BACKUP_IMAGE` says otherwise.

## Logs

```bash
docker compose logs -f app          # core server, the Kyoube entrypoint, the plugin watcher
docker compose logs -f db           # PostgreSQL
docker compose logs --tail 200 app  # the last 200 lines, for a bug report
```

Plugin workers log through the host, so their output is in the `app` log too, prefixed by the
plugin. The per-plugin view under **Settings → System plugins** is the better place to read one plugin's
own errors, and it is what to check first when a plugin sits in a status other than `ready`.

Two audit trails are not in the container logs at all:

- The core's **activity log** per company (`/api/companies/<id>/activity`, or the company's
  Activity page) records terminal sessions opening and closing and a summary of every data mutation
   — never keystrokes, terminal output, or row contents.
- `kyoube_meta.audit` in the `kyoube` database records every data and apps mutation:

  ```bash
  docker compose exec -T db psql -U kyoubeai -d kyoube -c \
    "select created_at, company_id, actor_kind, operation, table_name
       from kyoube_meta.audit order by created_at desc limit 20"
  ```

## Health

```bash
docker compose exec app kyoube doctor
```

`kyoube doctor` prints one line per check and exits non-zero if any of them failed: the rendered
config, the deployment's `exposure` (it fails when `KYOUBE_DEPLOYMENT_EXPOSURE=public` and
`KYOUBE_PUBLIC_URL` is not an `https://` address — put TLS in front before exposing an instance;
a `private` deployment always passes), the core's `/api/health`, TCP reachability of the `kyoube`
database, `apps sql isolation` (since 1.19.0: it fails while a built-in function read-only SQL must
not reach is still callable by every role in that database, which the start step
`kyoube harden-apps-db` revokes with the core's superuser `DATABASE_URL` and logs as
`kyoube: apps database: …`, while a company's role or reader holds more than KyoubeAI grants it, or
while read-only SQL cannot check statements against Postgres's own analysis: a Postgres major
version other than 16 or 17, or a database where every role may no longer create temporary objects
([Read-only SQL's check of every statement](#read-only-sqls-check-of-every-statement);
[SECURITY.md](../SECURITY.md#data)), whether a board key is present, where it came from and when it expires (see
[The board key expires](#the-board-key-expires)), every `kyoube.*` plugin as
`key@version=status`, the Kyoube skills in every company, any skill without the saved version the
core gives agents a skill from (`skill versions`), and the harness and system-package checks
below. The credential lines at the end (Claude Code, pi, Hermes) are informational — they report
"not found" until someone authenticates — so a non-zero exit always comes from one of the checks above
them. A line can also read `WARN`: the licence needs attention (a key close to expiry or expired, or the
user limit reached). A `WARN` doesn't fail `kyoube doctor`. The `licence enforcement` line fails when the
user limit isn't being enforced.

The harness checks look at the default commands on `PATH`.

- **Harnesses.** One line per harness found, with its `--version` and where it comes from: `yours` (in
  `/kyoubeai/.local/bin`), `core image`, `independent release` or `other`. One that is found but does not
  run says so and gives its reinstall command. These lines are informational.
- **`harnesses in use`.** It reads the agents from the core and fails when an agent that is not
  terminated uses a harness that is not installed or does not run. The line names the fix, for example
  `kyoube harness install pi`.
- **`system packages`.** The packages `sudo apt install` kept, put back at every start. It fails when
  that did not work at the last start; `/kyoubeai/.kyoube/apt-restore.log` says why. A package that
  could not be reinstalled stays on the list and is tried again at the next start. The reinstall has
  three minutes at most, so a network that does not answer delays a start by that much and no more;
  what is left is tried again at the next start.

`GET /api/health` is the core's own probe and needs no authentication. It is what the compose
healthcheck polls, and `.bootstrapStatus == "ready"` is what tells you the instance has been
claimed:

```bash
curl -fsS http://localhost:3100/api/health | jq
docker compose ps          # per-service health from the compose healthchecks
```

### When the database goes away

Since core 2026.1117.0 (KyoubeAI 1.19) the server keeps a lease on the work it is running (agent
runs, sandboxes and environments, workspace operations, finishing a run). While it holds such work,
or took some on in the last 90 seconds, it renews the lease every 30 seconds, and the log shows
`controller instance lease renewal failed` for each renewal that fails. After 60 seconds of failed
renewals, or at once if a newer server has taken the lease over, it logs `controller instance lease
lost while holding work; stopping so a newer server can recover it` and exits with code 1, so that
the next server can pick the work up. The compose file restarts the `app` service after any exit
(`restart: unless-stopped`), and the container's PID 1 (tini) ends together with the server, so the
app comes back by itself once the database does. If you run the image without compose, give it an
equivalent restart policy (`--restart unless-stopped`). Only the idle case below was tried; this
exit is as the core's code reads.

A server that holds no work does not renew the lease and does not exit. While the database is gone,
`/api/health` answers 503, `docker compose ps` shows the app `unhealthy` after about a minute, and the
core and the Kyoube loops log the database errors (`getaddrinfo ENOTFOUND db` when the `db`
container is stopped); it answers again within seconds of the database coming back. Either way no
manual step is needed. `PAPERCLIP_CONTROLLER_INSTANCE_LEASE=off` (see
[Core settings](#core-settings-you-can-change)) turns the exit off; do not, unless you restart the app
yourself after an outage.

## The Classic layout is the default

Core 2026.1117 opens people on its Coordinator workspace, which has no place for KyoubeAI's Studio
sidebar (Team, the Build group, Workspace) or the Terminal link. The core's own default is left as it
is. Instead the container runs `kyoube layout --watch`, one pass a minute, which sets the core's
per-person **Classic workspace** preference (Settings → Experimental) **once, the first time it sees
that person**: everyone at the upgrade, and anyone created later. It writes only that preference, for
people not already on Classic, straight into the core's database (the core's API changes only the
signed-in person's own setting), and logs `kyoube: layout: put N people on the Classic layout` when it
changes someone, `kyoube: layout: still waiting for the core's layout setting …` once if that setting
has not appeared after ten minutes, and nothing otherwise.

- **A person's own choice stands.** Whoever it has handled is listed in
  `/kyoubeai/kyoube/layout-defaults.json` on the home volume (in the volume backup); they are never
  looked at again, so someone who switches to Coordinator stays there. A file it cannot read, or an
  empty one (a power loss can leave one), stops the pass with a message instead of guessing: restore
  the file from a backup, or delete it to let the next pass move everyone not already on Classic once.
- **Turn it off** with `KYOUBE_CLASSIC_LAYOUT=off` in `.env` and a restart (default `on`). Nothing is
  read or written then, and anyone already moved keeps Classic until they change it. Turned on later,
  it applies once to everyone not yet recorded.
- **Who is moved.** A person created after the upgrade lands on Coordinator and moves to Classic
  within about a minute, possibly in the middle of their first session. Someone already on Coordinator
  before the pass first sees them (an instance that ran with the switch off, or a person who toggled
  within that minute) is moved too: their stored value looks the same as the default.
- **Failures leave a person on Coordinator, never flip one back.** The record is written just before
  the database commit. If the commit fails, or the process or container crashes after the file write
  and before the commit, that person is recorded and is never set to Classic; they can turn it on in
  Settings → Experimental.
- **After a restore.** If the record file is older than the database (or the database and the home
  volume come from different backups), people handled since that backup count as new: the pass sets
  them to Classic once more, including anyone who chose Coordinator after the backup. Restore the
  database and the home volume from the same backup, or turn the setting off first.
- **A file system that cannot sync a directory** (some network and bind mounts): the pass still works
  and logs once that the record could not be synced to disk there.
- **No audit entry.** The change is written straight to the core's database, not through its API, so
  it does not appear on the Audit page.

## New agents use the CLI adapters

The core can run an agent on its own **native runner** (the `paperclip_runner` adapter) instead of
through the harness's command line. Upstream's Antigravity (**Google Antigravity** in the Harness
menu), Kimi Code Runner, Copilot and the core's other runner-only harnesses run on nothing else, so
from 1.23 KyoubeAI keeps the runner on. With the runner on, core 2026.1207.0 would also put every new
Claude or Codex agent on it, and on x64 every new Pi, OpenCode or Grok agent. KyoubeAI keeps those on
their CLI adapters (`claude_local`, `codex_local` and the like), the adapters its onboarding,
subscription sign-in, Terminal page and working rules are built around:

- **The Terminal's sign-in does not reach a runner agent.** Signing `claude` or `codex` in on the
  Terminal page signs in the CLI, which a runner agent does not use.
- **A Claude runner agent did not start when tried on core 2026.1117 (arm64).** It failed its
  verification before any sign-in was checked (`acpx_runtime_unavailable`), as it did in the upstream
  image. It has not been tried on 2026.1207, nor on x64.

How it works:

- **New agents.** A standing core patch, `new-agents-default-to-cli-adapters`
  ([core-patches.md](core-patches.md)), makes the CLI adapter the core's default runner for every
  harness that has one. Every way of making an agent that leaves the runner to the core follows it:
  the New agent dialog, the first-run wizard, an agent hiring an agent, and an API create or hire that
  names a harness but no runner. The runner is still offered. An API create with `"runner":
  "paperclip"`, or a company import whose package puts an agent on the runner, makes a runner agent,
  and Google Antigravity and the other runner-only harnesses are made on the runner, as they must be.
  The agent page's **Upgrade runner** is not shown for a Claude, Codex or Grok agent that runs in the
  container (the core shows it only for one in a sandbox environment it can check first), so in the
  UI the runner is reached through those runner-only harnesses. An environment that runs its tasks
  only through the runner (an environment plugin's runner tasks, a managed cloud sandbox image) keeps
  the core's own choice.
- **Instances updated from 1.19 to 1.22.** Those releases turned the runner off once and recorded
  it in `/kyoubeai/kyoube/runner-default.json`. At the first start of 1.23, before the server starts,
  the container takes `paperclip_runner` out of `disabledTypes` in the core's own
  `/kyoubeai/adapter-settings.json` (the file the Adapters page writes; anything else in it is kept),
  records that it did in `/kyoubeai/kyoube/runner-on.json`, and logs `kyoube: agent runner: turned the
  core's native runner back on …`. It does this only where the 1.19 record exists, and only once:
  once `runner-on.json` exists it never touches the setting again. A runner an admin turned on under
  1.19 to 1.22 is left on, and the record says there was nothing to do. A fresh instance has no 1.19
  record, so its runner is on from the start and nothing is written. Both records are on the home
  volume and come back with a restore. A settings file it cannot read is left as it is, with one
  `kyoube: agent runner: could not …` line in the log, and the server starts with the setting as it
  is. This also turns the runner on where an admin had turned it off by hand on 1.19 to 1.22: if you
  want it off, turn it off again under Settings → Adapters after the update, as below.
- **Turn the native runner off** as an instance admin under Settings → Adapters
  (`/company/settings/instance/adapters`). It takes effect at once and stays off through restarts and
  updates. While it is off, the runner-only harnesses (Google Antigravity, Kimi Code Runner, GitHub
  Copilot and the like) are not offered, and the core refuses a runner agent from the New agent
  dialog, the API and a hire, and an agent's move onto the runner; a company import keeps an agent
  that is on the runner in the package, the experimental Muse and Dot invitations still create one,
  and an agent already on it keeps its adapter.
- **`KYOUBE_NATIVE_RUNNER` is retired.** On 1.19 to 1.22, `on` kept KyoubeAI from turning the runner
  off. 1.23 neither reads it nor passes it to the container. If your `.env` still sets it,
  `./update.sh` lists it as not used, and you can delete the line. To keep the runner off, turn it
  off under Adapters. An instance that set it to `on` so that new agents went on the runner now
  makes them on the CLI adapters like any other; ask for the runner when you create one through the
  API (`"runner": "paperclip"`), or choose a runner-only harness.
- **`kyoube doctor`** shows `agent runner`: `native runner on; new agents use the CLI adapters` or
  `native runner off (by an admin): upstream's Antigravity is unavailable`. A WARN means the settings
  file cannot be read, or a runner 1.19 to 1.22 turned off was not turned back on (or that was not
  recorded); it says what to look at.

## Core settings you can change

The compose file passes a fixed list of settings to the core, so a core setting that is not in it
cannot be set from `.env`. The ones below are, each left empty by default (which means the core's
own default); uncomment the line in `.env` and run `docker compose up -d` to change one. The table
at the end of this section lists them all.

### Cleaning up finished tasks' workspaces

A task that works on a code repository gets its own Git worktree, by default in the repository's
`.paperclip/worktrees/<branch>` folder inside the project's folder. Core 2026.1117.0 (KyoubeAI 1.19)
tidies those up sooner than before:

| When after the task tree is finished | What happens | Setting |
|---|---|---|
| 1 hour | Folders that Git ignores and that hold no tracked file (`node_modules`, `dist`, `build`, `target`, `coverage`, `.cache`, `.next`, `.turbo` and similar) are removed from the worktree. The branch, the source and everything else stay, and the folders are made again when the task resumes. | `PAPERCLIP_WORKSPACE_COMPACTION_DELAY_HOURS` (default `1`; `0` is the next sweep), `PAPERCLIP_WORKSPACE_COMPACTION_ENABLED` (`false` turns it off) |
| 1 day (7 before 2026.1117.0) | The worktree is removed (a plain `git worktree remove`), but only when the task's work is delivered (merged) and the worktree has no uncommitted or untracked files. Anything else is kept. **Files that Git ignores (a local `.env`, for example) do not count as untracked, so they are removed with the worktree.** Setting the cooldown to `7` restores the earlier timing. | `PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS` (default `1`; `0` archives on the next sweep) |

**This never touches a project's own folder.** What the core's code does, checked against the
2026.1117.0 image:

- Compaction only looks at a *linked Git worktree* (its `.git` is a file that points at the main
  repository) of an isolated task workspace. A project's managed folder
  (`instances/default/projects/<companyId>/<projectId>/_default`) is a plain folder, and a cloned
  repository beside it is a main checkout whose `.git` is a folder, so both are skipped. A task that
  works in the project's shared folder is skipped by mode, and so is any worktree whose path is the
  project workspace's own.
- The archive step removes a worktree with `git worktree remove` without `--force`, which refuses a
  main checkout, and removes a plain directory only when the core made it for that task and it does
  not contain, or equal, the project workspace.

So files that people and agents keep in a project, and what the project's Files tab shows, stay.
What does go: a finished task's worktree (after a day, when it is clean and merged), and its
installed dependencies and build output (after an hour). A person who wants a finished task's
worktree to stay a week, as before, sets `PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS=7`; one who does
not want dependency folders cleared sets `PAPERCLIP_WORKSPACE_COMPACTION_ENABLED=false`. Core
2026.1117.0 also has opt-in sweeps that remove more (`PAPERCLIP_TASK_DIRECTORY_RETENTION_ENABLED`,
`PAPERCLIP_GIT_CACHE_EXPIRATION_ENABLED` and the like); they are off by default and not passed
through here.

### The settings

| Setting in `.env` | Default | What it does |
|---|---|---|
| `PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS` | `1` (`7` before core 2026.1117.0) | Days after a task's work is delivered before its finished worktree is removed. `0`: at the next sweep. |
| `PAPERCLIP_WORKSPACE_COMPACTION_ENABLED` | `true` | `false` turns off the removal of `node_modules`, `dist`, `target` and similar folders from finished tasks' worktrees. |
| `PAPERCLIP_WORKSPACE_COMPACTION_DELAY_HOURS` | `1` | Hours after a task tree finishes before that removal. `0`: at the next sweep. |
| `PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED` | `true` | `false` keeps skill contents in PostgreSQL. It exists for a rolling upgrade in which old and new servers run at the same time, which a single compose stack never does. Not a way back to an older image: see [Going back](upgrading.md#rolling-back). |
| `PAPERCLIP_CONTROLLER_INSTANCE_LEASE` | `on` | `off` stops the server from exiting when it loses its instance lease (see [When the database goes away](#when-the-database-goes-away)). |
| `KYOUBE_CLASSIC_LAYOUT` | `on` | Each person is put on the Classic layout once, the first time KyoubeAI sees them. `off` leaves people on the core's default (Coordinator) layout. |

A value that is empty, negative or not a number counts as unset for the first three.

### Feedback sharing is off, and not a setting

People's Helpful and Needs work votes on agents' output are saved on the instance and never
uploaded. Standing core patches do that, whatever is stored
([Feedback votes stay on the instance](../SECURITY.md#feedback-votes-stay-on-the-instance)). The
image also sets two core settings, in its own environment rather than through `.env`:
- `PAPERCLIP_SETTING_DEFAULTS`, which makes the preference "not allowed" where nobody chose one;
- `PAPERCLIP_HIDDEN_SETTINGS`, which leaves the AI feedback sharing section out of
  Settings → General.

Neither can be changed from `.env`. A preference stored by an earlier version stays in the database,
and the core no longer lets anyone change it, but it no longer does anything. `kyoube doctor`'s
`feedback sharing` line shows it: `ok` when the patches are in the running server, `WARN` when the
stored preference is "allowed" or the core's records show votes uploaded (votes left the instance
under an earlier version), and `FAIL` when a patch is missing. Once you have dealt with a stored
"allowed" (see the security section linked above), remove it so the line stops warning about it:

```sh
docker compose exec -T db psql -U kyoubeai -d kyoubeai -c \
  "update instance_settings set general = general - 'feedbackDataSharingPreference' where singleton_key = 'default'"
```

The count of uploaded votes stays, and it is a floor. It counts the traces the core stamped with an
upload time (`exported_at`), which the core writes only when an upload succeeds and never clears, so
a later vote on the same message leaves the count as it was; deleting a task deletes its traces.
This lists them by task and upload time:

```sh
docker compose exec -T db psql -U kyoubeai -d kyoubeai -c \
  "SELECT issue_id, exported_at FROM feedback_exports WHERE exported_at IS NOT NULL ORDER BY exported_at"
```

## Licence commands

Run these in the container or from the Terminal page; `docs/licensing.md` has the whole picture.

```bash
kyoube license [show|set <key>|clear|refresh]   # show the licence; apply, remove or refresh the user list
kyoube users list|remove <email> [--yes]        # list users; remove one to free a seat
```

## The board key expires

The core gives a board key from `kyoube setup` 30 days. An expired key stops every `kyoube` call
that needs it: plugin updates, the agent working rules and user groups. The app itself keeps
running, so the only signs are in `kyoube doctor` and the app log. From 1.12.1, the agent rules loop
renews the stored key a week before it expires (it does with `KYOUBE_AGENT_RULES=off` too). It asks
the core for a new key for the same person, checks that the core takes it and stores it in place of
the old one. It revokes the old key an hour later, so nothing that read it just before is refused
mid-call (if the container restarts within that hour, the old key stays live until it expires, at
most a week later). It checks at start and then every hour, and logs `kyoube: board key renewed` or
`kyoube: could not renew the board key` with the reason, retrying hourly. If `kyoube setup` stores a
key while a renewal runs, setup's key is kept. The person sees the new key, named `kyoube
(renewed)`, under **Settings → API keys**.

`kyoube doctor`'s `board key` line shows the expiry date. It warns when less than six days are left,
which means renewal is failing. It fails once the core no longer takes the key. A key that has
already expired cannot renew itself: issue a new one with `kyoube setup` (step 2 below; the old key
needs no revoking).

A key set in `KYOUBE_BOARD_API_KEY` is never renewed. `kyoube doctor` warns a week before it
expires, and you replace it yourself.

The stored key can still lapse while nothing renews it: a stack stopped for longer than the key has
left, a rollback to a release before 1.12.1, or a restore of a backup whose key has since expired
(one older than about 30 days). In each case the `board key` line fails, and `kyoube setup` issues a
new key.

## Rotating the board API key

The board key is an instance-admin API key. Anyone holding it can install plugins and read every
company through the board API, so rotate it if it may have leaked, and after anyone with access to
the container leaves. Renewal does not replace rotation: a renewed key is new, but whoever held the
old one can have minted keys of their own with it.

1. Revoke the old key in the UI, under **Settings → API keys** — deleting the file alone does not
   invalidate the key. After a leak, revoke every key listed for that person, since whoever held
   the key could have minted more; a renewed key is named `kyoube (renewed)`.
2. Delete the stored copy and issue a new one:

   ```bash
   docker compose exec app rm -f /kyoubeai/kyoube/board-key.json
   docker compose exec app kyoube setup
   ```

   `kyoube setup` prints an approval URL, waits for a signed-in instance admin to approve it, writes
   the new key to `/kyoubeai/kyoube/board-key.json` with mode `600`, and finishes by running
   `kyoube ensure-plugins` with it.
3. Confirm with `docker compose exec app kyoube doctor` — the `board key` line should read
   `stored (user …)` and the `plugins` line should list both bundles as `ready`.

If you set `KYOUBE_BOARD_API_KEY` in `.env` instead of storing a key, rotate it there and
`docker compose up -d app`; the environment variable takes precedence over the stored file.

## Rotating the apps database password

`KYOUBE_DB_PASSWORD` is the password of `kyoube`, the role the Apps plugin logs in to its own
database with (`KYOUBE_DATABASE_URL`). It is also the one secret behind read-only SQL's reader
roles (`kyoube_r_<hex>`, one per company, [SECURITY.md](../SECURITY.md#data)): each reader's password
is derived from it, so no reader password is stored anywhere. Rotate it if it may have leaked: whoever
holds it can log in as `kyoube`, and can derive every reader's password and log in as any company's
reader.

1. Put a new value in `.env`, as `install.sh` makes them (hex, so it needs no escaping inside
   `KYOUBE_DATABASE_URL`):

   ```bash
   openssl rand -hex 32     # paste it as KYOUBE_DB_PASSWORD=… in .env
   ```

2. Recreate the `db` container, so its environment holds the new value (its data volume stays, and a
   later `scripts/restore.sh` re-applies the value it finds there), and set the role's password from
   it, read inside the container by psql itself as `scripts/restore.sh` does:

   ```bash
   docker compose up -d db
   docker compose exec -T db sh -c 'exec psql -U kyoubeai -d postgres -q -v ON_ERROR_STOP=1 -f -' <<'SQL'
   \getenv pw KYOUBE_DB_PASSWORD
   ALTER ROLE kyoube PASSWORD :'pw';
   SQL
   ```

3. Recreate the app, whose `KYOUBE_DATABASE_URL` now carries the new value. From step 2 until then
   the running app cannot reach its database (recreating `db` closed its connections, and the old
   password no longer logs in), so do this straight after step 2:

   ```bash
   docker compose up -d app
   ```

The reader roles follow at that start. The start step `kyoube harden-apps-db` removes every reader's
password (the app log shows `kyoube: apps database: removed the passwords of N sql_select reader
roles; …`), so a password derived from the old value no longer logs in, and the plugin sets each
reader's new password at that company's next `sql_select`. If the start step cannot reach the
database as the core's superuser, it logs `could not remove the sql_select readers' passwords`, and a
reader keeps its old password until its company's next `sql_select`. Confirm with
`docker compose exec app kyoube doctor`: the `apps sql isolation` line logs in with
`KYOUBE_DATABASE_URL`, so it passes only with the new password in place.

## Demo review company

`scripts/demo/seed-review-company.mjs` builds the "KyoubeAI Review" company that directory reviewers
use to test the assistant connection ([docs/mcp.md](mcp.md)). It creates three sample tables, the Lead
desk app with one task template, the Launch plan project with three files, the Review Assistant agent
($5 a month), and an invite for `reviewer@kyoubeai.com` as admin of the company, so every tool works
for them, schema changes included. Run it from a checkout, with an instance-admin board key:

```bash
KYOUBE_SEED_API_KEY="$(docker compose exec -T app sh -c 'cat /kyoubeai/kyoube/board-key.json' | jq -r .token)" \
  node scripts/demo/seed-review-company.mjs --base-url http://localhost:3300
```

It finds everything by name and works only in "KyoubeAI Review"; it stops if two companies have that
name. Run it again between review rounds. A re-run:

- cancels open app tasks first, so no agent run writes into the tables being reset, then cancels any
  other open task assigned to Review Assistant;
- puts back the sample rows, the three project files, and the agent's budget and instructions
  (`AGENTS.md`; any other instruction file is deleted);
- removes the tables and apps that reviewers added, extra top-level entries in the project folder, and
  files added inside `notes/` and `data/`.

If `reviewer@kyoubeai.com` is already a member with another role, the run prints a WARNING and leaves
the role alone; change it under Company Settings, Members. Permissions can take up to a minute to
apply after the invite is accepted; a "forbidden" right after joining clears on retry.

A re-run leaves in place the projects, agents, skills and secrets that reviewers created, tasks that
are not assigned to Review Assistant, and the comments and documents on tasks. Of the agent's
settings, only the budget and the harness are put back, so a changed model stays. The agent and the
project are found by name. If a reviewer renamed Review Assistant or Launch plan, the run prints a
WARNING that names what the company has and creates a new one; remove the renamed one by hand.

The project files are reset only in the folder the instance manages for Launch plan. If someone has
given the project a primary workspace somewhere else, the run stops at the project step with exit
code 1 and names that folder, before it lists, writes or deletes anything there. Remove the workspace
from the project, then run the script again. The script prints one line per object (created, updated,
reset or unchanged).

Until the reviewer has joined, the first run prints an invite link to open as `reviewer@kyoubeai.com`
while sign-up is open. The link is a credential: it is not tied to that email, and anyone who opens
it joins the review company as an admin, so hand it only to the reviewer and use it on an instance of
its own. A later run keeps an open invite, because its link may already be with a reviewer, and says
"An invite is already open; pass --new-invite to replace it." With `--new-invite` the open invite is
revoked and a new link printed.

The Tickets table has an AI column. It stays empty unless you pass `--decisions` with
`KYOUBE_SEED_DECISIONS_API_KEY`, `KYOUBE_SEED_DECISIONS_PROVIDER` and `KYOUBE_SEED_DECISIONS_MODEL`
(and `KYOUBE_SEED_DECISIONS_BASE_URL` for the `custom` provider). The script stores the key as a
company secret, and some rows then wait for review.

## Resetting harness credentials

Each harness keeps its login under `/kyoubeai`. Removing its state logs it out; the next login
happens from the Terminal page (**Terminal** in the company sidebar, for owners and admins).

Run `docker compose exec app kyoube harness list` first, to see which harnesses are installed and
whether each is yours (in `/kyoubeai/.local/bin`) or the core image's copy.

```bash
docker compose exec app rm -rf /kyoubeai/.claude/.credentials.json   # Claude Code
docker compose exec app rm -rf /kyoubeai/.pi                          # pi
docker compose exec app mv /kyoubeai/.hermes /kyoubeai/.hermes.bak    # Hermes Agent
```

Hermes is different: `/kyoubeai/.hermes` holds its settings, sessions and memory as well as its login, and
the installer puts the program under it too, so deleting it would lose all of that. The `mv` above keeps it
as `.hermes.bak`: copy back what you want to keep, and delete `.hermes.bak` yourself when you no longer
need it. Every start recreates an empty `/kyoubeai/.hermes`, so a plain `mv` back would land the backup
inside it. To undo the reset, remove that new folder first, if there is one:

```bash
docker compose exec app rmdir /kyoubeai/.hermes     # rmdir refuses a folder that is not empty
docker compose exec app mv /kyoubeai/.hermes.bak /kyoubeai/.hermes
```

If `rmdir` refuses, Hermes has been set up again since the reset; copy what you want from `.hermes.bak`
instead.

Run `kyoube harness list` again, and reinstall anything that is missing with
`kyoube harness install <name>`. Then, from the Terminal page, sign in again as
[README → Harnesses](../README.md#harnesses) describes for each one. `HOME` is `/kyoubeai` there, so the
new credentials land back on the volume and survive restarts.

The alternative to interactive logins is provider API keys in `.env` (`ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `OPENROUTER_API_KEY`), which need `docker compose up -d app` to take effect. Note
that a key in `.env` is visible to anyone who can open the Terminal — which is the same set of
people who could read the credential files anyway.

## Two source installs on one machine

An install built from source (`./install.sh --edge`, `KYOUBE_VERSION=dev` in `.env`) runs the image
`${KYOUBE_IMAGE:-kyoubeai}:dev`, and `docker compose build` tags its build with that name. Two source
installs on one machine that both leave `KYOUBE_IMAGE` unset share the tag `kyoubeai:dev`: a build in
one replaces the image the other's tag names, and the other's next `docker compose up -d` starts that
build, of the first install's code, on its own data, with no backup.

Give each source install its own local name in `.env`, before its first build:

```bash
KYOUBE_IMAGE=kyoubeai-staging     # no '/': a local image, which install.sh and update.sh treat as a source build
```

An install that already shares the tag can switch the same way: set the name, then run
`./update.sh --edge`, which finds no image under the new name and builds it, after a backup.

`./update.sh --edge` compares the image the stack's app container runs with the one its tag names, and
rebuilds (after a backup) when another install has replaced the tag, so a shared tag is caught there;
a separate name avoids the problem. A published-image install (`KYOUBE_IMAGE=ghcr.io/…`) is not
affected: its tags are release versions, the same image for everyone.

## Read-only SQL's database sessions

Read-only SQL (`data_sql_select` and `POST /sql`, [docs/apps.md](apps.md)) opens a database session
of the company's reader role for each statement and closes it afterwards. Three things bound how
many there are:

- **4 at a time per server, at most 3 of them for one company.** The core runs one worker process
  for the Apps plugin, and that worker runs at most four statements at once, for all companies
  together. Further calls wait, at most 64 for one company, and at most 10 seconds each, 3 for an
  agent's tool call ([How long a call waits for a session](#how-long-a-call-waits-for-a-session)).
- **8 per company**, at the database, however many servers share it: each reader role has
  `CONNECTION LIMIT 8`.
- **The database's `max_connections`**, which these share with the core's connections and the
  plugin's own pool (at most 8 per server). The shipped `postgres:17-alpine` keeps Postgres's default
  of 100, 3 of them for superusers only.

When the database takes no new session, the call answers `provider_unavailable` (HTTP 503 on the
route), and a retry after a moment works once the cause has passed. The message names the cause:
- every slot is taken, or the reader is at its limit: `sql_select could not open a database session
  just now: the database has no free connection; try again in a moment`;
- the server is starting up or shutting down: `… just now: the database is starting up or shutting
  down; try again in a moment`.

A call that waited 10 seconds for one of the four sessions (3 seconds for an agent's tool call)
answers the same way, without having opened one: `sql_select could not get a database session within
10 seconds: every session it may use was busy with other calls; try again in a moment`. So does a
call that cannot reach the database (`sql_select could not reach the database just now; …`), one
whose time ran out in any step but its statement's own five seconds (`sql_select ran out of time
while …`), and a call whose company already has 64
waiting: `64 sql_select calls of this company are already waiting for a database session; try again
in a moment`.

A session also locks the company tables its statement names (`ACCESS SHARE`, which conflicts only
with a schema change) for as long as its backend works on the call: usually within the statement's
5 seconds, and for a call cut at its deadline until Postgres has ended its backend, which may still
be planning, up to 60 seconds ([below](#how-long-a-call-waits-for-a-session)). So adding, renaming or
removing a field, or moving a table to the trash, waits for the `sql_select` calls reading that
table, and other reads of the table that queue behind the change wait with it. The other way
round, a call that waits more than 2 seconds for a table being changed, or that Postgres cancels to
end a deadlock with a schema change, answers `provider_unavailable` with `sql_select waited too long
for a table it reads, which is being changed just now (…); try again in a moment`.

If you see either often, look at who holds the connections; sql_select's sessions are
`kyoube-apps-sql`:

```bash
docker compose exec db psql -U kyoubeai -d postgres -c \
  "select usename, application_name, count(*) from pg_stat_activity group by 1, 2 order by 3 desc"
```

### How long a call waits for a session

The four sessions are shared by this rule:

- No company runs more than three statements at once, so one company never holds every session. A
  company working alone gets three, not four: a running statement is never stopped to make room.
- A session that is free goes to a company that has a call waiting and nothing running. Among such
  companies it goes to the one that has been waiting with nothing running the longest (since its call
  arrived, or since its last running call ended with more calls waiting).
- Only when no such company is waiting does a session go to a company that already has a call
  running, the one given a session longest ago first.
- A call that has waited its time is withdrawn and answers `provider_unavailable`. It never takes a
  session afterwards. That time is 10 seconds, and 3 for an agent's tool call, which has less time
  in all (below).

**One deadline for the whole call.** Who is waiting for the answer decides how long a call may
take. An agent's tool call reaches the plugin through the core's tool gateway, which answers the
agent itself (`504 tool_timeout`) after 10 seconds while the plugin carries on; the REST route, the
MCP route and an action are the core's own call into the plugin, which it gives 30 seconds. So a
call has 9 seconds in all when an agent's tool call is waiting, and 25 otherwise, counted from the
moment the plugin takes the call up, before it has read the company's table names or the
statement. Every step draws on what is left: reading the statement (below), the wait for a session, making the
company's reader role on its first call, logging in and checking the session, the lock on the
tables it reads (2 seconds for all of them together), Postgres's analysis of the statement (1
second at most for each of its two steps, and a few milliseconds for any statement the validator
accepts: [below](#how-large-a-statement-may-be)), and the statement (5 seconds, or what is left if
that is less). A step that runs out answers `provider_unavailable`, to retry; only a statement that
had its whole 5 seconds and used them answers `limit: the query exceeded its time limit`, and only
one Postgres could not analyse in its whole second answers `invalid`, as too large. At the deadline
the plugin asks Postgres to cancel the statement and closes the session, and the call ends on time:
`tests/integration/sql-reader-deadline.spec.ts` holds each step and then several at once, on
Postgres 16 and 17. Neither the cancel nor the closing stops a backend while Postgres plans a
statement or works out its constants, so the call keeps its session slot, and its company its turn,
until Postgres shows that backend gone: the plugin asks on a connection of its own (2 seconds to
connect and to answer each time) and waits 60 seconds from the cut at most, and charges the company
for that time as for a check of unknown size, 32 MB a second, so a company whose calls keep outliving
their deadline is soon answered busy. A call the core has stopped waiting for therefore still counts
against the four sessions in all and three per company until its backend has ended: in
`tests/integration/sql-planner.spec.ts`, two companies sending, seven at a time for 10 seconds,
statements that Postgres plans for over a second with calls given 0.7 seconds, held at most 4 backends at once and 3 of one company, on 16 and 17; before, they held 10 to 12 at once, 7 to 8 of one company. A
backend still at work 60 seconds after the cut is no longer waited for; what keeps a statement from
taking that long is the count before it reaches Postgres ([below](#how-large-a-statement-may-be)),
and what it can hold meanwhile is capped by the database service ([Resource limits](#resource-limits)).

**What the plugin itself does for a statement, and for how long.** The plugin serves every company
from one process with one event loop, so what matters is how long one statement can keep that loop
from anything else. Two things could, and did in every release up to 1.19.0's last fixes:

- *Reading the statement.* The validator's parser is not linear in the text. A statement of 1.7 kB
  that it accepted (a list of 800 items inside a subquery in a comparison) kept the loop for 13
  seconds, took its own call to 22.7 seconds against the deadline of 9, and took 2.4 GB of memory;
  3.2 kB exhausted the memory. The parser also ran five times a call. Now the text is bounded
  before it is parsed, it is parsed once, and it is parsed in a thread of its own with a limit of
  1 second and 96 MB ([below](#how-large-a-statement-may-be)).
- *Reading what Postgres makes of it.* 650 tables joined (16 kB) kept the loop for ten seconds.
  That is bounded too ([below](#how-large-a-statement-may-be)).

Now the whole validator (the parse, its rules, the count of the statement's shape and of the tables
it names) runs in that thread, and what the loop does with a statement's text is single passes over
it: the check of its lexical forms, the count of its structure and the trim of its ends. On the
worst inputs found for each (23 of them, at 20,000 characters, `tests/unit/sql-text-scans.spec.ts`)
none keeps the loop more than 2.1 ms, and each grows in step with the text (before this round the
trim took 0.46 s on 20,000 spaces). Over a generated sweep that nests every construct that can nest
(16 kinds of subquery and WITH query, alone and two by two, and 4 kinds of expression) from one
level to two past the bounds, 3,914 statements, the loop was kept at most 3.8 ms by any of them and
the thread 63 ms (before this round the shape count ran on the loop, and a recursive WITH query
nested 48 deep in other subqueries kept it for 121 seconds); the tests hold the loop to 50 ms, and
the check of the largest tree to 50 ms (a review measured 41 to 46 ms on trees of about 1 MB; the
fourth round's runs 17 to 19 ms). A statement that is refused for its length is
answered in 1 to 7 ms. One the parser cannot read within its limits is answered `invalid` in 0.5 to
1.0 seconds, with the loop free throughout ([below](#how-large-a-statement-may-be)). The largest
statement that is admitted answers in about 0.1 seconds (75 to 105 ms, most of it Postgres
planning a join of 27 tables).

What this guarantees, and the tests hold it to (`tests/unit/sql-reader-slots.spec.ts`, and on
Postgres 16 and 17 `tests/integration/sql-reader.spec.ts`):

- **A company with nothing running comes before every company that has a call running, however many
  calls anyone has queued.** If m other companies were already waiting with nothing running when it
  came to wait, its call starts no later than the (m + 1)th session to come free. With no such
  company (m = 0), that is the first session to come free.
- **m counts companies, not calls**, so no company with nothing running is left out: with seven
  such companies waiting, each is given a session by the seventh to come free. A company that already
  has a call running comes after all of them, for as long as any of them waits.
- **There is no bound of one session when more companies wait than sessions come free.** The fifth
  of five companies that arrive together waits for the fifth session to come free.

In time: a session is held for one call, which is logging in and checking the reader, waiting for
the tables it reads (at most 2 seconds), Postgres's analysis of the statement (a few milliseconds)
and the statement (at most 5 seconds), and never past the call's deadline. All four sessions come
free within one call's time, so with up to three companies ahead (m ≤ 3) the call starts within one
call's time, usually 5 seconds or less; with more ahead it can take a second round, and when its
wait is over (10 seconds, 3 for a tool call) it is withdrawn.

Measured with 1.5-second statements on Postgres 16 and 17, on the sessions alone (through the tool
each call also takes the check's few milliseconds, [below](#read-only-sqls-check-of-every-statement)):
- a `select 1` from another company took 10 to 18 ms while one company kept 4 or 12 slow statements
  going, and 1.3 s while two companies kept 12 each going;
- it took up to 1.4 s while four companies each held one session and had 8 or 20 more calls
  waiting (before 1.19.0's last fix: 6.2 s and 30 s);
- five companies that arrived together behind two flooding ones each started within 1.3 s.

What remains:
- **Busy companies keep their share.** A company that keeps sending slow statements keeps a session
  busy each time its turn comes, and three while no other company is waiting. Another company's call
  then waits for sessions to come free, as above: nothing ends a running statement early.
- **Once a company has a call running,** its further calls wait until no company with nothing
  running is waiting, and then take turns with the other companies' further calls. The guarantee
  above is for a company with nothing running.
- **A call can be refused for being busy.** Under a flood, a call that has waited 10 seconds (an
  agent's tool call 3) is answered `provider_unavailable`, to try again. An agent's tool call that
  finds every session busy for 3 seconds is refused where the route would have waited longer.
  Measured in a review of 1.19.0, on Postgres 16 and 17: while two companies each kept eight
  5-second statements going, a third company's tool calls sent 0.3 and 6.5 seconds in were refused
  after 3.0 seconds (`could not get a database session within 3 seconds`), those sent 2.5 and 4.0
  seconds in were served in 2.8 and 1.4 seconds, and a call by the route sent 6.5 seconds in was
  served in 4.2 seconds. One company on its own never delayed another (24 ms).
- **A caller that gives up sooner than its deadline is not noticed.** The plugin cannot see an
  agent or an HTTP client close its connection, so such a call still takes its turn and runs within
  its 9 or 25 seconds. And the 9 seconds assume the tool gateway's default of 10: the plugin is not
  told the gateway's limit for a call.
- **Per server.** The four sessions, the 64 waiting calls and the waits are per server:
  servers that share one database each have their own, and only `CONNECTION LIMIT 8` and
  `max_connections` bound them together.

## Read-only SQL's check of every statement

Before a `data_sql_select` or `POST /sql` statement runs, Postgres analyses it in the reader's
session and the plugin checks what Postgres says it refers to against the same lists the validator
uses ([SECURITY.md](../SECURITY.md#data), layer three). A statement that refers to anything else is
answered `invalid` and does not run.

**Postgres 16 or 17.** The check reads Postgres's own stored form of an analysed statement, which
differs between major versions; KyoubeAI knows it for 16 and 17 (the shipped compose file pins
`postgres:17-alpine`). On any other major version:
- every `sql_select` call answers `disabled: sql_select is switched off on this server: … this
  database runs Postgres 18. …` (HTTP 403 on the route);
- `kyoube doctor`'s `apps sql isolation` line fails with the same reason, and the start step logs it
  as `kyoube: apps database: this database runs Postgres 18.1, …`;
- every other data tool, the tables and the apps work as before.

There is no setting to run read-only SQL without the check. Move the database to a new major
version only once the KyoubeAI release you run supports it
([docs/upgrading.md](upgrading.md#a-new-postgres-major-version)).

**What it needs in the database.** The check makes a temporary function for each statement and
rolls it back, so every role must be allowed to create temporary objects in the `kyoube` database
and to use the language `sql`. Postgres grants both to everyone by default, and KyoubeAI leaves them
so. If someone has revoked one, calls answer `disabled: sql_select is switched off on this database:
its roles may not create temporary objects …` (or `… may not use the language sql …`), and doctor's
line and the start step name the missing right and the statement that restores it (`GRANT TEMPORARY
ON DATABASE kyoube TO PUBLIC`, `GRANT USAGE ON LANGUAGE sql TO PUBLIC`, as the cluster's superuser).

A database, a role or a cluster whose transactions are read-only by default
(`default_transaction_read_only = on`) needs nothing: the statement's transaction says outright
that it starts read-write, makes its temporary function, rolls it back, and is switched to
read-only before the statement runs, as everywhere.

**What it costs.** Measured on Postgres 16.15 and 17.11 on one machine, the database in a container
beside the plugin, over the 581 statements of the differential test's corpus that answer and over 15
report-style statements (joins, aggregates, windows, JSON) run 40 times each:

| | Postgres 16 | Postgres 17 |
|---|---|---|
| Added by the check, corpus statements: median, 95th percentile | 4.0 ms, 5.9 ms | 6.9 ms, 9.0 ms |
| Added by the check, report statements: median, 95th percentile | 4.9 ms, 6.9 ms | 8.0 ms, 10.7 ms |
| The whole call, report statements: median, 95th percentile | 23 ms, 32 ms | 32 ms, 42 ms |
| Round trips added | 5 | 5 |
| Write-ahead log per call, by the statement's size (below) | 2.6 kB (`select 1`), 6.4 kB (a two-table report), 18 kB (10 tables joined), 100 kB (the largest admitted) | 2.4 kB, 4.4 kB, 20 kB, 99 kB |
| Transaction ids per call | 2 | 2 |
| Catalog rows written and rolled back per call | 1 in `pg_proc`, 2 in `pg_namespace`, 1 in `pg_shdepend`, 3 to 6 in `pg_depend` (5.4 on average for the report statements); none in `pg_type`, `pg_attribute` or `pg_class` | the same |

**Transaction ids.** Before 1.19.0 a call used none (a read-only transaction that wrote nothing).
Now each uses two: one for the transaction, which writes the function's catalog rows, and one for
the savepoint they are rolled back to. Postgres has about two billion to use before it must have
frozen old rows, and autovacuum starts a freezing pass of a table every 200 million
(`autovacuum_freeze_max_age`). At ten calls a second that is one such pass about every four
months, at one call a second about every three years: ordinary upkeep that autovacuum does unasked,
and nothing to do unless autovacuum is switched off, in which case the database's age needs
watching (`select datname, age(datfrozenxid) from pg_database`).

Nothing of the check is ever committed, so no other session sees the function and no commit waits
for the disk. Running the check in a transaction of its own, rolled back, writes the same rows (a
rolled-back insert leaves a dead row just as a committed insert and delete do) and gives up the
table locks; creating and dropping the function in a transaction that commits writes as many and
takes about 1.5 ms longer, for the commit. So it is done as above.

**Vacuum.** Those rolled-back rows are dead rows in the catalog until vacuumed: about 9 per call.
Autovacuum clears them at its defaults. Over 10,000 calls in a row (30 to 40 a second) it vacuumed
`pg_proc` 4 to 6 times, `pg_depend` 5 to 6, `pg_namespace` 5 to 7 and `pg_shdepend` 13 to 19; at the
end `pg_proc` held 76 to 413 dead rows and `pg_depend` up to 2,226 until its next pass. `pg_proc`,
which stores each statement's tree (the larger ones in its TOAST table), grows between two passes
and is given back by the next: with small statements, by a few megabytes (2.4 to 8.7 MB on
Postgres 16 in that run, 4.7 MB a minute later; 1.3 to 5.0 MB on 17 in a review's 5,000 calls at 50
a second). With the largest statement that is admitted, sent 1,000 times in a row at 11 to 13 a
second, its TOAST table grew by 55 to 63 MB (about 60 kB a call) and was back to 1.2 MB, with no
dead row, 30 to 40 seconds after the last call, when autovacuum had passed. So what a stream of
large statements can hold on disk is what it writes in about a minute: one statement the validator
admits wrote 0.35 MB of write-ahead log at most, over the 7,920 statements of
`tests/integration/sql-shape-stored.spec.ts` on each of Postgres 16 and 17 (0.1 MB for the join of
27 tables), and the test holds each to 1.2 MB and to what it is charged. And one company's checks are
held to 16 MB a minute, and to one check more, about 13.5 MB, should the validator count a statement short
([below](#what-one-companys-checks-may-write)). If autovacuum is switched off for the database,
or tuned not to visit the catalog, vacuum these four yourself; this shows where they stand:

```bash
docker compose exec db psql -U kyoubeai -d kyoube -c \
  "select relname, n_dead_tup, last_autovacuum, pg_size_pretty(pg_total_relation_size(relid)) from pg_stat_sys_tables where relname in ('pg_proc', 'pg_depend', 'pg_namespace', 'pg_shdepend')"
```

### How large a statement may be

A statement is bounded three times before Postgres sees it (its text, its shape and what Postgres
would build to analyse it), and Postgres's work on it twice more.

**Its text, before it is parsed.** The validator's parser is slow on some shapes of text (the cube
of a list's length inside a subquery in a condition), so the text's structure is counted first,
which costs microseconds, and a statement over any of these is refused, saying what to shorten:

| Bound | Limit | The most a realistic statement of the test suite uses |
|---|---|---|
| Words and symbols (names, numbers, strings, brackets, commas, operators) | 2,500 | 76 |
| Brackets nested | 64 deep | 2 |
| Items in the comma lists of one level (a select list, an IN list, a function's arguments) | 1,000 | 6 |
| Commas at the own level of subqueries inside conditions and expressions (`exists (select …)`, `x in (select …)`, a subquery in a select list), all together | 100 | 0 |
| UNION, INTERSECT and EXCEPT | 64 | 1 |

Before 1.19.0 the only bound was 20,000 characters, which stays. The answers name the bound and the
way out: `invalid: a list in the statement has 1,001 items, and 1,000 are allowed in one list. Pass
a list of values as one array parameter (x = any($1::text[]))`; `invalid: the subqueries inside
the statement's conditions and expressions hold 799 commas between them …, and 100 are allowed.
Shorten those lists, or move such a subquery into a WITH query and join it` (a subquery in FROM or
in WITH is not counted there). The statement is then read once, in one of two threads the plugin
keeps for it, with 1 second and 96 MB: the parse, the validator's rules and the count of its shape
all run there, and what comes back is where the statement lies in its text and which of the
company's tables it names, which the plugin checks before it believes them. The parser reads some
inputs two ways and takes twice as long for each such part, which no count of the text can foresee,
so a statement that passes the bounds and still outlasts its second or its memory is refused:
`invalid: sql_select could not read the statement within 1000 ms and gave up. It is too involved for
sql_select: write fewer subqueries inside conditions, shorter lists inside them, and less nesting,
or split it into several statements` (or `within 96 MB of memory`). Either would happen again: the
memory runs out in about half a second whatever else is going on, and the slowest statement the
bounds admit, of all that were tried, takes the thread 65 ms, a fifteenth of its second.

Who waits for whom. A company whose statement ran into a limit, or took longer than half a second,
is kept to the first thread for a minute; the second thread serves the other companies, and those
whose statements were read in time lately go first. Measured with a review's setup (12 seconds, one
to four companies sending such statements three at a time, another company calling every 50 ms):
the other company's calls took 1 ms at the median and 0.74 s at most (statements that run out of
memory) or 1.15 s (out of time), and none was answered busy; before, two such companies had it
wait 1.8 s at the median and answered 3 of its 8 calls busy, and four 5 of 6. A company whose very
first call comes as several companies begin to send such statements can still wait behind their
first ones: with four, measured once, it waited 1.4 seconds (2 seconds, and busy, is as long as
a call waits for a thread). What the threads cost
the process: up to 112 MB each while one reads a statement it will not finish, given back when the
thread is ended. A thread that cannot start (its file missing or failing as it loads) is logged
once, every call is answered `provider_unavailable` at once meanwhile, and it is tried again after
a pause that doubles from 1 to 30 seconds; it is logged again when it starts.

**What Postgres makes of it.** Postgres's analysed form of a statement is not as long as its text.
For every JOIN it writes out every column of everything that join brings together, and for every
SELECT level every column that level returns, so a chain of joins makes a tree that grows with the
square of its length. And it copies some operands before it analyses them: the expression on the
left of `BETWEEN` twice, the one on the left of `IN (…)` once for each item, so nesting them doubles
what it builds at every level. Postgres cannot be stopped while it does: its `statement_timeout` is
checked only once the analysis has built the tree, so `BETWEEN` nested 22 deep (593 characters) held
a backend for 10.5 seconds and 8.9 GB (9.7 GB on 17) in a review, past the call's own deadline. The
bound that keeps that small is the second below, before Postgres is asked; the others each bound
what follows, and `tests/integration/sql-judge-size.spec.ts`, `sql-shape-stored.spec.ts` and
`sql-copies.spec.ts` hold them to Postgres 16 and 17:

1. **The statement's shape, before a session is opened.** The validator refuses a statement with
   more than **50 FROM items** (tables, subqueries, functions and VALUES lists, at every level
   together), or whose joins and select lists spread over more than **6,000 columns**: a joined
   column counted once for every JOIN it is under, a returned column twice for every SELECT level
   that returns it, and an eighth for every column of every FROM item. `a.*` counts the columns of
   `a` wherever it stands: in a subquery that returns an outer table whole, in `ROW(a.*)`, in a
   comparison, in a function's arguments, in a row of VALUES (`values (a.*)` is the whole of `a`).
   Which `a` it is depends on Postgres's scoping (a subquery in FROM that is not LATERAL does not
   see the items beside it, and its `a.*` is an outer level's `a`), so it counts the widest item
   called `a` in sight; a recursive WITH query counts what its body returns; and what the count
   cannot place it counts as the widest table in sight. Measured, a joined column is about 160
   bytes of tree and a returned one about 300, so 6,000 is about one megabyte. The
   fifteen report statements of the test suite count 66 at most; a join of eight tables of thirty
   columns returning twenty named columns counts 1,160; ten tables of a hundred columns pass, and
   twenty-seven of fifteen. The answer says what to do:
   `invalid: the statement is too large for sql_select: its joins and select lists spread over
   about 6,132 columns, and 6,000 are allowed … Join fewer tables, join subqueries that select only
   the columns needed, and name columns instead of *`. A subquery counts what it returns, not what
   its tables hold, so twenty tables of a hundred columns, refused joined whole, pass when each is
   joined as `(select id, total from …)` (each to another on its own columns: one chain of
   equalities over more than 8 of them is refused, step 5).
2. **What Postgres would build, before a session is opened.** The validator counts an upper bound
   on the size of the tree Postgres builds to analyse the statement, its *expanded size*: every
   node of the statement at a measured cost in bytes, multiplied by how many times Postgres builds
   it, and every column the count above lists. Each operand of each form of expression the
   validator admits was measured on its own on 16 and 17, grown from 16 to 512 terms
   (`tests/integration/sql-expansion-measured.spec.ts`): Postgres builds the left of `BETWEEN` and
   `NOT BETWEEN` twice, the left of `IN (…)` and `NOT IN (…)` once for each item that names a column
   and once for the rest together, and the left of a row `IN` once for each row, and everything else
   once (casts, `CASE`, `COALESCE`, `NULLIF`, `GREATEST`, `LEAST`, `ANY` and `ALL`, row comparisons,
   `LIKE`, array and row constructors, function calls, subqueries, set operations, WITH queries and
   stars). The validator counts the left of an IN list once for every item, which is never less. A
   statement whose expanded size is over **1.5 MB** is refused before a session is opened, and when
   the copies are what puts it over the answer says so: `invalid: the statement is too large for
   sql_select: the database would build about 4.1 GB to analyse it, and 1.5 MB is allowed. BETWEEN
   analyses the expression on its left twice, so nesting multiplies the statement (here up to
   4,194,304 times). Write the left side of BETWEEN as a column, a constant or a parameter, nest it
   less`. Otherwise it says to shorten constants and lists or split the statement. As properties, on
   Postgres 16 and 17 (`tests/integration/sql-shape-stored.spec.ts`): of 1,920 statements of 40
   forms that make Postgres write columns out or copy operands, over tables of 6 to 1,000 columns at
   every size, the validator admits 1,090; of 3,000 generated at random over the scoping rules
   (stars, aliases reused at every level, VALUES, ROW, LATERAL and plain subqueries in FROM,
   recursive and plain WITH queries, at random depth over tables of 6 to 1,000 columns), half of them
   with expressions drawn from the admitted forms (`tests/sql-expansion-forms.ts`) and nested in their
   own copied operands at random depth, it admits 1,697; and of 3,000 more that also compose
   window functions, `FILTER`, aggregate `ORDER BY`, `GROUP BY`, `HAVING`, `ORDER BY`, `DISTINCT ON`,
   `OFFSET`, and computed columns of subqueries and WITH queries named several times at random depth,
   it admits 2,045. For none did Postgres store more than 79 per cent of the expanded size;
   the largest tree it stored was 1.03 MB, the most write-ahead log 0.35 MB, both steps of its
   analysis took 25 ms at most, and its backend grew by 4.8 MB at most in them. Grown term by term, the
   backend grew 8.2 bytes at most for each byte of expanded size (5.1 on 16), so an analysis the
   bound admits takes about 13 MB at most; the tests hold each admitted statement to 0.5 seconds and
   100 MB for its analysis and for its planning (step 5). The realistic statements of the test suite count 24 kB at most; the join of twenty-seven
   tables 1.12 MB, of ten tables of a hundred columns 1.07 MB; `BETWEEN` and `IN` as people write
   them, with a column or a short expression on the left, a few kilobytes.
3. **The tree's size, before the plugin reads it.** Postgres is asked how large the stored tree is
   in the statement that fetches it, and sends it only if it is within **1 MB** (1,048,576 bytes).
   A larger one is refused unread (`invalid: the statement is too large for sql_select to check:
   what Postgres makes of it is over 1 MB …`). The bound is what the plugin can read without
   holding up other calls: it reads and checks a tree in one go (41 to 46 ms for trees of about
   1 MB in a review's runs, 17 to 19 ms in the fourth round's; the test holds it to 50 ms), and
   reads one at a time with a turn of its event loop between two. With three of the largest
   admitted statements running at once, the longest the plugin stood still was 23 to 39 ms, and
   another company's ordinary call took 62 to 91 ms at the median and 182 ms at most (17 to 34 ms
   with nothing else going on).
4. **Postgres's time, before it has stored a large tree.** Each of Postgres's two steps of the
   analysis has **1 second**, not the statement's five. Storing a one-megabyte tree takes it about
   12 ms, so that is far more than an admitted statement needs; a statement that outlasts it is
   refused (`… Postgres had not finished analysing it after 1 s`). This second covers what Postgres
   does once it has built the tree, storing it and writing its log; it does not cover the building,
   which Postgres does not interrupt, and which the second bound is for.
5. **What Postgres's planner makes of it, before it runs.** Postgres plans the statement after its
   analysis, and nothing interrupts planning either: not the statement's timeout, a cancel or
   `pg_terminate_backend`. The planner copies parts of the statement and works out its constants,
   and the validator counts both into the expanded size of step 2. It pulls a subquery in FROM, or a
   WITH query named once, up into the level above and puts a copy of a computed column wherever that
   level names it, so the count takes every subquery and WITH query as pulled up: a column named k
   times at each of n levels counts k^n. It puts a copy of a level's conditions into every subquery
   and `UNION ALL` branch below it, and the count takes each condition once for each copy. It works
   out every call of constants and keeps each value until it is done, and the count takes each
   constant at the size its function or type makes from the arguments written (`repeat`, `lpad`,
   `rpad`, `format`'s widths, `char(n)`, numeric arithmetic and the rest: a test holds every function
   on the lists to such a rule, and checks on 16 and 17 that Postgres makes no larger value); a
   length, count or width given as a constant must be written as a number (`repeat('ab', $1)` is
   refused). And it tries the statement's joins in many orders, each with the conditions they imply:
   the validator refuses a chain of equalities over **8** tables, subqueries and WITH queries
   (`a.id = b.id and c.id = b.id …`, with EXISTS and IN subqueries, and outer joins, which a condition
   in WHERE can make inner: over 11 tables with their primary key it planned in 0.68 seconds and
   720 MB) and more than **300** columns compared for equality
   between them (`ROW(a.*) = ROW(b.*)` over tables of 1,000 columns: 1.1 seconds), and the reader
   plans with merge joins off and the genetic join search from 8 tables at its lowest effort
   (`enable_mergejoin`, `geqo_threshold`, `geqo_effort`: eleven tables in two chains planned in 186 MB
   with Postgres's defaults, 0.2 MB with these). The answers say what to change: `invalid: the
   statement is too large for sql_select: the database would build about 1.7 GB to analyse and plan
   it, and 1.5 MB is allowed. The database puts a copy of a subquery's or WITH query's column wherever
   the level above names it, so nesting multiplies the statement (here about 18,887 times). Name each
   computed column of a subquery or WITH query once in the level above (t.x * 2, not t.x + t.x), or
   compute it in the level that uses it; and nest less`. Every place the planner was found to copy or
   grow a statement is a family of statements planned at growing sizes on 16 and 17
   (`tests/integration/sql-planner-measured.spec.ts`; the table below), and where the validator admits
   one, Postgres planned it in 104 ms and 12 MB at most; in the sweeps of step 2, every admitted statement planned in 27 ms and 26 MB at most. The
   tests hold each admitted statement to 0.5 seconds and 100 MB of planning.

   | Where the planner copies or grows | Families measured | Planning at most, where admitted (16 / 17) |
   |---|---|---|
   | pull-up | 6 families; 5 refused at a size | 2 ms, 4 MB / 3 ms, 4 MB |
   | append relation | 2 families; 0 refused at a size | 0.9 ms, 2 MB / 2 ms, 3 MB |
   | qualifier pushdown | 4 families; 4 refused at a size | 3 ms, 4 MB / 2 ms, 5 MB |
   | equivalence classes | 8 families; 5 refused at a size | 30 ms, 11 MB / 38 ms, 12 MB |
   | join search | 4 families; 1 refused at a size | 89 ms, 8 MB / 104 ms, 8 MB |
   | inlining of SQL functions | 2 families; 1 refused at a size | 2 ms, 4 MB / 3 ms, 4 MB |
   | constant folding | 7 families; 5 refused at a size | 10 ms, 2 MB / 2 ms, 3 MB |
   | sublinks pulled up as joins | 1 families; 1 refused at a size | 0.7 ms, 2 MB / 2 ms, 2 MB |
   | WITH queries named more than once | 1 families; 0 refused at a size | 7 ms, 2 MB / 5 ms, 2 MB |
   | OR clauses split per item | 1 families; 0 refused at a size | 2 ms, 6 MB / 2 ms, 7 MB |
   | windows and DISTINCT ON | 2 families; 0 refused at a size | 0.4 ms, 2 MB / 1 ms, 2 MB |
   | grouping sets (`GROUPING SETS`, `CUBE`, `ROLLUP`) and `OVERLAPS` | refused by the validator | none planned |
   | SQL functions the planner inlines | `pg_proc` read on 16 and 17: ten on the lists, each naming each argument once but `overlaps`, refused | as inlining above |

   What the count still misses costs one statement at most 2 GiB of its backend and then an
   error, not the server: the database caps each backend at 2 GiB ([Resource limits](#resource-limits)).

What these leave, measured on Postgres 16.15 and 17.11 with tables of 15 and of 100 columns:

| Statement | Tree | Answer | The call | The plugin stands still | Write-ahead log |
|---|---|---|---|---|---|
| a two-table report | 9 kB | rows | 23 to 32 ms | under 1 ms | 4 to 6 kB |
| 27 tables of 15 columns joined, or 10 of 100: the largest admitted | 0.86 to 0.92 MB | rows | 55 to 105 ms | 15 to 32 ms | 100 kB |
| 40 tables joined | (2.0 MB) | `invalid`, by the shape | 4 to 7 ms, no session | under 1 ms | none |
| 300 tables joined (7.4 kB of text) | (108 MB) | `invalid`, by the shape | 21 to 28 ms, no session (the parser's thread reads it first) | under 1 ms | none |
| 650 tables joined (16 kB) | (513 MB) | `invalid`, by the text's length | 2 to 3 ms, no session | under 1 ms | none |
| `BETWEEN` nested 22 deep (593 characters) | (4.1 GB counted) | `invalid`, by the expanded size | 78 ms, no session | 3 ms | none |
| subqueries nested 20 deep, each naming its column twice (836 characters) | (1.7 GB counted) | `invalid`, by the expanded size | 88 to 111 ms, no session | in the validator's thread | none |
| `length(''::char(10485760))` 200 times (7.1 kB) | (2.0 GB of constants counted) | `invalid`, by the folded constants | 43 ms, no session | in the validator's thread | none |

Before these bounds the 650 tables held the plugin for about ten seconds, answered after 17 to 18
seconds, took 2.8 GB of memory and wrote 46 MB of write-ahead log, and the 300 held the plugin for
1.9 seconds. Before the expanded size, `BETWEEN` nested 22 deep was admitted, and its probe held a
Postgres backend for 10.5 seconds and 8.9 GB (9.7 GB on 17), charged 8 kB; 21 deep took 6.1
seconds, 20 deep 3.2. Now no backend sees it. Before the planner's copies were counted, the
subqueries nested 20 deep took 15 to 19 seconds and 8.5 to 9.0 GB at Postgres's defaults, most of
it in the JIT compiler, which the reader now turns off for every statement (21 deep: 36 seconds and
17.3 GB), and one company sending them in a loop took the database to 45 GB; the 200 constants took a
backend to 1.98 GB. Now no backend sees them either. Sent past the count with psql at the
database's 2 GiB cap, on 16 and 17, the subqueries nested 21 deep and `BETWEEN` nested 22 deep stop
at the cap with `out of memory`, and the 20 deep, with the JIT compiler off as the reader runs every
statement, and the 200 constants fit under it and finish in 1.7 to 2.5 seconds.

Process memory: 1,000 calls of the largest admitted statement in a row moved the plugin's memory
between 95 and 196 MB (148 to 180 MB before the first).

The second and third bounds do not depend on the first. With the validator switched off in a test,
40 tables joined answer `invalid` in 50 ms (the tree's size), 100 in 0.15 seconds after 1.2 MB of
write-ahead log, 300 in 1.2 to 1.4 seconds after 10 MB, and 650 in 2.1 to 2.2 seconds with little
or nothing written (Postgres's second ran out); in none of them does the plugin read the tree or stand still.

### What one company's checks may write

Postgres writes the tree it stores for a statement to its write-ahead log before the check rolls it
back, so a statement the shape count gets wrong costs the server's disk, replicas and backups even
though it is refused. A review found such a statement (0.9 kB, storing 73 to 93 MB and writing 7.5
to 9.5 MB of log a call), and one company sending it three at a time wrote 235 MB in 10 seconds.
So, whatever the count says, every check is reserved before it runs what the largest tree its
expanded size allows would be charged, and charged after it ran what it made Postgres write,
estimated from what Postgres says it stored; a company has one check at a time, and one whose
charges and reservations come to **16 MB in the last minute** has its further `sql_select` calls
answered `provider_unavailable: sql_select has checked as many statements for this company in the
last minute as it allows …; try again in a moment` until the oldest charge falls out of the minute
(a charge stays in it 60 to 61 seconds, never less). The plugin logs it once per company. Other
companies are not affected, and the window is kept per plugin process.

- **The charge**: 8 kB, 1.5 times the tree's size as stored and 256 bytes for each dependency
  Postgres records for it. Measured on 16 and 17 over 106 statements (5 forms, tables of 15 to
  1,000 columns, 2 kB to 2.8 MB as stored), a check writes at most 21 kB + 1.1 times the size as
  stored + 200 bytes a dependency, so the charge is at or above what each wrote; the tests check
  that for every statement the validator admits in their sweeps, and that the charge is at or below
  the reservation. A check whose analysis ran into its 1 second, or that failed after the tree may
  have been stored (a lost connection, the call's deadline), is charged 32 MB for each second it
  ran, counted until its Postgres backend has ended, not until the call was answered: Postgres was
  measured to write a tree's log at 12.8 MB a second at most, 13.5 MB in one check cancelled at its
  limit. The company's next check waits for that backend to end.
- **The reservation**: the charge of a tree as large as the statement's expanded size, with one
  dependency for every 100 bytes of it: 8 kB + 4.1 times the expanded size, 6.1 MB at most. It is
  higher than the charge, about four times for the statements of the tests' sweeps, so a company
  that has spent ten megabytes in the minute waits before the largest statements are checked.
- **What it bounds**: with statements the validator admits, 16 MB of write-ahead log in any 60
  seconds for one company: every charge in a window was reserved while the window's charges and
  reservations fitted the budget, and none was charged more than it was reserved. Tested with the
  window made 10 seconds and the budget four reservations of the statement charged the most of
  those admitted (17.2 MB), with one company and with three sending it back to back three calls at
  a time: the write-ahead log of any window was 9.6 MB for one company against its 17.2 MB, and 28.7 MB for three
  against their 51.5 MB (`tests/integration/sql-probe-budget.spec.ts`). Each company has its own
  budget, so N companies can make Postgres write N × 16 MB a minute. Should a statement's expanded
  size be counted short somewhere, its check could write more than it was reserved, but a company
  has one check at a time and is answered busy once over: 16 MB and one such check, about 13.5 MB
  more, in a minute. The review's flood (a statement the count got short in the third round, three
  at a time) wrote 235 MB in 10 seconds before the budget and 14.7 MB in all now, after which each
  call of that company is answered busy at once.
- **What it costs others**: the realistic statements of the test suite are charged 11 to 17 kB a
  call, so a company can send about 960 of the largest of them a minute, sixteen a second without a
  pause. The join of 27 tables is charged 143 kB: about 117 a minute, so one company sending it back
  to back, as a test does, is answered busy within the minute. The most any admitted statement was
  charged in the sweeps is 445 kB: 35 of those a minute.
- **What Postgres holds at once**: one check of a company at a time, so one backend analysing one
  statement of at most 1.5 MB of expanded size (4.8 MB at most in the sweeps, 13 MB at most by the
  per-byte measurement). Planning comes after the check, in the same session: 26 MB at most
  for an admitted statement as measured, and the tests hold each to 100 MB. So a backend of
  `sql_select` holds about 100 MB at most for a statement the validator counts right, before it runs.
  Once it runs, only the cap bounds it. `work_mem` limits each sort and hash, but the functions that
  build a value (`repeat`, `lpad`, `array_agg`, `string_agg`) do not follow it: the 76-byte
  `select length(repeat('x', g)) from generate_series(1000000000, 1000000000) g` is admitted and held
  one backend at 977 MB for 2.3 to 2.9 seconds on 16 and 17, and one company sending three at a time
  held 3.3 GB ([known limits](../SECURITY.md#read-only-sql-known-limits)). The plugin holds
  at most four `sql_select` sessions at once, three for one company, and a call past its deadline
  keeps its place until Postgres has ended its backend ([sessions](#how-long-a-call-waits-for-a-session)):
  about 300 MB for one company and 400 MB for any number of them before they run. Once they run,
  or should the count be short, the
  database's cap holds each backend to 2 GiB ([Resource limits](#resource-limits)): 6 GiB for one
  company and 8 GiB in all, at most, after which the statement fails with `out of memory`. Those
  figures count one process a session: a parallel plan's workers are processes of their own, each
  under the cap, and were not measured.

### What reaches the database's log

The check sends each statement to Postgres as the body of a `CREATE FUNCTION`. That is a data
definition statement, so a server that logs those (`log_statement = ddl` or `mod`; the shipped
compose file sets neither) now writes every read-only SQL statement into its log, with the text
between quotes that the statement contains:

```
LOG:  execute <unnamed>: CREATE FUNCTION pg_temp.kyoube_probe(text) RETURNS void LANGUAGE sql BEGIN ATOMIC SELECT * FROM (
	select ref from orders where ref = 'ACME-4711' or ref = $1
```

Before 1.19.0 a SELECT was not logged at those settings. The same goes for anything else that
records data definition statements (an audit extension). **A value passed as a parameter (`$1`)
is not in that line**: the function is created with the parameters' types, never their values. So
pass values as parameters where the log matters; the Data skill tells agents to. With
`log_statement = all`, and with `log_min_duration_statement`, statements and parameter values were
logged before 1.19.0 as they are now.

**What to watch in the app log.**
- `sql_select's validator accepted a statement that Postgres's own analysis shows to refer to
  something off its lists; the judge refused it and it did not run. This is a gap in the validator:
  please report it`, with the kind of reference (`function`, `relation`, `type`, …) and never the
  statement. The statement was refused; the line is there so that a gap in the first layer is heard
  of. One line per kind, per process.
- `sql_select refused a statement because what Postgres makes of it is larger than it reads; it did
  not run`: a statement over the size bound below that the validator let through. It was refused;
  nothing is wrong, and the line is there once per process so that the bound is known to be met.
- `sql_select refused a statement whose tree it cannot read: …`: Postgres wrote something the check
  does not know. The statement was refused. On a supported version this should not happen; report it
  with the node or field the line names.
- `sql_select refuses every call: this Postgres version is not one it can check statements on`.

## Resource limits

The `app` service ships with `pids_limit: 2048`. That is a backstop, not a tuning knob: `tini` is
PID 1 in the image, agents spawn real processes, and the terminal plugin spawns a shell per session,
so a runaway agent would otherwise be able to fork until the host runs out of process slots. Raise
it only if you see `fork: Resource temporarily unavailable` in the app log with a genuinely busy
instance.

The `db` service ships with `ulimits: data:` of 2 GiB, soft and hard: no Postgres process may hold
more than 2 GiB of private memory (RLIMIT_DATA, which Linux counts for private mappings since 4.7).
The shared buffers are shared memory and are not counted, so the cap does not limit `shared_buffers`.
A statement that would take its backend past it fails with `ERROR: out of memory` and ends its own
transaction; the server, the postmaster and every other session carry on, with no restart. It is the
second line of defence behind read-only SQL's count of what a statement makes Postgres build
([below](#how-large-a-statement-may-be)): whatever that count misses costs one statement at most
2 GiB of its backend and then an error, not the machine's memory. Measured on throwaway containers
of `postgres:17-alpine` (17.11) and `postgres:16` (16.15), the four statements an earlier count
missed (subqueries nested 20 and 21 deep that name a column twice a level, `BETWEEN` nested 22 deep
sent past the count, and 200 constants of ten million characters each), which uncapped took 2 to
17 GB, each ended with `out of memory` within 0.8 to 1.9 seconds with the cap at 1 GiB. At 2 GiB,
sent with psql, the 21 deep and `BETWEEN` 22 deep end with `out of memory` in 1.6 to 3.1 seconds;
the 20 deep, with the JIT compiler off as the reader runs every statement, finishes within the cap
in 1.7 to 1.8 seconds (with JIT on it ends its own session with `FATAL: out of memory` inside the
JIT compiler), and the 200 constants fit and finish in 1.7 to 2.5 seconds. In every run the
postmaster kept its process and the log had no `terminated by signal`; at 1 GiB a session beside
them answered throughout and one held open survived. Ordinary work sits far below the cap: the whole Apps integration suite, run against containers of both versions capped at 1 GiB, took no backend past 85 MB of private memory (VmData, sampled every 50 ms; 3 to 5 MB for the median backend), apart from the tests that send statements past the validator on purpose, which the cap stopped at 1 GiB, each answered `invalid: the statement is too large for sql_select: the database ran out of the memory one of its processes may hold …`.
That is the Apps workload. The operator's own work was measured too, at Postgres's defaults on 16
and 17 capped at 1 GiB, with a 700 MB database of 2,500 tables and a table of 4 million rows: no
process held more than 70 MB of private memory in `pg_dump` and `pg_restore` of the whole database
(`-j4` too), `pg_dumpall --roles-only`, `CREATE INDEX`, `VACUUM`, `VACUUM FULL`, `REINDEX
DATABASE`, or a sort, hash aggregate or hash join of 4 million rows at the default `work_mem`.

The cap holds your own tools as well. `scripts/backup.sh` and `scripts/restore.sh` run `pg_dump`,
`pg_dumpall`, `pg_restore` and `psql` inside the `db` container (`docker compose exec -T db …`), so
each of them, and the backend serving it, has the same 2 GiB.

The cap is 2 GiB and not 1 because of single large values. What Postgres needs for one value grows
with the value, not with the table: about four times the value to write it as a parameter, as the
core does, and about six times to restore it with `pg_restore`, whose `COPY` reads it whole; dumping
it needs less. The core's company import (a zip of up to 1 GiB, each file of it up to 512 MiB)
writes a task document's text into one row with no size check of its own, up to about 537 MB, the
longest string the server's Node holds. Every other write path found in the core and KyoubeAI's
plugins holds far less: a request body is 10 MB, a JSON import 64 MB, a skill 100 MB in all, and a
plugin's stored state goes in one worker message of at most 128 Mi characters, where KyoubeAI's
plugins keep small values. Measured on 16.15 and 17.11, one value of ASCII text:

| Cap | Written as a parameter | Restored by `pg_restore` | Dumped by `pg_dump` |
|---|---|---|---|
| 1 GiB | 250 MB (268 MB fails) | 170 MB (180 MB fails) | 300 MB, holding 836 MB |
| 2 GiB | 530 MB (536 MB fails) | 350 MB (370 MB fails) | 536.87 MB, the largest an import can bring |

A value the cap does not let Postgres write is refused with `out of memory`, and the import fails.
A value from about 350 MB to 530 MB, such as a task document a company import brought, is backed up, but
`restore.sh` cannot restore it under the cap: `pg_restore` stops with `out of memory` and the script
leaves that database as it was. Raise the cap in the override before you restore such a backup.
Raise the cap in `docker-compose.override.yml` if a value of your own, or a query of your own,
needs more, for instance with a large `work_mem`; changing it recreates the `db` container on the
next `docker compose up -d`, a restart of a few seconds:

```yaml
services:
  db:
    ulimits:
      data:
        soft: 4294967296
        hard: 4294967296
```

There is no memory or CPU limit on the containers themselves by default, because a limit that is too
low makes agent runs fail in ways that are hard to diagnose. Add them in `docker-compose.override.yml` (untracked, so `./update.sh`
is not blocked by local edits) when the instance shares a host:

```yaml
services:
  app:
    mem_limit: 6g
    cpus: 4.0
```

Compose v2 honours both forms on `docker compose up`: the short `mem_limit`/`cpus` keys above, and
the longer `deploy.resources.limits.memory` / `.cpus`, which is also the form a Swarm deployment
reads. Use whichever you find clearer. Give the app at least 4 GB, and remember the container is
killed outright, with exit code 137, when it exceeds `mem_limit`. Postgres is usually happy without a
limit; if you set one, keep it well above `shared_buffers`.

Disk is the limit people actually hit: the `pgdata` volume grows with the activity log and company
data, and `kyoubeai-home` grows with project folders and agent workspaces. Both live under Docker's data root, so watch
that filesystem, not the repository's.

```bash
docker system df -v | grep -E 'kyoubeai-home|pgdata'
docker compose exec app du -sh /kyoubeai/instances/default/projects /kyoubeai/instances/default/workspaces
```

## Harness updates

Open **Workspace → Harnesses** as an instance admin. The same dashboard is in **Settings → System
plugins → Kyoube Studio**. Refresh reads the local commands again. It shows the instance defaults.
An agent with an explicit command, a remote host or a native runner can use a different version.

**Follow core** uses the image version. The background watcher makes no registry requests for that
policy. **Automatic · stable** opts an image CLI into an independent update check on the next pass
(roughly every minute), then daily. Only Codex, Claude Code, Gemini CLI, Kimi Code and OpenCode shipped
in the image have these controls. A Terminal installation that takes precedence has its own lifecycle.

The watcher runs as `node`. It stages an exact newer stable npm release under
`/opt/kyoube/harnesses/<name>`, checks the version and, for Codex, checks the app-server command.
It checks the board API for running agents before installation and again before changing the active
link. It needs the board key from `kyoube setup`. A failed version check after activation switches back.
The watcher retries a failed automatic check in an hour. To return to the image version, choose
**Follow core** and wait for the harness to be idle. A container recreation discards independent
packages. It retains the policies under `/kyoubeai/kyoube/harnesses` and rechecks automatic releases.
Agent models, reasoning effort and saved connections are separate from this selection.

On upgrade, local Codex ACP and Terminal use the same `/usr/local/bin/codex`. Before starting the
server the entrypoint removes the old `~/.local/bin/codex` link and its known standalone or npm package.
It saves an unrecognised wrapper as `codex.before-core`. Other Codex data, including sign-in state,
sessions, settings and skills, stays in place. Do not reinstall Codex in the Terminal.

### Local Codex model picker

The server reads `codex debug models --bundled` from the active CLI and adds visible model IDs
to the core adapter list through `PAPERCLIP_ADAPTER_MODELS`. It checks the executable path every
15 seconds and reads the catalog again only when the path changes or a previous read failed.
Reopen an agent’s settings or reload the page after an update. If discovery fails, the core list
remains available. Setting an explicit `codex_local` list in `PAPERCLIP_ADAPTER_MODELS` overrides
automatic discovery. An entry in the picker does not guarantee access on a particular subscription.
Use the agent’s connection test before switching models.
