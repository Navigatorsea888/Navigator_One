# Navigator One

Navigator One is an end-to-end ERP for international freight forwarding and customs clearance, set up for Navigator Sea Land: sales and CRM, sea / air / road / rail and project-cargo operations, consolidation, own fleet, customs (India and the Eurasian Economic Union), compliance screening, warehousing and yards, billing, accounting for several legal entities, HR and payroll, HSSE, a documents centre, a customer portal, public shipment tracking, phone screens for drivers and warehouse staff, an API for other systems and an AI assistant.

Tax, e-invoice, customs, payroll and document rules are **country packs** that are switched on per legal entity (Kazakhstan, Uzbekistan, United Arab Emirates, India), so one installation serves a group with companies in several countries.

Built on open-source software: Node.js, Fastify, PostgreSQL (embedded PGlite or a PostgreSQL server), React, Vite, Vitest and Playwright. Email, SMS, the AI features, document signing and every link to an outside system (tax portals, customs, carriers, banks, Microsoft 365, messengers) each need an account or a certificate of your own; everything else works without them (see [Connections](#connections-and-what-each-one-needs)).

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

The demo company comes with twelve sign-ins. All use the same password as the administrator.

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
| `compliance@navigatorsealand.com` | Compliance Officer | Sanctions screening, hits to review, KYC files |
| `hsse@navigatorsealand.com` | HSSE Officer | Incidents, risk assessments, permits, inspections, audits |
| `driver@navigatorsealand.com` | Driver | Phone screens only: own transport orders, proof of delivery, incident report |
| `customer@zenithtextiles.example` | Customer Portal | Only their own shipments, quotations and invoices; no costs or margins |

### The demo password is public: change it before anyone else can reach the server

The password above is printed in this file, so it protects nothing. Until every one of the twelve accounts has a new password (or is deactivated):

- the server prints a warning naming those accounts each time it starts, and
- it **refuses to start on any address other than `127.0.0.1`** (for example `HOST=0.0.0.0`).

To clear it, sign in on the machine itself and either change each password (**Administration → Users**, or the user menu → Change password for your own) or untick **Active** on the demo users you do not need. For a real installation, start with a clean company instead, as below. Changing a password signs that user out on every other device.

### Starting with a clean company (no demo data)

Start once on an empty database with the demo switched off:

```bash
SEED_DEMO=false ADMIN_EMAIL=you@yourcompany.com ADMIN_PASSWORD='a-strong-password' BASE_CURRENCY=INR npm start
```

To throw the demo away later, stop the server, delete the `data` folder (or point `DATA_DIR` / `DATABASE_URL` at an empty database) and start again as above. The base currency is fixed at first start; pick it before entering real data. The company name, address, tax number, bank details and invoice footer are edited under **Administration → Company Settings**. The demo company's address and phone number are placeholders.

The demo is a single Indian company. To also load a second legal entity in Kazakhstan ("Altyn Dala Logistics LLP") with intercompany documents, acts of completed works, an e-invoice and EAEU customs declarations, start once on an empty database with `GROUP_DEMO=on`.

## Configuration

Set as environment variables, or in a `.env` file in the project folder (see `.env.example`; real environment variables take precedence).

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4000` | HTTP port |
| `HOST` | `127.0.0.1` | Address to listen on. Use `0.0.0.0` to accept connections from other machines |
| `DATABASE_URL` | *(empty)* | PostgreSQL connection string, e.g. `postgres://user:pass@host:5432/navigator`. When empty the embedded engine stores data in `DATA_DIR` |
| `DATABASE_SSL` | from the URL | TLS to the database: `off`, `require` (encrypted, certificate not checked) or `verify`. When empty, `sslmode` in the URL decides, and Supabase hosts default to `require` |
| `DATABASE_CA_CERT` | *(empty)* | Path to a CA certificate file. When set, the database server's certificate is checked against it |
| `DATA_DIR` | `./data` | Embedded database and uploaded files |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | see above | First administrator, used only when the database is empty |
| `BASE_CURRENCY` | `INR` | Accounting currency, used only when the database is empty |
| `SEED_DEMO` | `true` | `false` skips the demo company on an empty database |
| `SESSION_HOURS` | `12` | Sign-in lifetime |
| `SECURE_COOKIES` | `false` | Set `true` when served over HTTPS |
| `TRUST_PROXY` | `false` | Set `true` when the server sits behind a reverse proxy, so sign-in and tracking limits count each visitor's own address (from `X-Forwarded-For`) rather than the proxy's. Leave `false` when browsers connect directly |
| `TZ` | system time zone | Time zone that decides "today" for document dates, period locks, aging and reports, e.g. `Asia/Kolkata` |
| `APP_TZ` | *(empty)* | The same as `TZ`, for hosts that keep `TZ` for themselves (Vercel) |
| `MAX_UPLOAD_MB` | `15` | Attachment size limit |
| `FILE_STORE` | `disk` | `database` keeps uploaded files in the database instead of `DATA_DIR`, for hosts without a permanent disk |
| `DATABASE_POOL_MAX` | `10` | Database connections one server process may hold open |
| `CRON_SECRET` | *(empty)* | When set, `GET /api/public/run-jobs` with `Authorization: Bearer <secret>` does the hourly work, for hosts that stop an idle server |
| `SLOW_REQUEST_MS` | `3000` | Requests slower than this are logged with where the time went (waiting for a connection, the database, the server) |
| `LOG_REQUESTS` | `false` | `true` logs every request |
| `PUBLIC_URL` | *(empty)* | Address customers and vendors reach this server at, e.g. `https://erp.example.com`. Used for links in emails |
| `SMTP_URL`, `MAIL_FROM` | *(empty)* | Mail server, e.g. `smtp://user:password@smtp.example.com:587` (or `smtps://…:465`), and the sender address. When empty, emails wait in the outbox |
| `SMS_URL` | *(empty)* | HTTP SMS gateway called with GET; `{to}` and `{text}` are replaced, e.g. `https://sms.example/send?key=…&to={to}&text={text}`. When empty, text messages wait in the outbox |
| `ANTHROPIC_API_KEY`, `AI_MODEL` | *(empty)*, `claude-opus-5-5` | Claude API key for the assistant, reading scans and checking documents. When empty those are switched off and text is read with built-in rules |
| `SIGN_CERT_PATH`, `SIGN_CERT_PASSWORD` | *(empty)* | A PKCS#12 certificate file (`.p12` / `.pfx`) used to sign PDF attachments |
| `APP_ENV` | `production` | `sandbox` or `training` shows a coloured banner on every screen and holds outgoing emails, text messages and webhooks in the outbox |
| `BACKUP_ENABLED`, `BACKUP_DIR`, `BACKUP_HOUR`, `BACKUP_KEEP_DAILY`, `BACKUP_KEEP_WEEKLY` | on, `DATA_DIR/backups`, see `.env.example` | Nightly archive of the database with a restore test (Administration → System & Data) |
| `GROUP_DEMO` | *(empty)* | `on` adds the Kazakhstan sample company to the demo data on an empty database |
| `EXT_ONLY` | *(empty)* | Loads only the named department modules, e.g. `EXT_ONLY=crm,fleet`; `EXT_ONLY=` loads none. Leave unset to load all |

Each outside connection has its own settings (address, key, secret). They are listed with a comment each in `.env.example` and by department under [Connections](#connections-and-what-each-one-needs).

### Which database?

- **Embedded (default)** — zero setup, one process, data in `./data`. Good for a single office, evaluation and development. One server process only.
- **PostgreSQL server** — set `DATABASE_URL` to an empty database. Use this for production, backups with `pg_dump`, and larger teams. Tables are created automatically.

Both run the same code, and the server test suites pass on both (the embedded engine and a PostgreSQL 19 server).

Create the PostgreSQL database with `ENCODING UTF8` and a Unicode locale (for example `en_US.UTF-8` or an ICU locale). A database created with the `C` locale ignores letter case for Latin letters only, so searching Russian or Kazakh text would need the exact capital letters; the server prints a warning at start-up when it finds such a database.

### Running on Supabase

Supabase is a hosted PostgreSQL server, so it is the second option above.

1. In the Supabase dashboard choose **Connect**, copy the **Session pooler** connection string and put your database password into it. (The direct connection needs IPv6. The transaction pooler, port 6543, is for hosts that run several copies of the server, such as Vercel.)
2. Put it in `.env` as `DATABASE_URL=...` and start the server. Tables, reference data and the demo company are created on the first start, exactly as with the embedded engine.

Things to know:

- **The public web API is closed.** Supabase publishes tables in the `public` schema through its own API, and the publishable key for it is meant to be shared. On such a database the server turns on row-level security for each of its tables and removes the `anon` and `authenticated` roles' rights, so nothing is readable that way. The app does not use the Supabase API keys.
- **Uploaded files stay on this server**, in `DATA_DIR/uploads`. Only the database is hosted.
- **The connection is encrypted.** To also check the server's certificate, download the CA certificate from the Supabase dashboard and set `DATABASE_CA_CERT`.
- **Keep the server near the database.** Each screen makes several queries one after another. If a query takes 0.4 seconds to reach the database and come back, a screen takes a few seconds; in the same region it is milliseconds. Choose the Supabase region closest to where this server runs.
- **Moving existing data.** A first start on Supabase gives the same content as a first start locally. Data you have already entered in the embedded database is not copied across automatically.

### Running on Vercel

`Dockerfile.vercel` packs the server and the web app into one container, and `vercel.json` places it next to the database (`hnd1`, Tokyo) and calls the daily jobs. The Vercel project's framework must be **Container** (`vercel project update <name> --framework container`).

1. Set these for Production: `DATABASE_URL` (the Supabase **transaction pooler** string, port 6543; the session pooler allows about 15 connections in all, which a few copies of the server use up), `CRON_SECRET` (a long random text), `APP_TZ` (for example `Asia/Kolkata`; Vercel keeps `TZ` for itself) and `PUBLIC_URL`.
2. Give every active account a password of its own. The server does not open while one still uses the published demo password.
3. Connect the GitHub repository to the project: every push to `main` is then published. Or publish by hand with `vercel deploy --prod`.

What is different there:

- **No permanent disk.** Uploaded files are kept in the database (`FILE_STORE=database`, table `stored_file`), so they count towards its size. The limit per file is 4 MB, because Vercel refuses larger requests.
- **The nightly backup of the application is off**, since its file would be lost. Use the backups of the database provider, and check that your plan has them.
- **Several copies of the server may run at once.** The first copy of a new version upgrades the database while the others wait. Emails, webhooks and the hourly work are done by one copy at a time, and a change to the settings reaches the other copies within 10 seconds. The server notes its time zone and one planner setting as the database user's defaults, because the transaction pooler does not keep session settings.
- **The server sleeps when nobody uses it.** The first visit after a pause takes a few seconds. Reminders, expiry and queued emails run while it is awake, and once a day from `vercel.json` (hourly needs a paid Vercel plan).

### Production notes

Put the server behind a reverse proxy that terminates HTTPS (Caddy, nginx), set `SECURE_COOKIES=true` and `TRUST_PROXY=true`, set `TZ` to the company's time zone, back up the database and the `uploads` folder inside `DATA_DIR`, and run the process under a supervisor (systemd, pm2). Several server processes may share one PostgreSQL database if uploaded files are shared too (`FILE_STORE=database`, or a common `DATA_DIR`).

## Modules

| Area | What is included |
|---|---|
| **Sales & CRM** | Prospects with a credit-check request to Finance and conversion to an account, CRM contacts, leads (convert to customer), opportunities pipeline (board view) raised on a prospect or a customer, activities, sales visits and a call log with follow-ups, enquiries (typed, or made from a customer's email), rate requests emailed to vendors whose reply is saved as a buy rate, buy-rate master and rate finder, customer and vendor contracts with validity, renewal and automatic expiry, quotations with charge lines, margins and validity that fetch their rates from the contract or the tariff, conversion to a shipment, email campaigns with an opt-out list |
| **Operations** | Sea / air / land job dockets for export, import, cross-trade and domestic; project cargo, break bulk, RO-RO and out-of-gauge jobs with a units grid; parties, routing legs, cargo lines, containers (ISO 6346 check digit), chargeable weight, TEU, milestones, tasks, attachments, charges with sell and cost side fetched from the quotation, contract or tariff, job profitability, consolidations (master with house shipments, air and ocean, export and import) with cost apportionment, pre-alert emailed to the overseas agent, links to the carrier's tracking page, and container / flight events received from a tracking provider |
| **Documents** | Booking confirmation, house and master bill of lading instructions, house and master air waybill, pre-alert, freight certificate, arrival notice, delivery order, job sheet, cargo manifest, quotation, contract, invoice / credit note / vendor bill, payment and cash vouchers, remittance advice, transport consignment note, shipping bill / bill of entry checklist, warehouse receipt and delivery note — printed (or saved as PDF) from the browser. Data files to download: airline messages FWB and FHL (IATA Cargo-IMP text), consol manifest (JSON and CSV), customs filing data (JSON) |
| **Transport** | Transport orders, vehicles, drivers |
| **Customs** | Shipping bills and bills of entry, SEZ and non-SEZ, created from the job in one step; item master with HS code, duty rates and scheme details that fills a line when picked; customs exchange rates by date; duty, IGST, drawback and RoDTEP worked out per item; supporting documents list; filing workflow with customs query and reply, NAK and re-filing, assessment, duty payment, out of charge / let export, gate pass and post-clearance activity tracking; rate and HS notifications register; status events received from a filing bridge |
| **Warehouse** | Warehouses, locations, items, goods receipts, dispatches, stock adjustments, stock ledger, stock on hand; stock can never go negative |
| **Finance** | Customer invoices and vendor bills, domestic and overseas, credit and debit notes, receipts and payments with allocation, payment indents raised by operations and approved by accounts, cash vouchers charged to jobs, inward and outward remittances, multi-currency with exchange gain / loss, tax codes, double-entry journals, chart of accounts, period lock, customer credit limits, credit checks on prospects, purchase orders, fixed assets, export of posted journals to Tally (XML) or CSV |
| **Reports** | Trial balance, profit & loss (detailed and by month), balance sheet, general ledger, receivables and payables aging, statement of account, tax summary, sales and purchase registers, remittance register, job profitability, shipment register, volume summary, container register, top customers, sales performance, call activity, stock on hand — on screen, CSV export, print. **Report Builder** (Tools) makes your own: pick an object, columns, filters, grouping and totals |
| **HR** | Departments, employees, leave requests, expense claims; see the department table below for recruitment, time, payroll and the rest |
| **Masters** | Organizations (customers, vendors, agents) with contacts, ABC code and segment; segments and sub segments, price lists, ports and airports, carriers, vessels, charge codes, tax codes, currencies and exchange-rate history, container types, package types, commodities, incoterms, countries |
| **Administration** | Company settings; head office and branch offices, each optionally its own legal entity whose name, address and tax number print on its documents, grouped under a business group; users (each can be marked a finance user for credit checks) and roles with per-module and per-object access levels; custom fields on any object; automation rules (on create, update, status change or a daily check: notify, email, SMS, create a task, set a field or call a webhook); translations; API keys, webhooks and the outbox; audit log of every change |
| **Tools** | Assistant (questions in plain words, answered from your data with your own access); Enquiry from Email; Report Builder; **Read from document** on organizations, leads, enquiries, quotations, shipments, customs declarations and invoices; bulk update of ticked rows in any list; copy a record to a new one; digital signing of PDF attachments |
| **Languages** | English, Russian, Kazakh, Chinese and Uzbek for the whole interface after sign-in: menus, lists, record screens with their options, help lines and confirmation questions, dashboards, report headings, the Documents Centre and the phone screens, with dates in the language's month names. Hindi, Tamil and Arabic (right-to-left) for menus, buttons and common field names. Chosen per user from the menu at the top right. Anything not translated stays in English until added under Administration → Translations. Invoices, quotations and contracts can be printed in Russian / English side by side. Not translated: the sign-in and public tracking pages, what people type in (names, folder names, notes), messages the server answers with, and other printed documents |
| **Customer portal** | Customers sign in to see their own shipments, quotations and invoices, and raise enquiries. They can print the booking confirmation, arrival notice, quotation and invoice, see only milestones marked "Show on Tracking", and download only the files staff have ticked **Share with customer** |
| **Public tracking** | `/track` — track by bill of lading, air waybill, carrier booking or container number without signing in. Job numbers are not accepted: they run in sequence and could be guessed |

Every list has search, filters, sorting, CSV export, CSV import and bulk update. Every record has attachments and a change history.

### Departments added for the group roll-out

Each row is one department module in `server/src/modules/ext/`. All are loaded by default.

| Department | What is included |
|---|---|
| **Legal entities, countries and tax** | Several companies in one database, each with its own country, currency, books, document numbers, letterhead and period lock; country packs with tax codes and rules (Kazakhstan VAT 16 % and 0 % on international transport, Uzbekistan 12 %, UAE 5 %, Indian GST), registration numbers named and checked per country (BIN / IIN, INN, TRN, GSTIN); intercompany charges with a mirror bill in the other company, intercompany reconciliation and balances; group reporting currency, national-bank rate feeds, month-end revaluation of foreign-currency balances, consolidated profit and loss |
| **CIS finance** | Acts of completed works (AVR) and reconciliation acts (akt sverki) with printed forms; e-invoice documents prepared for IS ESF (Kazakhstan), Didox (Uzbekistan) and Peppol (UAE); withholding tax on payments to non-residents with treaty rates and residency certificates; currency-control files per foreign-trade contract; export to 1C and a chart mapping for an IFRS trial balance |
| **Finance control** | Accruals, work in progress and a month-end close checklist; agent settlements and netting; bank statements matched to receipts and payments, and payment files for the bank; cost centres and budgets against actuals; a delegation-of-authority matrix; credit control with dunning letters and a credit stop; cash forecast; period locks, gap-free numbering check and archive |
| **Sales (contracts, tenders, targets)** | General contract with Transport Order annexes and the contract life cycle (draft, legal review, signature, renewal); tender and RFQ register with a bid calendar, bonds and guarantees; pre-qualification library; margin guard with approval below the floor; targets, forecast and commission statements; lead capture from a website form or LinkedIn-style payload |
| **Rates and procurement** | Inland tariffs for road, rail and project cargo with surcharges; vendor RFQs with bid comparison and award; customer instant quote in the portal from contract rates; spot rates and sailing schedules from a provider; allocations and commitments with carriers |
| **Road and rail** | CMR consignment notes, TIR carnets, border posts and crossings, road permits; SMGS rail waybills with stations and payers of carriage charges; multi-leg routes with carrier orders and the FIATA multimodal bill of lading; eCMR and eTIR messages; a road and rail control tower |
| **Project cargo, dangerous goods, insurance** | Route surveys, transport configurations with axle loads, lashing calculations, method statements with hold points, escort bookings; dangerous-goods declarations with a UN number register and segregation check; cargo insurance (open cover, certificates) and cargo claims with a time-bar date |
| **Operations control** | Workflow templates with a deadline per step and escalation; job exceptions; tracking events from providers and a container free-time clock for demurrage and detention; equipment control (own and leased containers, depots, moves); customer purchase orders followed up to booking |
| **Customs (EAEU) and compliance** | Goods declarations (DT), transit declarations (TD) and temporary storage for the Eurasian Economic Union, prepared for KEDEN; customs rules per country as packs; certificates and permits with expiry warnings; evidence pack for zero-rate VAT on international transport. Sanctions screening of customers, vendors, vessels and parties against watch-lists, with holds, review and a KYC file |
| **Fleet** | Vehicle and trailer register with documents and tyres, trip sheets with fuel, per-diems and trip profit, driver files with driving and rest hours, work orders and planned service, fuel cards, GPS positions (Wialon), hired carriers with onboarding and a scorecard |
| **Warehouse and yards** | Barcode / QR scanning on the phone (receive, put away, pick, count); lay-down yard with a plot map, yard equipment bookings and preservation checks for stored project cargo; storage agreements and storage billing runs; bonded stock entries, releases and control with the storage period per country |
| **HR** | Manpower plan, job requisitions and a recruitment board, onboarding checklists, personnel file with orders and history, exit checklist and final settlement, an employee self-service page; timesheets and attendance, leave balances and calendar, training matrix, appraisals, business trips with advances and advance reports |
| **Payroll** | Payroll runs and payslips calculated from a country rate set (Kazakhstan: income tax, pension, social and medical contributions), payroll cost by department, liabilities to pay, bank file, exchange with 1C:Payroll |
| **HSSE** | Incident, near-miss and observation reports (also from the phone), investigations and actions, risk assessments and JSA, journey plans, permits to work, toolbox talks, inspections and audits, subcontractor pre-qualification, controlled documents with read-and-sign, emissions per job, a KPI dashboard and management review |
| **Documents Centre** | Nine fixed folders (01 Contracts … 09 Letters and notices) with sub-folders made automatically per country, customer and job; upload with versions, full-text search, access log, confidential folders; templates with approved versions that make a document from a record in English, Russian or Kazakh and file it; rules for which documents a record must have, and a list of what is missing; links to the matching SharePoint folder |
| **Integrations** | Carrier connections for booking, shipping instructions, VGM and e-AWB; data exchange with overseas agents; Microsoft 365 (sign-in, Outlook mail and calendar both ways, Teams messages, SharePoint links); WhatsApp and Telegram for milestone alerts and tracking replies; a reporting data set and dictionary for Power BI |
| **Phone screens** | `/m` — full-screen pages for a phone: driver's orders with status steps, photos and signed proof of delivery; warehouse scanning; sales visit check-in; incident reporting. A user whose role has only these (the Driver role) lands here after signing in |
| **Platform and security** | Access by legal entity, branch or department; cost figures hidden per role; two-step sign-in, password policy, session and network limits; an approval engine for any workflow step; sandbox and training environments with a reset; release notes and an academy with lessons and quizzes; a support ticket desk with response targets; a management control tower; nightly backups with a restore test and a hosting and data-protection register |

The web app can be installed on a phone, tablet or desktop from the browser ("Add to Home Screen" / "Install"), for staff and for customers using the portal. It is the same application in its own window; it needs a connection, and no business data is kept on the device. There is no separate app-store app.

### Prospects and credit checks

A company you want to sell to starts as a **prospect** (Sales & CRM → Prospects) and becomes a customer account only after Finance has checked its credit.

1. **Sales creates the prospect.** Fields with a red star are mandatory. On Save, a bar at the top says how many are still missing ("You have 7 notifications. Select to view."); selecting it lists them, and selecting one takes you to the field. A prospect whose name is already used by another prospect or customer is questioned first: **Ignore and save** or **Go back**.
2. **ABC code, segment and sub segment** are part of the mandatory set. The ABC code is the salesperson's judgement of potential against risk. The sub segment list depends on the segment.
3. **Credit Check Details tab.** Sales fills in the company registration number, VAT number, the credit limit asked for and its expiry date, optionally picks a finance user, and ticks **Notify Finance for Credit Check**. The prospect moves to *Credit Check Requested*. A branch with **Credit Check Details Mandatory** ticked (Administration → Branches) requires these fields on every one of its prospects from the first save.
4. **Finance records the result.** The request appears under Finance → Credit Checks and in the bell at the top of the screen. Credit rating, obtained limit and expiry, and the management limit can be changed only by users with edit access to Finance; everyone else sees them locked. Finance then chooses **Convert to Account** (creates the customer with its credit limit, contacts, ABC code and segment, and moves the prospect's contacts, opportunities and visits to it) or **Decline Credit** (remarks required).
5. **Sales is told.** The prospect's owner gets a notification when the account is created or the request is declined.

Contacts, opportunities and sales visits are added from inside the prospect; contacts and opportunities open in a **Quick Create** panel at the side so you stay on the prospect. An opportunity raised on a prospect needs its bid type, service dates, contact, execution address, currency, class and segment; one raised on an existing customer keeps the short form.

Credit-check notifications are shown inside the application (the bell). Emails and text messages to customers, agents and vendors are described below.

## Connections and what each one needs

**Administration → Integrations** shows what is connected, what is waiting in the outbox, and the addresses other systems use. Nothing below is required to run the system; each item switches on when its setting is filled in.

| Connection | What it does | What you need |
|---|---|---|
| **Email** | Quotations and rate requests to vendors, pre-alerts to agents, milestone alerts to customers, campaigns, automation rules | A mail server or mail service: `SMTP_URL`, `MAIL_FROM`. Until then every email is written to **Administration → Outbox** and waits |
| **SMS** | Milestone alerts and automation rules by text message | An SMS gateway with an HTTP address: `SMS_URL` |
| **AI service** | Assistant; reading scanned documents and photographs into a form; checking an attached document against its record; reading free-form emails | A Claude API key: `ANTHROPIC_API_KEY`. Use is charged by Anthropic to that key. Without it, text PDFs, pasted text and emails are still read with built-in rules that recognise common wording |
| **Document signing** | **Sign** on a PDF attachment adds a signed copy next to the original | A signing certificate as a `.p12` / `.pfx` file: `SIGN_CERT_PATH`, `SIGN_CERT_PASSWORD`. A certificate that exists only on a USB token cannot be used by a server |
| **Accounting software** | Posted journals for a period as Tally XML vouchers or CSV | Nothing. Ledger names in the accounting package must match the chart of accounts here |
| **Other systems (API)** | Customers', suppliers' and banks' systems read and write records with an **API key** (`Authorization: Bearer nav_…`), with the rights of the role the key is given. `/api/openapi.json` describes every object and action. **Webhooks** call an address of your choice when something happens, signed with `X-Navigator-Signature` | Nothing |
| **Container and flight tracking** | **Track with Carrier** opens the carrier's own tracking page. `POST /api/tracking-events` takes events from a tracking provider or carrier and updates milestone and container dates, and alerts the customer | For automatic events: a tracking provider (or carrier API) set up to post to that address with an API key |
| **Customs portal (ICEGATE)** | The system prepares the declaration, the checklist and a filing data file, and records the whole clearance. `POST /api/customs-status` takes the shipping bill / bill of entry number, queries, assessment, duty payment, out of charge, let export and gate pass from a filing bridge | Filing itself is done on ICEGATE with your own login and digital signature, or by a filing bridge / service provider that posts the status back. This server does not sign in to ICEGATE, and does not fetch assessment or gate-pass copies from it: attach those files to the declaration |
| **Airlines (IATA messages)** | FWB and FHL messages in Cargo-IMP format are produced for download | Sending them needs an account with a cargo community system or the airline's portal; paste or upload the file there |

### Connections of the department modules

Each of these is built and covered by tests against a stand-in for the outside system. **None has been run against the live service**, because that needs your own account, certificate or contract; expect to adjust message details with the provider during commissioning. **Administration → Connections Board** shows which are configured.

| Connection | What it does | Settings (see `.env.example`) |
|---|---|---|
| **National-bank exchange rates** | Daily rates from the national banks of Kazakhstan, Uzbekistan, UAE and India | `FX_FEED`, `FX_NBK_URL`, `FX_CBU_URL`, `FX_CBUAE_URL`, `FX_RBI_URL` |
| **E-invoices** | Sends invoices to IS ESF (Kazakhstan), Didox (Uzbekistan) and a Peppol access point (UAE) and records the reply | `EINV_KZ_ESF_*`, `EINV_UZ_DIDOX_*`, `EINV_AE_PEPPOL_*`. IS ESF also needs a signing service for the company's digital signature |
| **1C** | Posts accounting documents to 1C and exchanges payroll | `X1C_HTTP_*`, `ONEC_PAYROLL_*`. Files can be downloaded and loaded by hand instead |
| **ESUTD** | Registers employment contracts with the Kazakhstan labour-contract system | `ESUTD_API_URL`, `ESUTD_API_KEY` |
| **KEDEN customs** | Sends goods and transit declarations and receives status | `KEDEN_API_URL`, `KEDEN_API_KEY` |
| **eCMR / eTIR** | Sends electronic consignment notes and TIR messages | `ECMR_PROVIDER_*`, `ETIR_GATEWAY_*` |
| **Sanctions lists** | Loads watch-lists from a provider every day | `SANCTIONS_FEED_URL`, `SANCTIONS_FEED_KEY`. Lists can also be imported as CSV or JSON |
| **Spot rates and schedules** | Market rates and sailing schedules | `SPOT_RATE_*`, `SCHEDULE_*` |
| **Tracking** | Container, vessel and rail wagon events | `TRACKING_API_*`, `RAIL_TRACKING_API_*`, `TRACKING_WEBHOOK_SECRET` |
| **GPS** | Vehicle positions and mileage from Wialon | `WIALON_HOST`, `WIALON_TOKEN` |
| **E-signature** | Sends a contract for signing by link, or with a Kazakhstan digital signature | `CRM_ESIGN_*`, `CRM_EDS_*` |
| **Carriers and agents** | Booking, shipping instructions, VGM, e-AWB; agent data exchange | `INTG_<CODE>_TOKEN` / `INTG_<CODE>_KEY` per connection set up under Administration → Connections |
| **Microsoft 365** | Sign in with Microsoft, Outlook mail and calendar, Teams, SharePoint | `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `MS_REDIRECT_URL`, `MS_GRAPH_REDIRECT_URL`, `INTG_TOKEN_KEY`, `TEAMS_WEBHOOK_URL`, `SHAREPOINT_*` |
| **WhatsApp and Telegram** | Milestone alerts and tracking replies | `WHATSAPP_*`, `TELEGRAM_*` |
| **Power BI** | A reporting data set written as files or read through the API | `BI_EXPORT_DIR`; a role "BI Reader" for the API key |
| **Support mailbox** | Turns an email into a ticket | `SUPPORT_INBOUND_SECRET`, `SUPPORT_INBOUND_ADDRESS`; the mail service must forward messages to the server |

## Development

```bash
npm run dev          # API on :4000 with auto-restart, web on http://127.0.0.1:5173 with hot reload
npm test             # server tests (Vitest): business rules, API, permissions, reports, connections
npm run e2e          # browser tests (Playwright) against a fresh throw-away database
npm run typecheck    # TypeScript, server and web
```

`npm run e2e` needs the Playwright browser once: `npx playwright install chromium`.

To run the suites against a PostgreSQL server instead of the embedded engine:

```bash
TEST_DATABASE_URL=postgres://user:pass@host:5432/postgres npm test          # creates a new database per test app
E2E_DATABASE_URL=postgres://user:pass@host:5432/an_empty_database npm run e2e
E2E_SLOW=8 E2E_DATABASE_URL=... npm run e2e                                  # a distant database: every wait is 8 times longer
```

### Layout

```
shared/      formula evaluator, figure-sentence patterns and the metadata types used by both sides
server/src/
  core/      generic engine: metadata, CRUD, permissions, audit, sessions
  modules/   one file per area declaring its business objects
  modules/ext/  one file per department module, loaded in name order
  services/ext/ the rules, boards, documents and connections of the department modules
  services/  business rules: accounting, operations, sales, customs, reports; messaging (outbox), automation, API description, AI, signing
  i18n.ts    language packs (i18n/ru.json, kk.json, zh.json, uz.json)
  tools/     labels.ts lists the texts a language pack still lacks; patterns.ts collects the sentences boards and reports build with figures
  print/     printable documents
  seed/      reference data and the demo company
  app.ts     HTTP routes
server/test/ Vitest suites
web/src/     React app: generic list and form screens, dashboard, reports, rate finder, assistant, integrations
web/src/ext/ pages of the department modules: phone screens, documents centre, instant quote
web/public/  logo, icons, install manifest and service worker
e2e/         Playwright suite
video/       narrated walkthrough video and the script that records it (see video/README.md)
docs/        architecture notes
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how to add a field, a business object or a report.

## Known limits

- **Reference data needs checking before go-live.** Port and airport codes, carrier codes, HS chapters and the sample exchange rates were entered from general knowledge, not downloaded from an official source. Review them under Masters, and enter your own exchange rates.
- **Tax.** Tax codes post to one output and one input tax account. Indian GST is not split into CGST / SGST / IGST ledgers, and there is no Indian e-invoice or e-way-bill filing. Have your accountant review the chart of accounts, the tax codes and rules of each country pack, the treaty rates for withholding tax and the 1C / IFRS account mapping.
- **Country figures are starting values, not confirmed ones.** The Kazakhstan payroll rate set for 2026 (monthly calculation index, minimum wage, thresholds, caps and payment codes) ships marked "not confirmed" and must be checked by the chief accountant before the first run. The same applies to EAEU tariff codes, duty rates and customs fees, storage and evidence deadlines, road weight and size limits, the UN dangerous-goods register, emission factors, overtime rules and public holidays.
- **Links to outside systems are built but not commissioned.** See [Connections of the department modules](#connections-of-the-department-modules): each was tested against a stand-in, never against the live service. Message layouts for IS ESF, Didox, Peppol, KEDEN, eCMR / eTIR and 1C follow this system's reading of the published formats and need confirming with the provider.
- **Outside connections need your own accounts.** Email, SMS, the AI features and signing are off until configured (see Connections). There is no direct link to ICEGATE, to airlines or to banks: the system prepares the data and receives status through its API. Carrier tracking links and events depend on the carrier or provider.
- **Indian customs data is a starting point.** The item master, duty, drawback and RoDTEP rates, customs exchange rates and notifications in the demo are samples. Enter the rates in force and have your customs staff check a declaration before relying on the figures. The filing data file is this system's own JSON layout, not the ICEGATE message format, and the manifest file is "SCMTR-style", not a certified SCMTR message.
- **AI answers need checking.** The assistant and document reading are produced by an AI service from what it was shown. Everything read from a document is shown before it is saved; check figures against the record or report. The AI features were tested with a stand-in for the service, not with live calls.
- **Translations need a native review.** Russian, Kazakh, Chinese and Uzbek cover the interface (about 10,000 texts each, listed by `node src/tools/labels.ts <code>`) but were written by an AI service in separate parts and have not been checked by a native speaker in the trade; the same term can be worded differently in two places, and a few English texts with two meanings share one translation. Sentences that dashboards and reports build with figures in them are translated by pattern (`server/src/i18n/patterns.json`, collected from the demo data by `server/src/tools/patterns.ts`); a sentence the demo data never produced, a sentence with a company name or record number inside it, an error message from the server, the sign-in page and the public tracking page stay in English. Help lines quote values to type (weekday names, ticket categories, CSV column headings) in English because the server reads them in English. Hindi, Tamil and Arabic cover menus, buttons and common field names only. Corrections are made under Administration → Translations or in `server/src/i18n/<code>.json`. Printed documents other than the Russian / English invoice, quotation, contract and the CIS acts are in English, and document templates have English and Russian text but no Kazakh text yet.
- **PDF** is produced with the browser's "Save as PDF" in the print dialog.
- **No app-store mobile app.** The phone screens are web pages (`/m`) that can be installed from the browser. The driver and sales-visit screens queue what is entered without a signal and send it later; warehouse scanning and incident reporting need a connection.
- **Payroll** calculates Kazakhstan pay from the rate set; leave and sick pay from average earnings are entered, not calculated. Commission, final settlement and lease cost are calculated but not posted to the ledger.
- **Files.** The Documents Centre stores files on this server and links to the matching SharePoint folder; it does not copy files to SharePoint. Search matches words in titles, numbers, tags and the text of PDF (with a text layer), Word, Excel, PowerPoint, OpenDocument and text files; scanned images are not read. Documents are archived, never deleted.
- **Backups** made by the server (nightly, and with **Back Up Now**) hold every table of the database, on the embedded engine and on a PostgreSQL server alike, and are written to this server's disk: copy them elsewhere, and back up the `uploads` folder separately. On a hosted PostgreSQL keep the provider's own backups switched on as well. Restoring is a command run on the server into an empty database; it has been tested, but rehearse it on your own installation before you rely on it.
- **Imports without a screen.** Tracking events, purchase orders, attendance, spot rates and sanctions lists are loaded through the API or by paste; bank statements are pasted into a text field.
- **Money received on account** (a receipt with no invoice chosen) shows in the aging report and counts towards the credit limit, but there is no screen to set it against an invoice later. To use it, cancel the receipt and enter it again with the invoice allocated.
- **Reports and the dashboard follow module access.** A role's per-object overrides (`entity:<name>` in the role's permissions) apply to lists and records, not to reports: anyone with view access to Finance can run the finance reports.
- **One server process.** The embedded database supports a single process, and company settings are cached in memory, so do not run several copies against one database.

## Licences

The application code is yours; no licence has been chosen for it. Every third-party component is open source: Fastify, node-postgres, React, React Router, Vite, Vitest, pdf-lib, unpdf and node-signpdf (MIT), Nodemailer (MIT-0), PGlite, Playwright and the Anthropic SDK (Apache-2.0), PostgreSQL (PostgreSQL Licence), Lucide icons (ISC), IBM Plex fonts (SIL OFL). The AI features call Anthropic's Claude API, a paid service, only when you set a key.
