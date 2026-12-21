FROM node:22-slim AS frontend
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM python:3.12-slim
WORKDIR /app
COPY server/requirements.txt /tmp/server-requirements.txt
COPY mcp/requirements.txt /tmp/mcp-requirements.txt
COPY mcp/requirements-http.txt /tmp/mcp-http-requirements.txt
RUN pip install --no-cache-dir -r /tmp/server-requirements.txt \
    -r /tmp/mcp-requirements.txt -r /tmp/mcp-http-requirements.txt
COPY server/ ./server/
COPY mcp/ ./mcp/
COPY sidecar/ ./sidecar/
COPY --from=frontend /src/dist/ ./dist/
ENV HOST=0.0.0.0 \
    PORT=8000 \
    INKOS_DATA_DIR=/data \
    INKOS_DB_PATH=/data/sync.db \
    INKOS_BLOB_DIR=/data/blobs \
    INKOS_STATIC_DIR=/app/dist \
    INKOS_UVICORN_WORKERS=1
VOLUME ["/data"]
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=3)" || exit 1
CMD ["python", "-m", "server.app"]
