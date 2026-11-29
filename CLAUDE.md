# api — SuperShop backend

Independent project. Node.js 22 + Express 5 + PostgreSQL 17 + Drizzle, TypeScript.
The only project that touches the database; every client uses it over HTTP.

**Read first:** `../CLAUDE.md` (all hard rules) and `../docs/PROGRESS.md`.

| Doing                     | Read                                                      |
| ------------------------- | --------------------------------------------------------- |
| Any endpoint              | `../docs/04-api-conventions.md`, `../docs/06-security.md` |
| Schema or queries         | `../docs/03-database.md`                                  |
| Money, stock, credit, VAT | `../docs/07-business-rules.md`                            |
| Module layout             | `../docs/02-architecture.md` §4                           |
| Sync endpoints            | `../docs/08-offline-sync.md`                              |
| Tests                     | `../docs/09-testing-and-quality.md`                       |

Reminders specific to this project:

- Layering: `routes → service → repository`. Routes never query; repositories never decide.
- Throw `AppError`; never build an error response by hand.
- Anything that changes stock or money: one transaction, with ledger rows and an audit row.
- Stock changes only through the stock ledger service. Balances only through their ledger services.
- New env variable → add to `src/config/env.ts` and `.env.example`.
- Mount each module router with one line in `src/app.ts`.

Commands: `pnpm dev` · `pnpm check` · `pnpm build` · `pnpm db:up` · `pnpm db:generate` ·
`pnpm db:migrate` · `pnpm db:seed` · `pnpm sync:shared`
