FROM node:24-bookworm-slim

WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile && pnpm --filter @mentat/web build

ENV NODE_ENV=production
EXPOSE 3000
CMD ["pnpm", "--filter", "@mentat/web", "start"]
