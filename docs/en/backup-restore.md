# Back up and restore

A consistent installation includes four named volumes, its matching encryption and service keys, and versioned model artifacts. MongoDB holds ownership and current revisions, PostgreSQL holds vectors, Meilisearch holds keyword indexes, and the app volume holds originals and manifests. Preserve the same application versions for the first restore.

```sh
docker compose stop
./scripts/backup.sh /absolute/path/to/new-backup
docker compose start
```

Store the backup privately. It includes the sensitive environment and documents. The helper writes a SHA-256 manifest only after all four exports succeed. Keep the validated model directory separately. Restore into a **fresh checkout and project**, using the same images and models. The restore helper refuses pre-existing target volumes.

```sh
export COMPOSE_PROJECT_NAME=loreferry-restore
./scripts/restore.sh /absolute/path/to/new-backup
export LOREFERRY_HTTP_PORT=4283 LOREFERRY_PUBLIC_URL=http://127.0.0.1:4283
./scripts/start.sh
```

Verify account login, document counts, an original, PDF preview, retrieval and MCP scope before switching traffic. If a restore is interrupted, retain the backup and retry into another fresh project.
