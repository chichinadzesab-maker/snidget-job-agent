# Hosted server image. Build from the REPOSITORY ROOT (the server reuses ../src):
#   fly deploy --config server/fly.toml --dockerfile server/Dockerfile .
FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
# Root dependencies (Anthropic SDK, zod, unpdf) used by src/
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
# Server dependencies (pg)
COPY server/package.json server/package-lock.json ./server/
RUN cd server && npm ci --omit=dev --ignore-scripts
# Code and public files only (no data/, secrets/, profiles/: see .dockerignore)
COPY tsconfig.json ./
COPY src ./src
COPY site ./site
COPY supabase ./supabase
COPY server/src ./server/src
COPY server/sql ./server/sql
USER node
WORKDIR /app/server
EXPOSE 8080
CMD ["node", "--max-old-space-size=1536", "--disable-warning=ExperimentalWarning", "src/main.ts", "all"]
