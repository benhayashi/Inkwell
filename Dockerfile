FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY lib/ ./lib/
COPY public/ ./public/
COPY server.js index.html LICENSE ./
ENV INKWELL_HOST=0.0.0.0 INKWELL_BOOKS=/data/books PORT=4321 OLLAMA_HOST=http://host.docker.internal:11434
USER node
EXPOSE 4321
CMD ["node", "server.js"]
