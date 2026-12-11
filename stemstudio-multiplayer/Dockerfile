
FROM node:22.16.0

WORKDIR /usr/src/stemstudio

COPY package.json package-lock.json ./

RUN npm ci --ignore-scripts --include=dev

COPY tsconfig.json ./
COPY src ./src
COPY test ./test

RUN test -x node_modules/.bin/tsc && npm run build

ENV NODE_ENV=production

EXPOSE 10000

CMD ["node", "build/src/index.js"]
