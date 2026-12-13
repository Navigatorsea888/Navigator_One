// Importing this file registers every entity and attaches the service hooks.
import './admin.ts';
import './masters.ts';
import './sales.ts';
import './operations.ts';
import './logistics.ts';
import './finance.ts';
import './hr.ts';
import { finishFoundation } from './entities.ts';
import { extend } from '../core/meta.ts';
import { finishPlatform } from './platform.ts';
import './sales-ext.ts';
import './freight-ext.ts';
import './customs-ext.ts';
import './accounts-ext.ts';
import './country-packs.ts'; // before the finance rules: it chooses the tax code they then price
import '../services/finance.service.ts';
import '../services/operations.service.ts';
import '../services/sales.service.ts';
import '../services/crm.service.ts';
import '../services/automation.ts';
import '../services/sales-ext.service.ts';
import '../services/freight-ext.service.ts';
import '../services/customs-ext.service.ts';
import '../services/accounts-ext.service.ts';
import '../print/more-documents.ts';
import '../print/bilingual.ts';
import './approvals.ts';
import './security.ts';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Department modules: every file in modules/ext/ is loaded, in name order. Each registers its own objects, menus,
// dashboards, routes, jobs and demo data (see core/registry.ts), so adding a department touches no shared file.
// EXT_ONLY=fleet,hsse loads just those (a testing aid while one module is being worked on).
const extDir = fileURLToPath(new URL('./ext/', import.meta.url));
const only = process.env.EXT_ONLY === undefined ? null : process.env.EXT_ONLY.split(',').map((s) => s.trim()).filter(Boolean);
if (fs.existsSync(extDir)) {
  for (const f of fs.readdirSync(extDir).filter((x) => /^[\w-]+\.ts$/.test(x)).sort()) {
    const name = f.replace(/\.ts$/, '');
    if (only && !only.includes(name)) continue;
    await import(`./ext/${name}.ts`);
  }
}

// screens that offer "Read from document": a pasted email, a PDF or a scan is read into a new record
for (const key of ['lead', 'enquiry', 'quotation', 'shipment', 'invoice', 'customs_declaration', 'organization']) extend(key, { capture: true });
finishFoundation();
finishPlatform();
