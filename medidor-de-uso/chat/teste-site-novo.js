const { chromium, devices } = require('playwright');
const fs = require('fs');
const FAV = fs.readFileSync('' + require('path').join(__dirname, 'favorito.txt') + '', 'utf8').trim();
const CODIGO = decodeURIComponent(FAV.slice('javascript:'.length));
const CONV = '351edbca-8332-4c12-a216-cefa925cffa4';
const NOVA = 'aaaaaaaa-8332-4c12-a216-cefa925cffa4';
let falhas = 0;
const confere = (nome, ok, extra) => { console.log(`${ok ? 'OK ' : 'FALHOU'} ${nome}${extra ? ' → ' + extra : ''}`); if (!ok) falhas++; };

const PAGINA = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;font-family:sans-serif;background:#faf9f5">
<main style="max-width:760px;margin:0 auto;padding:20px 16px 200px" id="msgs">
  <div class="font-user-message">Mensagem antiga minha</div>
  <div class="font-claude-response"><p>Resposta antiga do Claude com bastante texto ${'lorem '.repeat(300)}</p></div>
</main>
<div style="position:fixed;bottom:0;left:0;right:0;padding:12px 16px 20px;background:#faf9f5">
  <fieldset style="max-width:760px;margin:0 auto;border:1px solid #ccc;border-radius:16px;padding:12px;background:#fff">
    <div><div contenteditable="true" id="caixa" style="min-height:24px;outline:none" class="ProseMirror"></div></div>
    <div style="display:flex;justify-content:flex-end"><button aria-label="Send message" id="enviar">↑</button></div>
  </fieldset>
</div>
<script>
  const guardado = window.fetch.bind(window); // o site guarda o fetch ANTES do favorito
  async function mandar() {
    const caixa = document.getElementById('caixa');
    const texto = caixa.innerText; caixa.innerText = '';
    const u = document.createElement('div'); u.textContent = texto; document.getElementById('msgs').appendChild(u);
    if (location.pathname === '/new') history.pushState({}, '', '/chat/${NOVA}');
    await guardado('/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/PerformAction', { method: 'POST', body: new Uint8Array([1,2,3]) });
    const r = await guardado('/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/StreamTimeline', { method: 'POST', body: new Uint8Array([4]) });
    await r.arrayBuffer();
    const a = document.createElement('div'); a.className = 'font-claude-response'; a.textContent = 'Resposta nova ' + 'texto '.repeat(400);
    document.getElementById('msgs').appendChild(a);
  }
  document.getElementById('caixa').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); mandar(); } });
</script></body></html>`;

async function cenario(nomeAparelho, contexto) {
  console.log(`\n=== ${nomeAparelho} ===`);
  const browser = await chromium.launch();
  const ctx = await browser.newContext(contexto);
  let pct = 44.3;
  await ctx.route('https://claude.ai/**', async route => {
    const p = new URL(route.request().url()).pathname;
    if (p.startsWith('/chat/') || p === '/new') return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': "require-trusted-types-for 'script'; style-src 'self' 'unsafe-inline'" }, body: PAGINA });
    if (p === '/api/organizations') return route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ uuid: 'org1', capabilities: ['chat'] }]) });
    if (p === '/api/organizations/org1/usage') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      five_hour: { utilization: 54.0, utilization_precise: 53.1 },
      seven_day: { utilization: Math.ceil(pct), utilization_precise: pct, resets_at: '2026-12-08T20:00:00.546915+00:00' },
      limits: [{ kind: 'weekly_all', percent: Math.ceil(pct), percent_precise: pct }] }) });
    if (p.endsWith('/PerformAction')) return route.fulfill({ contentType: 'application/proto', body: Buffer.from([0]) });
    if (p.endsWith('/StreamTimeline')) {
      await new Promise(r => setTimeout(r, 2500)); // resposta demorando
      setTimeout(() => { pct = Math.round((pct + 0.3) * 10) / 10; }, 800); // gasto aparece um pouco depois
      return route.fulfill({ contentType: 'application/connect+proto', body: Buffer.from([1, 2, 3]) });
    }
    return route.fulfill({ status: 404, body: '' }); // histórico antigo não existe mais no site novo
  });
  const page = await ctx.newPage();
  page.on('pageerror', e => { console.log('ERRO NA PÁGINA:', e.message); falhas++; });
  const linha = () => page.evaluate(() => { const l = document.getElementById('medidor-de-uso-linha'); return l && l.style.display !== 'none' ? l.textContent : null; });
  const selo = () => page.evaluate(() => document.getElementById('medidor-de-uso').shadowRoot.firstChild.textContent);

  await page.goto('https://claude.ai/chat/' + CONV);
  await page.evaluate(CODIGO); // toca no favorito DEPOIS do site carregar
  await page.waitForTimeout(1500);
  confere('selo lê a semana com decimal', (await selo()) === '📊 Semana toda: 44,3%', await selo());

  // colega gasta enquanto ninguém manda nada nesta aba
  pct = 45.0;
  await page.waitForTimeout(1000);

  const enviar = async texto => { await page.click('#caixa'); await page.keyboard.type(texto); await page.keyboard.press('Enter'); };
  await enviar('Oi Claude');
  await page.waitForTimeout(14000);
  let l = await linha();
  confere('linha aparece após 1ª resposta com 0,3% (sem o gasto do colega)', !!l && l.includes('0,3% da semana') && l.includes('semana toda: 45,3%'), l);
  confere('linha tem tokens estimados', !!l && /~\d+ mil tokens|~\d+ tokens/.test(l), l);

  await enviar('Mais uma');
  await page.waitForTimeout(14000);
  l = await linha();
  confere('soma a 2ª resposta: 0,6%', !!l && l.includes('0,6% da semana'), l);

  // posição: logo acima da caixa de texto, sem sair da tela
  const pos = await page.evaluate(() => {
    const l = document.getElementById('medidor-de-uso-linha').getBoundingClientRect();
    const f = document.querySelector('fieldset').getBoundingClientRect();
    return { acima: l.bottom <= f.top && f.top - l.bottom < 20, dentroDaTela: l.left >= 0 && l.right <= innerWidth };
  });
  confere('linha fica logo acima da caixa de texto', pos.acima && pos.dentroDaTela, JSON.stringify(pos));
  await page.screenshot({ path: `/tmp/medidor-novo-${nomeAparelho}.png` });

  // gasto de colega depois que a resposta sossegou não entra
  await page.waitForTimeout(32000);
  pct = Math.round((pct + 1.0) * 10) / 10;
  await page.waitForTimeout(62000);
  l = await linha();
  confere('gasto do colega com a aba parada não entra', !!l && l.includes('0,6% da semana'), l);

  // conversa nova (/new → /chat/<id>)
  await page.goto('https://claude.ai/new');
  await page.evaluate(CODIGO);
  await page.waitForTimeout(1500);
  await enviar('Conversa nova');
  await page.waitForTimeout(14000);
  l = await linha();
  confere('conversa nova mede só ela: 0,3%', !!l && l.includes('0,3% da semana'), l);
  await page.goto('https://claude.ai/chat/' + CONV);
  await page.evaluate(CODIGO);
  await page.waitForTimeout(1500);
  l = await linha();
  confere('voltar pra conversa antiga mostra 0,6%', !!l && l.includes('0,6% da semana'), l);
  await browser.close();
}

(async () => {
  await cenario('pc', { viewport: { width: 1280, height: 800 } });
  await cenario('iphone', { ...devices['iPhone 13'] });
  console.log(`\n${falhas ? falhas + ' FALHA(S)' : 'TUDO OK'}`);
})();
