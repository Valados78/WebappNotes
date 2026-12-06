FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY components ./components
USER node
EXPOSE 3000
CMD ["node", "components/js/server.js"]
