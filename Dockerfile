FROM node:18

# Install Python and pip
RUN apt-get update && apt-get install -y python3 python3-pip && rm -rf /var/lib/apt/lists/*

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./
COPY .npmrc ./

# Install Node dependencies (production only via .npmrc)
RUN npm ci --omit=dev

# Copy Python requirements
COPY requirements.txt ./

# Install Python dependencies
RUN pip3 install --no-cache-dir -r requirements.txt

# Copy source code
COPY . .

# Build React app
RUN npm run build

# Expose port (server.js will use process.env.PORT)
EXPOSE 3000

# Start both services
CMD ["sh", "-c", "python3 -m server_python & node server.js"]
