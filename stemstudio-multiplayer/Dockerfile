
FROM node:22.16.0

WORKDIR /usr/src/stemstudio

COPY package.json package-lock.json ./

RUN npm ci --ignore-scripts --include=dev

COPY tsconfig.json ./
COPY src ./src
COPY test ./test

RUN node -e "const fs=require('node:fs'); for (const p of ['node_modules/typescript/package.json','node_modules/typescript/bin/tsc','node_modules/.bin/tsc']) console.log(p, fs.existsSync(p))" && npm config get bin-links && npm config get omit && npm run build

ENV NODE_ENV=production

EXPOSE 10000

CMD ["node", "build/src/index.js"]
