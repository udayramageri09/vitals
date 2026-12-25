# Vitals

Real-time, latency-aware uptime monitoring with public status pages.

**Status: early development.** Two parts work so far: the database, and a
probe that checks one site and times each stage. Nothing runs the probe on a
schedule or saves its results yet.

## What you need

- Node.js, at the version in [`.nvmrc`](.nvmrc). The steps below install
  it with [nvm](https://github.com/nvm-sh/nvm).
- Docker with Docker Compose.

## Setup

```bash
git clone https://github.com/udayramageri09/vitals.git
cd vitals
nvm install                  # installs and uses the version in .nvmrc
npm ci
cp .env.example .env         # dummy values, for local use only
docker compose up -d --wait  # returns once both services are healthy
npm run db:migrate           # creates the tables and the first partitions
```

If you cloned the repo earlier, run `npm ci` again and copy any new lines
from `.env.example` into your `.env`. The database tests need
`TEST_DATABASE_URL`.

Postgres is on port **5434** instead of the usual 5432, so it doesn't
clash with a Postgres already installed on your machine. Redis is on its
usual port, 6379. Both accept connections only from your own machine.

## Checks

```bash
npm run lint       # ESLint, then a Prettier format check
npm run typecheck  # TypeScript, in every workspace
npm test           # Vitest, all tests; needs the Postgres container
npm run test:unit  # only the tests that need no database or Docker
```

The database tests delete and recreate their own database, `vitals_test`.
They refuse to run on a database whose name doesn't end in `_test`, or on
another machine.

CI runs lint, typecheck and all the tests on every pull request. To fix
formatting, run `npm run format`.

## Database

```bash
npm run db:migrate     # applies new migrations, then runs the partition job
npm run db:partitions  # runs only the partition job
```

Both print the host and database name first. `db:migrate` is for
development only. If it asks to reset the database, that deletes all your
data, so read the message before you agree.

The partition job creates partitions for today and the next 7 days (UTC),
and drops the ones older than 30 days. A check result can't be saved on a
day that has no partition. **Nothing runs the job daily yet**, so run
`npm run db:partitions` yourself if you haven't migrated for a week.

`npm run bench:partitions` measures the partitions with about 1 million
rows, in a separate database that it deletes afterwards. The saved results
are in [`benchmarks/results`](benchmarks/results).

## Probe

`probe()` in [`packages/probe`](packages/probe) checks a target once and
returns the result. It needs no database or Docker. To try it, run this from
the repo's root folder:

```bash
node --input-type=module -e "
  import { probe } from '@vitals/probe';
  console.log(await probe({ type: 'http', target: 'https://example.com', timeoutMs: 10000 }));
"
```

> [!WARNING]
> **The probe doesn't block private addresses yet.** It connects to any
> address it is given, including `localhost` and your own network. Don't let
> users choose its targets until the guard planned for module M7 exists.

| Type   | Target                | Stages                               |
| ------ | --------------------- | ------------------------------------ |
| `http` | A URL                 | DNS, TCP, TLS (`https` only), HTTP   |
| `tls`  | `host` or `host:port` | DNS, TCP, TLS; the port is 443 if unset |
| `tcp`  | `host:port`           | DNS, TCP                             |
| `dns`  | `host`                | DNS                                  |

The result has the time of each stage in milliseconds, the HTTP status, the
date the certificate expires, and a reason if the check failed. A stage that
wasn't reached is `null`.

- `timeoutMs` is the limit for the whole check, including redirects.
- Only a final 2xx status counts as up. The probe follows up to 5 redirects.
- It sends a `GET` with the User-Agent `Vitals uptime monitor`, and doesn't
  read the page itself. A site that blocks bots may answer 403 and look down.
- IPv6 addresses need brackets, as in `[::1]:443`.

All the reasons are listed in [`types.ts`](packages/probe/src/types.ts).

## Stopping the containers

```bash
docker compose down     # stops them and keeps the database
docker compose down -v  # also deletes the database, for good
```

## What's in the repo

Only `packages/db`, `packages/probe` and `benchmarks` have real code so far.
The rest are placeholders:

| Folder            | Purpose                                                             |
| ----------------- | ------------------------------------------------------------------- |
| `apps/api`        | Planned: REST API, sign-in and live updates                         |
| `apps/worker`     | Planned: schedules the checks and runs them                         |
| `apps/web`        | Planned: dashboard and public status pages                          |
| `packages/probe`  | Checks one site and times each stage (DNS, TCP, TLS, HTTP)          |
| `packages/alerts` | Planned: decides when a site is down and when to alert              |
| `packages/db`     | Database schema, migrations, client and partition job               |
| `benchmarks`      | Partition benchmark and its saved results                           |
