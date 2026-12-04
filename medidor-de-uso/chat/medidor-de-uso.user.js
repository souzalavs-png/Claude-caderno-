// ==UserScript==
// @name         Medidor de uso do Claude (Chat)
// @namespace    medidor-de-uso
// @version      0.1.0
// @description  Mostra quanto cada conversa do claude.ai gastou do limite semanal, mais uma estimativa de tokens.
// @match        https://claude.ai/*
// @run-at       document-start
// @grant        none
// @inject-into  page
// ==/UserScript==

(() => {
  'use strict';
  if (window.__medidorDeUso) return;
  window.__medidorDeUso = true;

  // ---------------- ajustes ----------------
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

  window.fetch = async function (entrada, opcoes) {
    let url = '';
    try {
      url = typeof entrada === 'string' ? entrada : entrada instanceof URL ? entrada.href : (entrada && entrada.url) || '';
    } catch {}
    const m = ROTA.exec(url);
    if (!m) return fetchOriginal(entrada, opcoes);

    const [, org, conv] = m;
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

    const res = await fetchOriginal(entrada, opcoes);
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
        });
      }
    } catch {}
    return res;
  };

  // ---------------- o selo na tela ----------------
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

  let raiz, selo, painel, aberto = false;

  function montar() {
    if (raiz || !document.body) return;
    raiz = document.createElement('div');
    raiz.id = 'medidor-de-uso';
    const sombra = raiz.attachShadow({ mode: 'open' });
    sombra.innerHTML = `
      <style>
        :host { all: initial; }
        .caixa { position: fixed; top: 60px; right: 14px; z-index: 2147483647; display: flex; flex-direction: column; align-items: flex-end; gap: 6px;
                 font: 12px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif; }
        .selo { background: rgba(28,28,30,.88); color: #fff; border-radius: 14px; padding: 5px 11px; cursor: pointer; user-select: none;
                box-shadow: 0 2px 8px rgba(0,0,0,.25); transition: background .4s, transform .4s; max-width: 72vw; }
        .selo.novo { background: #c96442; transform: scale(1.05); }
        .painel { background: rgba(28,28,30,.95); color: #fff; border-radius: 12px; padding: 10px 12px; width: 260px; max-width: 80vw;
                  box-shadow: 0 4px 16px rgba(0,0,0,.3); display: none; }
        .painel.aberto { display: block; }
        .painel p { margin: 0 0 6px; }
        .painel .fraco { opacity: .65; font-size: 11px; }
        .painel button { all: unset; cursor: pointer; background: rgba(255,255,255,.12); border-radius: 8px; padding: 4px 8px; margin: 4px 4px 0 0; font-size: 11px; }
        @media (max-width: 640px) { .caixa { top: 52px; right: 8px; font-size: 11px; } }
      </style>
      <div class="caixa">
        <div class="selo" title="Medidor de uso: toque para detalhes"></div>
        <div class="painel"></div>
      </div>`;
    selo = sombra.querySelector('.selo');
    painel = sombra.querySelector('.painel');
    selo.addEventListener('click', () => { aberto = !aberto; desenhar(); });
    painel.addEventListener('click', ev => {
      const acao = ev.target && ev.target.dataset && ev.target.dataset.acao;
      if (!acao) return;
      const d = carregar();
      const conv = convDaTela();
      if (acao === 'zerar' && conv) { delete d.convs[conv]; salvar(d); }
      if (acao === 'diag') {
        const texto = JSON.stringify({ versao: '0.1.0', erro: d.erro, temDecimal: d.temDecimal, semana: d.semana, diag: d.diag }, null, 2);
        navigator.clipboard && navigator.clipboard.writeText(texto);
        ev.target.textContent = 'Copiado ✓';
        return;
      }
      if (acao === 'fechar') aberto = false;
      desenhar();
    });
    document.documentElement.appendChild(raiz);
    desenhar();
  }

  function desenhar(destacar) {
    if (!selo) return;
    const d = carregar();
    const conv = convDaTela();
    const c = conv && d.convs[conv];
    const semana = d.semana ? `semana toda: ${virgula(d.semana.pct, d.temDecimal ? 1 : 0)}%` : null;

    let texto;
    if (d.erro && !d.semana) texto = '📊 não consegui ler o uso (toque)';
    else if (c) texto = `📊 Esta conversa: ${fmtPct(c.gasto, d)} da semana · ~${fmtTokens(c.tokens)} tokens${semana ? ` · ${semana}` : ''}`;
    else if (semana) texto = `📊 ${semana[0].toUpperCase()}${semana.slice(1)}`;
    else texto = '📊 medidor ligado';
    selo.textContent = texto;

    if (destacar) {
      selo.classList.add('novo');
      setTimeout(() => selo.classList.remove('novo'), 1800);
    }

    painel.classList.toggle('aberto', aberto);
    if (aberto) {
      const zera = d.semana && fmtData(d.semana.zera);
      const quando = d.semana && new Date(d.semana.t).toLocaleTimeString('pt-BR');
      painel.innerHTML = `
        ${c ? `<p><b>Esta conversa</b>: ${fmtPct(c.gasto, d)} do limite semanal</p>
               <p>Tokens: ~${fmtTokens(c.tokens)} <span class="fraco">(estimativa)</span></p>` : '<p>Nenhuma resposta medida nesta tela ainda.</p>'}
        ${d.semana ? `<p><b>Semana toda</b>: ${virgula(d.semana.pct, d.temDecimal ? 1 : 0)}%${zera ? ` · zera ${zera}` : ''}</p>` : ''}
        ${quando ? `<p class="fraco">Última leitura: ${quando}</p>` : ''}
        ${d.erro ? `<p class="fraco">Problema: ${d.erro}</p>` : ''}
        <div>
          ${c ? '<button data-acao="zerar">Zerar esta conversa</button>' : ''}
          <button data-acao="diag">Copiar diagnóstico</button>
          <button data-acao="fechar">Fechar</button>
        </div>`;
    }
  }

  // Troca de conversa (o site muda de página sem recarregar)
  let caminho = '';
  setInterval(() => {
    if (!raiz) montar();
    if (location.pathname !== caminho) {
      caminho = location.pathname;
      desenhar();
    }
  }, 800);

  // Ao abrir o site, lê o total da semana uma vez
  const iniciar = () => {
    montar();
    const org = orgAtual();
    if (org) medir(org, null, 'olhar');
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar);
  else iniciar();

  // Atualiza se outra aba mudou os números
  window.addEventListener('storage', e => { if (e.key === CHAVE) desenhar(); });
})();
