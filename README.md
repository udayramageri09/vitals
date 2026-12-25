# Vitals

Real-time, latency-aware uptime monitoring with public status pages.

**Status: early development.** Only the project setup exists so far: the
workspaces, code checks, CI, and a local Postgres and Redis. Nothing
monitors a website yet.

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
```

Postgres is on port **5434** instead of the usual 5432, so it doesn't
clash with a Postgres already installed on your machine. Redis is on its
usual port, 6379. Both accept connections only from your own machine.

## Checks

```bash
npm run lint       # ESLint, then a Prettier format check
npm run typecheck  # TypeScript, in every workspace
npm test           # Vitest
```

CI runs the same three on every pull request. To fix formatting, run
`npm run format`.

## Stopping the containers

```bash
docker compose down     # stops them and keeps the database
docker compose down -v  # also deletes the database, for good
```

## What's in the repo

Every app and package is a placeholder for now. This is what each one is
planned to do:

| Folder            | Purpose                                                             |
| ----------------- | ------------------------------------------------------------------- |
| `apps/api`        | Planned: REST API, sign-in and live updates                         |
| `apps/worker`     | Planned: schedules the checks and runs them                         |
| `apps/web`        | Planned: dashboard and public status pages                          |
| `packages/probe`  | Planned: checks one site and times each stage (DNS, TCP, TLS, HTTP) |
| `packages/alerts` | Planned: decides when a site is down and when to alert              |
| `packages/db`     | Planned: database schema, migrations and queries                    |
