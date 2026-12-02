FROM node:18-alpine

# Install Python and pip
RUN apk add --no-cache python3 py3-pip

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
RUN pip3 install -r requirements.txt

# Copy source code
COPY . .

# Build React app
RUN npm run build

# Expose port (server.js will use process.env.PORT)
EXPOSE 3000

# Start both services
CMD ["sh", "-c", "python3 -m server_python & node server.js"]
