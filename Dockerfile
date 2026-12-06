FROM node:22-bookworm-slim AS build
WORKDIR /usr/app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim AS production-dependencies
WORKDIR /usr/app
COPY package*.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
WORKDIR /usr/app
ENV NODE_ENV=prod
RUN npm install --global pm2 && npm cache clean --force
COPY package*.json newrelic.cjs ./
COPY --from=production-dependencies /usr/app/node_modules ./node_modules
COPY --from=build /usr/app/dist ./dist
COPY assets ./assets
COPY uploads/.gitkeep ./uploads/.gitkeep
EXPOSE 4000
CMD ["pm2-runtime", "start", "./dist/app.js"]
