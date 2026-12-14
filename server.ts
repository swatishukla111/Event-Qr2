import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { ensureDefaultEvent, getDb, getOrCreateSecret } from './src/server/db.ts';
import { registerAppRoutes } from './src/server/routes.ts';
import { startSheetsBackgroundPoller } from './src/server/sheets.ts';
import { getPublicBaseUrl, startBackgroundWorkers } from './src/server/workers.ts';

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '15mb' }));

  const port = Number(process.env['PORT'] || 3000);
  const db = getDb();
  const passIdSecret = getOrCreateSecret(db, 'pass_id_secret', 'PASS_ID_SECRET', 32);
  const webhookToken = getOrCreateSecret(db, 'webhook_token', 'WEBHOOK_TOKEN', 24);
  ensureDefaultEvent(db);

  registerAppRoutes(app, db, { passIdSecret, webhookToken, localPort: port, requireFirebaseAuth: true });

  startBackgroundWorkers(db, () => getPublicBaseUrl());
  startSheetsBackgroundPoller(db, passIdSecret);

  if (process.env['NODE_ENV'] !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('App build not found');
      }
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`SSO Events server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
