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
COPY --from=builder /app/server.js ./server.js

# Install Python and dependencies
RUN apk add --no-cache python3 py3-pip && \
    pip3 install --break-system-packages -r requirements.txt

EXPOSE 3001 5173

# Start both the Python API and Node web server
CMD ["sh", "-c", "python3 -m server_python & node server.js"]
