// Sales department additions: the contract life cycle with Transport Order annexes, the tender register with the
// pre-qualification library, the margin guard on quotations, sales targets with commission, and lead capture forms.
// Each part lives in its own file under services/ext/ and registers itself when it is imported.
import { addNav } from '../../core/registry.ts';
import '../../services/ext/crm-rules.ts';     // Sales Rules, margin guard, quotation validity
import '../../services/ext/crm-contracts.ts'; // contract life cycle, signature, contract value, Transport Order annex
import '../../services/ext/crm-tenders.ts';   // tenders, bid calendar, pre-qualification library
import '../../services/ext/crm-targets.ts';   // sales targets, Sales Performance, commission
import '../../services/ext/crm-leads.ts';     // lead capture forms and the public address they post to
import '../../services/ext/crm-demo.ts';

addNav('Sales & CRM', [
  ['Tenders', '/e/tender', 'tender'],
  ['Bid Calendar', '/board/tender_calendar', 'tender'],
  ['Pre-Qualification Library', '/e/crm_prequal_doc', 'crm_prequal_doc'],
  ['Contract Transport Orders', '/e/crm_contract_annex', 'crm_contract_annex'],
  ['Sales Performance', '/board/crm_sales_performance', 'crm_sales_target'], // its tiles open the targets and the commission statements
  ['Commission Statements', '/e/crm_commission', 'crm_commission'],
  ['Lead Capture Forms', '/e/crm_lead_form', 'crm_lead_form'],
]);
addNav('Administration', [['Sales Rules', '/e/crm_settings/1', 'crm_settings']]);
