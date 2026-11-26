# Build from the repository root (the gateway also serves the frontend):
#   docker build -f services/gateway/Dockerfile .
FROM node:22-alpine
WORKDIR /app
COPY services/gateway/package.json .
RUN npm install --omit=dev
COPY services/gateway/src ./src
COPY frontend ./public
ENV PORT=8080 FRONTEND_DIR=/app/public
EXPOSE 8080
CMD ["node", "src/server.js"]
