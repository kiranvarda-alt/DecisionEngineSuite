FROM node:18

# Install Python and pip with PEP 668 override
RUN apt-get update && apt-get install -y python3 python3-pip python3-venv && rm -rf /var/lib/apt/lists/*

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./
COPY .npmrc ./

# Install Node dependencies (production only via .npmrc)
RUN npm ci --omit=dev

# Copy Python requirements
COPY requirements.txt ./

# Install Python dependencies with --break-system-packages as a fallback
RUN pip3 install --break-system-packages --no-cache-dir -r requirements.txt || pip3 install --no-cache-dir -r requirements.txt

# Copy source code
COPY . .

# Build React app
RUN npm run build

# Expose port (server.js will use process.env.PORT)
EXPOSE 3000

# Start both services
CMD ["sh", "-c", "python3 -m server_python & node server.js"]
