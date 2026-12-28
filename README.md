# FilmBluesia

Vietnamese movie streaming at [phim.bluesia.net](https://phim.bluesia.net): browse, search and watch a
catalog merged from public providers, with favorites and history that sync to an account.

- **Frontend** (`frontend/`): Next.js 16 App Router, React 19 Server Components, Tailwind CSS 4.
- **Backend** (`backend/`): catalog API, provider sync worker, PostgreSQL, Valkey, image cache
  (`img.bluesia.net`). Video streams come straight from the providers.
- **Runtime**: Docker Compose on one VPS behind Caddy; Cloudflare as DNS/TLS/CDN.

```bash
cd frontend && npm install && npm run dev    # http://localhost:3000
scripts/verify.sh                            # the test checklist
```

Engineering guide and every rule: [CLAUDE.md](CLAUDE.md). Tests and CI: [TESTING.md](TESTING.md).
Deploy, backup and VPS rebuild: [backend/OPERATIONS.md](backend/OPERATIONS.md).
A commit on `main` whose CI is green goes live by itself
([how](backend/OPERATIONS.md#deploy-and-rollback)).
