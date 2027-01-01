FROM node:24-bookworm-slim

WORKDIR /app
# F24: `mentat dump` and `mentat restore` use pg_dump/pg_restore of the same major version as the compose database (17, from PGDG).
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl \
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install -y --no-install-recommends postgresql-client-17 tesseract-ocr tesseract-ocr-ita tesseract-ocr-eng \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable
COPY . .
ARG MENTAT_SOURCE_URL=https://github.com/lodebla/mentat
ARG MENTAT_SOURCE_COMMIT=unknown
RUN MENTAT_SOURCE_URL="$MENTAT_SOURCE_URL" MENTAT_SOURCE_COMMIT="$MENTAT_SOURCE_COMMIT" \
    node -e "const fs=require('fs'); const p=require('./package.json'); fs.writeFileSync('build-info.json', JSON.stringify({repositoryUrl:process.env.MENTAT_SOURCE_URL,commit:process.env.MENTAT_SOURCE_COMMIT,version:p.version})+'\\n')"
RUN pnpm install --frozen-lockfile \
    && pnpm --filter @mentat/worker exec playwright install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* \
    && pnpm --filter @mentat/web build

ENV NODE_ENV=production
# `pnpm --filter` starts web and worker in their package directory: the default relative `build-info.json` is not found from there.
ENV MENTAT_BUILD_INFO_FILE=/app/build-info.json
EXPOSE 3000 3001
CMD ["pnpm", "--filter", "@mentat/web", "start"]
