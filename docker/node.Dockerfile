# Оракул і API: один образ, різні команди запуску в docker-compose.yml.
FROM node:22-slim
WORKDIR /app
COPY docker/node-services.package.json package.json
RUN npm install --omit=dev --no-audit --no-fund
COPY abi abi
COPY oracle oracle
COPY api api
# спільний код сховища файлів із ЛР 2 (його імпортують і оракул, і API)
COPY scripts/lib/storage.ts scripts/lib/storage.ts
# список паспортів, доданих під час роботи (API пише, оракул читає)
COPY scripts/lib/runtimePassports.ts scripts/lib/runtimePassports.ts
ENV NODE_ENV=production
