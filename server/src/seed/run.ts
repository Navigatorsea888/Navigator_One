// `npm run seed` — creates the schema and loads reference + demo data into an empty database.
import path from 'node:path';
import { config } from '../config.ts';
import { openDb } from '../db/adapter.ts';
import { migrate } from '../db/migrate.ts';
import '../modules/index.ts';
import { seedDemo } from './demo.ts';
import { seedReference } from './reference.ts';

const db = await openDb({ url: config.databaseUrl || undefined, dataDir: path.join(config.dataDir, 'pgdata') });
await migrate(db);
if (await seedReference(db)) { if (process.env.SEED_DEMO !== 'false') await seedDemo(db); console.log('Database seeded.'); }
else console.log('Database already has data — nothing done.');
await db.close();
