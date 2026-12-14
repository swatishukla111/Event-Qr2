import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { ensureDefaultEvent, getDb, getEnvSecretStrict } from './src/server/db.ts';
import { restoreCloudOnStartup } from './src/server/cloudBackup.ts';
import { registerAppRoutes } from './src/server/routes.ts';
import { reconcileSheetsAfterStartup, startSheetsBackgroundPoller } from './src/server/sheets.ts';
import { getPublicBaseUrl, startBackgroundWorkers } from './src/server/workers.ts';

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '15mb' }));

  const port = Number(process.env['PORT'] || 3000);
  const db = getDb();

  const passIdSecret = getEnvSecretStrict('PASS_ID_SECRET');
  const webhookToken = getEnvSecretStrict('WEBHOOK_TOKEN');
  const missingSecrets: string[] = [];
  if (!passIdSecret) missingSecrets.push('PASS_ID_SECRET');
  if (!webhookToken) missingSecrets.push('WEBHOOK_TOKEN');

  if (missingSecrets.length > 0) {
    console.error(
      `[CONFIGURATION ERROR] Missing required environment secret(s): ${missingSecrets.join(', ')}. ` +
        'Set them in your environment settings (.env or Cloud Run variables). New Pass ID allocation and webhook ingestion will be blocked until configured.',
    );
  }

  // Restore any registered server cloud backup before registering live endpoints or background workers
  await restoreCloudOnStartup(db);
  ensureDefaultEvent(db);
  await reconcileSheetsAfterStartup(db, passIdSecret);

  registerAppRoutes(app, db, {
    passIdSecret,
    webhookToken,
    localPort: port,
    requireFirebaseAuth: true,
    enforceAllowlist: true,
  });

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
