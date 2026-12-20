# syntax=docker/dockerfile:1

# Dependencies are installed before the source is copied so that the install
# layer stays cached across code changes.
FROM node:22-bookworm-slim AS base
WORKDIR /app
COPY package.json yarn.lock ./

# --- development: full dependency set, hot reload through tsx watch ---------
FROM base AS dev
ENV NODE_ENV=development
RUN yarn install --frozen-lockfile
COPY . .
EXPOSE 5000
CMD ["yarn", "dev"]

# --- build: type check and compile src/ to dist/ ----------------------------
# A type error fails the image build.
FROM base AS build
RUN yarn install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN yarn build

# --- production (default target): runtime dependencies and dist/ only ------
FROM base AS prod
ENV NODE_ENV=production
RUN yarn install --frozen-lockfile --production && yarn cache clean
COPY . .
COPY --from=build /app/dist ./dist
EXPOSE 5000
CMD ["yarn", "start"]
