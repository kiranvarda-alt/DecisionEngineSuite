FROM node:18

# Install Python and pip
RUN apt-get update && apt-get install -y python3 python3-pip python3-venv && rm -rf /var/lib/apt/lists/*

# Create and activate virtual environment
RUN python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

# Upgrade pip, setuptools, and wheel in the venv
RUN /opt/venv/bin/pip install --upgrade pip setuptools wheel

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./
COPY .npmrc ./

# Install Node dependencies (production only via .npmrc)
RUN npm ci --omit=dev

# Copy Python requirements
COPY requirements.txt ./

# Install Python dependencies (using venv explicitly)
RUN /opt/venv/bin/pip install --no-cache-dir -r requirements.txt

# Copy source code
COPY . .

# Build React app
RUN npm run build

# Expose port (server.js will use process.env.PORT)
EXPOSE 3000

# Start both services
CMD ["sh", "-c", "/opt/venv/bin/python3 -m server_python & node server.js"]
