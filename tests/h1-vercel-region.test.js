import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('H1: vercel.json configures Mumbai serverless function region (bom1) alongside /api rewrite', () => {
  const vercelPath = path.resolve(process.cwd(), 'vercel.json');
  const vercelConfig = JSON.parse(fs.readFileSync(vercelPath, 'utf8'));

  assert.ok(
    Array.isArray(vercelConfig.regions) && vercelConfig.regions.includes('bom1'),
    'vercel.json must specify "regions": ["bom1"] so serverless functions run in Mumbai near India users & DB'
  );
  assert.ok(
    Array.isArray(vercelConfig.rewrites) &&
      vercelConfig.rewrites.some((r) => r.source === '/api/(.*)' && r.destination === '/api/index.js'),
    'vercel.json must keep /api/(.*) rewrite to /api/index.js'
  );
});

