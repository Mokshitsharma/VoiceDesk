# Workflow

Author: Mokshit Sharma

## Set up

```bash
cd backend
npm ci
cp .env.example .env
```

## Run and test

```bash
npm run start:demo
npm test
npm run lint
npm run coverage
npm run eval
```

## Branches

The current branch on 2026-11-06 is `hardening/2026-10`. Release process: TBD – needs owner input.

## CI

`.github/workflows/` holds `ci.yml`, `codeql.yml` and `deploy.yml`.

## From edit to deploy

Edit, run tests, commit, push, then CI and the deploy workflow run according to their triggers. Current production use: TBD – needs owner input.
