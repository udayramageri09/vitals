# Vitals

Real-time, latency-aware uptime monitoring with public status pages.

**Status: early development.** Vitals checks sites on a schedule, saves the
results and sends a Telegram message when a site goes down or comes back. Users
sign in with GitHub and manage their sites through an API. There is no dashboard
or public status page yet.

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
`TEST_REDIS_URL`, and the worker and the API need `REDIS_URL`. For alerts, see
[Set up Telegram](#set-up-telegram). For sign-in, see
[Set up sign-in](#set-up-sign-in).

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
npm run worker  # starts the scheduler and the checks; stop it with Ctrl+C
```

The scheduler keeps every active monitor in a Redis sorted set, scored by its
next run. Every 250 ms it takes the ones that are due and adds a BullMQ job for
each. Once a minute it logs how many runs were queued, busy, pending and late.

- New, changed, paused and deleted monitors are picked up from Postgres every
  10 seconds, without a restart.
- Monitors are spread over their interval by ID, so they don't all run at once.
- If Redis or Postgres goes down, the worker keeps retrying. If Redis loses its
  data, the schedule is rebuilt from Postgres.
- Before it schedules anything, it makes sure today's partition exists.

### Known limits

- After a crash, a run can in rare cases get a second job. BullMQ ignores a
  repeated job ID only while the first job is still stored, which is about 5
  minutes after it finishes. If the first job saved a result, the second one
  finds it and doesn't check the site again.
- A monitor has at most one unfinished job. Its other runs are skipped until
  that job finishes, or for about 5 minutes if the job is stuck.
- A run that is more than 5 seconds late, for example after downtime, is
  skipped. The monitor gets one new run within a minute.
- Jobs that are waiting in Redis are lost if Redis loses its data.

### Measured

Both tests used 10,000 monitors with a 60-second interval, and a dummy worker
that finishes every job at once.

**Scheduled to queued:** the time from `scheduled_at` until Redis stored the
job. It is not the start of a check, because no checks ran. For that, see
"Scheduled to started" under [Check workers](#check-workers).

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

## Check workers

`npm run worker` also runs the queued checks, up to 50 at a time. You can start
it several times to share the work. For each job, the worker:

1. reads the monitor again, and skips the check if it was paused or deleted, or
   if this run already has a result, or if it is a re-check that is no longer
   needed
2. takes one of the 5 slots of the site's host, which all workers share; if none
   is free, the job goes back to the queue for 1 to 2 seconds
3. runs the probe once; a site that is down is a result too
4. if there was no HTTP answer, tests whether Vitals itself is online; if it
   isn't, nothing is saved and the job is tried again
5. saves one row, with the time the check was scheduled for
6. publishes that row as JSON on the Redis channel `vitals:results`
7. updates the monitor's alert state; see [Alerts](#alerts)

**If a worker dies,** BullMQ gives its jobs to another worker once their locks
run out. A check that was cut off then starts again, so after a crash a check can
start twice. It is saved once, because the primary key is the monitor and the
scheduled time.

**When you stop a worker,** running checks get 5 seconds to finish. The rest go
back to the queue for another worker.

Two optional settings in `.env`:

| Setting             | Default | Meaning                                         |
| ------------------- | ------- | ----------------------------------------------- |
| `CHECK_CONCURRENCY` | 50      | Most checks at once per worker; 0 only schedules |
| `LOG_CHECKS`        | off     | `1` logs the ID of each run before its probe    |

### Known limits

- **Skipped runs leave gaps.** A run gets no row if its monitor is still busy
  with an earlier one, if it is queued more than 5 seconds late, or if it is
  checked too late: after one interval, but at least 2 minutes. The log counts
  these runs once a minute. Checks made while Vitals is offline have no row
  either.
- **A result is lost if Postgres is down for too long.** The worker tries to save
  it for 30 seconds, then gives up and logs an error.
- **A result may not be published.** If Redis doesn't answer, the row is saved
  but the message is lost. In rare cases the same row is published twice.
- **A job fails for good if it loses its worker four times.** Its run then has no
  row.
- **Redirects to another host don't count** towards that host's limit of 5.

### Measured

Each benchmark was **one run on a laptop against local fake sites**. All workers,
the fake sites, Postgres and Redis shared that laptop. There were 10,000 monitors
with a 60-second interval and 4 workers. That is a load of 10,000 checks a
minute, not the most that Vitals can do, which hasn't been measured.

**Duplicates: zero duplicates in a 1-hour run with 4 workers.** A duplicate is a
run whose probe started more than once. No worker was killed in this run.

|                                        |                    |
| -------------------------------------- | ------------------ |
| Checks due in the hour, and saved      | 600,000 of 600,000 |
| Probes started, with the warm-up       | 611,836            |
| Requests counted by the fake sites     | 611,836            |
| Rows saved                             | 611,836            |
| Most checks at once, in all 4 workers  | 194                |

**Scheduled to started, in the same run:** the time from `scheduled_at` until the
check began. This is a different measurement from "scheduled to queued" above.

| p50   | p99    | Max    |
| ----- | ------ | ------ |
| 51 ms | 109 ms | 723 ms |

This was measured before alerts existed. For a run with alerts, see
[Alerts](#measured-with-alerts).

**Killed workers:** one of the 4 workers was killed with `SIGKILL` while it had
checks running, three times in one run.

| Kill | Checks cut off | All saved after |
| ---- | -------------- | --------------- |
| 1    | 6              | 18.8 s          |
| 2    | 5              | 20.0 s          |
| 3    | 7              | 20.0 s          |

None of the 18 checks was lost. All 18 started twice and were saved once, and no
other check started twice. These are the times of three kills, not a guarantee:
if another worker finds the jobs later, recovery takes longer.

Conditions: Intel Core Ultra 5 125H, 7.5 GB of memory for WSL2, Node 26.15.1,
Redis 8.12.2 in Docker, plugged in, with Docker and VS Code running. Most fake
sites answered after 50 ms, some after 3 seconds, and some with an HTTP 500. The
full results are in [`benchmarks/results`](benchmarks/results).

```bash
npm run bench:checks                  # a little over an hour
npm run bench:checks -- --minutes 10  # a shorter trial, not saved in results
npm run bench:kill                    # about 3 minutes
```

They use the same separate databases as the scheduler benchmarks, and clear them
afterwards.

## Alerts

Vitals sends one Telegram message when a site goes down and one when it is back.
Without a bot token, checks and incidents work as usual, but no messages are
stored or sent.

### Set up Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) and put its token in
   `.env` as `TELEGRAM_BOT_TOKEN`. Keep it secret. Restart the worker.
2. Add a user and a monitor, if you have none. Replace the name, the GitHub ID
   (the `id` at `https://api.github.com/users/<login>`) and the target:

   ```bash
   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
   WITH new_user AS (
     INSERT INTO users (github_id, login) VALUES (12345, 'your-login') RETURNING id
   )
   INSERT INTO monitors (user_id, name, type, target)
   SELECT id, 'My site', 'http', 'https://example.com' FROM new_user;
   SQL
   ```

3. Link a chat to the user. Open the printed link and press Start:

   ```bash
   npm run telegram:link -- your-login
   ```

The link works once, for 5 minutes, and only in a private chat. Whoever opens it
gets that user's alerts. Running the command again replaces the chat.

| Setting              | Default                     | Meaning                                                      |
| -------------------- | --------------------------- | ------------------------------------------------------------ |
| `TELEGRAM_BOT_TOKEN` | none                        | Alerts are off without it                                    |
| `TELEGRAM_API_URL`   | `https://api.telegram.org`  | Another Telegram server, such as a fake one                  |
| `ONLINE_CHECK_URLS`  | one Google, one Cloudflare  | Sites asked for an answer to see if Vitals itself is online  |

### When a message is sent

- **Down:** after two failures in a row, at most 2 minutes apart. After the first
  one, the site is checked again 5 seconds later. One failure alone sends nothing.
- **Back up:** after two successes in a row, also about 5 seconds apart.
- **Flapping:** if a site goes down again within 30 minutes of its last recovery,
  the message says "DOWN AGAIN". "BACK UP" then comes only after 10 minutes
  without a failure.
- **Vitals offline:** if a check gets no HTTP answer, the worker asks the sites in
  `ONLINE_CHECK_URLS`. If neither answers, the check doesn't count and is tried
  again.
- **Paused:** within about 10 seconds the incident is closed and its unsent
  messages are cancelled. There is no "back up" message.

An incident begins at the first failure and ends at the first success, not when
they were confirmed.

### How long it takes

The worst case, if a site fails just after a good check, is **calculated, not
measured**: interval + time to fail + the re-check (5 seconds plus the time to fail,
at most one interval) + about 2 seconds for the rest.

| With a 30-second interval         | Calculation      | About |
| --------------------------------- | ---------------- | ----- |
| The site refuses, or answers 500  | 30 + 0 + 5 + 2   | 37 s  |
| It never answers, 10 s timeout    | 30 + 10 + 15 + 2 | 57 s  |

A stopped worker, a full host, or trouble with Postgres, Redis or Telegram adds
more.

### Known limits

- **A message can arrive twice.** If Telegram accepted it but the worker died or
  lost the reply before saving that, it is sent again. The other choice would be to
  lose messages.
- **A message can be late.** While Telegram can't be reached, it is tried again
  after 5, 10, 20 seconds and so on, up to every 5 minutes. So a waiting message can
  arrive up to about 5 minutes after Telegram is back, and later ones for the same
  chat wait behind it. After 24 hours it is given up.
- **A message that is already on its way can still arrive** after you pause its
  monitor.
- **A site that keeps coming back for just over 10 minutes** still sends two
  messages each time.
- **If a network blocks both sites in `ONLINE_CHECK_URLS`,** outages without an HTTP
  answer are never reported. The worker logs an error when it starts.
- **A partial fault in Vitals's own network** can still look like an outage.
- **Each worker sends one message at a time,** so a very large outage takes longer.
- **One chat per user, and only Telegram.** There are no alerts for slow sites or for
  certificates that expire soon.

### Tested by hand

One outage and recovery with a real Telegram bot, on one laptop. Turning off the
network while real sites are monitored has not been tried by hand; tests cover it
with local servers.

### Measured with alerts

**Scheduled to started, with the alert engine on:** one run of 10 minutes on 27
December 2026, with the same 10,000 monitors, 60-second interval and 4 workers as
under [Check workers](#check-workers).

| Run                          | p50   | p99    | Max    |
| ---------------------------- | ----- | ------ | ------ |
| Before alerts, 1 hour        | 51 ms | 109 ms | 723 ms |
| With alerts, 10 minutes      | 46 ms | 247 ms | 380 ms |

The p99 was higher with alerts. The likely cause is the extra database transaction
after each check, but that isn't proven, and the runs had different lengths. All
100,000 checks due were saved, with no duplicates. Re-checks are left out of these
times.

No chat was linked, so **no messages were stored or sent** in this run, and it says
nothing about how fast alerts arrive. Conditions: the same laptop and local fake
sites as before, Intel Core Ultra 5 125H, 7.5 GB of memory for WSL2, Node 26.15.1,
Redis 8.12.2 in Docker, plugged in, with Docker and VS Code running.

## API

```bash
npm run api  # http://localhost:3001; stop it with Ctrl+C
```

The API reads and changes the monitors of the signed-in user. It needs Postgres
and Redis, but not the worker.

### Set up sign-in

1. Create a [GitHub App](https://github.com/settings/apps/new). It needs no
   permissions and no webhook. Its callback URL is
   `http://localhost:3001/auth/github/callback`.
2. Put its client ID and a new client secret in `.env`, then restart the API.
3. While sign-ups are closed, only people who were added before can sign in. Add
   someone by their GitHub login. The command looks it up and asks you to confirm:

   ```bash
   npm run invite -- your-login
   ```

4. Open `http://localhost:3001/auth/github` in a browser.

| Setting                | Default                 | Meaning                                                 |
| ---------------------- | ----------------------- | ------------------------------------------------------- |
| `GITHUB_CLIENT_ID`     | none                    | Sign-in is off without both; everything else works      |
| `GITHUB_CLIENT_SECRET` | none                    | Keep it secret                                          |
| `PUBLIC_URL`           | `http://localhost:3001` | Where users open Vitals. Must be HTTPS except localhost |
| `SIGN_UPS`             | `closed`                | `open` lets anyone with a GitHub account in             |
| `API_HOST`, `API_PORT` | `127.0.0.1`, `3001`     | Where the API listens                                   |
| `TRUSTED_PROXY`        | none                    | The IP or range of a proxy in front of the API          |

Vitals doesn't store the GitHub token. A session lasts 14 days, and the database
has only a hash of its token.

### Routes

| Route                                            | What it does                                        |
| ------------------------------------------------ | --------------------------------------------------- |
| `GET /health`                                    | Answers 200 if Postgres works. Needs no sign-in     |
| `GET /auth/github`                               | Starts the sign-in                                  |
| `POST /auth/sign-out`                            | Ends the session                                    |
| `GET /api/me`                                    | The signed-in user                                  |
| `GET /api/monitors`, `POST /api/monitors`        | Lists the monitors with their status, or adds one   |
| `GET`, `PATCH`, `DELETE /api/monitors/:id`       | Reads, changes or deletes one                       |
| `GET /api/monitors/:id/results`                  | The last 24 hours, or `from` and `to`, up to 31 days |
| `GET /api/monitors/:id/incidents`                | The last 30 days, or `from` and `to`, up to 366 days |

- **To add a monitor,** send `name`, `type` and `target` as JSON. `intervalSeconds`
  (30 to 86400) and `timeoutMs` (5000 to 30000) are optional.
- **To pause one,** send `{"isActive": false}` with `PATCH`.
- **A new target is a new site.** Its incident ends, and older results are hidden. The
  type can't be changed.
- **Lists have pages.** A page has 100 rows, or `limit`, up to 1000. For the next one,
  send the same `from` and `to` again, with `nextCursor` as `cursor`.
- **Changes need the header `Origin`** with the value of `PUBLIC_URL`. Browsers send it
  themselves.
- **Every error has the same format:** `{"error": {"code", "message", "requestId"}}`.
  For wrong input it also has `fields`.
- **Someone else's monitor is a 404,** the same as one that doesn't exist.

Limits for each minute: 300 requests from one IP, 20 for signing in, 120 for one user,
and 30 changes for one user. While Redis is down there are no limits.

### Known limits

- **Private IPs and `localhost` are refused, but names aren't looked up.** A name that
  leads to a private address can be added. The worker then blocks each check.
- **There is no route to link a Telegram chat** yet. Use
  [the script](#set-up-telegram).
- **There are no live updates** yet.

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

It connects only to public addresses. See
[Blocked addresses](#blocked-addresses).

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
- IPv6 addresses need brackets, as in `[2606:4700:4700::1111]:443`.

All the reasons are listed in [`types.ts`](packages/probe/src/types.ts).

## Blocked addresses

Users choose what Vitals connects to, so it refuses every address that isn't on
the public internet:

- this machine (`localhost`, `127.x`, `::1`) and private networks (`10.x`,
  `172.16.x` to `172.31.x`, `192.168.x`)
- link-local addresses and cloud metadata, such as `169.254.169.254`
- other reserved ranges, and IPv4 addresses written inside IPv6

The full list is in [`address.ts`](packages/probe/src/address.ts).

Every IP in the DNS answer is checked, for all four types and again after each
redirect. **One bad IP blocks the whole check,** even if the others are public.
Vitals connects only to IPs that it has checked, and doesn't look the name up
again in between.

A blocked check is saved with the reason `blocked_address`. What happens next
depends on the monitor:

| Monitor                         | What a blocked check does                             |
| ------------------------------- | ----------------------------------------------------- |
| Never had a successful check    | No incident and no message: the address is a mistake  |
| Worked before                   | Counts as a failure, so two in a row send an alert    |

About 10 seconds after you pause a monitor, Vitals forgets that it ever worked.
So if a site becomes private while its monitor is paused, **you get no alert when
you resume it**.

`npm run worker` can't check sites on your own machine, and no setting changes
that. The tests and benchmarks use a separate worker for their local sites.

### Not covered

- **The server's own public IP.** It is a public address, so it isn't blocked.
- **A mistake in this check.** On a server, a [firewall](#3-load-the-firewall-and-build)
  is the second layer. On your own machine there is none.

## Monitors per user

A user can have 20 monitors by default, and paused ones count. Postgres refuses
any more. To change the limit for one user:

```bash
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
UPDATE users SET monitor_limit = 50 WHERE github_id = 12345;
SQL
```

With a lower limit, users keep the monitors they have, but can't add more until
they are below it.

## Deploy

This runs the worker, the API, Postgres and Redis on one server with a fresh
**Ubuntu 24.04**, 2 CPUs and 4 GB of memory. The API can't be reached from outside
yet, so no port needs to be open except SSH. Run everything as a user with `sudo`.

You need a Telegram bot for production, separate from your own one for
development, and two checks at [Healthchecks.io](https://healthchecks.io): a
heartbeat that expects a ping every minute, and a backup that expects one every
day. It sends you an email when the pings stop.

### 1. Prepare the server

Add 2 GB of swap:

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

Install Docker from its official repository:

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates cron curl git nftables
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" |
  sudo tee /etc/apt/sources.list.d/docker.list
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
```

### 2. Get the code and enter the secrets

```bash
sudo git clone https://github.com/udayramageri09/vitals.git /opt/vitals
cd /opt/vitals
sudo deploy/make-env.sh
```

It asks for the bot token and the two ping URLs, and makes the database password
itself. Nothing that you type is shown. Only root can read the files. Run all
later commands in `/opt/vitals` too.

### 3. Load the firewall and build

The firewall must be loaded before the worker starts for the first time. It keeps
the worker and the API away from private addresses and from the server itself.

```bash
sudo deploy/install-firewall.sh
sudo docker compose -f deploy/compose.yml --profile migrate build
```

### 4. Create the tables and start

```bash
sudo docker compose -f deploy/compose.yml run --rm migrate
sudo docker compose -f deploy/compose.yml up -d --wait
```

### 5. Check the firewall and add the cron jobs

```bash
sudo deploy/check-firewall.sh
sudo install -m 644 deploy/vitals-cron /etc/cron.d/vitals
```

The cron jobs are the heartbeat, every minute, and the backup, every night. The
heartbeat stops if checks aren't saved, alerts are stuck or the API doesn't answer. The
first ping comes after the first check of a site. To see their problems, run
`sudo journalctl -t vitals-heartbeat -t vitals-backup`.

### 6. Add a site and link Telegram

The number is the `id` at `https://api.github.com/users/<login>`. The site must
pass one check before it is added.

```bash
sudo docker compose -f deploy/compose.yml exec worker node apps/worker/scripts/add-site.ts 12345 your-login https://example.com "My site"
sudo docker compose -f deploy/compose.yml exec worker node apps/worker/scripts/link-telegram.ts your-login
```

The second command prints a link. Whoever opens it and presses Start gets the
alerts of that user. It works once, for 5 minutes.

### 7. Turn on sign-in

This is optional. Without it, everything else works. Use a GitHub App of its own for
the server, with the callback URL from [Set up sign-in](#set-up-sign-in).

```bash
sudo deploy/set-github.sh
```

It asks for the client ID and the client secret, and doesn't show what you paste. It
refuses values of the wrong length, also if you swap the two. Then it restarts only the
API. The user from step 6 can already sign in. To add another one:

```bash
sudo docker compose -f deploy/compose.yml exec api node apps/api/scripts/invite.ts other-login
```

Until there is a public address, you can reach the API only through SSH. First ask the
server for its private address:

```bash
sudo docker inspect --format '{{(index .NetworkSettings.Networks "vitals-prod_data").IPAddress}}' vitals-prod-api-1
```

Then run this on your laptop with that address, and open
`http://localhost:3001/auth/github`:

```bash
ssh -N -L 3001:172.18.0.5:3001 vitals
```

### 8. Make a backup and test it

```bash
sudo deploy/backup.sh
sudo deploy/restore-test.sh
```

Backups are in `/var/backups/vitals`. The newest 7 daily ones are kept. The test
restores the newest one into a throwaway database without a network.

Backups have no sessions in them, so after a restore everyone signs in again.

### Update

```bash
cd /opt/vitals
sudo deploy/update.sh
```

It makes a backup, pulls `main`, builds, applies new migrations, starts the new
version and waits until the API answers and the worker has saved a check. It stops at
the first problem and
says what is still running and how to go back. It doesn't undo migrations. Use
only this for updates.

If you stop the worker or the API yourself, it stays stopped after a reboot. Start it again
with `sudo docker compose -f deploy/compose.yml up -d`.

### Copy a backup to your laptop

If the server is lost, its backups are too, so copy one regularly. Run this on
the laptop. It needs an entry called `vitals` for the server in `~/.ssh/config`.

```bash
mkdir -p -m 700 ~/vitals-backups
ssh vitals 'sudo sh -c "cd /var/backups/vitals && tar c \$(ls vitals-*.dump | tail -n 1)"' | tar xv -C ~/vitals-backups
```

The file has the users' chat IDs and sites in it. Keep it outside the repo.

### Move to a new server

1. If the old server still works, stop its cron jobs and its worker, so that
   nothing is checked or sent twice. Stop its API too, so that no change is lost. Then
   make a last backup:

   ```bash
   cd /opt/vitals
   sudo rm /etc/cron.d/vitals
   sudo docker compose -f deploy/compose.yml stop worker api
   sudo deploy/backup.sh
   ```

2. Copy it to your laptop, as above.
3. Do steps 1 to 3 on the new server.
4. On the laptop, send the newest backup to the new server, here called
   `vitals-new`:

   ```bash
   cd ~/vitals-backups
   tar c "$(ls vitals-*.dump | tail -n 1)" | ssh vitals-new 'sudo install -d -m 700 /var/backups/vitals && sudo tar xv --no-same-owner -C /var/backups/vitals'
   ```

5. On the new server, test the backup and restore it. The database must still be
   empty. If anything fails, nothing is restored.

   ```bash
   cd /opt/vitals
   sudo deploy/restore-test.sh
   sudo docker compose -f deploy/compose.yml up -d --wait postgres
   sudo sh -c 'cat "$(ls /var/backups/vitals/vitals-*.dump | tail -n 1)"' |
     sudo docker compose -f deploy/compose.yml exec -T postgres pg_restore -U vitals -d vitals --single-transaction --exit-on-error
   ```

6. Do steps 4, 5 and 7 on the new server. Redis starts empty, and the worker fills it
   from the database.

## Stopping the containers

```bash
docker compose down     # stops them and keeps the database
docker compose down -v  # also deletes the database, for good
```

## What's in the repo

`apps/web` is still a placeholder:

| Folder            | Purpose                                                             |
| ----------------- | ------------------------------------------------------------------- |
| `apps/api`        | REST API: sign-in, monitors, results and incidents                  |
| `apps/worker`     | Schedules and runs the checks, saves results and sends alerts       |
| `apps/web`        | Planned: dashboard and public status pages                          |
| `packages/probe`  | Checks one site and times each stage (DNS, TCP, TLS, HTTP)          |
| `packages/alerts` | Decides when a site is down and when to alert, and writes the text  |
| `packages/db`     | Database schema, migrations, client and partition job               |
| `deploy`          | Production setup, firewall, backups, updates and cron jobs          |
| `benchmarks`      | Partition, scheduler and worker benchmarks, and their results       |
