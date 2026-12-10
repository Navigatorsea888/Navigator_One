# Navigator One

Navigator One is an end-to-end ERP for international freight forwarding and logistics, set up for Navigator Sea Land: sales and CRM, sea / air / land operations, consolidation, transport, customs, warehousing, billing, accounting, HR, a customer portal and public shipment tracking.

Built entirely on open-source software: Node.js, Fastify, PostgreSQL (embedded PGlite or a PostgreSQL server), React, Vite, Vitest and Playwright.

## Quick start

Requires Node.js 22.18 or newer (developed on Node 24). No database to install.

```bash
npm install
npm run build     # builds the web app
npm start         # http://127.0.0.1:4000
```

On first start the server creates its database in `./data`, loads reference data (countries, currencies, ports, carriers, HS chapters, chart of accounts, tax codes, charge codes) and a demo company with sample jobs.

Sign in as `admin@navigatorsealand.com` with password `Navigator@2026`.

New to the system? Watch [video/Navigator-One-Walkthrough.mp4](video/Navigator-One-Walkthrough.mp4), a narrated tour of every module with subtitles and chapter marks.

### Demo users

The demo company comes with nine sign-ins. All use the same password as the administrator.

| Email | Role | What they can do |
|---|---|---|
| `admin@navigatorsealand.com` | Administrator | Everything |
| `manager@navigatorsealand.com` | Management | View everything, change nothing |
| `ops@navigatorsealand.com` | Operations | Shipments, transport, customs, warehouse |
| `sales@navigatorsealand.com` | Sales | CRM, rates, quotations |
| `finance@navigatorsealand.com` | Finance | Invoices, payments, accounting |
| `warehouse@navigatorsealand.com` | Warehouse | Receipts, dispatches, stock |
| `customs@navigatorsealand.com` | Customs | Declarations |
| `hr@navigatorsealand.com` | HR | Employees, leave, expenses |
| `customer@zenithtextiles.example` | Customer Portal | Only their own shipments, quotations and invoices; no costs or margins |

### The demo password is public: change it before anyone else can reach the server

The password above is printed in this file, so it protects nothing. Until every one of the nine accounts has a new password (or is deactivated):

- the server prints a warning naming those accounts each time it starts, and
- it **refuses to start on any address other than `127.0.0.1`** (for example `HOST=0.0.0.0`).

To clear it, sign in on the machine itself and either change each password (**Administration → Users**, or the user menu → Change password for your own) or untick **Active** on the demo users you do not need. For a real installation, start with a clean company instead, as below. Changing a password signs that user out on every other device.

### Starting with a clean company (no demo data)

Start once on an empty database with the demo switched off:

```bash
SEED_DEMO=false ADMIN_EMAIL=you@yourcompany.com ADMIN_PASSWORD='a-strong-password' BASE_CURRENCY=INR npm start
```

To throw the demo away later, stop the server, delete the `data` folder (or point `DATA_DIR` / `DATABASE_URL` at an empty database) and start again as above. The base currency is fixed at first start; pick it before entering real data. The company name, address, tax number, bank details and invoice footer are edited under **Administration → Company Settings**. The demo company's address and phone number are placeholders.

## Configuration

Set as environment variables.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4000` | HTTP port |
| `HOST` | `127.0.0.1` | Address to listen on. Use `0.0.0.0` to accept connections from other machines |
| `DATABASE_URL` | *(empty)* | PostgreSQL connection string, e.g. `postgres://user:pass@host:5432/navigator`. When empty the embedded engine stores data in `DATA_DIR` |
| `DATA_DIR` | `./data` | Embedded database and uploaded files |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | see above | First administrator, used only when the database is empty |
| `BASE_CURRENCY` | `INR` | Accounting currency, used only when the database is empty |
| `SEED_DEMO` | `true` | `false` skips the demo company on an empty database |
| `SESSION_HOURS` | `12` | Sign-in lifetime |
| `SECURE_COOKIES` | `false` | Set `true` when served over HTTPS |
| `TRUST_PROXY` | `false` | Set `true` when the server sits behind a reverse proxy, so sign-in and tracking limits count each visitor's own address (from `X-Forwarded-For`) rather than the proxy's. Leave `false` when browsers connect directly |
| `TZ` | system time zone | Time zone that decides "today" for document dates, period locks, aging and reports, e.g. `Asia/Kolkata` |
| `MAX_UPLOAD_MB` | `15` | Attachment size limit |
| `LOG_REQUESTS` | `false` | `true` logs every request |

### Which database?

- **Embedded (default)** — zero setup, one process, data in `./data`. Good for a single office, evaluation and development. One server process only.
- **PostgreSQL server** — set `DATABASE_URL` to an empty database. Use this for production, backups with `pg_dump`, and larger teams. Tables are created automatically.

Both run the same code and the same test suites pass on both.

### Production notes

Put the server behind a reverse proxy that terminates HTTPS (Caddy, nginx), set `SECURE_COOKIES=true` and `TRUST_PROXY=true`, set `TZ` to the company's time zone, back up the database and the `uploads` folder inside `DATA_DIR`, and run the process under a supervisor (systemd, pm2). Run one server process: company settings are cached in memory.

## Modules

| Area | What is included |
|---|---|
| **Sales & CRM** | Leads (convert to customer), opportunities pipeline (board view), activities, enquiries, freight rate contracts, rate finder, quotations with charge lines, margins, validity and conversion to a shipment |
| **Operations** | Sea / air / land shipments for export, import, cross-trade and domestic; parties, routing legs, cargo lines, containers (ISO 6346 check digit), chargeable weight, TEU, milestones, tasks, charges with sell and cost side, job profitability, consolidations (master with house shipments) with cost apportionment |
| **Documents** | Booking confirmation, house bill of lading, house air waybill, arrival notice, delivery order, job sheet, cargo manifest, quotation, invoice / credit note / vendor bill, payment voucher, transport consignment note, customs declaration checklist, warehouse receipt and delivery note — printed (or saved as PDF) from the browser |
| **Transport** | Transport orders, vehicles, drivers |
| **Customs** | Declarations with line items, assessable value, duty and tax calculation, filing workflow |
| **Warehouse** | Warehouses, locations, items, goods receipts, dispatches, stock adjustments, stock ledger, stock on hand; stock can never go negative |
| **Finance** | Customer invoices, vendor bills, credit and debit notes, receipts and payments with allocation, multi-currency with exchange gain / loss, tax codes, double-entry journals, chart of accounts, period lock, customer credit limits, purchase orders, fixed assets |
| **Reports** | Trial balance, profit & loss, balance sheet, general ledger, receivables and payables aging, statement of account, tax summary, job profitability, shipment register, volume summary, container register, top customers, sales performance, stock on hand — on screen, CSV export, print |
| **HR** | Departments, employees, leave requests, expense claims |
| **Masters** | Organizations (customers, vendors, agents) with contacts, ports and airports, carriers, vessels, charge codes, tax codes, currencies and exchange-rate history, container types, package types, commodities, incoterms, countries |
| **Administration** | Company settings, branches, users, roles with per-module access levels, audit log of every change |
| **Customer portal** | Customers sign in to see their own shipments, quotations and invoices, and raise enquiries. They can print the booking confirmation, arrival notice, quotation and invoice, see only milestones marked "Show on Tracking", and download only the files staff have ticked **Share with customer** |
| **Public tracking** | `/track` — track by bill of lading, air waybill, carrier booking or container number without signing in. Job numbers are not accepted: they run in sequence and could be guessed |

Every list has search, filters, sorting, CSV export and CSV import. Every record has attachments and a change history.

## Development

```bash
npm run dev          # API on :4000 with auto-restart, web on http://127.0.0.1:5173 with hot reload
npm test             # server tests (Vitest): business rules, API, permissions, reports
npm run e2e          # browser tests (Playwright) against a fresh throw-away database
npm run typecheck    # TypeScript, server and web
```

`npm run e2e` needs the Playwright browser once: `npx playwright install chromium`.

To run the suites against a PostgreSQL server instead of the embedded engine:

```bash
TEST_DATABASE_URL=postgres://user:pass@host:5432/postgres npm test          # creates a new database per test app
E2E_DATABASE_URL=postgres://user:pass@host:5432/an_empty_database npm run e2e
```

### Layout

```
shared/      formula evaluator and the metadata types used by both sides
server/src/
  core/      generic engine: metadata, CRUD, permissions, audit, sessions
  modules/   one file per area declaring its business objects
  services/  business rules: accounting, operations, sales, reports
  print/     printable documents
  seed/      reference data and the demo company
  app.ts     HTTP routes
server/test/ Vitest suites
web/src/     React app: generic list and form screens, dashboard, reports, rate finder
e2e/         Playwright suite
video/       narrated walkthrough video and the script that records it (see video/README.md)
docs/        architecture notes
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how to add a field, a business object or a report.

## Known limits

- **Reference data needs checking before go-live.** Port and airport codes, carrier codes, HS chapters and the sample exchange rates were entered from general knowledge, not downloaded from an official source. Review them under Masters, and enter your own exchange rates.
- **Tax.** Tax codes post to one output and one input tax account. Indian GST is not split into CGST / SGST / IGST ledgers, and there is no e-invoice or e-way-bill filing. Have your accountant review the chart of accounts and tax setup.
- **No outside connections.** No email sending, no EDI or carrier / customs / bank integrations, no live vessel tracking. Milestones are updated by staff.
- **PDF** is produced with the browser's "Save as PDF" in the print dialog.
- **Payroll**, multi-language screens and a mobile app are not included.
- **Money received on account** (a receipt with no invoice chosen) shows in the aging report and counts towards the credit limit, but there is no screen to set it against an invoice later. To use it, cancel the receipt and enter it again with the invoice allocated.
- **Reports and the dashboard follow module access.** A role's per-object overrides (`entity:<name>` in the role's permissions) apply to lists and records, not to reports: anyone with view access to Finance can run the finance reports.
- **One server process.** The embedded database supports a single process, and company settings are cached in memory, so do not run several copies against one database.

## Licences

The application code is yours; no licence has been chosen for it. Every third-party component is open source: Fastify, node-postgres, React, React Router, Vite, Vitest (MIT), PGlite and Playwright (Apache-2.0), PostgreSQL (PostgreSQL Licence), Lucide icons (ISC), IBM Plex fonts (SIL OFL).
