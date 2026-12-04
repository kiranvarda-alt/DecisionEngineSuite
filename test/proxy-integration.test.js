import express from 'express';
import proxyMiddleware from 'express-http-proxy';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('Proxy Integration Tests', () => {
  let backendServer;
  let frontendServer;
  const API_PORT = 3002;
  const WEB_PORT = 3003;

  before((done) => {
    // Start mock Python backend
    const backend = express();
    backend.get('/workspaces', (req, res) => {
      res.json([
        { id: 1, name: "Test Workspace", createdAt: "2024-01-01", updatedAt: "2024-01-01" }
      ]);
    });
    backend.get('/applications', (req, res) => {
      res.json([
        { id: 1, name: "Test App", workspaceId: 1 }
      ]);
    });
    backend.get('/health', (req, res) => {
      res.json({ status: 'ok' });
    });
    backendServer = backend.listen(API_PORT);

    // Start frontend proxy server
    const app = express();
    app.get('/health', (req, res) => {
      res.json({ status: 'ok', timestamp: new Date().toISOString() });
    });

    // CRITICAL: Proxy middleware BEFORE static files
    app.use('/api', proxyMiddleware(`http://127.0.0.1:${API_PORT}`, {
      changeOrigin: true,
    }));

    app.use(express.static(path.join(__dirname, '..', 'dist')));
    app.use((req, res) => {
      res.sendFile(path.join(__dirname, '..', 'dist', 'index.html'));
    });

    frontendServer = app.listen(WEB_PORT, done);
  });

  after((done) => {
    backendServer.close(() => {
      frontendServer.close(done);
    });
  });

  it('should proxy /api/workspaces to backend /workspaces', async () => {
    const res = await fetch(`http://127.0.0.1:${WEB_PORT}/api/workspaces`);
    expect(res.status).to.equal(200);
    const data = await res.json();
    expect(data).to.be.an('array');
    expect(data[0].name).to.equal('Test Workspace');
  });

  it('should proxy /api/applications to backend /applications', async () => {
    const res = await fetch(`http://127.0.0.1:${WEB_PORT}/api/applications`);
    expect(res.status).to.equal(200);
    const data = await res.json();
    expect(data).to.be.an('array');
    expect(data[0].name).to.equal('Test App');
  });

  it('should handle health check on frontend', async () => {
    const res = await fetch(`http://127.0.0.1:${WEB_PORT}/health`);
    expect(res.status).to.equal(200);
    const data = await res.json();
    expect(data.status).to.equal('ok');
  });

  it('should NOT double-prefix API paths', async () => {
    // The backend should receive /workspaces, not /api/workspaces
    // This test verifies the proxy strips the mount path correctly
    const res = await fetch(`http://127.0.0.1:${WEB_PORT}/api/workspaces`);
    const data = await res.json();
    // If proxy had NOT stripped /api, Python would return 404
    expect(res.status).to.equal(200);
  });
});
