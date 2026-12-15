# The deploy target builds this image; nothing else about the app changes.
#
# Node 24 because the server is TypeScript run directly (`node server.ts`) and type
# stripping needs 22.18+. There is no build step for the server: `dist/` is already
# in the repository, because the client build needs several GB of heap and the hosts
# we can afford give 256-512 MB.
FROM node:24-alpine

WORKDIR /app

# Runtime packages only. `--ignore-scripts` because nothing here has a postinstall
# worth trusting at image build time.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY server.ts ./
COPY dist ./dist

# The leaderboard state file is written here. The base image owns /app as root and the
# server runs unprivileged, so without this the first write fails and the leaderboard
# silently falls back to memory only. Created before USER, so it is owned by node.
RUN mkdir -p /app/data && chown node:node /app/data
ENV DATA_DIR=/app/data

ENV NODE_ENV=production
# The host chooses the port; 8080 is the default several of them expect.
ENV PORT=8080
EXPOSE 8080

# Runs as the unprivileged user the base image already provides.
USER node

CMD ["node", "server.ts"]
