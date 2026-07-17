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
    70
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

  return send(res, 200, priceEstimate(parsed, catalog));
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
  const hints = [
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
