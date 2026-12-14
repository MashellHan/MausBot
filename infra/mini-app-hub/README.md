# MausBot Local Mini App Release Hub (Docker)

Self-hosted local Docker release & hosting service for MausBot Mini Apps. It speaks the exact same `manifest.json v1` + `index.html` + `queries.json` contract as GitHub Releases (`MashellHan/mymausbotminiapps`), so you can build, version, publish, upgrade, and roll back Mini Apps locally without creating a GitHub repository.

## Quick Start

```bash
docker compose -f infra/mini-app-hub/compose.yaml up -d --build
```

The hub listens on `http://127.0.0.1:8788` by default. Set `MINI_APP_HUB_TOKEN` in your environment if you want Bearer token authentication.

## Configure MausBot

Open **Mini Apps → All Mini Apps → Release Source**, switch from **GitHub Releases** to **Local Docker Hub**, enter `http://127.0.0.1:8788` (and token if configured), and click **Save**.

## Publish a Release

- **From MausBot UI**: Open any Mini App, then click **Publish to Local Hub** in the Release Source section.
- **From CLI**:
  ```bash
  node infra/mini-app-hub/src/publish-cli.mjs \
    --slug my-app \
    --version 1.0.0 \
    --dir ./path/to/my-app
  ```

## HTTP Protocol (v1)

- `GET /health` — Service health and published app count
- `GET /v1/apps` — List all hosted Mini Apps and latest versions
- `GET /v1/apps/:slug/releases` — List semantic versions (`mini-app/<slug>/v<version>`)
- `GET /v1/apps/:slug/releases/:version` — Release descriptor + verified asset sizes
- `GET /v1/apps/:slug/releases/:version/assets/:name` — Download `manifest.json`, `index.html`, or `queries.json`
- `POST /v1/apps/:slug/releases` — Publish an immutable semantic version (auto-computes SHA-256 digests and `manifest.json v1`)
