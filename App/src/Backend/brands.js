import { store } from './store.js';

export const DEFAULT_BRAND_CATALOG = [
  {
    id: 'leafloom',
    name: 'LeafLoom',
    tagline: 'Breathable everyday ethnic & casual wear',
    category: 'Apparel',
    accent: '#2e7d32',
    isShopBrand: true,
    settings: {
      tone: 'warm',
      allowedActions: ['reattempt', 'address_update', 'prepaid', 'rto'],
      languages: ['en', 'hi', 'ta', 'hinglish'],
      reminderDelayMinutes: 15,
    },
    products: [
      { id: 'll-kurta', sku: 'LL-KUR-101', name: 'Handloom Cotton Kurta', price: 799, shipping: 49, description: 'Soft indigo-piped cotton kurta for daily wear.' },
      { id: 'll-tee', sku: 'LL-TEE-102', name: 'Combed Cotton T-shirt', price: 449, shipping: 40, description: 'Relaxed fit crew neck tee in forest green.' },
      { id: 'll-stole', sku: 'LL-STL-103', name: 'Linen Blend Stole', price: 349, shipping: 35, description: 'Lightweight woven stole with fringed ends.' },
    ],
  },
  {
    id: 'puredew',
    name: 'PureDew',
    tagline: 'Gentle botanical skincare Essentials',
    category: 'Skincare',
    accent: '#43a047',
    isShopBrand: true,
    settings: {
      tone: 'friendly',
      allowedActions: ['reattempt', 'address_update', 'prepaid', 'rto'],
      languages: ['en', 'hi', 'ta', 'hinglish'],
      reminderDelayMinutes: 15,
    },
    products: [
      { id: 'pd-wash', sku: 'PD-FW-201', name: 'Neem & Aloe Face Wash', price: 299, shipping: 40, description: 'Soap-free daily cleanser for fresh skin.' },
      { id: 'pd-serum', sku: 'PD-SR-202', name: 'Botanical Glow Serum', price: 649, shipping: 0, description: 'Hydrating 30ml glass dropper serum.' },
      { id: 'pd-gel', sku: 'PD-GL-203', name: 'Soothing Cucumber Gel', price: 349, shipping: 35, description: 'Cooling gel moisturiser for humid days.' },
    ],
  },
  {
    id: 'pulsearc',
    name: 'PulseArc',
    tagline: 'Clean audio & daily grooming tech',
    category: 'Electronics',
    accent: '#1b5e20',
    isShopBrand: true,
    settings: {
      tone: 'concise',
      allowedActions: ['reattempt', 'address_update', 'prepaid', 'rto'],
      languages: ['en', 'hi', 'ta', 'hinglish'],
      reminderDelayMinutes: 10,
    },
    products: [
      { id: 'pa-buds', sku: 'PA-EB-301', name: 'Wireless Earbuds Mini', price: 1199, shipping: 0, description: '30-hour battery with crisp voice pickup.' },
      { id: 'pa-trim', sku: 'PA-TR-302', name: 'Precision Beard Trimmer', price: 899, shipping: 49, description: 'USB-C rechargeable trimmer with 4 combs.' },
      { id: 'pa-cable', sku: 'PA-CB-303', name: 'Braided USB-C Cable', price: 249, shipping: 30, description: '1.5m tangle-free fast charging cable.' },
    ],
  },
  {
    id: 'nestora',
    name: 'Nestora',
    tagline: 'Calm home comfort & sleep goods',
    category: 'Home',
    accent: '#0f3d2a',
    isShopBrand: true,
    settings: {
      tone: 'formal',
      allowedActions: ['reattempt', 'address_update', 'prepaid', 'rto'],
      languages: ['en', 'hi', 'ta', 'hinglish'],
      reminderDelayMinutes: 15,
    },
    products: [
      { id: 'ns-pillow', sku: 'NS-PL-401', name: 'Cloud Support Pillow', price: 749, shipping: 60, description: 'Breathable microfiber pillow with cotton shell.' },
      { id: 'ns-sheet', sku: 'NS-BS-402', name: 'Percale Cotton Bedsheet', price: 1399, shipping: 0, description: 'Queen size crisp weave sheet with 2 covers.' },
      { id: 'ns-towel', sku: 'NS-TW-403', name: 'Waffle Bath Towel', price: 549, shipping: 45, description: 'Quick-dry lightweight cotton bath towel.' },
    ],
  },
  {
    id: 'vervetint',
    name: 'VerveTint',
    tagline: 'Minimal colour & lip care staples',
    category: 'Beauty',
    accent: '#388e3c',
    isShopBrand: true,
    settings: {
      tone: 'friendly',
      allowedActions: ['reattempt', 'address_update', 'prepaid', 'rto'],
      languages: ['en', 'hi', 'ta', 'hinglish'],
      reminderDelayMinutes: 15,
    },
    products: [
      { id: 'vt-lip', sku: 'VT-LP-501', name: 'Soft Matte Lipstick', price: 499, shipping: 35, description: 'Weightless everyday rosewood matte shade.' },
      { id: 'vt-balm', sku: 'VT-BL-502', name: 'Tinted Shea Lip Balm', price: 249, shipping: 30, description: 'Nourishing sheer berry balm with SPF.' },
      { id: 'vt-tint', sku: 'VT-CT-503', name: 'Cheek & Lip Dew Tint', price: 399, shipping: 35, description: 'Buildable gel tint for a natural flush.' },
    ],
  },
];

// Pilot dataset brand names (settings only; rendered with our generic monogram SVG badges, NOT real brand logos)
const PILOT_BRAND_NAMES = [
  'Bewakoof',
  'Plum',
  'boAt',
  'Mamaearth',
  'Snitch',
  'Wakefit',
  'Sugar Cosmetics',
  'Lenskart Lite',
  'Bombay Shaving Co',
  'The Souled Store',
];

function makePilotBrandEntry(name) {
  return {
    id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    name,
    tagline: 'TMS pilot brand (settings profile)',
    category: 'Pilot',
    accent: '#0f3d2a',
    isShopBrand: false,
    settings: {
      tone: 'warm',
      allowedActions: ['reattempt', 'address_update', 'prepaid', 'rto'],
      languages: ['en', 'hi', 'ta', 'hinglish'],
      reminderDelayMinutes: 15,
    },
    products: [],
  };
}

export async function ensureBrandsSeeded() {
  return store.update('brands.json', (brands) => {
    const list = Array.isArray(brands) ? brands : [];
    const byId = new Set(list.map((b) => b.id));
    const byName = new Set(list.map((b) => String(b.name).toLowerCase()));
    let changed = false;

    for (const b of DEFAULT_BRAND_CATALOG) {
      if (!byId.has(b.id) && !byName.has(b.name.toLowerCase())) {
        list.push(structuredClone(b));
        changed = true;
      }
    }
    for (const name of PILOT_BRAND_NAMES) {
      const entry = makePilotBrandEntry(name);
      if (!byId.has(entry.id) && !byName.has(name.toLowerCase())) {
        list.push(entry);
        changed = true;
      }
    }
    return changed ? list : list;
  });
}

export async function getAllBrands() {
  await ensureBrandsSeeded();
  return store.read('brands.json');
}

export async function getBrandSettings(brandName) {
  const defaultSettings = {
    tone: 'warm',
    allowedActions: ['reattempt', 'address_update', 'prepaid', 'rto'],
    languages: ['en', 'hi', 'ta', 'hinglish'],
    reminderDelayMinutes: 15,
  };
  if (!brandName) return defaultSettings;
  const brands = await getAllBrands();
  const match = brands.find(
    (b) => b.name.toLowerCase() === String(brandName).toLowerCase() || b.id === String(brandName).toLowerCase()
  );
  if (!match || !match.settings) return defaultSettings;
  return {
    tone: match.settings.tone || 'warm',
    allowedActions: Array.isArray(match.settings.allowedActions) ? match.settings.allowedActions : defaultSettings.allowedActions,
    languages: Array.isArray(match.settings.languages) && match.settings.languages.length ? match.settings.languages : defaultSettings.languages,
    reminderDelayMinutes: Number(match.settings.reminderDelayMinutes || 15),
  };
}

export async function updateBrandSettings(brandIdOrName, patch) {
  await ensureBrandsSeeded();
  const allowedTones = ['warm', 'friendly', 'formal', 'concise'];
  const allowedActionKeys = ['reattempt', 'address_update', 'prepaid', 'rto'];
  const allowedLangKeys = ['en', 'hi', 'ta', 'hinglish'];

  let updated = null;
  await store.update('brands.json', (brands) => {
    const idx = brands.findIndex(
      (b) => b.id === brandIdOrName || b.name.toLowerCase() === String(brandIdOrName).toLowerCase()
    );
    if (idx === -1) return brands;
    const curr = brands[idx];
    const nextSettings = {
      tone: allowedTones.includes(patch.tone) ? patch.tone : (curr.settings?.tone || 'warm'),
      allowedActions: Array.isArray(patch.allowedActions)
        ? patch.allowedActions.filter((a) => allowedActionKeys.includes(a))
        : (curr.settings?.allowedActions || allowedActionKeys),
      languages: Array.isArray(patch.languages) && patch.languages.some((l) => allowedLangKeys.includes(l))
        ? patch.languages.filter((l) => allowedLangKeys.includes(l))
        : (curr.settings?.languages || allowedLangKeys),
      reminderDelayMinutes: Math.max(0.1, Math.min(240, Number(patch.reminderDelayMinutes ?? curr.settings?.reminderDelayMinutes ?? 15))),
    };
    brands[idx] = { ...curr, settings: nextSettings, updatedAt: new Date().toISOString() };
    updated = brands[idx];
    return brands;
  });
  return updated;
}
