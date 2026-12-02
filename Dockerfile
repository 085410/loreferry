FROM node:24.16.0-alpine AS build
WORKDIR /build
COPY package*.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY client ./client
COPY src ./src
RUN npm run build && npm prune --omit=dev
FROM node:24.16.0-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/dist ./dist
COPY src ./src
COPY package.json LICENSE NOTICE ./
RUN mkdir data && chown node:node data
USER node
EXPOSE 4280
CMD ["node","--use-env-proxy","src/server/index.ts"]
