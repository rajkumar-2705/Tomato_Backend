FROM node:24-alpine

WORKDIR /app

# Install production dependencies using lockfile
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy application source, database migrations, and scripts
COPY src ./src
COPY database ./database
COPY scripts ./scripts

ENV NODE_ENV=production
EXPOSE 5000

CMD ["npm", "start"]
