FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY sync-api/package.json sync-api/package.json
COPY desktop-app/package.json desktop-app/package.json
COPY extensions/vscode/package.json extensions/vscode/package.json
RUN npm ci --omit=dev --workspace sync-api
COPY sync-api/src sync-api/src
COPY sync-api/migrations sync-api/migrations
USER node
EXPOSE 3000
CMD ["node", "sync-api/src/node.ts"]
