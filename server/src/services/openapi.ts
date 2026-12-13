// A description of the HTTP API in OpenAPI 3 form, produced from the same metadata the screens are drawn from,
// so it always matches what this installation actually offers (including what the caller is allowed to see).
import { APP_NAME } from '../../../shared/brand.ts';
import type { FieldMeta, SessionUser } from '../../../shared/types.ts';
import { LEVEL, permLevel } from '../core/crud.ts';
import { allEntities, entity, type Entity } from '../core/meta.ts';

const prop = (f: FieldMeta): any => {
  const base: any = { description: [f.label, f.help].filter(Boolean).join(' - ') };
  switch (f.type) {
    case 'int': return { ...base, type: 'integer' };
    case 'ref': return { ...base, type: 'integer', description: `${base.description} (id of a ${f.ref} record)` };
    case 'number': case 'money': return { ...base, type: 'number' };
    case 'bool': return { ...base, type: 'boolean' };
    case 'date': return { ...base, type: 'string', format: 'date' };
    case 'datetime': return { ...base, type: 'string', format: 'date-time' };
    case 'enum': return { ...base, type: 'string', enum: f.options };
    case 'json': return { ...base };
    default: return { ...base, type: 'string' };
  }
};
const schema = (e: Entity): any => ({
  type: 'object',
  required: e.fields.filter((f) => f.required && !f.readOnly).map((f) => f.name),
  properties: {
    id: { type: 'integer', readOnly: true }, version: { type: 'integer', description: 'Send back the value you read to refuse the save if someone else changed the record meanwhile' },
    ...Object.fromEntries(e.fields.filter((f) => !f.secret && !f.hidden).map((f) => [f.name, { ...prop(f), ...(f.readOnly || f.formula || f.agg ? { readOnly: true } : {}) }])),
    ...(e.children?.length ? { children: { type: 'object', properties: Object.fromEntries(e.children.map((c) => [c.name, { type: 'array', description: c.label, items: { $ref: `#/components/schemas/${c.entity}` } }])) } } : {}),
  },
});

export function openApi(user: SessionUser, baseUrl: string) {
  const seen = allEntities().filter((e) => !e.isChild && permLevel(user, e) >= LEVEL.read);
  const kids = new Set(seen.flatMap((e) => (e.children ?? []).map((c) => c.entity)));
  const paths: Record<string, any> = {};
  const ok = (ref?: string) => ({ 200: { description: 'OK', ...(ref ? { content: { 'application/json': { schema: { $ref: `#/components/schemas/${ref}` } } } } : {}) } });
  const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'integer' } };
  for (const e of seen) {
    const tag = e.plural;
    const body = { required: true, content: { 'application/json': { schema: { $ref: `#/components/schemas/${e.key}` } } } };
    paths[`/api/e/${e.key}`] = {
      get: { tags: [tag], summary: `List ${e.plural.toLowerCase()}`, parameters: [
        { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Text search' }, { name: 'page', in: 'query', schema: { type: 'integer' } }, { name: 'size', in: 'query', schema: { type: 'integer', maximum: 500 } },
        { name: 'sort', in: 'query', schema: { type: 'string' }, description: 'field:asc or field:desc' },
        { name: 'f.<field>[__op]', in: 'query', schema: { type: 'string' }, description: 'Filter. Operators: eq (default), ne, gt, gte, lt, lte, like, in. Example: f.status__in=Booked,In Transit' },
      ], responses: { 200: { description: 'rows, total and column sums' } } },
      ...(!e.readOnly && !e.singleton ? { post: { tags: [tag], summary: `Create a ${e.label.toLowerCase()}`, requestBody: body, responses: { 201: { description: 'Created' } } } } : {}),
    };
    paths[`/api/e/${e.key}/{id}`] = {
      get: { tags: [tag], summary: `Read one ${e.label.toLowerCase()} with its lines`, parameters: [idParam], responses: ok(e.key) },
      ...(!e.readOnly ? { put: { tags: [tag], summary: `Change a ${e.label.toLowerCase()} (send only the fields that change)`, parameters: [idParam], requestBody: body, responses: ok(e.key) } } : {}),
      ...(!e.readOnly && !e.singleton ? { delete: { tags: [tag], summary: `Delete a ${e.label.toLowerCase()}`, parameters: [idParam], responses: ok() } } : {}),
    };
    for (const a of e.actions ?? []) paths[`/api/e/${e.key}/{id}/action/${a.key}`] = { post: { tags: [tag], summary: `${a.label}${a.to ? ` (status becomes ${a.to})` : ''}`, parameters: [idParam], responses: ok() } };
  }
  paths['/api/tracking-events'] = { post: { tags: ['Tracking'], summary: 'Report a container or shipment event from a carrier or tracking provider', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['event'], properties: {
    container_no: { type: 'string' }, reference: { type: 'string', description: 'Job, booking, HBL / HAWB or MBL / MAWB number' }, event: { type: 'string', description: 'e.g. Gate In, Loaded on Vessel, Departed, Arrived, Discharged, Gate Out, Delivered, Empty Returned' },
    location: { type: 'string' }, at: { type: 'string', format: 'date-time' }, vessel: { type: 'string' }, voyage: { type: 'string' },
  } } } } }, responses: ok() } };
  paths['/api/reports/{key}'] = { get: { tags: ['Reports'], summary: 'Run a report (see /api/reports for keys and parameters)', parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string' } }], responses: ok() } };
  return {
    openapi: '3.0.3',
    info: { title: `${APP_NAME} API`, version: '1.0', description: 'Every screen of the application works through this API. Authenticate with an API key (Administration → API Keys) in the Authorization header: "Bearer nav_…". The key can do what the user it acts as can do.' },
    servers: [{ url: baseUrl || '/' }],
    security: [{ apiKey: [] }],
    components: { securitySchemes: { apiKey: { type: 'http', scheme: 'bearer' } }, schemas: Object.fromEntries([...seen.map((e) => e.key), ...kids].map((k) => [k, schema(entity(k))])) },
    paths,
  };
}
