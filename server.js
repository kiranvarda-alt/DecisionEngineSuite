import express from 'express';
import proxyMiddleware from 'express-http-proxy';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const API_PORT = process.env.API_PORT || 3001;
const WEB_PORT = process.env.PORT || 3000;

console.log(`Configuring web server: WEB_PORT=${WEB_PORT}, API_PORT=${API_PORT}`);
console.log(`Python API will be proxied from: http://127.0.0.1:${API_PORT}`);

// Health check for debugging
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Proxy API requests to Python backend with better error handling
app.use('/api', proxyMiddleware(`http://127.0.0.1:${API_PORT}`, {
  changeOrigin: true,
  logLevel: 'warn',
  proxyReqPathResolver: (req) => {
    // Reconstruct the path with /api prefix
    const path = `/api${req.url}`;
    console.log(`Proxy path: ${req.url} -> ${path}`);
    return path;
  },
  onError: (err, req, res) => {
    console.error(`Proxy error for ${req.method} ${req.path}:`, err.message);
    res.status(503).json({ error: 'API server is not responding', details: err.message });
  },
  onProxyRes: (proxyRes, req, res) => {
    console.log(`Proxy response: ${req.method} ${req.path} -> ${proxyRes.statusCode}`);
  }
}));

// Serve static files from dist
app.use(express.static(path.join(__dirname, 'dist')));

// SPA fallback - serve index.html for all non-API routes
app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

app.listen(WEB_PORT, '0.0.0.0', () => {
  console.log(`Web server running on http://0.0.0.0:${WEB_PORT}`);
});

