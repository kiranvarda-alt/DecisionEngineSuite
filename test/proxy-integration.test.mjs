import express from 'express';
import proxyMiddleware from 'express-http-proxy';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_PORT = 3002;
const WEB_PORT = 3003;

let testsPassed = 0;
let testsFailed = 0;

function assert(condition, message) {
  if (condition) {
    console.log(`✓ ${message}`);
    testsPassed++;
  } else {
    console.log(`✗ FAILED: ${message}`);
    testsFailed++;
  }
}

async function runTests() {
  console.log('=== Integration Tests: API Proxy Routing ===\n');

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
  const backendServer = backend.listen(API_PORT);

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

  const frontendServer = app.listen(WEB_PORT);

  // Wait for servers to start
  await new Promise(resolve => setTimeout(resolve, 500));

  try {
    // Test 1: Proxy /api/workspaces to backend /workspaces
    console.log('Test 1: Proxy /api/workspaces to backend /workspaces');
    const res1 = await fetch(`http://127.0.0.1:${WEB_PORT}/api/workspaces`);
    assert(res1.status === 200, 'Response status is 200');
    const data1 = await res1.json();
    assert(Array.isArray(data1), 'Response is an array');
    assert(data1[0].name === 'Test Workspace', 'Workspace data returned correctly');
    console.log('');

    // Test 2: Proxy /api/applications
    console.log('Test 2: Proxy /api/applications to backend /applications');
    const res2 = await fetch(`http://127.0.0.1:${WEB_PORT}/api/applications`);
    assert(res2.status === 200, 'Response status is 200');
    const data2 = await res2.json();
    assert(Array.isArray(data2), 'Response is an array');
    assert(data2[0].name === 'Test App', 'Application data returned correctly');
    console.log('');

    // Test 3: Frontend health endpoint
    console.log('Test 3: Frontend health endpoint');
    const res3 = await fetch(`http://127.0.0.1:${WEB_PORT}/health`);
    assert(res3.status === 200, 'Response status is 200');
    const data3 = await res3.json();
    assert(data3.status === 'ok', 'Health status is ok');
    console.log('');

    // Test 4: Verify proxy strips /api prefix
    console.log('Test 4: Verify proxy correctly strips /api mount path');
    const res4 = await fetch(`http://127.0.0.1:${WEB_PORT}/api/workspaces`);
    // If proxy did NOT strip /api, Python backend would receive /api/workspaces
    // and return 404 (route not found)
    assert(res4.status === 200, 'Proxy path stripping works (got 200, not 404)');
    console.log('');

  } catch (e) {
    console.error(`✗ ERROR: ${e.message}`);
    testsFailed++;
  }

  backendServer.close();
  frontendServer.close();

  // Print summary
  console.log(`\n=== Test Summary ===`);
  console.log(`Passed: ${testsPassed}`);
  console.log(`Failed: ${testsFailed}`);
  console.log(`Total:  ${testsPassed + testsFailed}`);

  if (testsFailed === 0) {
    console.log('\n✓ All tests passed!');
    process.exit(0);
  } else {
    console.log('\n✗ Some tests failed');
    process.exit(1);
  }
}

runTests();
