import express from 'express';
import proxyMiddleware from 'express-http-proxy';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const API_PORT = process.env.API_PORT || 3001;
const WEB_PORT = process.env.PORT || 3000;

console.log(`Configuring web server: WEB_PORT=${WEB_PORT}, API_PORT=${API_PORT}`);

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Proxy /api/* routes BEFORE static files
// When mounted at /api, express-http-proxy strips the mount path before forwarding,
// so /api/workspaces becomes /workspaces at the Python server.
// Python routes are therefore registered WITHOUT the /api prefix.
app.use('/api', proxyMiddleware(`http://127.0.0.1:${API_PORT}`, {
  changeOrigin: true,
}));

// Then serve static files
app.use(express.static(path.join(__dirname, 'dist')));

// Finally, SPA fallback for non-API, non-static routes
app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

app.listen(WEB_PORT, '0.0.0.0', () => {
  console.log(`Web server running on http://0.0.0.0:${WEB_PORT}`);
});

