# Configuration

| Variable | Purpose |
| --- | --- |
| LOREFERRY_PUBLIC_URL | Browser and MCP origin, including scheme and external port. Controls origin checks and secure cookies. |
| LOREFERRY_HTTP_PORT | Published loopback port, default 4280. Adjust the public URL with it. |
| ENCRYPTION_KEY | 32 random bytes as 64 hex characters. Protects saved provider credentials and signs evidence. Back it up with the database. |
| INTERNAL_TOKEN | Shared private credential for parser calls. Keep out of clients. |
| MONGO_PASSWORD / POSTGRES_PASSWORD | Generated credentials for new storage volumes. Changing the environment does not change passwords inside initialized databases. |
| MEILI_KEY | Master key shared by search and the server. |
| REGISTRATION_ENABLED | Set false after creating the intended accounts to close registration. |
| LOREFERRY_ALLOW_PRIVATE_PROVIDERS | Default false. Enable only on a trusted single-user deployment needing private inference. Metadata addresses remain blocked. |
| COMPOSE_PROJECT_NAME | Optional project namespace for independent volumes and network. Use a distinct port as well. |

Keep `.env` private. Run `scripts/init-env.sh` on a fresh checkout. The script uses OpenSSL to generate five independent secrets and leaves an existing file intact. If a hand-written file contains empty mandatory values, Compose fails before deployment.

The Compose file specifies one OCR worker with two inference threads and bounded queues. Parse, embed and publish stages have separate limits. Increasing worker count also increases memory pressure. The HTTP upload limit is 15 MiB per file, and the default PDF page limit is 500.
