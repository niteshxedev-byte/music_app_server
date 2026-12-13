FROM node:22-slim

WORKDIR /app

ENV NODE_ENV=production
# Match ENV PORT and EXPOSE
ENV PORT=5151

# Install dependencies first for better layer caching
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy backend source with proper ownership in a single layer
COPY --chown=node:node . .

# Run as non-root user
USER node

EXPOSE 5151

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const p=process.env.PORT||5151;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Replace with your actual entry file (e.g., src/index.js or server.js)
CMD ["node", "server.js"]
