FROM node:24-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    WECOLAB_SECURE_COOKIES=true \
    WECOLAB_DATA_DIR=/tmp/wecolab

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
COPY scripts ./scripts

USER node
EXPOSE 8080
CMD ["node", "src/server.js"]
