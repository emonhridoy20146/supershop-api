# SuperShop API

Backend for the SuperShop system. Node.js 22, Express 5, PostgreSQL 17, Drizzle ORM, Zod,
TypeScript.

```bash
cp .env.example .env
pnpm install
pnpm db:up        # local PostgreSQL in Docker
pnpm dev          # http://localhost:4000/api/v1/health
pnpm check        # lint + typecheck + test
pnpm build        # bundle to dist/
```

Requires the `shared` project in `../shared`. Documentation: `../docs`.
