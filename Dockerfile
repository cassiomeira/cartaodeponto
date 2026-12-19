# Stage 1: Build frontend
FROM node:22-alpine AS frontend-build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
RUN npm run build

# Stage 2: Production server
FROM node:22-alpine
WORKDIR /app

COPY server/package.json server/package-lock.json* ./server/
RUN cd server && npm ci --production

COPY server/ ./server/
COPY --from=frontend-build /app/dist ./dist
COPY public/models ./dist/models

EXPOSE 3000
ENV PORT=3000
ENV NODE_ENV=production
ENV TZ=America/Sao_Paulo

CMD ["node", "server/index.js"]
