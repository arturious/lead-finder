FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-venv \
    ca-certificates \
    libgtk-3-0 \
    libdbus-glib-1-2 \
    libxt6 \
    libasound2 \
    libnss3 \
    libnspr4 \
    libx11-xcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxrandr2 \
    libgbm1 \
    libpango-1.0-0 \
    libcairo2 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxshmfence1 \
    libxfixes3 \
    libxrender1 \
    fonts-liberation \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY sidecar ./sidecar

RUN python3 -m venv /opt/camoufox \
  && /opt/camoufox/bin/pip install -U pip \
  && /opt/camoufox/bin/pip install "camoufox[geoip]" \
  && /opt/camoufox/bin/python -m camoufox fetch \
  && ln -s /opt/camoufox /app/.venv-camoufox

ENV LF_DATA=/data \
    PORT=8080 \
    NODE_ENV=production

VOLUME /data
EXPOSE 8080

CMD ["node", "src/web.js"]
