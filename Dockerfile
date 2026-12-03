FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS build
WORKDIR /build
COPY package*.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY client ./client
COPY src ./src
RUN npm run build && npm prune --omit=dev
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c
RUN apk add --no-cache --upgrade \
      busybox=1.37.0-r32 \
      busybox-binsh=1.37.0-r32 \
      libcrypto3=3.5.10-r0 \
      libssl3=3.5.10-r0 \
      ssl_client=1.37.0-r32 \
      zlib=1.4-r0
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/dist ./dist
COPY src ./src
COPY package.json LICENSE NOTICE ./
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx && mkdir data && chown node:node data
USER node
EXPOSE 4280
CMD ["node","--use-env-proxy","src/server/index.ts"]
