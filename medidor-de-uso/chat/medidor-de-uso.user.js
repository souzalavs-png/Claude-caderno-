// ==UserScript==
// @name         Medidor de uso do Claude (Chat)
// @namespace    medidor-de-uso
// @version      0.3.0
// @description  Mostra quanto cada conversa do claude.ai gastou do limite semanal, mais uma estimativa de tokens.
// @match        https://claude.ai/*
// @run-at       document-start
// @grant        none
// @inject-into  page
// ==/UserScript==

(() => {
  'use strict';
  // Tocou no favorito de novo com o medidor já ligado: só abre os detalhes.
  if (window.__medidorDeUso) {
    if (typeof window.__medidorDeUsoAbrir === 'function') window.__medidorDeUsoAbrir();
    return;
  }
  window.__medidorDeUso = true;

  // ---------------- ajustes ----------------
  const VERSAO = '0.3.0';
  const CHAVE = 'medidor-de-uso:v1';
  const CHARS_POR_TOKEN = 3.5; // estimativa: o Chat não informa tokens de verdade
  const LEITURAS_POS_RESPOSTA = [1500, 7000]; // ms: o servidor às vezes atualiza o uso com atraso
  const JANELA_ATRASO = 60 * 1000; // uso que aparece até 1 min depois de uma resposta ainda é dela
  const DIA = 24 * 60 * 60 * 1000;
  const MAX_CONVERSAS = 400;

  const fetchOriginal = window.fetch.bind(window);

  // ---------------- memória (fica no navegador) ----------------
  const carregar = () => {
    try {
      const d = JSON.parse(localStorage.getItem(CHAVE) || '{}');
      d.convs = d.convs || {};
      d.ultimos = d.ultimos || {};
      return d;
    } catch {
      return { convs: {}, ultimos: {} };
    }
  };
  const salvar = d => {
    const ids = Object.keys(d.convs);
    if (ids.length > MAX_CONVERSAS) {
      ids.sort((a, b) => (d.convs[a].t || 0) - (d.convs[b].t || 0))
        .slice(0, ids.length - MAX_CONVERSAS)
        .forEach(id => delete d.convs[id]);
    }
    try { localStorage.setItem(CHAVE, JSON.stringify(d)); } catch {}
  };
  const conversa = (d, id) => (d.convs[id] = d.convs[id] || { gasto: 0, tokens: 0, chars: null, t: Date.now() });

  // ---------------- leitura do medidor oficial ----------------
  const orgAtual = () => {
    const m = /(?:^|;\s*)lastActiveOrg=([^;]+)/.exec(document.cookie);
    return (m && decodeURIComponent(m[1])) || carregar().org || null;
  };

  async function descobrirOrg() {
    try {
      const r = await fetchOriginal('/api/organizations', { credentials: 'include' });
      if (!r.ok) return null;
      const lista = await r.json();
      const org = Array.isArray(lista) && lista.length
        ? (lista.find(o => Array.isArray(o.capabilities) && o.capabilities.includes('chat')) || lista[0]).uuid
        : null;
      if (org) { const d = carregar(); d.org = org; salvar(d); }
      return org || null;
    } catch {
      return null;
    }
  }

  async function lerUso(org) {
    const r = await fetchOriginal(`/api/organizations/${org}/usage`, { credentials: 'include' });
    const corpo = await r.text();
    const d = carregar();
    d.diag = { quando: Date.now(), status: r.status, corpo: corpo.slice(0, 2000) };
    salvar(d);
    if (!r.ok) throw new Error(`o Claude respondeu ${r.status}`);
    const j = JSON.parse(corpo);
    const s = j.seven_day || j.sevenDay || (j.windows && (j.windows['7d'] || j.windows.seven_day));
    if (!s || typeof s.utilization !== 'number') throw new Error('não achei o limite semanal na resposta');
    return { pct: s.utilization, zera: s.resets_at || s.resetsAt || null };
  }

  // Fila: uma leitura de cada vez, na ordem.
  let fila = Promise.resolve();
  const naFila = tarefa => (fila = fila.then(tarefa, tarefa));

  /**
   * Lê o uso e põe a diferença desde a última leitura na conversa certa.
   * modo 'depois': a diferença é da conversa `alvo` (acabou de responder).
   * modo 'antes'/'olhar': só é de alguém se for o atraso de uma resposta recente.
   */
  const medir = (org, alvo, modo) => naFila(async () => {
    let leitura;
    try {
      leitura = await lerUso(org);
    } catch (e) {
      const d = carregar();
      d.erro = String((e && e.message) || e);
      salvar(d);
      desenhar();
      return;
    }
    const d = carregar();
    delete d.erro;
    if (!Number.isInteger(leitura.pct)) d.temDecimal = true;
    const u = d.ultimos[org];
    if (u && typeof u.pct === 'number') {
      let delta = leitura.pct - u.pct;
      const virou = (leitura.zera && u.zera && Date.parse(leitura.zera) - Date.parse(u.zera) > DIA) || delta < -1;
      if (virou) delta = leitura.pct; // semana nova: o que tem agora foi gasto depois da virada
      const dono = modo === 'depois' ? alvo : (u.conv && Date.now() - u.t < JANELA_ATRASO ? u.conv : null);
      if (dono && delta > 0) {
        const c = conversa(d, dono);
        c.gasto = Math.round((c.gasto + delta) * 100) / 100;
        c.t = Date.now();
      }
    }
    d.ultimos[org] = { pct: leitura.pct, zera: leitura.zera, t: Date.now(), conv: modo === 'depois' ? alvo : null };
    d.semana = { pct: leitura.pct, zera: leitura.zera, t: Date.now() };
    salvar(d);
    desenhar(modo === 'depois');
  });

  // ---------------- estimativa de tokens ----------------
  const contarTexto = (v, chaves) => {
    let n = 0;
    const andar = x => {
      if (Array.isArray(x)) return x.forEach(andar);
      if (x && typeof x === 'object') {
        for (const [k, val] of Object.entries(x)) {
          if (typeof val === 'string') { if (chaves.has(k)) n += val.length; } else andar(val);
        }
      }
    };
    andar(v);
    return n;
  };
  const CHAVES_HISTORICO = new Set(['text', 'extracted_content', 'thinking']);

  async function tamanhoDoHistorico(org, conv) {
    try {
      const r = await fetchOriginal(
        `/api/organizations/${org}/chat_conversations/${conv}?tree=True&rendering_mode=messages&render_all_tools=true`,
        { credentials: 'include' },
      );
      if (!r.ok) return 0;
      const j = await r.json();
      return contarTexto(j.chat_messages || [], CHAVES_HISTORICO);
    } catch {
      return 0;
    }
  }

  const contarDelta = delta => {
    let n = 0;
    for (const [k, v] of Object.entries(delta || {})) {
      if (typeof v === 'string' && k !== 'type' && k !== 'signature') n += v.length;
    }
    return n;
  };

  async function lerResposta(res) {
    let chars = 0;
    try {
      const leitor = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await leitor.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const linha = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!linha.startsWith('data:')) continue;
          try {
            const ev = JSON.parse(linha.slice(5));
            if (ev && ev.delta) chars += contarDelta(ev.delta);
          } catch {}
        }
      }
    } catch {}
    return chars;
  }

  // ---------------- escuta as mensagens enviadas ----------------
  const ROTA = /\/api\/organizations\/([^/]+)\/chat_conversations\/([^/?]+)\/(completion|retry_completion)(?:[?#]|$)/;
  const pendentes = {}; // conv -> promessa com os caracteres de entrada
  const vistos = new Map(); // endereço completo -> quando o espião de envios viu
  let respostasNoAr = 0;
  const absoluto = u => { try { return new URL(u, location.href).href; } catch { return u; } };

  window.fetch = async function (entrada, opcoes) {
    let url = '';
    try {
      url = typeof entrada === 'string' ? entrada : entrada instanceof URL ? entrada.href : (entrada && entrada.url) || '';
    } catch {}
    const m = ROTA.exec(url);
    if (!m) return fetchOriginal(entrada, opcoes);

    const [, org, conv] = m;
    vistos.set(absoluto(url), Date.now());
    try {
      const d = carregar();
      d.org = org;
      salvar(d);
    } catch {}

    let charsPedido = 0;
    try {
      if (opcoes && typeof opcoes.body === 'string') {
        const b = JSON.parse(opcoes.body);
        charsPedido = (typeof b.prompt === 'string' ? b.prompt.length : 0) + contarTexto(b.attachments || [], CHAVES_HISTORICO);
      }
    } catch {}

    pendentes[conv] = (async () => {
      const c = carregar().convs[conv];
      const historico = c && typeof c.chars === 'number' ? c.chars : await tamanhoDoHistorico(org, conv);
      return { historico, charsPedido };
    })();
    medir(org, conv, 'antes');

    respostasNoAr++;
    let res;
    try {
      res = await fetchOriginal(entrada, opcoes);
    } catch (e) {
      respostasNoAr--;
      throw e;
    }
    try {
      if (res.ok && res.body) {
        const copia = res.clone();
        lerResposta(copia).then(async charsResposta => {
          const { historico, charsPedido: pedido } = await pendentes[conv];
          const d = carregar();
          const c = conversa(d, conv);
          // Cada resposta relê a conversa inteira: entrada = histórico + mensagem nova.
          c.tokens += Math.round((historico + pedido + charsResposta) / CHARS_POR_TOKEN);
          c.chars = historico + pedido + charsResposta;
          c.t = Date.now();
          salvar(d);
          LEITURAS_POS_RESPOSTA.forEach(ms => setTimeout(() => medir(org, conv, 'depois'), ms));
        }).finally(() => { respostasNoAr--; });
      } else {
        respostasNoAr--;
      }
    } catch {
      respostasNoAr--;
    }
    return res;
  };

  // ---------------- o selo na tela ----------------
  // Feito só com createElement + style (sem innerHTML nem <style>), pra nenhuma regra
  // de segurança do site barrar o desenho.
  const virgula = (n, casas) => n.toFixed(casas).replace('.', ',');
  const fmtPct = (n, d) => {
    if (n <= 0) return `menos de ${d.temDecimal ? '0,1' : '1'}%`;
    return `${virgula(n, n < 10 && (d.temDecimal || !Number.isInteger(n)) ? 1 : 0)}%`;
  };
  const fmtTokens = n => (n >= 1e6 ? `${virgula(n / 1e6, 1)} mi` : n >= 1000 ? `${Math.round(n / 1000)} mil` : `${n}`);
  const fmtData = iso => {
    const t = Date.parse(iso || '');
    if (!t) return null;
    const x = new Date(t);
    const p = v => String(v).padStart(2, '0');
    return `${p(x.getDate())}/${p(x.getMonth() + 1)} às ${p(x.getHours())}:${p(x.getMinutes())}`;
  };
  const convDaTela = () => {
    const m = /\/chat\/([0-9a-f-]{36})/i.exec(location.pathname);
    return m ? m[1] : null;
  };

  const el = (tag, estilo, texto) => {
    const e = document.createElement(tag);
    Object.assign(e.style, estilo || {});
    if (texto !== undefined) e.textContent = texto;
    return e;
  };
  const COR = 'rgba(28,28,30,.9)';
  const DESTAQUE = '#c96442';
  const celular = () => window.innerWidth < 640;

  let raiz, selo, painel, aberto = false;

  function montar() {
    if (raiz && raiz.isConnected) return;
    if (!document.documentElement) return;
    raiz = el('div', {
      position: 'fixed', zIndex: '2147483647', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '6px',
      fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif', lineHeight: '1.35', pointerEvents: 'none',
    });
    raiz.id = 'medidor-de-uso';
    selo = el('div', {
      background: COR, color: '#fff', borderRadius: '14px', padding: '5px 11px', cursor: 'pointer', userSelect: 'none',
      boxShadow: '0 2px 8px rgba(0,0,0,.25)', transition: 'background .4s, transform .4s', maxWidth: '72vw', pointerEvents: 'auto',
    });
    selo.title = 'Medidor de uso: toque para detalhes';
    painel = el('div', {
      background: 'rgba(28,28,30,.96)', color: '#fff', borderRadius: '12px', padding: '10px 12px', width: '260px', maxWidth: '80vw',
      boxShadow: '0 4px 16px rgba(0,0,0,.3)', display: 'none', pointerEvents: 'auto',
    });
    // Sombra: o visual do site não interfere no selo.
    const sombra = raiz.attachShadow ? raiz.attachShadow({ mode: 'open' }) : raiz;
    sombra.append(selo, painel);
    selo.addEventListener('click', () => { aberto = !aberto; desenhar(); });
    document.documentElement.appendChild(raiz);
    posicionar();
    desenhar();
  }

  function posicionar() {
    if (!raiz) return;
    const c = celular();
    Object.assign(raiz.style, { top: c ? '52px' : '60px', right: c ? '8px' : '14px', fontSize: c ? '11px' : '12px' });
  }
  window.addEventListener('resize', posicionar);

  const linhaPainel = (partes, fraco) => {
    const p = el('p', { margin: '0 0 6px', opacity: fraco ? '.65' : '1', fontSize: fraco ? '11px' : 'inherit' });
    for (const x of partes) p.append(typeof x === 'string' ? document.createTextNode(x) : x);
    return p;
  };
  const negrito = t => el('b', {}, t);
  const botao = (texto, acao) => {
    const b = el('button', {
      all: 'unset', cursor: 'pointer', background: 'rgba(255,255,255,.14)', borderRadius: '8px', padding: '4px 8px',
      margin: '4px 4px 0 0', fontSize: '11px', display: 'inline-block',
    }, texto);
    b.addEventListener('click', ev => { ev.stopPropagation(); acao(b); });
    return b;
  };

  function desenhar(destacar) {
    if (!selo) return;
    const d = carregar();
    const conv = convDaTela();
    const c = conv && d.convs[conv];
    const semanaPct = d.semana ? `${virgula(d.semana.pct, d.temDecimal ? 1 : 0)}%` : null;

    let texto;
    if (d.erro && !d.semana) texto = '📊 não consegui ler o uso (toque)';
    else if (c) texto = `📊 Esta conversa: ${fmtPct(c.gasto, d)} da semana${c.tokens ? ` · ~${fmtTokens(c.tokens)} tokens` : ''}${semanaPct ? ` · semana toda: ${semanaPct}` : ''}`;
    else if (semanaPct) texto = `📊 Semana toda: ${semanaPct}`;
    else texto = '📊 medidor ligado';
    selo.textContent = texto;

    if (destacar) {
      selo.style.background = DESTAQUE;
      selo.style.transform = 'scale(1.05)';
      setTimeout(() => { selo.style.background = COR; selo.style.transform = 'none'; }, 1800);
    }

    painel.style.display = aberto ? 'block' : 'none';
    if (!aberto) return;
    painel.replaceChildren();
    if (c) {
      painel.append(
        linhaPainel([negrito('Esta conversa'), `: ${fmtPct(c.gasto, d)} do limite semanal`]),
        linhaPainel([`Tokens: ~${fmtTokens(c.tokens)} `, el('span', { opacity: '.65', fontSize: '11px' }, '(estimativa)')]),
      );
    } else {
      painel.append(linhaPainel(['Nenhuma resposta medida nesta tela ainda.']));
    }
    if (d.semana) {
      const zera = fmtData(d.semana.zera);
      painel.append(linhaPainel([negrito('Semana toda'), `: ${semanaPct}${zera ? ` · zera ${zera}` : ''}`]));
      painel.append(linhaPainel([`Última leitura: ${new Date(d.semana.t).toLocaleTimeString('pt-BR')}`], true));
    }
    if (d.erro) painel.append(linhaPainel([`Problema: ${d.erro}`], true));
    const botoes = el('div');
    if (c) botoes.append(botao('Zerar esta conversa', () => { const x = carregar(); delete x.convs[conv]; salvar(x); desenhar(); }));
    botoes.append(botao('Copiar diagnóstico', b => {
      const x = carregar();
      const texto = JSON.stringify({ versao: VERSAO, caminho: location.pathname, resposta: achouCom, erro: x.erro, temDecimal: x.temDecimal, semana: x.semana, diag: x.diag }, null, 2);
      if (navigator.clipboard) navigator.clipboard.writeText(texto);
      b.textContent = 'Copiado ✓';
    }));
    botoes.append(botao('Fechar', () => { aberto = false; desenhar(); }));
    painel.append(botoes);
  }

  // ---------------- a linha embaixo da última resposta (igual no Code) ----------------
  const SELETORES_RESPOSTA = [
    '[data-is-streaming]',
    '.font-claude-response',
    '.font-claude-message',
    '[data-testid="assistant-message"]',
  ];
  let achouCom = null;
  function ultimaResposta() {
    for (const sel of SELETORES_RESPOSTA) {
      const todos = document.querySelectorAll(sel);
      if (todos.length) { achouCom = `${sel} (${todos.length})`; return todos[todos.length - 1]; }
    }
    achouCom = 'nenhum';
    return null;
  }
  function linhaNoChat() {
    const conv = convDaTela();
    const d = carregar();
    const c = conv && d.convs[conv];
    const antiga = document.getElementById('medidor-de-uso-linha');
    if (!c) { if (antiga) antiga.remove(); return; }
    const alvo = ultimaResposta();
    if (!alvo || alvo.getAttribute('data-is-streaming') === 'true') { if (antiga) antiga.remove(); return; }
    const semanaPct = d.semana ? `${virgula(d.semana.pct, d.temDecimal ? 1 : 0)}%` : null;
    const texto = `📊 Conversa até agora: ${fmtPct(c.gasto, d)} da semana${c.tokens ? ` · ~${fmtTokens(c.tokens)} tokens` : ''}${semanaPct ? ` · semana toda: ${semanaPct}` : ''}`;
    let linha = antiga;
    if (!linha) {
      linha = el('div', {
        margin: '10px 0 4px', padding: '8px 12px', borderRadius: '12px', fontSize: '13.5px', lineHeight: '1.4',
        background: 'rgba(127,127,127,.12)', color: 'inherit', opacity: '.8', width: 'fit-content', maxWidth: '100%',
        fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
      });
      linha.id = 'medidor-de-uso-linha';
      linha.setAttribute('contenteditable', 'false');
    }
    if (linha.textContent !== texto) linha.textContent = texto;
    // Só anexa no fim da última resposta (não mexe no que o site desenhou)
    if (linha.parentElement !== alvo || alvo.lastElementChild !== linha) alvo.appendChild(linha);
  }

  // Troca de conversa (o site muda de página sem recarregar) e o site apagando o selo
  let caminho = '';
  setInterval(() => {
    try {
      montar();
      linhaNoChat();
      if (location.pathname !== caminho) {
        caminho = location.pathname;
        desenhar();
      }
    } catch (e) {
      console.warn('[medidor-de-uso]', e);
    }
  }, 800);

  // Plano B: se o site enviar a mensagem por um caminho que o espião não pegou,
  // o navegador avisa quando a resposta termina e a gente mede igual (sem tokens).
  try {
    new PerformanceObserver(lista => {
      for (const entrada of lista.getEntries()) {
        const m = ROTA.exec(entrada.name);
        if (!m) continue;
        const nome = absoluto(entrada.name);
        if (vistos.has(nome)) { vistos.delete(nome); continue; }
        const [, org, conv] = m;
        const d = carregar();
        conversa(d, conv).t = Date.now();
        salvar(d);
        LEITURAS_POS_RESPOSTA.forEach(ms => setTimeout(() => medir(org, conv, 'depois'), ms));
      }
    }).observe({ type: 'resource', buffered: false });
  } catch {}

  // De minuto em minuto (com a aba aberta e sem resposta no ar) atualiza o ponto de partida,
  // pra gasto de outras pessoas/abas não cair na próxima conversa.
  setInterval(() => {
    if (document.visibilityState !== 'visible' || respostasNoAr > 0) return;
    const ultima = (carregar().semana || {}).t || 0;
    if (Date.now() - ultima < 55 * 1000) return;
    const org = orgAtual();
    if (org) medir(org, null, 'olhar');
  }, 60 * 1000);

  window.__medidorDeUsoAbrir = () => { aberto = true; montar(); desenhar(); };

  // Ao abrir o site, lê o total da semana uma vez
  const iniciar = () => {
    try { montar(); } catch (e) { console.warn('[medidor-de-uso]', e); }
    const org = orgAtual();
    if (org) medir(org, null, 'olhar');
    else descobrirOrg().then(o => o && medir(o, null, 'olhar'));
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar);
  else iniciar();

  // Atualiza se outra aba mudou os números
  window.addEventListener('storage', e => { if (e.key === CHAVE) desenhar(); });
  console.info(`[medidor-de-uso] ligado (versão ${VERSAO})`);
})();
