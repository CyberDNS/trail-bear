FROM python:3.12-slim

WORKDIR /app

# libexpat1 is needed by rasterio, which reads the tree height map
RUN apt-get update && apt-get install -y --no-install-recommends libexpat1 && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir uv

COPY pyproject.toml README.md LICENSE ./
COPY src ./src
COPY ui ./ui
COPY assets ./assets
RUN uv pip install --system .

RUN mkdir -p /data

EXPOSE 8080

ENV TRAILS_DB_PATH=/data/trails.db \
    PORT=8080 \
    MPLCONFIGDIR=/tmp/matplotlib

CMD ["mcp-http"]
