FROM node:24-alpine
COPY server.mjs package.json /app/
USER node
ENTRYPOINT ["node", "/app/server.mjs"]
