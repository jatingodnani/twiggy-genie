FROM node:22-slim

WORKDIR /app

# OpenSSL is required by Prisma query engine
RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*

# Copy seed dataset (keep exact relative path ../../../data from apps/api/prisma/seed.ts)
COPY data ./data

# Copy API package manifests and install dependencies
COPY apps/api/package*.json ./apps/api/
COPY apps/api/prisma ./apps/api/prisma

WORKDIR /app/apps/api
RUN npm ci

# Generate Prisma Client
RUN npx prisma generate

# Copy source, config, and static Genie Web UI
COPY apps/api/tsconfig.json ./
COPY apps/api/src ./src
COPY apps/api/public ./public

# Build TypeScript
RUN npm run build

ENV NODE_ENV=production
ENV PORT=4000
ENV DATABASE_URL="file:./dev.db"

EXPOSE 4000

# Push schema, seed idempotently (R001..R120, D0001..D3000), and start server
CMD ["sh", "-c", "npx prisma db push --skip-generate && npx tsx prisma/seed.ts && node dist/index.js"]
