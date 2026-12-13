// Interface languages. Each pack translates the menus, screens, field names and buttons; anything not listed stays in
// English until an administrator adds it under Administration → Translations. Data and messages from the server are
// not translated; printed documents have their own bilingual versions (print/bilingual.ts).
// Russian, Kazakh, Chinese and Uzbek are full packs kept as one JSON file each in i18n/ (English text → translation);
// `node src/tools/labels.ts <code>` lists what a pack still lacks. Hindi, Tamil and Arabic are the short table below.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cached } from './core/events.ts';
import type { Db } from './db/adapter.ts';

export const LANGS = ['English', 'Русский (Russian)', 'Қазақша (Kazakh)', '中文 (Chinese)', 'Oʻzbekcha (Uzbek)', 'हिन्दी (Hindi)', 'தமிழ் (Tamil)', 'العربية (Arabic)'];
/** Languages kept as a file: language name → file code (also the code put on the page for the browser). */
export const PACK_FILES: Record<string, string> = { 'Русский (Russian)': 'ru', 'Қазақша (Kazakh)': 'kk', '中文 (Chinese)': 'zh', 'Oʻzbekcha (Uzbek)': 'uz' };
const TABLE = ['हिन्दी (Hindi)', 'தமிழ் (Tamil)', 'العربية (Arabic)'];

// English: [Hindi, Tamil, Arabic]
const WORDS: Record<string, [string, string, string]> = {
  Dashboard: ['डैशबोर्ड', 'முகப்புப் பலகை', 'لوحة المعلومات'], Reports: ['रिपोर्ट', 'அறிக்கைகள்', 'التقارير'],
  'Sales & CRM': ['बिक्री और सीआरएम', 'விற்பனை & CRM', 'المبيعات وإدارة العملاء'], Operations: ['संचालन', 'செயல்பாடுகள்', 'العمليات'],
  Transport: ['परिवहन', 'போக்குவரத்து', 'النقل'], Customs: ['सीमा शुल्क', 'சுங்கம்', 'الجمارك'], Warehouse: ['गोदाम', 'கிடங்கு', 'المستودع'],
  Finance: ['वित्त', 'நிதி', 'المالية'], HR: ['मानव संसाधन', 'மனிதவளம்', 'الموارد البشرية'], Masters: ['मास्टर डेटा', 'அடிப்படைத் தரவு', 'البيانات الأساسية'],
  Administration: ['प्रशासन', 'நிர்வாகம்', 'الإدارة'], Tools: ['उपकरण', 'கருவிகள்', 'الأدوات'],
  Prospects: ['संभावित ग्राहक', 'வாய்ப்புள்ள வாடிக்கையாளர்கள்', 'العملاء المحتملون'], Contacts: ['संपर्क', 'தொடர்புகள்', 'جهات الاتصال'], Leads: ['लीड', 'லீட்கள்', 'العملاء المتوقعون'],
  Opportunities: ['अवसर', 'வாய்ப்புகள்', 'الفرص'], Activities: ['गतिविधियाँ', 'செயல்கள்', 'الأنشطة'], Enquiries: ['पूछताछ', 'விசாரணைகள்', 'الاستفسارات'],
  'Rate Finder': ['दर खोजें', 'கட்டணத் தேடல்', 'البحث عن الأسعار'], 'Freight Rates': ['भाड़ा दरें', 'சரக்குக் கட்டணங்கள்', 'أسعار الشحن'], Quotations: ['कोटेशन', 'விலைப்புள்ளிகள்', 'عروض الأسعار'],
  Contracts: ['अनुबंध', 'ஒப்பந்தங்கள்', 'العقود'], 'Email Campaigns': ['ईमेल अभियान', 'மின்னஞ்சல் பிரச்சாரங்கள்', 'حملات البريد'], 'Rate Requests': ['दर अनुरोध', 'கட்டணக் கோரிக்கைகள்', 'طلبات الأسعار'],
  'All Shipments': ['सभी शिपमेंट', 'அனைத்து சரக்குகள்', 'كل الشحنات'], 'Sea Export': ['समुद्री निर्यात', 'கடல் ஏற்றுமதி', 'تصدير بحري'], 'Sea Import': ['समुद्री आयात', 'கடல் இறக்குமதி', 'استيراد بحري'],
  'Air Export': ['हवाई निर्यात', 'வான் ஏற்றுமதி', 'تصدير جوي'], 'Air Import': ['हवाई आयात', 'வான் இறக்குமதி', 'استيراد جوي'], 'Land Freight': ['सड़क भाड़ा', 'தரைவழிச் சரக்கு', 'الشحن البري'],
  Consolidations: ['समेकन', 'ஒருங்கிணைப்புகள்', 'الشحنات المجمعة'], Tasks: ['कार्य', 'பணிகள்', 'المهام'],
  'Transport Orders': ['परिवहन आदेश', 'போக்குவரத்து ஆணைகள்', 'أوامر النقل'], Vehicles: ['वाहन', 'வாகனங்கள்', 'المركبات'], Drivers: ['चालक', 'ஓட்டுநர்கள்', 'السائقون'],
  Declarations: ['घोषणाएँ', 'அறிவிப்புகள்', 'البيانات الجمركية'], 'Shipping Bills': ['शिपिंग बिल', 'ஷிப்பிங் பில்கள்', 'فواتير الشحن'], 'Bills of Entry': ['बिल ऑफ एंट्री', 'பில் ஆஃப் என்ட்ரி', 'بيانات الدخول'],
  'Customer Invoices': ['ग्राहक चालान', 'வாடிக்கையாளர் விலைப்பட்டியல்கள்', 'فواتير العملاء'], 'Vendor Bills': ['विक्रेता बिल', 'விற்பனையாளர் பில்கள்', 'فواتير الموردين'],
  'Credit Notes': ['क्रेडिट नोट', 'கிரெடிட் நோட்டுகள்', 'إشعارات دائنة'], 'Debit Notes': ['डेबिट नोट', 'டெபிட் நோட்டுகள்', 'إشعارات مدينة'], Receipts: ['प्राप्तियाँ', 'வரவுகள்', 'المقبوضات'],
  Payments: ['भुगतान', 'செலுத்தல்கள்', 'المدفوعات'], Journals: ['जर्नल', 'ஜர்னல்கள்', 'القيود'], 'Chart of Accounts': ['खातों का चार्ट', 'கணக்கு அட்டவணை', 'دليل الحسابات'],
  'Purchase Orders': ['खरीद आदेश', 'கொள்முதல் ஆணைகள்', 'أوامر الشراء'], 'Fixed Assets': ['स्थायी संपत्ति', 'நிலையான சொத்துகள்', 'الأصول الثابتة'], Remittances: ['प्रेषण', 'பணப் பரிமாற்றங்கள்', 'الحوالات'],
  'Cash Vouchers': ['नकद वाउचर', 'ரொக்க வவுச்சர்கள்', 'سندات نقدية'], 'Payment Indents': ['भुगतान मांगपत्र', 'கட்டணக் கோரிக்கைகள்', 'طلبات الدفع'],
  Employees: ['कर्मचारी', 'பணியாளர்கள்', 'الموظفون'], Departments: ['विभाग', 'துறைகள்', 'الأقسام'], Organizations: ['संगठन', 'நிறுவனங்கள்', 'المؤسسات'],
  Customers: ['ग्राहक', 'வாடிக்கையாளர்கள்', 'العملاء'], Vendors: ['विक्रेता', 'விற்பனையாளர்கள்', 'الموردون'], Agents: ['एजेंट', 'முகவர்கள்', 'الوكلاء'],
  'Ports & Airports': ['बंदरगाह और हवाई अड्डे', 'துறைமுகங்கள் & விமான நிலையங்கள்', 'الموانئ والمطارات'], Carriers: ['वाहक', 'கேரியர்கள்', 'الناقلون'], Vessels: ['जहाज़', 'கப்பல்கள்', 'السفن'],
  Currencies: ['मुद्राएँ', 'நாணயங்கள்', 'العملات'], 'Exchange Rates': ['विनिमय दरें', 'மாற்று விகிதங்கள்', 'أسعار الصرف'], Countries: ['देश', 'நாடுகள்', 'الدول'],
  'Company Settings': ['कंपनी सेटिंग', 'நிறுவன அமைப்புகள்', 'إعدادات الشركة'], Branches: ['शाखाएँ', 'கிளைகள்', 'الفروع'], Users: ['उपयोगकर्ता', 'பயனர்கள்', 'المستخدمون'],
  'Roles & Permissions': ['भूमिकाएँ और अनुमतियाँ', 'பங்குகள் & அனுமதிகள்', 'الأدوار والصلاحيات'], 'Audit Log': ['ऑडिट लॉग', 'தணிக்கைப் பதிவு', 'سجل التدقيق'],
  Outbox: ['आउटबॉक्स', 'அனுப்பு பெட்டி', 'صندوق الصادر'], 'API Keys': ['एपीआई कुंजियाँ', 'API விசைகள்', 'مفاتيح API'], Webhooks: ['वेबहुक', 'வெப்ஹூக்குகள்', 'ويب هوك'],
  'Automation Rules': ['स्वचालन नियम', 'தானியக்க விதிகள்', 'قواعد الأتمتة'], 'Custom Fields': ['कस्टम फ़ील्ड', 'தனிப்பயன் புலங்கள்', 'حقول مخصصة'], Translations: ['अनुवाद', 'மொழிபெயர்ப்புகள்', 'الترجمات'],
  'Report Builder': ['रिपोर्ट बिल्डर', 'அறிக்கை உருவாக்கி', 'منشئ التقارير'], Assistant: ['सहायक', 'உதவியாளர்', 'المساعد'], Integrations: ['एकीकरण', 'ஒருங்கிணைப்புகள்', 'التكاملات'],
  // buttons and common words
  Save: ['सहेजें', 'சேமி', 'حفظ'], 'Save and Close': ['सहेजें और बंद करें', 'சேமித்து மூடு', 'حفظ وإغلاق'], Cancel: ['रद्द करें', 'ரத்து', 'إلغاء'], Delete: ['हटाएँ', 'நீக்கு', 'حذف'],
  Edit: ['संपादित करें', 'திருத்து', 'تعديل'], New: ['नया', 'புதிய', 'جديد'], Search: ['खोजें', 'தேடு', 'بحث'], Export: ['निर्यात', 'ஏற்றுமதி', 'تصدير'], Import: ['आयात', 'இறக்குமதி', 'استيراد'],
  Print: ['प्रिंट', 'அச்சிடு', 'طباعة'], Copy: ['प्रतिलिपि', 'நகலெடு', 'نسخ'], Close: ['बंद करें', 'மூடு', 'إغلاق'], Filters: ['फ़िल्टर', 'வடிகட்டிகள்', 'عوامل التصفية'], 'Clear filters': ['फ़िल्टर हटाएँ', 'வடிகட்டிகளை நீக்கு', 'مسح عوامل التصفية'],
  Previous: ['पिछला', 'முந்தைய', 'السابق'], Next: ['अगला', 'அடுத்து', 'التالي'], Total: ['कुल', 'மொத்தம்', 'الإجمالي'], General: ['सामान्य', 'பொது', 'عام'], History: ['इतिहास', 'வரலாறு', 'السجل'], Files: ['फ़ाइलें', 'கோப்புகள்', 'الملفات'],
  'Sign out': ['साइन आउट', 'வெளியேறு', 'تسجيل الخروج'], 'Change password': ['पासवर्ड बदलें', 'கடவுச்சொல்லை மாற்று', 'تغيير كلمة المرور'], Notifications: ['सूचनाएँ', 'அறிவிப்புகள்', 'الإشعارات'],
  Language: ['भाषा', 'மொழி', 'اللغة'], Yes: ['हाँ', 'ஆம்', 'نعم'], No: ['नहीं', 'இல்லை', 'لا'], All: ['सभी', 'அனைத்தும்', 'الكل'], Any: ['कोई भी', 'எதுவும்', 'أي'], 'Bulk Update': ['एक साथ बदलें', 'மொத்தமாக மாற்று', 'تحديث جماعي'],
  // common field names
  Number: ['संख्या', 'எண்', 'الرقم'], Name: ['नाम', 'பெயர்', 'الاسم'], Status: ['स्थिति', 'நிலை', 'الحالة'], Date: ['दिनांक', 'தேதி', 'التاريخ'], Customer: ['ग्राहक', 'வாடிக்கையாளர்', 'العميل'],
  Vendor: ['विक्रेता', 'விற்பனையாளர்', 'المورد'], Shipper: ['प्रेषक', 'அனுப்புநர்', 'الشاحن'], Consignee: ['प्राप्तकर्ता', 'பெறுநர்', 'المرسل إليه'], Origin: ['मूल स्थान', 'புறப்படும் இடம்', 'المنشأ'],
  Destination: ['गंतव्य', 'சேருமிடம்', 'الوجهة'], Mode: ['माध्यम', 'முறை', 'وسيلة النقل'], Direction: ['दिशा', 'திசை', 'الاتجاه'], Carrier: ['वाहक', 'கேரியர்', 'الناقل'], Vessel: ['जहाज़', 'கப்பல்', 'السفينة'],
  Currency: ['मुद्रा', 'நாணயம்', 'العملة'], Amount: ['राशि', 'தொகை', 'المبلغ'], Quantity: ['मात्रा', 'அளவு', 'الكمية'], Rate: ['दर', 'விகிதம்', 'السعر'], Description: ['विवरण', 'விளக்கம்', 'الوصف'],
  Remarks: ['टिप्पणी', 'குறிப்புகள்', 'ملاحظات'], Notes: ['नोट्स', 'குறிப்புகள்', 'ملاحظات'], Branch: ['शाखा', 'கிளை', 'الفرع'], Email: ['ईमेल', 'மின்னஞ்சல்', 'البريد الإلكتروني'], Phone: ['फ़ोन', 'தொலைபேசி', 'الهاتف'],
  Address: ['पता', 'முகவரி', 'العنوان'], City: ['शहर', 'நகரம்', 'المدينة'], Country: ['देश', 'நாடு', 'الدولة'], Commodity: ['वस्तु', 'சரக்கு வகை', 'السلعة'], Weight: ['वज़न', 'எடை', 'الوزن'], Volume: ['आयतन', 'கன அளவு', 'الحجم'],
  Packages: ['पैकेज', 'பொதிகள்', 'الطرود'], Containers: ['कंटेनर', 'கொள்கலன்கள்', 'الحاويات'], Charges: ['शुल्क', 'கட்டணங்கள்', 'الرسوم'], Milestones: ['पड़ाव', 'மைல்கற்கள்', 'المراحل'],
  Revenue: ['राजस्व', 'வருவாய்', 'الإيرادات'], Cost: ['लागत', 'செலவு', 'التكلفة'], Profit: ['लाभ', 'லாபம்', 'الربح'], Tax: ['कर', 'வரி', 'الضريبة'], Balance: ['शेष', 'இருப்பு', 'الرصيد'],
  'Due Date': ['देय तिथि', 'செலுத்த வேண்டிய தேதி', 'تاريخ الاستحقاق'], 'Sales Person': ['विक्रय प्रतिनिधि', 'விற்பனையாளர்', 'مندوب المبيعات'], Active: ['सक्रिय', 'செயலில்', 'نشط'], Type: ['प्रकार', 'வகை', 'النوع'],
  Shipment: ['शिपमेंट', 'சரக்கு', 'الشحنة'], Shipments: ['शिपमेंट', 'சரக்குகள்', 'الشحنات'], Invoice: ['चालान', 'விலைப்பட்டியல்', 'الفاتورة'], Invoices: ['चालान', 'விலைப்பட்டியல்கள்', 'الفواتير'],
  Quotation: ['कोटेशन', 'விலைப்புள்ளி', 'عرض السعر'], Enquiry: ['पूछताछ', 'விசாரணை', 'الاستفسار'], Lead: ['लीड', 'லீட்', 'عميل متوقع'], Payment: ['भुगतान', 'செலுத்தல்', 'الدفعة'],
};

const packs = new Map<string, Record<string, string>>();
/** The built-in pack of a language (English text → translation); empty for English and for a pack not yet written. */
export function packOf(lang: string): Record<string, string> {
  let p = packs.get(lang);
  if (p) return p;
  p = {};
  const i = TABLE.indexOf(lang), code = PACK_FILES[lang];
  if (i >= 0) for (const [en, t] of Object.entries(WORDS)) p[en] = t[i];
  else if (code) {
    try {
      const raw = JSON.parse(fs.readFileSync(fileURLToPath(new URL(`./i18n/${code}.json`, import.meta.url)), 'utf8'));
      for (const [en, t] of Object.entries(raw)) if (typeof t === 'string' && t.trim()) p[en] = t;
    } catch { /* no pack yet: the screens stay in English */ }
  }
  packs.set(lang, p);
  return p;
}
/** The words of a language that differ from English: the built-in pack, then the administrator's own entries on top. */
export async function wordsFor(db: Db, lang: string): Promise<Record<string, string>> {
  if (!LANGS.includes(lang) || lang === LANGS[0]) return {};
  const all = await cached('translations', async () => (await db.query(`SELECT language, source, target FROM translation`)).rows);
  const out: Record<string, string> = { ...packOf(lang) };
  for (const r of all) if (r.language === lang && r.source && r.target) out[String(r.source).trim()] = r.target;
  return out;
}
