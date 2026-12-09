# UNVERIFIED (see docker-compose.yml). One development image for every service: the services run
# their TypeScript sources with tsx, exactly as `pnpm dev` does on the host. A production image
# would compile each service separately and run as a non-root user with only its own dependencies.
FROM node:22-bookworm-slim
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY services ./services
COPY apps ./apps
COPY db ./db
COPY scripts ./scripts
RUN pnpm install --frozen-lockfile
USER node
