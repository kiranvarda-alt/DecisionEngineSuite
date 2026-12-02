FROM node:18-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN npm install

COPY . .
RUN npm run build

FROM node:18-alpine

WORKDIR /app

# Copy built assets
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/server_python ./server_python
COPY --from=builder /app/requirements.txt ./requirements.txt

# Install Python and dependencies
RUN apk add --no-cache python3 py3-pip && \
    pip3 install --break-system-packages -r requirements.txt

EXPOSE 3001 5173

# Serve the dist folder and run the API server
CMD ["sh", "-c", "npx http-server dist -p 5173 --cors & npm run server"]
