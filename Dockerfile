FROM node:24-bookworm-slim

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable
COPY . .
ARG MENTAT_SOURCE_URL=https://github.com/lodebla/mentat
ARG MENTAT_SOURCE_COMMIT=unknown
RUN MENTAT_SOURCE_URL="$MENTAT_SOURCE_URL" MENTAT_SOURCE_COMMIT="$MENTAT_SOURCE_COMMIT" \
    node -e "const fs=require('fs'); const p=require('./package.json'); fs.writeFileSync('build-info.json', JSON.stringify({repositoryUrl:process.env.MENTAT_SOURCE_URL,commit:process.env.MENTAT_SOURCE_COMMIT,version:p.version})+'\\n')"
RUN pnpm install --frozen-lockfile && pnpm --filter @mentat/web build

ENV NODE_ENV=production
EXPOSE 3000
CMD ["pnpm", "--filter", "@mentat/web", "start"]
