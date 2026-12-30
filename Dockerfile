FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
RUN mkdir -p /app/data && chown node /app/data
USER node
VOLUME /app/data
EXPOSE 8080
CMD ["node", "node.js"]
