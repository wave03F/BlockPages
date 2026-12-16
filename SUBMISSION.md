# Submission

Fill in the placeholders at delivery. Do not commit real passwords: send the credentials in the delivery message, or keep them out of the repository.

| Item | Value |
|---|---|
| GitHub repository | `<GITHUB_REPOSITORY_URL>` |
| API base URL (HTTPS) | `<API_BASE_URL>` |
| Health check | `<API_BASE_URL>/api/health` |
| API documentation (Swagger UI) | `<API_BASE_URL>/api/docs` |
| OpenAPI file | `<API_BASE_URL>/api/openapi.yaml` |

## Test accounts

| Role | Email | Password |
|---|---|---|
| Super Admin | `<SUPER_ADMIN_EMAIL>` | `<SUPER_ADMIN_PASSWORD>` |
| General User | `<GENERAL_USER_EMAIL>` | `<GENERAL_USER_PASSWORD>` |
| General User (second, optional) | `<GENERAL_USER2_EMAIL>` | `<GENERAL_USER2_PASSWORD>` |
| General User (pending, optional) | `<PENDING_USER_EMAIL>` | `<PENDING_USER_PASSWORD>` |

## Usage

1. `POST <API_BASE_URL>/api/auth/login` with `{"email": "...", "password": "..."}` and read `token`.
2. Send `Authorization: Bearer <token>` on protected requests.
3. The full endpoint list, with examples for all six block types, is in the API documentation above.

## Verification

```
SEED_ADMIN_EMAIL=... SEED_ADMIN_PASSWORD=... SEED_USER_EMAIL=... SEED_USER_PASSWORD=... \
  npm run verify:deployment -- <API_BASE_URL>
```

Date verified: `<DATE>`
