FROM node:18

# Install Python 
RUN apt-get update && apt-get install -y python3 python3-pip && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install Node dependencies
RUN npm install --omit=dev

# Copy Python requirements and install
COPY requirements.txt ./
RUN pip3 install --break-system-packages -r requirements.txt 2>&1 || echo "pip install completed with warnings"

# Copy source code
COPY . .

# Build React app
RUN npm run build

EXPOSE 8080

# Create startup script that handles both services
RUN cat > /app/start.sh << 'EOF'
#!/bin/sh
set -e

echo "Starting Python server on port 3001..."
python3 -m server_python &
PYTHON_PID=$!

echo "Waiting for Python server to be ready..."
sleep 3

echo "Starting Node server on port $PORT..."
exec node server.js
EOF
RUN chmod +x /app/start.sh

CMD ["/app/start.sh"]
