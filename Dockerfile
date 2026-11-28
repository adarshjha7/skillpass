# One recipe, one image per service: `docker build --build-arg SERVICE=batch .`
# Every service image is built and deployed independently; they only share the dependency layer cache.

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/common/package.json packages/common/
COPY services/identity/package.json services/identity/
COPY services/batch/package.json services/batch/
COPY services/workflow/package.json services/workflow/
COPY services/certificate/package.json services/certificate/
COPY services/notification/package.json services/notification/
COPY services/verification/package.json services/verification/
COPY services/activity/package.json services/activity/
COPY services/mock-providers/package.json services/mock-providers/
COPY web/package.json web/
COPY tests/package.json tests/
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM deps AS build
ARG SERVICE
COPY packages/common packages/common
COPY services/${SERVICE} services/${SERVICE}
RUN npm run build -w packages/common && npm run build -w services/${SERVICE} && npm prune --omit=dev --ignore-scripts

FROM node:22-alpine AS runtime
ARG SERVICE
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/common/package.json packages/common/package.json
COPY --from=build /app/packages/common/dist packages/common/dist
COPY --from=build /app/services/${SERVICE}/package.json services/${SERVICE}/package.json
COPY --from=build /app/services/${SERVICE}/dist services/${SERVICE}/dist
COPY --from=build /app/services/${SERVICE}/drizzle* services/${SERVICE}/drizzle/
WORKDIR /app/services/${SERVICE}
USER node
CMD ["node", "dist/main.js"]

# Test runner / demo seeder image (used by the one-shot `seed` service and CI)
FROM deps AS tests
COPY packages/common packages/common
COPY tests tests
RUN npm run build -w packages/common
WORKDIR /app/tests
CMD ["npx", "tsx", "src/seed.ts"]
