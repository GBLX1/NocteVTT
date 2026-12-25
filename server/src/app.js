import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { createRouter } from './routes.js';

export function createApp({ db, config, bus }) {
  const app = express();
  if (config.trustProxy > 0) app.set('trust proxy', config.trustProxy);
  app.use(helmet());
  app.use(cors({
    origin: (origin, cb) => cb(null, !origin || config.allowedOrigins.includes(origin)),
  }));
  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.use('/api', createRouter({ db, config, bus }));

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large.' });
    console.error('[error]', err);
    res.status(500).json({ error: 'Something went wrong.' });
  });
  return app;
}
