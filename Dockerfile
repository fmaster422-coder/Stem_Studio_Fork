
FROM node:22.16.0

WORKDIR /usr/src/stemstudio

# Copier les manifestes des dépendances
COPY package.json package-lock.json ./

# Installer les dépendances, y compris TypeScript
RUN npm install --ignore-scripts --include=dev --no-audit --no-fund \
    && test -f package.json \
    && test -f node_modules/typescript/package.json \
    && test -x node_modules/.bin/tsc

# Copier les fichiers du serveur
COPY tsconfig.json ./
COPY src ./src
COPY test ./test

# Compiler et vérifier le projet
RUN npm run build

# Configuration de production
ENV NODE_ENV=production

EXPOSE 10000

# Démarrer le serveur Colyseus
CMD ["node", "build/src/index.js"]
