const form = document.getElementById('estimateForm');
const result = document.getElementById('estimateResult');
const submit = document.getElementById('estimateSubmit');

const money = (value) => Math.round(Number(value || 0)).toLocaleString('hu-HU') + ' Ft';

if (form) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const payload = Object.fromEntries(new FormData(form).entries());
    submit.disabled = true;
    submit.textContent = 'Becslés készül...';
    result.innerHTML = '<div class="estimate-loading">Dolgozunk a tételjavaslaton és az árbecslésen.</div>';

    try {
      const response = await fetch('api/estimate', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Nem sikerült becslést készíteni.');
      renderEstimate(data);
    } catch (error) {
      result.innerHTML = `<div class="estimate-error"><strong>Az árbecslő most nem érhető el.</strong><p>${escapeHtml(error.message)}</p></div>`;
    } finally {
      submit.disabled = false;
      submit.textContent = 'Hozzávetőleges ár kiszámítása';
    }
  });
}

function renderEstimate(data) {
  const lines = (data.lines || []).map(line => `
    <tr>
      <td><strong>${escapeHtml(line.name)}</strong><span>${escapeHtml(line.category)}</span></td>
      <td>${Number(line.quantity).toLocaleString('hu-HU')} ${escapeHtml(line.unit)}</td>
      <td>${money(line.unit_price)}</td>
      <td>${money(line.total)}</td>
    </tr>
  `).join('');

  const assumptions = (data.assumptions || []).map(item => `<li>${escapeHtml(item)}</li>`).join('');
  const questions = (data.questions || []).map(item => `<li>${escapeHtml(item)}</li>`).join('');

  result.innerHTML = `
    <div class="estimate-card">
      <span class="estimate-pill">Tájékoztató becslés · ${escapeHtml(data.confidence || 'kozepes')} bizonyosság</span>
      <h3>${money(data.range_low)} - ${money(data.range_high)}</h3>
      <p>${escapeHtml(data.summary || '')}</p>
      <div class="estimate-total"><span>Nettó tételösszeg</span><strong>${money(data.net_total)}</strong></div>
      <table>
        <thead><tr><th>Tétel</th><th>Mennyiség</th><th>Egységár</th><th>Összesen</th></tr></thead>
        <tbody>${lines}</tbody>
      </table>
      ${assumptions ? `<div class="estimate-notes"><strong>Feltételezések</strong><ul>${assumptions}</ul></div>` : ''}
      ${questions ? `<div class="estimate-notes"><strong>Pontosítandó kérdések</strong><ul>${questions}</ul></div>` : ''}
      <p class="estimate-disclaimer">${escapeHtml(data.disclaimer || '')}</p>
    </div>
  `;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}
