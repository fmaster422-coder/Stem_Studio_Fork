
FROM node:22.16.0

WORKDIR /app

COPY package.json package-lock.json ./
RUN pwd && ls -la /app && cat /app/package.json && npm ci

COPY tsconfig.json ./
COPY src ./src
COPY test ./test

RUN npm run build

ENV NODE_ENV=production

EXPOSE 10000

CMD ["node", "build/src/index.js"]
