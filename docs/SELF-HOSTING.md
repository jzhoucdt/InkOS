# Self-host InkOS

InkOS keeps a local copy on each client. The FastAPI sync service stores the operation log and account data in PostgreSQL. Blobs and snapshots live on a persistent local volume or in S3-compatible object storage. A separate MCP process uses the same store. Optional services provide OpenID Connect (OIDC) sign-in and OCR or speech recognition compute.

The single-host example uses Docker Engine or Docker Desktop with Compose v2 or newer. It builds the Web SPA with Node 24 and runs the Python 3.12 API behind Caddy. You need a checkout of the public release, a hostname that points to your proxy for remote HTTPS access, and a place to store backups. Run the shell examples from the checkout root in a POSIX shell.

## Docker Compose

Save the blocks below to the named files in the checkout root. Copy `.env.example` to `.env` and restrict its permissions. Run `openssl rand -hex 32` twice, and assign a different result to each of `POSTGRES_PASSWORD` and `INKOS_INTEGRATION_SECRET`. Hex avoids special characters in the interpolated database URL. Keep `.env` outside version control and preserve the integration key across restores.

### `.env.example`

```dotenv
INKOS_PUBLIC_SCHEME=https
INKOS_SITE_ADDRESS=inkos.example.com
INKOS_BIND=0.0.0.0
INKOS_HTTP_PORT=80
INKOS_HTTPS_PORT=443
VITE_SYNC_SERVER_URL=https://inkos.example.com
POSTGRES_PASSWORD=
INKOS_INTEGRATION_SECRET=
INKOS_ALLOWED_ORIGINS=https://inkos.example.com,http://tauri.localhost,https://tauri.localhost,tauri://localhost
INKOS_DB_POOL_SIZE=8
INKOS_MEDIA_STORAGE_BACKEND=local
```

Set `INKOS_SITE_ADDRESS`, `VITE_SYNC_SERVER_URL` and the Web entry in `INKOS_ALLOWED_ORIGINS` to your hostname or origin as shown. `INKOS_SITE_ADDRESS` takes a hostname in this direct-TLS setup. The proxy and database settings in this example configure the Compose stack. `VITE_SYNC_SERVER_URL` configures the frontend build.

### `docker-compose.yml`

```yaml
x-inkos-store: &inkos-store
  DATABASE_URL: postgresql://inkos:${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}@db:5432/inkos
  INKOS_BLOB_DIR: /var/lib/inkos/blobs
  INKOS_SNAPSHOT_DIR: /var/lib/inkos/snapshots
  INKOS_MEDIA_STORAGE_BACKEND: ${INKOS_MEDIA_STORAGE_BACKEND:-local}
  INKOS_MEDIA_STORAGE_FACTORY: ${INKOS_MEDIA_STORAGE_FACTORY:-}
  INKOS_STORAGE_KEY_PREFIX: ${INKOS_STORAGE_KEY_PREFIX:-inkos}
  INKOS_S3_ENDPOINT: ${INKOS_S3_ENDPOINT:-}
  INKOS_S3_BUCKET: ${INKOS_S3_BUCKET:-}
  INKOS_S3_ACCESS_KEY: ${INKOS_S3_ACCESS_KEY:-}
  INKOS_S3_SECRET_KEY: ${INKOS_S3_SECRET_KEY:-}
  INKOS_S3_REGION: ${INKOS_S3_REGION:-us-east-1}
  INKOS_S3_SESSION_TOKEN: ${INKOS_S3_SESSION_TOKEN:-}

services:
  db:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_DB: inkos
      POSTGRES_USER: inkos
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}
    volumes:
      - postgres:/var/lib/postgresql/data
    healthcheck:
      test: [CMD, pg_isready, -h, '127.0.0.1', -U, inkos, -d, inkos]
      interval: 5s
      timeout: 3s
      retries: 12

  api:
    build:
      context: .
      dockerfile: Dockerfile.api
      target: api
    restart: unless-stopped
    depends_on:
      db:
        condition: service_healthy
    environment:
      <<: *inkos-store
      INKOS_REQUIRE_AUTH: 'true'
      INKOS_ALLOWED_ORIGINS: ${INKOS_ALLOWED_ORIGINS:?set INKOS_ALLOWED_ORIGINS in .env}
      INKOS_DB_POOL_SIZE: ${INKOS_DB_POOL_SIZE:-8}
      INKOS_INTEGRATION_SECRET: ${INKOS_INTEGRATION_SECRET:?set INKOS_INTEGRATION_SECRET in .env}
      OIDC_ISSUER: ${OIDC_ISSUER:-}
      OIDC_CLIENT_ID: ${OIDC_CLIENT_ID:-}
      OIDC_CLIENT_SECRET: ${OIDC_CLIENT_SECRET:-}
      OIDC_REDIRECT_URI: ${OIDC_REDIRECT_URI:-}
      OIDC_SCOPES: ${OIDC_SCOPES:-openid profile email}
      OIDC_ALLOWED_ORGS: ${OIDC_ALLOWED_ORGS:-}
      BAIDU_NETDISK_APP_KEY: ${BAIDU_NETDISK_APP_KEY:-}
      BAIDU_NETDISK_SECRET_KEY: ${BAIDU_NETDISK_SECRET_KEY:-}
      BAIDU_NETDISK_REDIRECT_URI: ${BAIDU_NETDISK_REDIRECT_URI:-}
      BAIDU_NETDISK_OWNER_ONLY: ${BAIDU_NETDISK_OWNER_ONLY:-true}
      BAIDU_WEB_STREAM_PROXY_MODE: ${BAIDU_WEB_STREAM_PROXY_MODE:-disabled}
      INKOS_COMPUTE_PROVIDER: ${INKOS_COMPUTE_PROVIDER:-auto}
      INKOS_COMPUTE_OVERFLOW_TO_CLOUD: ${INKOS_COMPUTE_OVERFLOW_TO_CLOUD:-false}
      INKOS_LOCAL_GPU_URL: ${INKOS_LOCAL_GPU_URL:-}
      INKOS_LOCAL_GPU_API_KEY: ${INKOS_LOCAL_GPU_API_KEY:-}
      INKOS_CLOUD_API_KEY: ${INKOS_CLOUD_API_KEY:-}
      INKOS_OCR_SECRET: ${INKOS_OCR_SECRET:-}
    volumes:
      - inkos_data:/var/lib/inkos
    healthcheck:
      test: [CMD, python, -c, "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=2).close()"]
      interval: 10s
      timeout: 3s
      retries: 6
      start_period: 30s

  mcp:
    profiles: [mcp]
    build:
      context: .
      dockerfile: Dockerfile.api
      target: mcp
    restart: unless-stopped
    depends_on:
      api:
        condition: service_healthy
    environment:
      <<: *inkos-store
      INKOS_MCP_TRUST_ACTOR_HEADER: 'false'
    volumes:
      - inkos_data:/var/lib/inkos
    healthcheck:
      test: [CMD, python, -c, "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8001/health', timeout=2).close()"]
      interval: 10s
      timeout: 3s
      retries: 6

  web:
    build:
      context: .
      dockerfile: Dockerfile.web
      args:
        VITE_SYNC_SERVER_URL: ${VITE_SYNC_SERVER_URL:?set VITE_SYNC_SERVER_URL in .env}
    restart: unless-stopped
    depends_on:
      api:
        condition: service_healthy
    environment:
      INKOS_SITE_ADDRESS: ${INKOS_SITE_ADDRESS:?set INKOS_SITE_ADDRESS in .env}
      INKOS_PUBLIC_SCHEME: ${INKOS_PUBLIC_SCHEME:-https}
    ports:
      - '${INKOS_BIND:-0.0.0.0}:${INKOS_HTTP_PORT:-80}:80'
      - '${INKOS_BIND:-0.0.0.0}:${INKOS_HTTPS_PORT:-443}:443'
    volumes:
      - caddy_data:/data
      - caddy_config:/config

volumes:
  postgres:
  inkos_data:
  caddy_data:
  caddy_config:
```

### `Dockerfile.api`

```dockerfile
FROM python:3.12-slim AS api
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY server/requirements*.txt server/
RUN python -m pip install --no-cache-dir -r server/requirements-postgres.txt \
    && useradd --uid 10001 --create-home inkos \
    && mkdir -p /var/lib/inkos/blobs /var/lib/inkos/snapshots \
    && chown -R inkos:inkos /var/lib/inkos
COPY server/__init__.py server/__init__.py
COPY server/app/ server/app/
COPY sidecar/ocr_worker.py sidecar/ocr_worker.py
USER inkos
CMD ["python", "-m", "uvicorn", "server.app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--forwarded-allow-ips", "*"]

FROM api AS mcp
USER root
COPY mcp/requirements*.txt mcp/
RUN python -m pip install --no-cache-dir -r mcp/requirements.txt -r mcp/requirements-http.txt
COPY mcp/*.py mcp/
COPY mcp/tools/ mcp/tools/
USER inkos
CMD ["python", "-m", "uvicorn", "mcp.ink_mcp_http:create_http_app", "--factory", "--host", "0.0.0.0", "--port", "8001"]
```

### `Dockerfile.web`

```dockerfile
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts vitest.config.ts ./
COPY public/ public/
COPY src/ src/
ARG VITE_SYNC_SERVER_URL
RUN npm run build

FROM caddy:2-alpine
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/dist/ /srv/
```

### `.dockerignore`

```dockerignore
.git
.env
.env.*
**/.env
**/.env.*
**/.data
**/.venv
**/__pycache__
node_modules
dist
src-tauri/target
backups
```

### `Caddyfile`

```caddyfile
{$INKOS_SITE_ADDRESS} {
    route {
        @signup path /api/auth/register /api/auth/register/*
        respond @signup 404

        @sync path /api /api/* /ws /ws/*
        reverse_proxy @sync api:8000 {
            header_up X-Forwarded-Proto {$INKOS_PUBLIC_SCHEME}
            flush_interval -1
        }

        @mcp path /mcp /mcp/
        respond @mcp 404

        root * /srv
        try_files {path} /index.html
        file_server
    }
}
```

### Start and sign in

```sh
cp .env.example .env
chmod 600 .env
# Fill in the hostname and both generated values in .env.
docker compose config --quiet
docker compose up -d --build --wait
curl -fsS https://inkos.example.com/api/health
```

`INKOS_REQUIRE_AUTH=true` protects sync data. The API still allows password account creation at `POST /api/auth/register`. Caddy blocks that route in this private-workspace example. Create a password account from inside the API container with the following command. Enter `alice@example.com` or your own email for the login field and enter a password when prompted. Open the browser app and use its email and password sign-in option. With the standalone API, the modal signs in through `/api/auth/login` and verifies the session through `/api/auth/me`.

```sh
docker compose exec api python -c '
import getpass
import json
import urllib.request

username = input("Login email: ")
password = getpass.getpass("Password: ")
payload = json.dumps({"username": username, "password": password}).encode()
request = urllib.request.Request(
    "http://127.0.0.1:8000/api/auth/register",
    data=payload,
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(request, timeout=15):
    print("Account created.")
'
```

Keep the API and PostgreSQL on the private Compose network. If you open password registration intentionally, remove the `@signup` matcher and `respond @signup` directive and rebuild `web`. The backend register endpoint accepts a JSON `username` and `password`.

## Build/deploy-time `VITE_SYNC_SERVER_URL` configuration

Set this variable to the public sync origin, for example `https://inkos.example.com`, without `/api`, `/ws` or `/mcp/`. The login modal uses the trimmed build value first. Operators configure the endpoint once so everyday users can sign in without entering a server URL. Vite bundles the value into the shipped JavaScript. Rebuild the web image or desktop package to change it. Browser bundles expose this value, so use a URL without credentials.

- **Web SPA.** Run `VITE_SYNC_SERVER_URL=https://inkos.example.com npm run build` after `npm ci`, then serve `dist/`. Compose passes the same value as a Docker build argument. The Web modal can fall back to its configured or saved server URL and then to the page origin. A same-origin proxy keeps browser requests on one HTTPS origin.
- **Tauri Desktop.** Set the variable in the environment for `npm run tauri:build`. Tauri runs `npm run build` and packages `dist/`. On the desktop, the fallback uses its saved or configured sync URL. For a Windows PowerShell build use `$env:VITE_SYNC_SERVER_URL = 'https://inkos.example.com'` before `npm run tauri:build`. Keep the Tauri origins your clients send in `INKOS_ALLOWED_ORIGINS`.

### Proxy routes and WebSocket upgrades

| Public path | Destination |
| --- | --- |
| `/api`, `/api/*` | Preserve the path and forward to FastAPI. WebSocket endpoints in this release include `/api/p2p/ws`, `/api/share/{token}/ws` and `/api/shares/{share_id}/ws`. |
| `/ws`, `/ws/*` | Prefix-preserving forwarding is shown for deployments that add root-level WebSocket routes. The built-in routes are the `/api` endpoints above. |
| `/mcp/` | Forward to the standalone Streamable HTTP service with an internal rewrite to its exact `/mcp` handler after enabling MCP. Keep `Authorization` and `Accept`, and allow POST, GET and DELETE through the proxy. |
| `/auth/oidc/callback`, other UI paths | Serve the Web SPA with `index.html` fallback. |

Caddy automatically upgrades WebSockets. Enable MCP after the exported release passes the [public tool registry check](../OSS-SANITIZATION-CHECKLIST.md). Replace `respond @mcp 404` in the Caddyfile with the following block and start the optional Compose profile.

```caddyfile
handle @mcp {
    rewrite * /mcp
    reverse_proxy mcp:8001 {
        header_up X-Forwarded-Proto {$INKOS_PUBLIC_SCHEME}
        flush_interval -1
    }
}
```

```sh
docker compose --profile mcp up -d --build --wait
curl -sS -o /dev/null -w '%{http_code}\n' https://inkos.example.com/mcp/
```

The unauthenticated probe returns `401`. Use a PAT and perform `tools/list` to verify tool discovery. The service opens the same PostgreSQL store as the API and has its own process-level health endpoint. [MCP guide](MCP-GUIDE.md)

For an outer HTTPS proxy or tunnel on the Docker host, set `INKOS_SITE_ADDRESS=:80`, `INKOS_BIND=127.0.0.1`, and `INKOS_HTTP_PORT=8080`. Keep `INKOS_PUBLIC_SCHEME=https` and keep `VITE_SYNC_SERVER_URL` on the public HTTPS origin. Forward the public host and original path to `http://127.0.0.1:8080`.

- **Nginx.** Use the following directives inside your HTTPS server block. The `map` belongs in the parent `http` block. Adjust the body-size limit for your deployment. The sample accommodates the server's snapshot upload ceiling and leaves range and authorization headers intact.

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}

# Inside the HTTPS server block
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 3600s;
    client_max_body_size 512m;
}
```

- **Cloudflare Tunnel.** Route the hostname to `http://127.0.0.1:8080` in a named tunnel with the connector on the same host. Preserve the public host, enable WebSocket support, and bypass caching for API and MCP requests. Check the tunnel's request-size limit if you send large snapshots or media through it. [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)

For a local HTTP smoke test, use the same loopback settings, set `INKOS_PUBLIC_SCHEME=http`, set `VITE_SYNC_SERVER_URL=http://127.0.0.1:8080` and add that origin to `INKOS_ALLOWED_ORIGINS`. The health URL is then `http://127.0.0.1:8080/api/health`.

## Optional services

### S3-compatible blob storage

Set `INKOS_MEDIA_STORAGE_BACKEND=s3` and configure `INKOS_S3_ENDPOINT`, `INKOS_S3_BUCKET`, `INKOS_S3_REGION`, `INKOS_S3_ACCESS_KEY` and `INKOS_S3_SECRET_KEY`. Use `INKOS_S3_SESSION_TOKEN` with temporary credentials and `INKOS_STORAGE_KEY_PREFIX` to isolate installations. The S3 adapter signs path-style requests with SigV4. For an OSS service, use an endpoint that supports this S3 interface or install a compatible adapter in the image and set `INKOS_MEDIA_STORAGE_FACTORY` to its `module:callable` with the `custom` backend. Mount local storage even with remote media. The API uses local space for staging and may still have existing local references.

For direct transfers, use an endpoint reachable by clients as well as the API. Configure bucket CORS for your browser origins, the signed request headers and methods, range reads and multipart `ETag` access. Test a single upload, a multipart upload and a range download before moving real data. Take a backup before moving existing local data with `server/scripts/migrate_blobs_to_oss.py`. Use local storage when MCP tools need PDF originals or snapshot payloads. The standalone MCP reads source blobs from the shared disk or legacy database rows, and its snapshot reader has no remote storage adapter.

### OpenID Connect sign-in

Set `OIDC_ISSUER` to the provider's HTTPS issuer and set `OIDC_CLIENT_ID`. A confidential client also needs `OIDC_CLIENT_SECRET`. `OIDC_SCOPES` is space-separated, and `OIDC_ALLOWED_ORGS` accepts comma-separated values checked against the provider's `org` or `owner` claim.

Set `OIDC_REDIRECT_URI=https://inkos.example.com/auth/oidc/callback` for the Web SPA and register that exact URI with the provider. Register `inkos://auth/callback` as well when using a desktop package with the deep-link handler configured. The browser callback page exchanges the code with `POST /api/auth/oidc/callback`. Recreate `api` and inspect `GET /api/auth/oidc/config` to confirm the provider is enabled. OIDC here signs users into InkOS. MCP client authentication is described separately. [MCP guide](MCP-GUIDE.md)

### OCR and compute router

Install `server/requirements-ocr.txt` in the API image when you need the built-in CPU OCR models used by `/api/ocr`. Check model and wheel availability for your architecture. The separate compute router supports `INKOS_COMPUTE_PROVIDER=auto`, `local-gpu` or `cloud-api`. Set `INKOS_LOCAL_GPU_URL` and, if required, `INKOS_LOCAL_GPU_API_KEY` for a worker implementing `/ocr` and `/asr`. The cloud adapter uses `INKOS_CLOUD_API_KEY` and a DashScope-compatible endpoint. Set `INKOS_COMPUTE_OVERFLOW_TO_CLOUD=true` only if users may send media to that provider.

The router accepts `/api/compute/ocr` and `/api/compute/asr` jobs and reports progress at `/api/compute/jobs/{jobId}`. If you set `INKOS_OCR_SECRET`, generate an independent value with `openssl rand -hex 32` and supply it as `X-InkOS-OCR-Secret` on routes that require it. Keep it out of the SPA bundle. The example leaves it unset and requires account authentication.

### External drives

WebDAV and OpenList share the WebDAV connector. Enter the adapter's HTTPS WebDAV endpoint in **External Drives**, and use a drive account scoped to the files you want InkOS to access. The server requires the endpoint DNS to resolve to globally routable addresses, so a private-only NAS address will fail validation. Baidu Netdisk requires `BAIDU_NETDISK_APP_KEY`, `BAIDU_NETDISK_SECRET_KEY`, and `BAIDU_NETDISK_REDIRECT_URI` set to the registered `https://inkos.example.com/api/integrations/baidu/callback`. Standalone accounts have role `user`. Set `BAIDU_NETDISK_OWNER_ONLY=false` to let them connect, and keep public registration blocked if this is a private deployment.

`INKOS_INTEGRATION_SECRET` encrypts connection credentials at rest and signs short-lived integration tickets. Losing or changing it requires reconnecting drives when existing credentials can no longer be decrypted.

Tauri can fetch provider media through a local loopback range streamer, keeping video bytes off the sync server's data path. WebDAV may use a server stream ticket when direct playback is unavailable. For Netdisk, `BAIDU_WEB_STREAM_PROXY_MODE` accepts `disabled`, `owner_only`, or `all` for users otherwise allowed by the integration. The template selects `disabled` and retains the `BAIDU_NETDISK_OWNER_ONLY=true` default.

## Backups, upgrades and health checks

Back up PostgreSQL, the `inkos_data` volume, remote bucket objects if used, and the deployment configuration and secrets together. Stop writers during a coordinated backup or use a consistent filesystem and bucket snapshot. The example below keeps PostgreSQL running for the logical dump while stopping the app writers.

```sh
umask 077
mkdir -p backups
docker compose --profile mcp stop web mcp api
docker compose exec -T db pg_dump -U inkos -Fc inkos > backups/inkos.pg.dump
docker compose run --rm --no-deps -T --entrypoint tar api -C /var/lib/inkos -czf - . > backups/inkos-data.tar.gz
docker compose up -d --wait
# If MCP was enabled, use docker compose --profile mcp up -d --wait instead.
```

Store the backup off-host. Restore the volume and bucket at the same recovery point as the PostgreSQL dump, then test sign-in, document sync and access to an external drive using the original integration key. Keep Caddy's data volume if you need to preserve its provisioned certificates and state. `docker compose down -v` deletes Compose volumes.

FastAPI initializes the schema and applies compatible upgrades during startup, using a PostgreSQL advisory lock. The checked-in SQL files under `server/migrations/` describe index, media, collaboration and external-drive changes. Most apply to an existing schema. Let the application bootstrap an empty database and test upgrades against a restored copy before switching releases. Keep one API worker because WebSocket rooms and signaling live in-process. For managed PostgreSQL, replace `DATABASE_URL` in the shared environment block with your provider DSN and require TLS. Give the API database role permission to apply the startup DDL.

The API responds at `/health` and `/api/health` with `{"status":"ok"}`. These routes report liveness after startup. Use `docker compose ps`, inspect `docker compose logs api`, and exercise a signed-in read to check database and auth behavior. Check MCP separately with an authenticated `tools/list` request when enabled.

## 中文部署速查

1. 在发布版仓库根目录保存上面的 Compose、Dockerfile、Caddyfile 和 `.env.example`。将 `.env.example` 复制为 `.env`，执行两次 `openssl rand -hex 32`，分别填入数据库口令和 `INKOS_INTEGRATION_SECRET`。
2. 将 `VITE_SYNC_SERVER_URL` 设为用户可访问的 HTTPS 同步源地址。网页和 Tauri 都在构建时读取它，更换地址后重新构建。浏览器和桌面端跨域访问所需的来源填入 `INKOS_ALLOWED_ORIGINS`。
3. 执行 `docker compose up -d --build --wait`，访问 `/api/health`，再按上文在 API 容器内创建密码账号。Caddy 转发 `/api` 下的同步与 WebSocket 请求。需要接入 MCP 时先核验公开工具清单，再启用 `/mcp/` 路由和 `mcp` profile。
4. 外部网盘连接依赖持久保存的加密密钥。备份 PostgreSQL、`inkos_data`、对象存储及部署密钥。升级前在恢复副本上验证，启动时由 API 更新数据库结构。
