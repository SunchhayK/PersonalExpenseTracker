const CATEGORY_RULES: Array<{ category: string; pattern: RegExp }> = [
  {
    category: 'Rent & Housing',
    pattern:
      /\b(rent|lease|landlord|apartment|condo\s*fee|hydro-?quebec|hydro\s+quebec|utilities|property\s+management|housing)\b/i,
  },
  {
    category: 'Health Insurance',
    pattern:
      /\b(health\s*insurance|medical\s*insurance|blue\s*cross|croix\s*bleue|sun\s*life|manulife|desjardins\s*ins|guard\.?me|safetywing|ramq|travel\s*insurance)\b/i,
  },
  {
    category: 'Flights & Travel',
    pattern:
      /\b(air\s*canada|westjet|airasia|cambodia\s*angkor|singapore\s*air|ana|jal|united|delta|american\s*air|expedia|agoda|booking\.com|trip\.com|skyscanner|airline|airport|duty\s*free)\b/i,
  },
  {
    category: 'Lodging',
    pattern: /\b(hotel|hostel|airbnb|resort|inn|marriott|hilton|hyatt|accor|motel|lodge|suites)\b/i,
  },
  {
    category: 'Transport',
    pattern:
      /\b(grab|passapp|uber|lyft|taxi|tuktuk|tuk\s*tuk|stm|opus|bixi|exo|rem\b|metro|ttc|translink|presto|compass|rail|train|bus|ferry|parking|shell|esso|petro|chevron|fuel|gas)\b/i,
  },
  {
    category: 'Food & Dining',
    pattern:
      /\b(coffee|cafe|starbucks|brown\s*coffee|tim\s*hortons|mcdonald|kfc|burger|pizza|sushi|ramen|noodle|pho|restaurant|bistro|bakery|bar|pub|kitchen|grill|foodpanda|nham24|wownow|doordash|ubereats|eats|tea|boba)\b/i,
  },
  {
    category: 'Groceries',
    pattern:
      /\b(lucky\s*supermarket|aeon|super\s*duper|chip\s*mong|makro|7-?eleven|circle\s*k|loblaws|no\s*frills|metro\s*grocery|iga|provigo|maxi|super\s*c|sobeys|walmart|costco|superstore|freshco|t&t|market|mart|grocery)\b/i,
  },
  {
    category: 'Shopping',
    pattern:
      /\b(amazon|uniqlo|zara|h&m|apple\s*store|best\s*buy|ikea|decathlon|sephora|shoppers\s*drug|pharmaprix|jean\s*coutu|miniso|mall|store|boutique)\b/i,
  },
  {
    category: 'Health',
    pattern: /\b(pharmacy|clinic|hospital|dental|doctor|u-?care|rexall|med|health)\b/i,
  },
  {
    category: 'Entertainment',
    pattern: /\b(cinema|movie|ticket|museum|park|tour|concert|netflix|spotify|steam|club|spa)\b/i,
  },
  {
    category: 'Telecom & SIM',
    pattern:
      /\b(smart\s*axiata|cellcard|metfone|airalo|holafly|fizz|videotron|public\s*mobile|freedom\s*mobile|chatr|lucky\s*mobile|rogers|bell|telus|fido|koodo|esim|sim\s*card)\b/i,
  },
  {
    category: 'Fees & ATM',
    pattern: /\b(atm|withdrawal|fee|fx\s*markup|foreign\s*transaction|interest|service\s*charge)\b/i,
  },
];

const PROVIDER_CATEGORY_FALLBACKS = new Map<string, string>([
  ['FOOD AND DRINK', 'Food & Dining'],
  ['TRANSPORTATION', 'Transport'],
  ['TRAVEL', 'Flights & Travel'],
  ['ENTERTAINMENT', 'Entertainment'],
  ['MEDICAL', 'Health'],
  ['BANK FEES', 'Fees & ATM'],
  ['GENERAL MERCHANDISE', 'Shopping'],
  ['GROCERIES', 'Groceries'],
]);

export function categorizeMerchant(merchant: string, providerCategory?: string): string {
  const safeMerchant = typeof merchant === 'string' ? merchant : '';
  const safeProvider = typeof providerCategory === 'string' ? providerCategory.trim() : '';
  const combined = `${safeMerchant} ${safeProvider}`;
  for (const rule of CATEGORY_RULES) {
    if (rule.pattern.test(combined)) {
      return rule.category;
    }
  }
  if (safeProvider) {
    const mapped = PROVIDER_CATEGORY_FALLBACKS.get(safeProvider.toUpperCase());
    if (mapped) return mapped;
    return safeProvider;
  }
  return 'Other';
}
