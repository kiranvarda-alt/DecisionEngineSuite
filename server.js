import express from 'express';
import { createProxyMiddleware } from 'express-http-proxy';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const API_PORT = process.env.API_PORT || 3001;
const WEB_PORT = process.env.PORT || 5173;

console.log(`Configuring web server: WEB_PORT=${WEB_PORT}, API_PORT=${API_PORT}`);

// Proxy API requests to Python backend
app.use('/api', createProxyMiddleware({
  target: `http://localhost:${API_PORT}`,
  changeOrigin: true,
  logLevel: 'warn'
}));

// Serve static files from dist
app.use(express.static(path.join(__dirname, 'dist')));

// SPA fallback - serve index.html for all non-API routes
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

app.listen(WEB_PORT, '0.0.0.0', () => {
  console.log(`Web server running on http://0.0.0.0:${WEB_PORT}`);
});

