# Submission

| Item | Value |
|---|---|
| GitHub repository | https://github.com/wave03F/BlockPages |
| API base URL (HTTPS) | https://blockpages-q3mh.onrender.com |
| Health check | https://blockpages-q3mh.onrender.com/api/health |
| API documentation (Swagger UI) | https://blockpages-q3mh.onrender.com/api/docs/ |
| OpenAPI file | https://blockpages-q3mh.onrender.com/api/openapi.yaml |

## Test accounts

These are demo accounts created by the seed script for testing only. They hold no real data.

| Role | Email | Password |
|---|---|---|
| Super Admin | `admin@example.com` | `ChangeMe-Admin-1` |
| General User | `user@example.com` | `ChangeMe-User-1` |
| General User (second, editor on the sample page) | `user2@example.com` | `ChangeMe-User2-1` |
| General User (pending, login refused with 403 until a Super Admin activates it) | `pending@example.com` | `ChangeMe-Pending-1` |

## Usage

1. `POST https://blockpages-q3mh.onrender.com/api/auth/login` with `{"email": "...", "password": "..."}` and read `token`.
2. Send `Authorization: Bearer <token>` on protected requests. In Swagger UI, use the **Authorize** button.
3. The full endpoint list, with examples for all six block types, is in the API documentation above.

## Hosting notes (Render free tier)

- The service sleeps after a period of inactivity. The first request after that can take about 50 seconds while it starts.
- The free tier has no persistent disk, so uploaded image files are lost when the service restarts or redeploys. Database records are kept. Locally, Docker Compose stores uploads in a named volume.
- The free PostgreSQL instance has a limited lifetime on Render.

## Verification

```
SEED_ADMIN_EMAIL=... SEED_ADMIN_PASSWORD=... SEED_USER_EMAIL=... SEED_USER_PASSWORD=... \
  npm run verify:deployment -- https://blockpages-q3mh.onrender.com
```

Date verified: 2026-12-16. All 6 checks passed: health, docs, Super Admin login, General User login, second user login, and pending user refused with 403.
An end-to-end run also passed: create page, create block, update, stale update refused with 409, page tree, search, public read only after publishing, delete page.
