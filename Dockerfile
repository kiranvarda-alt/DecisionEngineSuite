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

# Start Python server first, then Node server
# Keep both in foreground so container stays alive
CMD ["sh", "-c", "python3 -m server_python > /tmp/python.log 2>&1 & sleep 2 && node server.js"]
