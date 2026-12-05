# Money WhatsApp multi-session server — Node 20, production.
# No secrets are baked into this image; everything comes from env vars
# set on the hosting platform (Koyeb: Service > Settings > Environment variables).
FROM node:20-slim

WORKDIR /app

# Install dependencies first (better layer caching).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY src ./src

# Writable data dir for the file-store fallback (used only when
# Firestore is not configured). Owned by the non-root user.
RUN mkdir -p /app/data && chown -R node:node /app

# Non-root user (Koyeb runs containers as non-root by default, but be explicit).
USER node

# Koyeb sets PORT itself (default 8000). The server reads process.env.PORT.
ENV NODE_ENV=production
EXPOSE 8000

CMD ["node", "src/index.js"]
