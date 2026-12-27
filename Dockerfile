FROM node:22-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/benhayashi/Inkwell" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.description="Inkwell local writing and manuscript review studio"
WORKDIR /app
RUN mkdir -p /data/books && chown -R node:node /data
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY lib/ ./lib/
COPY public/ ./public/
COPY server.js index.html LICENSE ./
ENV INKWELL_HOST=0.0.0.0 INKWELL_BOOKS=/data/books PORT=4321 OLLAMA_HOST=http://host.docker.internal:11434
USER node
EXPOSE 4321
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:4321/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "server.js"]
