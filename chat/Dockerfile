FROM node:24-alpine AS build
WORKDIR /opt/chat
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-alpine
WORKDIR /opt/chat
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY --from=build /opt/chat/node_modules ./node_modules/
COPY --from=build /opt/chat/dist ./dist/
COPY package.json server.mjs artifact-builder.mjs workspace.js ./
RUN mkdir /data && chown node:node /data
USER node
CMD ["node", "server.mjs"]
