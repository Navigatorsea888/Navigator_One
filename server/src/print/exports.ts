// Data files a record can be downloaded as (EDI messages, filing data, accounting exports). Each is registered by the
// service that knows the format, next to the DocMeta entry (download: true) that puts it in the record's Print menu.
import type { Ctx } from '../core/meta.ts';

export interface ExportFile { filename: string; mime: string; body: string }
type Maker = (ctx: Ctx, id: number) => Promise<ExportFile>;
const makers = new Map<string, Maker>();
export const registerExport = (entity: string, doc: string, make: Maker) => { makers.set(`${entity}/${doc}`, make); };
export const exportMaker = (entity: string, doc: string) => makers.get(`${entity}/${doc}`);
