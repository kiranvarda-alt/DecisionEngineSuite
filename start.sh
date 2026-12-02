#!/bin/sh
set -e

echo "Building Vite app..."
npm run build

echo "Starting Python API server..."
python3 -m server_python &
API_PID=$!

echo "Starting Node web server..."
node server.js &
WEB_PID=$!

# Wait for both processes
wait $API_PID $WEB_PID
