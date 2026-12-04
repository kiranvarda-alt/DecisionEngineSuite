FROM node:18

# Install Python and build dependencies
RUN apt-get update && apt-get install -y \
    python3 python3-pip python3-dev \
    build-essential git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install Node dependencies
RUN npm install --omit=dev

# Copy Python requirements and install
COPY requirements.txt ./
RUN pip3 install --break-system-packages --upgrade pip setuptools wheel && \
    pip3 install --break-system-packages -r requirements.txt

# Copy source code
COPY . .

# Ensure data directory exists
RUN mkdir -p data

# Build React app
RUN npm run build

EXPOSE 8080

# Create startup script that handles both services
RUN cat > /app/start.sh << 'EOF'
#!/bin/sh
set -e

echo "=== Starting application ==="
echo "Current directory: $(pwd)"
echo "Files present:"
ls -la

echo ""
echo "Starting Python server on port 3001..."
python3 -m server_python 2>&1 &
PYTHON_PID=$!

echo "Python server PID: $PYTHON_PID"
echo "Waiting 4 seconds for Python server to initialize..."
sleep 4

echo "Checking if Python server is running..."
if ! kill -0 $PYTHON_PID 2>/dev/null; then
  echo "ERROR: Python server failed to start!"
  exit 1
fi

echo "Starting Node server on port $PORT..."
exec node server.js
EOF
RUN chmod +x /app/start.sh

CMD ["/app/start.sh"]
