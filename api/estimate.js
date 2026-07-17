const fs = require('fs');
const path = require('path');

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    return send(res, 405, { error: 'Csak POST keres tamogatott.' });
  }

  const input = typeof req.body === 'object' && req.body ? req.body : {};
  const description = String(input.description || '').trim();
  const area = Number(input.area || 0);
  const propertyType = String(input.propertyType || '').trim();
  const projectType = String(input.projectType || '').trim();

  if (description.length < 12) {
    return send(res, 422, { error: 'Kerlek, irj nehany mondatot a tervezett munkarol.' });
  }

  const apiKey = process.env.OPENAI_API_KEY || '';
  const model = process.env.OPENAI_MODEL || 'gpt-5.6';

  if (!apiKey || apiKey === 'sk-...') {
    return send(res, 503, {
      error: 'Az AI arbecslo meg nincs osszekotve OpenAI API kulccsal.',
      setup: 'Vercelben add meg az OPENAI_API_KEY kornyezeti valtozot.',
    });
  }

  const catalog = readCatalog();
  if (!catalog.length) {
    return send(res, 500, { error: 'A teteltar nem olvashato.' });
  }

  const candidateCatalog = selectCandidateItems(
    catalog,
    `${description} ${propertyType} ${projectType}`,
    getCandidateLimit(`${description} ${propertyType} ${projectType}`)
  );

  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['summary', 'assumptions', 'questions', 'line_items', 'confidence'],
    properties: {
      summary: { type: 'string' },
      assumptions: { type: 'array', items: { type: 'string' } },
      questions: { type: 'array', items: { type: 'string' } },
      confidence: { type: 'string', enum: ['alacsony', 'kozepes', 'magas'] },
      line_items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['catalog_id', 'quantity', 'reason'],
          properties: {
            catalog_id: { type: 'integer' },
            quantity: { type: 'number' },
            reason: { type: 'string' },
          },
        },
      },
    },
  };

  const catalogForModel = candidateCatalog.map((item) => ({
    id: Number(item.id),
    category: String(item.category),
    name: String(item.name),
    unit: String(item.unit),
    unit_price_huf: Number(item.material || 0) + Number(item.labor || 0),
  }));

  const payload = {
    model,
    input: [
      {
        role: 'system',
        content:
          'Te a We Build Hungary publikus arbecslo asszisztense vagy. Csak a megadott teteltarbol valaszthatsz catalog_id-t. Ne talalj ki arakat. Adj ovatos, tajekoztato jellegu becslest. Ha az informacio hianyos, tegyel fel rovid pontosito kerdeseket is.',
      },
      {
        role: 'user',
        content: JSON.stringify({
          project: {
            description,
            area_m2: area,
            property_type: propertyType,
            project_type: projectType,
          },
          catalog: catalogForModel,
          estimating_rules: getEstimatingRules(description, area, propertyType, projectType),
          quantity_guidance:
            'Mennyiseget csak akkor becsulj, ha az igenybol vagy az alapteruletbol esszeruen kovetkezik. Alapterulethez kotott tetelekhez hasznalhatod az area_m2 erteket.',
        }),
      },
    ],
    text: {
      format: {
        type: 'json_schema',
        name: 'construction_estimate',
        strict: true,
        schema,
      },
    },
  };

  const response = await callOpenAI(apiKey, payload);
  if (!response.ok) {
    return send(res, 502, {
      error: 'Az AI arbecslo jelenleg nem elerheto.',
      details: response.error,
    });
  }

  const parsed = extractModelJson(response.data);
  if (!parsed) {
    return send(res, 502, { error: 'Az AI valasza nem volt feldolgozhato.' });
  }

  const enriched = enrichEstimate(parsed, catalog, { description, area, propertyType, projectType });
  return send(res, 200, priceEstimate(enriched, catalog));
};

function send(res, status, data) {
  res.status(status).json(data);
}

function readCatalog() {
  const file = path.join(__dirname, 'items-data.json');
  const raw = fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed)
    ? parsed.filter((item) => item.id && item.name && item.category)
    : [];
}

function selectCandidateItems(catalog, text, limit) {
  const normalizedText = text.toLocaleLowerCase('hu-HU');
  const keywords = normalizedText
    .split(/[\s,.;:!?()[\]/-]+/u)
    .filter((word) => word.length >= 3);
  const always = new Set(['Előkészítés és bontás', 'Általános tételek']);
  const requiredCategories = getRequiredCategories(normalizedText);
  const hints = [
    'kulcsrakész',
    'családi',
    'ház',
    'emeletes',
    'tető',
    'cserép',
    'hőszivattyú',
    'napelem',
    'alap',
    'falaz',
    'szerkezet',
    'homlokzat',
    'szigetelés',
    'nyílászáró',
    'gépészet',
    'villany',
    'elektromos',
    'lámpa',
    'dugalj',
    'kapcsoló',
    'burkol',
    'fest',
    'bont',
    'gipszkarton',
    'fürdő',
    'iroda',
    'lakás',
  ];

  return catalog
    .map((item) => {
      const hay = `${item.category || ''} ${item.group || ''} ${item.name || ''}`.toLocaleLowerCase('hu-HU');
      let score = always.has(item.category) ? 2 : 0;
      if (requiredCategories.has(item.category)) score += 4;

      for (const word of keywords) {
        if (hay.includes(word)) score += 3;
      }
      for (const hint of hints) {
        if (normalizedText.includes(hint) && hay.includes(hint)) score += 5;
      }

      return { score, item };
    })
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((row) => row.item);
}

function getCandidateLimit(text) {
  return isComplexBuild(text) ? 180 : 90;
}

function getRequiredCategories(text) {
  const categories = new Set();
  if (isComplexBuild(text)) {
    [
      'Előkészítés és bontás',
      'Szerkezetépítés',
      'Tető és bádogozás',
      'Homlokzat',
      'Nyílászárók',
      'Belső felületképzés',
      'Burkolás',
      'Gépészet',
      'Villanyszerelés',
      'Általános tételek',
    ].forEach((category) => categories.add(category));
  }
  return categories;
}

function getEstimatingRules(description, area, propertyType, projectType) {
  const text = `${description} ${propertyType} ${projectType}`.toLocaleLowerCase('hu-HU');
  if (!isComplexBuild(text)) {
    return [
      'Ne csak egy tételt válassz: minden említett munkanemhez adj külön releváns tételeket.',
      'Ha komplett felújítás vagy több szakág szerepel, legalább 8-12 tételben gondolkodj.',
    ];
  }

  return [
    'Komplex kulcsrakész vagy új építésű családi háznál ne részfeladatként becsülj.',
    'Legyenek benne előkészítés, alapozás, szerkezetépítés, tető, homlokzat/szigetelés, nyílászárók, belső felületképzés, burkolás, gépészet, villanyszerelés és projektvezetés jellegű tételek, ha a katalógus tartalmazza őket.',
    '100 m2 alapterületű, egyszintes családi háznál tetőre 120-150 m2, homlokzatra 160-220 m2, belső fal/mennyezet felületre 280-360 m2 nagyságrenddel számolj, ha nincs pontosabb adat.',
    'Hőszivattyú és napelem említésekor a kapcsolódó anyag- és telepítési tételeket is válaszd, ne csak a szerelési munkadíjat.',
    `A megadott alapterület: ${Number(area || 0)} m2. Ha ez nulla vagy hiányzik, óvatos becslést adj és kérdezz vissza.`,
  ];
}

function isComplexBuild(text) {
  const normalized = text.toLocaleLowerCase('hu-HU');
  const strongTerms = ['kulcsrakész', 'családi ház', 'új építés', 'uj epites', 'generálkivitelezés'];
  const tradeTerms = [
    'tető',
    'cserép',
    'hőszivattyú',
    'napelem',
    'alap',
    'falaz',
    'homlokzat',
    'szigetelés',
    'nyílászáró',
    'gépészet',
    'villany',
  ];
  const strong = strongTerms.some((term) => normalized.includes(term));
  const tradeCount = tradeTerms.filter((term) => normalized.includes(term)).length;
  return strong || tradeCount >= 3;
}

function enrichEstimate(estimate, catalog, project) {
  const text = `${project.description} ${project.propertyType} ${project.projectType}`.toLocaleLowerCase('hu-HU');
  if (!isComplexBuild(text)) return estimate;

  const existingIds = new Set((estimate.line_items || []).map((line) => Number(line.catalog_id)));
  const byId = new Map(catalog.map((item) => [Number(item.id), item]));
  const area = Math.max(80, Number(project.area || 0) || 100);
  const roofArea = Math.round(area * 1.35);
  const facadeArea = Math.round(area * 1.9);
  const insideSurface = Math.round(area * 3.1);
  const perimeter = Math.round(Math.sqrt(area) * 4.4);

  const baseline = [
    [1, 1, 'Komplex kulcsrakész projekt indító felmérése és organizációja.'],
    [39, perimeter, 'Egyszintes családi ház becsült sávalap hossza.'],
    [40, Math.round(area * 0.16), 'Sávalap beton mennyisége alapterületből becsülve.'],
    [42, Math.round(area * 10), 'Vasalás becsült mennyisége alapozáshoz és szerkezeti elemekhez.'],
    [44, area, 'Aljzatbeton a teljes alapterületre.'],
    [47, Math.round(area * 1.15), 'Külső és teherhordó falazatok nagyságrendi becslése.'],
    [46, Math.round(area * 0.8), 'Belső válaszfalak nagyságrendi becslése.'],
    [49, perimeter, 'Koszorú az épület kerülete alapján.'],
    [54, roofArea, 'Tetőszerkezeti ácsmunka becsült tetőfelületre.'],
    [55, roofArea, 'Tetőszerkezeti faanyag becsült tetőfelületre.'],
    [56, roofArea, 'Tetőfólia becsült tetőfelületre.'],
    [57, roofArea, 'Ellenléc és tetőléc becsült tetőfelületre.'],
    [58, roofArea, 'Cserépfedés munkadíj becsült tetőfelületre.'],
    [60, roofArea, 'Cserép anyag becsült tetőfelületre.'],
    [61, perimeter, 'Ereszcsatorna becsült épületkerület alapján.'],
    [67, facadeArea, 'Homlokzati hőszigetelés becsült homlokzati felületre.'],
    [69, facadeArea, 'Homlokzati dűbelezés becsült homlokzati felületre.'],
    [70, facadeArea, 'Üvegszövet hálózás és ragasztás homlokzatra.'],
    [71, facadeArea, 'Vékonyvakolat és színezés becsült homlokzati felületre.'],
    [74, facadeArea, 'Állványozás homlokzati munkákhoz.'],
    [86, insideSurface, 'Belső felületek alapozása.'],
    [87, insideSurface, 'Belső falak és mennyezet glettelése.'],
    [91, insideSurface, 'Belső festés fehér színnel.'],
    [97, area, 'Aljzatkiegyenlítés a teljes alapterületre.'],
    [100, Math.round(area * 0.35), 'Hidegburkolat becsült vizes és közlekedő felületekre.'],
    [107, Math.round(area * 0.65), 'Melegburkolat becsült lakóterekre.'],
    [125, 10, 'Vizes kiállások becsült mennyisége családi háznál.'],
    [126, 8, 'Lefolyó kiállások becsült mennyisége családi háznál.'],
    [139, area, 'Padlófűtés a teljes fűtött alapterületre.'],
    [144, 1, 'Hőszivattyú beltéri/kültéri egység szerelése.'],
    [145, 1, 'Hőszivattyús rendszerhez puffertartály bekötése.'],
    [146, 1, 'Használati melegvíz tartály bekötése.'],
    [150, 1, 'Mérőhely szabványosítás előkészítése új családi háznál.'],
    [151, 1, 'Földelés és EPH kialakítása.'],
    [152, 1, 'Lakáselosztó szerelése.'],
    [171, area, 'Komplett új építésű villanyszerelés irányára alapterület alapján.'],
    [183, 40, 'Projektvezetés és szakági koordináció becsült óraszáma.'],
  ];

  if (text.includes('napelem')) {
    baseline.push(
      [227, 1, 'Napelemes rendszer anyag jellegű irányára.'],
      [228, 1, 'Napelemes rendszer telepítési és beüzemelési munkadíja.']
    );
  }

  if (text.includes('hőszivattyú') || text.includes('hoszivattyu')) {
    baseline.push([229, 1, 'Hőszivattyús rendszer anyag jellegű irányára.']);
  }

  const additions = baseline
    .filter(([id]) => byId.has(id) && !existingIds.has(id))
    .map(([catalogId, quantity, reason]) => ({ catalog_id: catalogId, quantity, reason }));

  return {
    ...estimate,
    confidence: 'alacsony',
    assumptions: [
      ...(estimate.assumptions || []),
      'Komplex kulcsrakész háznál a rendszer automatikus alapcsomagot is hozzáad, mert a pontos műszaki tartalom csak tervek és helyszíni egyeztetés alapján adható meg.',
    ],
    questions: [
      ...(estimate.questions || []),
      'Van-e kiviteli terv, energetikai méretezés, gépészeti terv és napelemes rendszerterv?',
      'A hőszivattyú és napelem pontos teljesítménye ismert?',
    ],
    line_items: [...(estimate.line_items || []), ...additions],
  };
}

async function callOpenAI(apiKey, payload) {
  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
    });

    const text = await response.text();
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}: ${text.slice(0, 500)}` };
    }

    return { ok: true, data: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

function extractModelJson(data) {
  for (const output of data?.output || []) {
    for (const content of output?.content || []) {
      const text = content?.text || content?.output_text;
      if (typeof text === 'string') {
        try {
          return JSON.parse(text);
        } catch (_error) {
          continue;
        }
      }
    }
  }
  return null;
}

function priceEstimate(estimate, catalog) {
  const byId = new Map(catalog.map((item) => [Number(item.id), item]));
  const lines = [];
  let net = 0;

  for (const line of estimate.line_items || []) {
    const id = Number(line.catalog_id || 0);
    const quantity = Math.max(0, Number(line.quantity || 0));
    const item = byId.get(id);
    if (!quantity || !item) continue;

    const unitPrice = Number(item.material || 0) + Number(item.labor || 0);
    const total = unitPrice * quantity;
    net += total;
    lines.push({
      category: item.category,
      name: item.name,
      unit: item.unit,
      quantity,
      unit_price: Math.round(unitPrice),
      total: Math.round(total),
      reason: line.reason || '',
    });
  }

  return {
    summary: estimate.summary || '',
    assumptions: estimate.assumptions || [],
    questions: estimate.questions || [],
    confidence: estimate.confidence || 'kozepes',
    currency: 'HUF',
    net_total: Math.round(net),
    range_low: Math.round(net * 0.85),
    range_high: Math.round(net * 1.25),
    lines,
    disclaimer:
      'Tájékoztató jellegű becslés. Pontos ajánlat helyszíni felmérés és műszaki tartalom egyeztetése után adható.',
  };
}
