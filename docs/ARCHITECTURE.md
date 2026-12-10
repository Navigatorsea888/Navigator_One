# Architecture

## The idea in one paragraph

Every business object (shipment, invoice, port, employee…) is **declared once** as metadata in `server/src/modules/`. A generic engine reads that metadata to create the database tables, validate and save records, enforce permissions, write the audit log and expose the HTTP API. The web app downloads the same metadata after sign-in and draws every list and form from it. Rules that are specific to the business (posting an invoice to the ledger, apportioning consolidation costs) are small hook functions in `server/src/services/`. Adding a field is a one-line change; nothing else needs touching.

```
browser (React)  ──/api──►  app.ts (routes)
   generic list/form            │
   from metadata                ▼
                          core/crud.ts  ◄── modules/*.ts   (what the objects are)
                          permissions,       services/*.ts  (what happens when…)
                          validation,        shared/formula.ts (totals, both sides)
                          audit, numbering
                                │
                                ▼
                    db/adapter.ts → PGlite (embedded)  or  PostgreSQL server
```

## Pieces

| File | Responsibility |
|---|---|
| `shared/types.ts` | The metadata contract (`EntityMeta`, `FieldMeta`, …) used by server and browser |
| `shared/formula.ts` | Safe arithmetic evaluator (no `eval`) for field formulas and parent totals; runs on save and live in the form |
| `server/src/core/meta.ts` | `defineEntity`, field builders (`F.str`, `F.ref`, `F.money`…), hooks registry |
| `server/src/core/crud.ts` | List (search, filters, sort, paging, sums), get, create, update, delete, workflow actions, permission checks, audit trail, document numbering |
| `server/src/core/auth.ts` | Password hashing (scrypt), sessions (random token, only its SHA-256 stored), login throttling |
| `server/src/db/adapter.ts` | One small interface over PGlite and node-postgres; transactions |
| `server/src/db/migrate.ts` | Creates missing tables, columns, indexes and foreign keys from metadata. It never drops anything |
| `server/src/modules/*.ts` | The business objects, grouped by area |
| `server/src/services/*.ts` | Accounting, operations, warehouse and sales rules; reports and dashboard |
| `server/src/print/documents.ts` | Printable documents as escaped HTML |
| `server/src/app.ts` | HTTP routes, menu definition, static files |
| `web/src/components.tsx` | Reference picker, field controls, editable line grid |
| `web/src/pages/EntityList.tsx`, `EntityForm.tsx` | The generic list and record screens |

## Permissions

A role stores an access level per module: `0` none, `1` view, `2` edit, `3` full (delete, post, approve). `"*"` applies to every module and `"entity:<key>"` overrides one object. Workflow actions can demand level 3 (`level: 3`).

Customer-portal roles (`is_portal`) are restricted further: the user only sees records whose `scopeField` equals their organisation, fields and line grids marked `internal` (costs, margins, internal notes) are removed from every response and cannot be searched, filtered or sorted on, and they cannot run workflow actions. They can print only documents declared with `portal: true`, see only line rows whose `is_public` flag is set, and download only attachments staff have marked as shared.

Staff without access to a module can still pick its records in a dropdown (`/api/e/<object>/lookup`), but then get the label only, can search only the title fields, and can filter only by the fields some form uses to narrow that dropdown (`refFilter`).

Every save, delete and workflow action first locks the record's row (`SELECT … FOR UPDATE`), so two requests for the same record run one after the other; payments lock each invoice they settle, and stock documents lock the items they move. A save that changes only lines still raises the record's `version`, so a form opened before the change is refused.

## Accounting model

- The ledger is kept in one **base currency**. Documents may be in any currency with an exchange rate.
- Posting a customer invoice debits Accounts Receivable and credits revenue (per charge code) and output tax. Vendor bills mirror this. Credit and debit notes reverse it.
- Receipts and payments settle invoices **at the invoice's booked rate**; the difference from the payment's rate goes to the exchange gain / loss account.
- The part-payment that clears a document takes whatever is left of it on the control account (`invoice.settled_base` tracks what has been cleared), so rounding never leaves cents on a settled customer or vendor; the odd cent goes to exchange gain / loss.
- Nothing posted is ever edited or deleted. Cancelling posts a reversing journal dated today.
- A job charge that is on an invoice or vendor bill cannot be changed or removed until that document is cancelled or deleted; taking a line off a draft invoice gives its charge back to the job.
- Aging reports rebuild the position **as at the chosen date** from documents, allocations and cancellations dated up to then, and include money held on account. The tax summary keeps a cancelled document in the period it was issued in and shows the reversal in the period of the cancellation.
- Amounts are rounded half away from zero by one function (`roundTo` in `shared/formula.ts`) on the server and in the browser.
- `books_locked_until` (Company Settings) blocks postings into a closed period.

## How to…

### Add a field

Add it to the object's `fields` (and to a `sections` entry if the object lists its sections) in `server/src/modules/`. Restart: the column is created, and the field appears in the form, the API, CSV import and the audit trail.

```ts
F.str('po_number', { label: 'Customer PO', search: true }),
F.money('insured_value', { internal: true }),            // hidden from portal users
F.money('line_total', { formula: 'qty * rate' }),         // computed, read-only
```

### Add a business object

```ts
defineEntity({
  key: 'insurance_policy', label: 'Insurance Policy', plural: 'Insurance Policies', module: 'operations',
  title: ['number'], numbering: { field: 'number', prefix: 'INS' }, statusField: 'status',
  fields: [
    F.str('number', { readOnly: true, search: true }),
    F.ref('shipment_id', 'shipment', { required: true }),
    F.ref('insurer_id', 'organization', { refFilter: { is_vendor: true } }),
    F.money('premium'),
    F.enum('status', ['Draft', 'Active', 'Expired'], { default: 'Draft', readOnly: true }),
  ],
  actions: [act('activate', 'Activate', { from: ['Draft'], to: 'Active', style: 'primary' })],
});
```

Then add a menu entry to `NAV` in `server/src/app.ts`. Lists, forms, search, export, import, attachments and history come for free.

### Add a rule

```ts
addHooks('insurance_policy', {
  async beforeSave(ctx, rec) { if (rec.premium < 0) throw bad('Premium cannot be negative'); },
  actions: { async activate(ctx, rec) { /* runs inside the same transaction as the status change */ } },
});
```

Inside hooks always use `ctx.db` (the transaction), never a database handle from outside.

### Add a report

Add an entry to `REPORTS` in `server/src/services/reports.ts` with its parameters and a `run` function returning `{ columns, rows }`. It appears under Reports with a parameter form, CSV export and print.

## Testing

- `server/test/` (Vitest) drives the real HTTP API in-process against a fresh database per suite: unit rules, API behaviour, full workflows (quote → shipment → invoice → payment with exchange difference, credit notes, cancellations, period lock, credit limit), every report, every printable document, permissions and portal isolation, warehouse, customs, consolidation. `hardening.test.ts` holds one test per finding of the security and correctness reviews (requests arriving together, charges locked once invoiced, part-payments in foreign currency, aging and tax as at a date, sign-in throttling, CSV formula guarding, lookup probing).
- `e2e/` (Playwright) starts the built application on a throw-away database and uses it through a real browser: sign-in, every menu page and tab, every report, record create / edit / delete, filters, search, attachments, printing, board drag and drop, the full quotation-to-receipt flow, roles, the customer portal and public tracking.

Both suites also pass against a PostgreSQL server (see the README).
