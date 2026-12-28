# Node runs the TypeScript directly (type stripping), so there is no build step.
FROM docker.io/library/node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM docker.io/library/node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY src/ src/
COPY --from=deps /app/node_modules/ node_modules/
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["node", "src/index.ts"]
