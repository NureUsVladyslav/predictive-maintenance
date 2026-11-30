# Локальний вузол Hardhat і одноразове розгортання контрактів (профіль "local" у docker-compose.yml).
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY hardhat.config.ts tsconfig.json ./
COPY contracts contracts
COPY scripts scripts
# компіляція під час збирання образу (компілятор Solidity завантажується один раз)
RUN npx hardhat build
