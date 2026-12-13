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
| `server/src/print/exports.ts` | Data files to download from a record (airline messages, manifest and customs filing data) |
| `server/src/modules/*-ext.ts`, `platform.ts` | Later additions kept apart from the original objects: `extend()` adds fields, views, actions and documents to an existing object; `addHooks()` adds rules that run after the object's own |
| `server/src/services/messaging.ts` | The outbox. Every email, text message and webhook call is first a row in `message`; a timer sends what is queued, retries up to five times, and leaves it waiting when no mail server or SMS gateway is set |
| `server/src/services/automation.ts` | Automation rules: run after a record is created, updated or changes status, and once a day for date-based rules |
| `server/src/services/openapi.ts` | Builds the API description from the same metadata, limited to what the caller may see |
| `server/src/services/ai.ts` | Everything that calls the AI service (reading a document into fields, checking a document, the assistant) and the built-in rules used when no key is set. The assistant's look-ups go through `crud.ts` and `reports.ts` as the signed-in user and are read-only |
| `server/src/services/sign.ts` | Signs a PDF with the company's PKCS#12 certificate |
| `server/src/i18n.ts`, `server/src/i18n/*.json` | Language packs: English label → translation. Russian, Kazakh, Chinese and Uzbek are one JSON file each; `node src/tools/labels.ts <code>` lists the texts a pack still lacks. The browser translates the metadata it receives (`localize()` in `web/src/lib.tsx`) |
| `shared/pattern.ts`, `server/src/i18n/patterns.json` | Sentences built with figures ("5 in transit", "Due 12 Dec 2026") are translated by pattern: numbers and dates become `{0}`, `{1}` …, the pattern is looked up, the figures are put back. `server/src/tools/patterns.ts` collects the patterns from a running server with demo data; `tv()` in the browser applies them |
| `server/src/core/registry.ts` | What a module can add without touching shared files: menu entries (`addNav`), board pages (`addBoard`), HTTP routes (`addRoutes`), daily jobs (`addDaily`), start-up fixes (`addEnsure`), demo data (`addDemoSeed`), status colours (`addTones`) |
| `server/src/modules/ext/*.ts`, `server/src/services/ext/`, `web/src/ext/*.tsx` | The department modules. Every file in `modules/ext` is loaded in name order (`EXT_ONLY=a,b` loads only those); a file in `web/src/ext` may export `routes`, `bareRoutes` (full-screen phone pages) and `publicRoutes` |
| `server/src/core/books.ts`, `modules/entities.ts` | Legal entities: which company a record belongs to, its base currency, number prefix and period lock; the group reporting currency and cross rates |
| `server/src/core/packs.ts`, `modules/country-packs.ts` | Country packs: tax codes and rules, registration-number checks and labels, and whatever a department module hangs on a pack (`extendPack`) |
| `server/src/modules/approvals.ts` | The approval engine: rules with any number of levels and amount limits that hold a workflow step until it is approved |
| `server/src/modules/security.ts` | Who sees what (legal entity / branch / department), hidden cost figures, two-step sign-in, password policy, session and network limits |
| `server/src/print/bilingual.ts` | Russian / English invoice, quotation and contract, with the amount written out in Russian |
| `server/src/app.ts` | HTTP routes, menu definition, static files |
| `web/src/components.tsx` | Reference picker, field controls, editable line grid |
| `web/src/pages/EntityList.tsx`, `EntityForm.tsx` | The generic list and record screens |
| `web/src/pages/Tools.tsx`, `Assistant.tsx`, `Integrations.tsx` | Dialogs for reading a document, checking a file, bulk update and results to copy; the assistant; the connections page |
| `web/public/sw.js`, `manifest.webmanifest` | Make the app installable. The worker keeps the app shell and never answers an `/api` request |

## Permissions

A role stores an access level per module: `0` none, `1` view, `2` edit, `3` full (delete, post, approve). `"*"` applies to every module and `"entity:<key>"` overrides one object. Workflow actions can demand level 3 (`level: 3`). A field marked `editModule` and an action marked `module` are checked against that module instead of the object's own, which is how Finance completes the credit check on a prospect that belongs to Sales.

Customer-portal roles (`is_portal`) are restricted further: the user only sees records whose `scopeField` equals their organisation, fields and line grids marked `internal` (costs, margins, internal notes) are removed from every response and cannot be searched, filtered or sorted on, and they cannot run workflow actions. They can print only documents declared with `portal: true`, see only line rows whose `is_public` flag is set, and download only attachments staff have marked as shared.

Staff without access to a module can still pick its records in a dropdown (`/api/e/<object>/lookup`), but then get the label only, can search only the title fields, and can filter only by the fields some form uses to narrow that dropdown (`refFilter`).

Every save, delete and workflow action first locks the record's row (`SELECT … FOR UPDATE`), so two requests for the same record run one after the other; payments lock each invoice they settle, and stock documents lock the items they move. A save that changes only lines still raises the record's `version`, so a form opened before the change is refused.

## Legal entities, currencies and countries

- **Legal entities** (`legal_entity`) are separate companies in one database. Each has its own base currency, country, registration number, number prefix (`KZ-INV26-00001`), letterhead and period lock. A first installation has one, made from Company Settings; branches point at their entity.
- Every journal is posted in the books of one entity, in that entity's currency, and stores the rate to the **group reporting currency** of that day, so consolidated statements never re-translate history.
- Accounts are shared unless marked for one entity; a journal may not use an account of another entity.
- A **country pack** installs that country's tax codes and tax rules (which code applies to which kind of service: international freight at 0 %, domestic transport at the standard rate), names and checks the registration number, and carries the pieces department modules add for the country (e-invoice format, customs declarations, payroll rates). Packs are installed when an entity of that country is created, or from Administration → Country Packs.
- **Approval rules** name an object, a workflow step, an optional condition and one or more levels (approver role or user, amount limit). Any step of any object can be put behind one without code.
- **Data scope** on a user limits every list, lookup, report and the dashboard to their own legal entity, branch or department. Masters, administration and report definitions are not scoped.

## Department modules

Everything added for the group roll-out lives in twenty department modules. Each is one file in `server/src/modules/ext/` that declares its objects and registers its menu, boards, routes, daily jobs and demo data through `core/registry.ts`; its rules, boards, printed forms and connections are in `server/src/services/ext/<name>-*.ts`, and its tests in `server/test/ext-<name>.test.ts`. A module never edits a shared file: it uses `extend()` and `addHooks()` to add to an existing object, and `extendPack()` to hang its country rules on a country pack.

| Module | Covers |
|---|---|
| `group` | Intercompany charges and mirror bills, reconciliation and balances, national-bank rate feeds, revaluation, consolidated profit and loss |
| `fincis` | Acts of completed works and reconciliation acts, e-invoices (IS ESF, Didox, Peppol), withholding tax and residency certificates, currency-control files, 1C export and IFRS mapping |
| `finclose` | Accruals and month-end close, agent settlement and netting, bank statements and payment files, cost centres and budgets, authority matrix, credit control and dunning, cash forecast, numbering check |
| `crm` | General contracts with Transport Order annexes, contract life cycle, tenders, pre-qualification library, margin guard, targets and commission, lead capture |
| `rates` | Inland tariffs and surcharges, vendor RFQs, customer instant quote, spot rates, schedules, allocations |
| `roadrail` | CMR, TIR, border posts, road permits, SMGS, multi-leg routes and carrier orders, FIATA FBL, eCMR / eTIR |
| `projects` | Project cargo engineering, dangerous goods, cargo insurance and claims |
| `opscontrol` | Workflow templates with deadlines, job exceptions, tracking feeds and the free-time clock, equipment control, customer purchase orders |
| `customs` | EAEU declarations and KEDEN, customs packs per country, certificates and permits, zero-rate VAT evidence |
| `compliance` | Sanctions screening, holds and review, KYC files |
| `fleet` | Vehicles, trips, driver files, work orders, fuel, GPS, hired-carrier scorecard |
| `yard` | Lay-down yard, storage agreements and billing, bonded stock |
| `mobile` | Phone screens: driver proof of delivery, warehouse scanning, sales visits |
| `hr` | Manpower plan, recruitment, onboarding, personnel file, exit, self-service |
| `hrtime` | Timesheets, leave, training, appraisal, business trips |
| `payroll` | Payroll runs from a country rate set, payslips, bank file, 1C exchange |
| `hsse` | Incidents, risk assessments, journey plans, permits to work, inspections, audits, controlled documents, emissions |
| `documents` | Documents Centre, templates, required-document rules, SharePoint links |
| `integrations` | Carrier and agent connections, Microsoft 365, WhatsApp and Telegram, reporting data set |
| `platform2` | Environments, backups, release notes, academy, ticket desk, control tower |

**Outside connections.** A connection reads its address and key from environment variables and reports "Not connected — set X" until they are filled in. Each has a `set…Transport(fn)` hook that replaces the HTTP call, which is how the tests exercise the whole flow against a stand-in. None of them has been run against the live service.

**Menu order.** A module names the menu group it adds to; `MENU_ORDER` in `app.ts` puts the groups in a fixed order, and a group it does not know stays where the module put it.

**Boards.** `addBoard({ key, label, params, run })` gives a page at `/board/<key>`: `run` returns figures (`tiles`), ranked `bars` and `tables`, and the browser only draws them. Headings written as plain texts in the code (`label:`, `title:`, `sub:`, `empty:`) are picked up by the labels tool for the language packs.

## Accounting model

- The ledger of each legal entity is kept in its **base currency**. Documents may be in any currency with an exchange rate.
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

A field can also depend on the rest of the record, or belong to another team:

```ts
F.str('vat_no', { requiredIf: [{ field: 'notify_finance', in: [true] }] }),      // mandatory when any listed condition holds
F.ref('sub_segment_id', 'sub_segment', { showIf: { field: 'segment_id', filled: true } }),
F.ref('currency_id', 'currency', { clears: ['price_list_id'] }),                  // changing it empties the fields named
F.str('credit_rating', { editModule: 'finance' }),                                // only users with edit access to Finance may change it
F.ref('contact_id', 'contact', { quickCreate: true }),                            // "New" in the dropdown opens a side panel
```

A save that leaves mandatory fields empty is refused with all of them at once (`details.missing`), which the form shows as a list the user can step through. An object that lists `quick` fields is created from a parent record in a side panel instead of a full page. A workflow action can be checked against another module with `module: 'finance'`, and a user who may change only another team's fields on a record saves just those.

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

Then add a menu entry: `addNav('Operations', [['Insurance Policies', '/e/insurance_policy', 'insurance_policy']])`. Lists, forms, search, export, import, attachments and history come for free.

A new department goes in its own file, `server/src/modules/ext/<name>.ts`, with its rules in `server/src/services/ext/` and its tests in `server/test/ext-<name>.test.ts`. It may `extend()` an object of another module (new fields, actions, documents, tabs) but must not edit that module's file, and gives its fields and actions a prefix so two departments cannot collide.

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

## Things that are easy to get wrong

- **Custom fields** are not columns. Their definitions are rows in `custom_field`; their values live in each record's `custom` JSON column and are validated on save like ordinary fields. The browser receives them as `EntityMeta.custom`.
- **An API key is a user.** A request with `Authorization: Bearer nav_…` runs with the role chosen for the key, through the same routes, rules and audit trail as a person. Only the key's hash is stored.
- **Nothing is sent inline.** Code that wants to email, text or call a webhook queues a message inside the same transaction as the change that caused it. If the change rolls back, so does the message.
- **Outside events come in through two routes**, `/api/tracking-events` and `/api/customs-status`. They find the record, then use the same actions a person would, so a locked or cancelled record refuses them the same way.
- **The AI service only ever sees what the caller may see**, and what it reads from a document is returned to the screen, not saved. A document is treated as data: instructions inside it are not followed.
- **A record belongs to a legal entity through its branch.** `entity_id` is stamped from `branch_id` on save and cannot be set by hand. Documents printed for the record carry that entity's name, address and registration number under the label its country uses (BIN, TRN, INN, GSTIN).
- **Never add up money across entities in SQL without asking which books.** Ledger reports go through `ledgerScope()` and document reports through `entityScope()` in `services/reports.ts`: one entity in its own currency, or the group in the reporting currency at the rate stored on each journal (`journal.report_rate`).
- **Country rules live in packs, not in `if (country === …)`.** Core code asks the pack of the entity's country (`pack(code)`, `packPart(code, key)`); a new country is a new pack.
- **A held step is not an error.** An action stopped by an approval rule returns `{ held: true, message }` with status 200 and the record unchanged; it runs, as the person who asked, when the last level approves.
- **The audit log is confidential too.** A reader sees entries only for objects they may read; a user whose data scope is narrower than "All", and every portal user, sees only their own entries; cost and internal values are removed from the before / after of each entry (`auditWhere` and `veilChanges` in `core/crud.ts`).
- **A text is translatable only if the collector can see it.** In the browser write `t('…')` with one plain string (or `tk('…')` for a constant made before the words are loaded) and use `{0}` placeholders with `.replace` for changing parts; values that arrive from the server go through `tv(value)`. `node src/tools/labels.ts <code>` lists what a pack lacks.
- **Cost figures are stripped by the engine.** A field whose name says cost, buy, margin or profit is flagged `cost`; a role with "hide costs" never receives it, cannot filter or sort on it, and what it sends for it is ignored.

## Testing

- `server/test/` (Vitest) drives the real HTTP API in-process against a fresh database per suite: unit rules, API behaviour, full workflows (quote → shipment → invoice → payment with exchange difference, credit notes, cancellations, period lock, credit limit), every report, every printable document, permissions and portal isolation, warehouse, customs, consolidation. `platform.test.ts` covers the outbox, API keys, webhooks, automation rules, custom fields and reports, languages, bulk update, branches, reading documents with the built-in rules, the AI features against a stand-in for the service, and PDF signing with a test certificate. `business.test.ts` covers contracts, rate requests, campaigns, special cargo, airline messages, manifests, tracking events, Indian customs, remittances, payment indents, cash vouchers and the accounting export. `hardening.test.ts` holds one test per finding of the security and correctness reviews (requests arriving together, charges locked once invoiced, part-payments in foreign currency, aging and tax as at a date, sign-in throttling, CSV formula guarding, lookup probing).
- `e2e/` (Playwright) starts the built application on a throw-away database and uses it through a real browser: sign-in, every menu page and tab, every report, record create / edit / delete, filters, search, attachments, printing, board drag and drop, the full quotation-to-receipt flow, roles, the customer portal and public tracking, an enquiry made from an email, reading a document into a form, carrier tracking, custom fields, copying a record, bulk update, switching language, the connections page and installing the app.

- Each department module has its own suite (`ext-<name>.test.ts`), run with every module loaded, and `foundation.test.ts` covers legal entities, country packs, approvals and security. `EXT_ONLY=<name>` loads one module for a quick run of its suite.

Every suite, core and department, passes on the embedded engine and on a PostgreSQL server (`TEST_DATABASE_URL`, a new database per test app). The server must hold UTF-8 databases with a Unicode locale: on a `C`-locale database `ILIKE` and `lower()` fold Latin letters only, and the Cyrillic search test fails. Code that needs a connection of its own while inside a request's transaction (the backup snapshot) takes it from `db.pool`, which the adapter sets on transaction handles of a database server; do not keep the root handle in a module variable, since several applications can live in one process (the tests do this).
