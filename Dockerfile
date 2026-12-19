FROM node:20-alpine
WORKDIR /app
COPY server/package.json server/package-lock.json ./server/
RUN npm ci --omit=dev --prefix server
COPY server ./server
# Listen on all interfaces; PORT (default 8080) can be overridden by the runtime environment.
ENV HOST=0.0.0.0
EXPOSE 8080
CMD ["node", "server/index.js"]
