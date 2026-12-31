const WEBHOOK = process.env.DISCORD_VERIFY_WEBHOOK;

const COUNTRY_NAMES = {
  BR:'Brasil',PT:'Portugal',US:'Estados Unidos',MX:'México',AR:'Argentina',
  CO:'Colômbia',PE:'Peru',CL:'Chile',UY:'Uruguai',BO:'Bolívia',PY:'Paraguai',
  VE:'Venezuela',EC:'Equador',CR:'Costa Rica',PA:'Panamá',DO:'Rep. Dominicana',
  GT:'Guatemala',HN:'Honduras',SV:'El Salvador',NI:'Nicarágua',CU:'Cuba',
  RU:'Rússia',BY:'Bielorrússia',UA:'Ucrânia',KZ:'Cazaquistão',
  DE:'Alemanha',FR:'França',GB:'Reino Unido',ES:'Espanha',IT:'Itália',
  NL:'Países Baixos',PL:'Polônia',SE:'Suécia',NO:'Noruega',FI:'Finlândia',
  CA:'Canadá',AU:'Austrália',JP:'Japão',KR:'Coreia do Sul',CN:'China',IN:'Índia',
  TR:'Turquia',ID:'Indonésia',PH:'Filipinas',VN:'Vietnã',TH:'Tailândia',
  ZA:'África do Sul',NG:'Nigéria',EG:'Egito',MA:'Marrocos',
};

function flag(code) {
  if (!code || code.length !== 2) return '🌍';
  try { return String.fromCodePoint(...[...code.toUpperCase()].map(c => 0x1F1E6 + c.charCodeAt(0) - 65)); }
  catch(e) { return '🌍'; }
}

async function fetchUserRap(userId) {
  const numericUserId = Number(userId);
  if (!Number.isSafeInteger(numericUserId) || numericUserId <= 0) return null;

  const deadline = Date.now() + 7000;
  const seenCursors = new Set();
  let cursor = null;
  let totalRap = 0;
  const rapByAssetId = Object.create(null);

  for (let page = 0; page < 40; page++) {
    if (Date.now() >= deadline) return null;

    const url = new URL(`https://inventory.roblox.com/v1/users/${numericUserId}/assets/collectibles`);
    url.searchParams.set('limit', '100');
    url.searchParams.set('sortOrder', 'Asc');
    if (cursor) url.searchParams.set('cursor', cursor);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 1800);
    let response;
    try {
      response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
    } catch(e) {
      return null;
    } finally {
      clearTimeout(timeoutId);
    }

    if (!response.ok) return null;
    let result;
    try { result = await response.json(); }
    catch(e) { return null; }
    if (!Array.isArray(result.data)) return null;

    for (const item of result.data) {
      const value = Number(item.recentAveragePrice);
      if (Number.isFinite(value) && value > 0) {
        totalRap += value;
        const assetId = Number(item.assetId ?? item.id);
        if (Number.isSafeInteger(assetId) && assetId > 0) {
          rapByAssetId[String(assetId)] = (rapByAssetId[String(assetId)] || 0) + value;
        }
      }
    }

    cursor = result.nextPageCursor;
    if (!cursor) return { totalRap: Math.round(totalRap), rapByAssetId };
    if (seenCursors.has(cursor)) return null;
    seenCursors.add(cursor);
  }

  return null;
}

async function fetchCurrentlyWearingAssetIds(userId) {
  const numericUserId = Number(userId);
  if (!Number.isSafeInteger(numericUserId) || numericUserId <= 0) return null;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch(`https://avatar.roblox.com/v1/users/${numericUserId}/currently-wearing`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const result = await response.json();
    if (!Array.isArray(result.assetIds)) return null;
    return [...new Set(result.assetIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
  } catch(e) {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function fetchCatalogItemDetails(assetIds) {
  if (!assetIds.length) return [];
  const endpoint = 'https://catalog.roblox.com/v1/catalog/items/details';
  const batches = [];
  for (let i = 0; i < assetIds.length; i += 100) batches.push(assetIds.slice(i, i + 100));

  const results = await Promise.all(batches.map(async ids => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3500);
    const body = JSON.stringify({ items: ids.map(id => ({ itemType: 'Asset', id })) });
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Origin: 'https://www.roblox.com',
      Referer: 'https://www.roblox.com/',
    };
    try {
      let response = await fetch(endpoint, { method: 'POST', headers, body, signal: controller.signal });
      if (response.status === 403) {
        const csrfToken = response.headers?.get('x-csrf-token');
        if (csrfToken) {
          response = await fetch(endpoint, {
            method: 'POST',
            headers: { ...headers, 'x-csrf-token': csrfToken },
            body,
            signal: controller.signal,
          });
        }
      }
      if (!response.ok) return null;
      const result = await response.json();
      return Array.isArray(result.data) ? result.data : null;
    } catch(e) {
      return null;
    } finally {
      clearTimeout(timeoutId);
    }
  }));

  if (results.every(result => result === null)) return null;
  return results.flatMap(result => result || []);
}

async function fetchAvatarSnapshot(userId) {
  const assetIds = await fetchCurrentlyWearingAssetIds(userId);
  if (assetIds === null) return null;
  const catalogItems = await fetchCatalogItemDetails(assetIds);
  if (catalogItems === null) return null;
  return { assetIds, catalogItems };
}

function calculateAvatarValue(snapshot, rapByAssetId) {
  if (!snapshot) return null;
  const itemsById = new Map(snapshot.catalogItems.map(item => [String(Number(item.id)), item]));
  let total = 0;
  let unavailable = 0;

  const readPrice = value => {
    if (value === null || value === undefined || value === '') return null;
    const price = Number(value);
    return Number.isFinite(price) && price >= 0 ? price : null;
  };

  for (const assetId of snapshot.assetIds) {
    const item = itemsById.get(String(assetId));
    if (!item) { unavailable++; continue; }

    const id = String(assetId);
    const rap = readPrice(rapByAssetId?.[id]);
    const lowestResalePrice = readPrice(item.lowestResalePrice);
    const listedPrice = readPrice(item.price);
    const restrictions = Array.isArray(item.itemRestrictions) ? item.itemRestrictions : [];
    const isLimited = (rap !== null && rap > 0)
      || restrictions.some(value => /limited/i.test(String(value)))
      || item.hasResellers === true
      || (lowestResalePrice !== null && lowestResalePrice > 0);

    if (isLimited) {
      if (rap !== null && rap > 0) total += rap;
      else if (lowestResalePrice !== null && lowestResalePrice > 0) total += lowestResalePrice;
      else if (listedPrice !== null && listedPrice > 0) total += listedPrice;
      else unavailable++;
      continue;
    }

    const isOffSale = item.isOffSale === true || item.priceStatus === 'Off Sale';
    if (listedPrice !== null && !isOffSale
      && (listedPrice > 0 || item.priceStatus === 'Free' || item.isOffSale === false)) {
      total += listedPrice;
    } else {
      unavailable++;
    }
  }

  return { total: Math.round(total), unavailable };
}

async function fetchThumbnail(userId) {
  // Try up to 3 times (Roblox thumbnail can return Pending on first call)
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(
        `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${userId}&size=420x420&format=Png&isCircular=false`
      );
      const data = await r.json();
      const item = data?.data?.[0];
      if (item?.state === 'Completed' && item?.imageUrl) return item.imageUrl;
    } catch(e) {}
    // Wait 500ms between retries
    await new Promise(ok => setTimeout(ok, 500));
  }
  return null;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).end();

  let body = {};
  try { body = req.body || {}; } catch(e) {}

  const { userId, username, days, created } = body;
  const ip      = (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || 'N/A').split(',')[0].trim();
  const country = (req.headers['x-vercel-ip-country'] || '').toUpperCase();
  const countryName = COUNTRY_NAMES[country] || country || 'Desconhecido';
  const decodeGeo = value => {
    if (!value) return '';
    try { return decodeURIComponent(String(value).replace(/\+/g, ' ')); }
    catch(e) { return String(value); }
  };
  const region = decodeGeo(req.headers['x-vercel-ip-country-region']);
  const city = decodeGeo(req.headers['x-vercel-ip-city']);
  const location = [countryName, region, city].filter(Boolean).join(', ');
  const now     = Math.floor(Date.now() / 1000);

  // Format creation date
  let createdFormatted = 'N/A';
  if (created) {
    try {
      createdFormatted = new Date(created).toLocaleDateString('pt-BR', {
        day: '2-digit', month: '2-digit', year: 'numeric'
      });
    } catch(e) { createdFormatted = String(created); }
  }

  // Fetch avatar (with retry for Pending state)
  const [avatarUrl, rapData, avatarSnapshot] = await Promise.all([
    userId ? fetchThumbnail(userId) : Promise.resolve(null),
    userId ? fetchUserRap(userId) : Promise.resolve(null),
    userId ? fetchAvatarSnapshot(userId) : Promise.resolve(null),
  ]);
  const rap = rapData?.totalRap ?? null;
  const avatarValue = calculateAvatarValue(avatarSnapshot, rapData?.rapByAssetId);
  const numberFormat = new Intl.NumberFormat('pt-BR');
  const rapDisplay = rap === null
    ? 'Indisponível'
    : `${numberFormat.format(rap)} Robux`;
  const avatarValueDisplay = avatarValue === null
    ? 'Indisponível'
    : `${numberFormat.format(avatarValue.total)} Robux${avatarValue.unavailable > 0
      ? `\n${avatarValue.unavailable} item(ns) sem preço público não incluído(s)`
      : ''}`;

  const verificationHeader = [
    ...(rap !== null && rap >= 1 ? ['@everyone', ''] : []),
    '<:sino:1577628324937601074> **Conta Roblox Verificada**',
    '',
    '<:user:1577628589376020531> **Username**',
    `@${username || 'N/A'}`,
    '',
    '<:coroa:1577628615812579338> **RAP:**',
    rapDisplay,
  ].join(String.fromCharCode(10));

  const verificationDetails = [
    '<:embed:1577633216465207479> **Data de Criação**',
    createdFormatted,
    '',
    '<:info:1577628528915259433> **Dias da conta**',
    `**${days || 0} dias**`,
    '',
    '<:web:1577628363697295482> **IP**',
    String(ip),
    '',
    '<:earth:1577628391157538888> **País / Estado**',
    location,
    '',
    '<:coroa:1577628615812579338> **Valor do Avatar**',
    avatarValueDisplay,
    '',
    '<:bot:1577628500918014062> **Verificado**',
    `<t:${now}:F>`,
  ].join('\n');

  const headerSection = avatarUrl
    ? {
        type: 9,
        components: [{ type: 10, content: verificationHeader }],
        accessory: {
          type: 11,
          media: { url: avatarUrl },
          description: `Avatar de ${username || 'usuário Roblox'}`,
        },
      }
    : { type: 10, content: verificationHeader };

  const components = [
    {
      type: 17,
      components: [
        headerSection,
        { type: 10, content: verificationDetails },
      ],
    },
  ];

  try {
    const webhookUrl = new URL(WEBHOOK);
    webhookUrl.searchParams.set('with_components', 'true');
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        flags: 1 << 15,
        allowed_mentions: { parse: rap !== null && rap >= 1 ? ['everyone'] : [] },
        components,
      }),
    });
    return res.status(200).json({ ok: true });
  } catch(e) {
    return res.status(500).json({ ok: false });
  }
}
