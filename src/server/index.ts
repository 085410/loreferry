import fs from 'node:fs/promises';
import { config } from './config.ts';
import { collections, connectDatabase, mongo } from './db.ts';
import { createApp } from './app.ts';

await fs.mkdir(config.dataDirectory, { recursive: true });
await connectDatabase();
await collections.conversations.updateMany({ generating: { $exists: true } }, { $unset: { generating: '' } });
const { app, engine } = await createApp(collections);
const server = app.listen(config.port, config.host, () => console.log(`LoreFerry ${config.version} listening on ${config.publicUrl}`));
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  server.close();
  await engine.shutdown();
  await mongo.close();
  process.exit(0);
}
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
