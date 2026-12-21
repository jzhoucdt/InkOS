# MCP setup

Folven Canvas exposes the same native MCP tools over local stdio and Streamable HTTP. HTTP is served by the main backend at `/mcp`, on the same port as the Web app, Sync API, and collaboration WebSocket.

AI-generated annotations use a separate AI annotation layer, which preserves existing handwritten ink. The tools cover workspace and document management, folder organization, sharing, spatial and element search, PDF and note extraction, OCR, layers, and annotations. See the [tool source](../mcp/tools/) for the complete implementation.

## One-command self-hosting

From the repository root, copy `.env.example` to `.env`, adjust the public port and auth settings, then run:

```sh
docker compose up --build -d
```

Open `http://localhost:8000` (or the configured `PORT`) to use the built Web app. The named `inkos-data` volume stores the database, blobs, and generated integration secret across container restarts. `FOLVEN_REQUIRE_AUTH` (legacy `INKOS_REQUIRE_AUTH`) defaults to `true`. On a new instance, the first account can always be created to initialize the server. Set `FOLVEN_SIGNUP_MODE=closed` after setup to disable further public registration.

Create a user MCP access token in **Settings → MCP Access Tokens**. Tokens can also be issued through `POST /api/mcp/tokens` by an authenticated account. Keep the token private.

Configure an MCP client with the public server URL and token:

```json
{
  "mcpServers": {
    "folven-canvas": {
      "url": "https://canvas.example.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_USER_ISSUED_MCP_TOKEN"
      }
    }
  }
}
```

The standalone HTTP entry point remains available for development and runs on `HOST` (default `127.0.0.1`) and `PORT` (default `8001`):

```sh
python -m pip install -r mcp/requirements.txt -r mcp/requirements-http.txt
python -m mcp.ink_mcp_http
```

## Local stdio

Install the MCP dependencies and configure the client to run the repository's stdio server:

```sh
python -m pip install -r mcp/requirements.txt
```

```json
{
  "mcpServers": {
    "folven-canvas": {
      "command": "python",
      "args": ["-m", "mcp.ink_mcp_server"],
      "cwd": "/path/to/folven-canvas",
      "env": {
        "FOLVEN_MCP_DB_PATH": "/path/to/sync.db",
        "FOLVEN_MCP_TOKEN": "YOUR_USER_ISSUED_MCP_TOKEN"
      }
    }
  }
}
```

Dependencies are listed in [mcp/requirements.txt](../mcp/requirements.txt) and [mcp/requirements-http.txt](../mcp/requirements-http.txt). The stdio and standalone HTTP entry points are [mcp/ink_mcp_server.py](../mcp/ink_mcp_server.py) and [mcp/ink_mcp_http.py](../mcp/ink_mcp_http.py).
