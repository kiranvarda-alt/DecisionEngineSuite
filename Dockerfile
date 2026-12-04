FROM node:18

# Install Python 
RUN apt-get update && apt-get install -y python3 python3-pip && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy all files first
COPY . .

# Install Node dependencies
RUN npm install --omit=dev

# Install Python dependencies - try with break-system-packages first
RUN pip3 install --break-system-packages --no-cache-dir -r requirements.txt || pip3 install --no-cache-dir -r requirements.txt || true

# Build React app
RUN npm run build || true

EXPOSE 3000

CMD ["sh", "-c", "python3 -m server_python & node server.js"]
