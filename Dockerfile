# syntax=docker/dockerfile:1
# TVNOW Viewer — Node 26 runtime on Alpine (small image, no build tools needed:
# express + qrcode are pure JavaScript, nothing compiles).

FROM node:26-alpine

# Install deps first so they cache independently of source changes
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# App source
COPY server.js ./
COPY public ./public

ENV NODE_ENV=production \
    PORT=3000

# Run as the non-root user shipped with the official Node images
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
