FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PORT=3001 \
    VMOS_BROWSER=chrome

# Thư viện hệ thống cho chrome-headless-shell
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl xz-utils \
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
      libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
      libasound2 libpango-1.0-0 libcairo2 libatspi2.0-0 libx11-6 libxcb1 \
      libxext6 libxi6 libxtst6 libglib2.0-0 fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

# Chrome headless-shell (mặc định, ổn định cho captcha/claim)
RUN npx -y @puppeteer/browsers@2.10.4 install chrome-headless-shell@stable --path /opt/browsers \
    && ln -sf "$(find /opt/browsers/chrome-headless-shell -type f -name chrome-headless-shell | head -n1)" /usr/local/bin/chrome-headless-shell

# Obscura bản stealth có render (tuỳ chọn siêu nhẹ: VMOS_BROWSER=obscura)
RUN mkdir -p /opt/obscura \
    && curl -sSL -o /tmp/obscura.tgz https://github.com/h4ckf0r0day/obscura/releases/download/v0.2.8/obscura-x86_64-linux-stealth.tar.gz \
    && tar -xzf /tmp/obscura.tgz -C /opt/obscura \
    && chmod +x /opt/obscura/obscura \
    && rm -f /tmp/obscura.tgz

# proxyfilter binary (Go, ~38MB RAM khi lọc 128 luồng)
RUN curl -sSL -o /usr/local/bin/proxyfilter \
      https://github.com/Quan3s/ctvm/releases/download/proxyfilter-v1/proxyfilter \
    && chmod +x /usr/local/bin/proxyfilter

ENV BROWSER_PATH=/usr/local/bin/chrome-headless-shell \
    OBSCURA_PATH=/opt/obscura/obscura \
    VMOS_CHROME_ARGS="--single-process --no-zygote --disable-gpu --renderer-process-limit=1 --disable-background-networking --disable-sync --mute-audio --hide-scrollbars --js-flags=--max-old-space-size=64" 

COPY . .

EXPOSE 3001

CMD ["node", "src/server.js"]
