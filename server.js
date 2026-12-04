import express from 'express';
import proxyMiddleware from 'express-http-proxy';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const API_PORT = process.env.API_PORT || 3001;
const WEB_PORT = process.env.PORT || 3000;

console.log(`Configuring web server: WEB_PORT=${WEB_PORT}, API_PORT=${API_PORT}`);

// Health check for debugging
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Create a custom middleware to log all requests
app.use((req, res, next) => {
  console.log(`→ ${req.method} ${req.path}`);
  next();
});

// Proxy for /api/* routes - mount at root and filter by path
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) {
    console.log(`  Proxying to Python: ${req.path}`);
    proxyMiddleware(`http://127.0.0.1:${API_PORT}`)(req, res, next);
  } else {
    next();
  }
});

// Serve static files from dist
app.use(express.static(path.join(__dirname, 'dist')));

// SPA fallback - serve index.html for all non-API routes
app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

app.listen(WEB_PORT, '0.0.0.0', () => {
  console.log(`Web server running on http://0.0.0.0:${WEB_PORT}`);
});

