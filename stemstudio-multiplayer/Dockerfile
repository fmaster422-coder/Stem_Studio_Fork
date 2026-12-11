
FROM node:22.16.0

WORKDIR /app

COPY package.json package-lock.json ./

RUN npm ci --ignore-scripts --include=dev && npm ls typescript && ls -l node_modules/.bin/tsc

# Restaurer les manifestes après l'installation
COPY package.json package-lock.json ./

COPY tsconfig.json ./
COPY src ./src
COPY test ./test

RUN npm run build

ENV NODE_ENV=production

EXPOSE 10000

CMD ["node", "build/src/index.js"]
