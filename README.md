# Vitals

Real-time, latency-aware uptime monitoring with public status pages.

**Status: early development.** Three parts work so far: the database, a probe
that checks one site and times each stage, and a scheduler that queues a job
whenever a monitor is due. Nothing runs those jobs yet, so no site is checked
automatically and no results are saved.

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
from `.env.example` into your `.env`. The tests need `TEST_DATABASE_URL` and
`TEST_REDIS_URL`, and the worker needs `REDIS_URL`.

Postgres is on port **5434** instead of the usual 5432, so it doesn't
clash with a Postgres already installed on your machine. Redis is on its
usual port, 6379. Both accept connections only from your own machine.

## Checks

```bash
npm run lint       # ESLint, then a Prettier format check
npm run typecheck  # TypeScript, in every workspace
npm test           # Vitest, all tests; needs both containers
npm run test:unit  # only the tests that need no database or Docker
```

The database tests delete and recreate their own database, `vitals_test`.
They refuse to run on a database whose name doesn't end in `_test`, or on
another machine. The Redis tests empty Redis database 15 and refuse any other.
Development uses database 0.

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
day that has no partition. The worker runs the job when it starts and then
once a day, so you only need `npm run db:partitions` if the worker hasn't run
for a week.

`npm run bench:partitions` measures the partitions with about 1 million
rows, in a separate database that it deletes afterwards. The saved results
are in [`benchmarks/results`](benchmarks/results).

## Scheduler

```bash
npm run worker  # starts the scheduler; stop it with Ctrl+C
```

The worker keeps every active monitor in a Redis sorted set, scored by its
next run. Every 250 ms it takes the ones that are due and adds a BullMQ job for
each. Once a minute it logs how many runs were queued, busy, pending and late.

- New, changed, paused and deleted monitors are picked up from Postgres every
  10 seconds, without a restart.
- Monitors are spread over their interval by ID, so they don't all run at once.
- If Redis or Postgres goes down, the worker keeps retrying. If Redis loses its
  data, the schedule is rebuilt from Postgres.
- Before it schedules anything, it makes sure today's partition exists.

**Nothing runs the jobs yet.** Until the check workers planned for module M5
exist, each monitor gets one job and its later runs are skipped as busy.

### Known limits

- After a crash, a run can in rare cases get a second job. BullMQ ignores a
  repeated job ID only while the first job is still stored, which is about 5
  minutes after it finishes.
- A monitor has at most one unfinished job. Its other runs are skipped until
  that job finishes, or for about 5 minutes if the job is stuck.
- A run that is more than 5 seconds late, for example after downtime, is
  skipped. The monitor gets one new run within a minute.
- Jobs that are waiting in Redis are lost if Redis loses its data.

### Measured

Both tests used 10,000 monitors with a 60-second interval, and a dummy worker
that finishes every job at once.

**Scheduled to queued:** the time from `scheduled_at` until Redis stored the
job. It is not the start of a check, because no checks ran.

| Run        | p50  | p99   | Max    | Runs queued      |
| ---------- | ---- | ----- | ------ | ---------------- |
| 1          | 9 ms | 14 ms | 261 ms | 50,000 of 50,000 |
| 2          | 9 ms | 15 ms | 263 ms | 50,000 of 50,000 |
| 3          | 9 ms | 17 ms | 259 ms | 50,000 of 50,000 |
| **Median** | 9 ms | 15 ms | 261 ms |                  |

Each run measured 5 minutes, after a first minute that wasn't counted. The
maximum is probably a tick that fired just before the second, so the run waited
for the next tick.

**Redis emptied while the worker ran:** the schedule held all 10,000 monitors
again after 76 ms. Each of them had a new job within 59.8 seconds, because the
first runs are spread over a minute on purpose. This was one run. Redis was
emptied with `FLUSHDB`, not restarted.

Conditions: Intel Core Ultra 5 125H, 7.5 GB of memory for WSL2, Node 26.15.1,
Redis 8.12.2 in Docker, plugged in, other load not recorded. The full results
are in [`benchmarks/results`](benchmarks/results).

```bash
npm run bench:drift          # about 19 minutes
npm run bench:redis-emptied  # 2 to 3 minutes
```

Both use their own databases, `vitals_bench` and Redis database 14, and clear
them afterwards.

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

`apps/api`, `apps/web` and `packages/alerts` are still placeholders:

| Folder            | Purpose                                                             |
| ----------------- | ------------------------------------------------------------------- |
| `apps/api`        | Planned: REST API, sign-in and live updates                         |
| `apps/worker`     | Queues a job when a monitor is due; planned: runs the checks        |
| `apps/web`        | Planned: dashboard and public status pages                          |
| `packages/probe`  | Checks one site and times each stage (DNS, TCP, TLS, HTTP)          |
| `packages/alerts` | Planned: decides when a site is down and when to alert              |
| `packages/db`     | Database schema, migrations, client and partition job               |
| `benchmarks`      | Partition and scheduler benchmarks, and their saved results         |
