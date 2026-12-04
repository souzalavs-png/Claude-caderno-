// ==UserScript==
// @name         Medidor de uso do Claude (Chat)
// @namespace    medidor-de-uso
// @version      0.4.0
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
  const VERSAO = '0.4.0';
  const CHAVE = 'medidor-de-uso:v1';
  const CHARS_POR_TOKEN = 3.5; // estimativa: o Chat não informa tokens de verdade
  const RESPOSTA_MAX = 4 * 60 * 1000; // depois de enviar, espera a resposta por até 4 min
  const SOSSEGO = 15 * 1000; // e mais 15 s depois do último aumento do medidor
  const INTERVALO_ATIVO = 5 * 1000; // lê o medidor a cada 5 s enquanto o Claude responde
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

  // Registro curto do que o medidor percebeu (vai no "Copiar diagnóstico")
  const eventos = [];
  const anotar = (tipo, extra) => {
    eventos.push(`${new Date().toLocaleTimeString('pt-BR')} ${tipo}${extra ? ` ${extra}` : ''}`);
    if (eventos.length > 25) eventos.shift();
  };

  const convDaTela = () => {
    const m = /\/chat\/([0-9a-f-]{36})/i.exec(location.pathname);
    return m ? m[1] : null;
  };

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

  const numero = v => (typeof v === 'number' && isFinite(v) ? v : null);

  /** Lê o % semanal. Usa a versão com casa decimal quando o site manda. */
  async function lerUso(org) {
    const r = await fetchOriginal(`/api/organizations/${org}/usage`, { credentials: 'include' });
    const corpo = await r.text();
    const d = carregar();
    d.diag = { quando: Date.now(), status: r.status, corpo: corpo.slice(0, 700) };
    salvar(d);
    if (!r.ok) throw new Error(`o Claude respondeu ${r.status}`);
    const j = JSON.parse(corpo);
    const s = j.seven_day || j.sevenDay || {};
    const lim = Array.isArray(j.limits) ? j.limits.find(l => l && l.kind === 'weekly_all') : null;
    const pct =
      numero(s.utilization_precise) ??
      numero(lim && lim.percent_precise) ??
      numero(s.utilization) ??
      numero(lim && lim.percent);
    if (pct === null) throw new Error('não achei o limite semanal na resposta');
    return { pct, zera: s.resets_at || (lim && lim.resets_at) || null };
  }

  // Fila: uma leitura de cada vez, na ordem.
  let fila = Promise.resolve();
  const naFila = tarefa => (fila = fila.then(tarefa, tarefa));
  let ultimaLeitura = 0;

  // ---------------- quem está gastando agora ----------------
  // envio = a última mensagem mandada por esta aba: { conv, t, tokens (contar pelo jeito novo?) }
  let envio = null;
  let ultimoAumento = 0;

  /** A conversa que está esperando/recebendo resposta agora (ou null). */
  function donoAgora() {
    if (!envio) return null;
    if (envio.conv === '__nova__') {
      const c = convDaTela();
      if (!c) return null;
      envio.conv = c; // conversa nova ganhou endereço depois do envio
    }
    const agora = Date.now();
    // Já veio gasto desta mensagem: segue medindo só até o medidor sossegar.
    const ativo = ultimoAumento > envio.t ? agora - ultimoAumento < SOSSEGO : agora - envio.t < RESPOSTA_MAX;
    return ativo ? envio.conv : null;
  }

  /**
   * Lê o uso e põe o aumento desde a última leitura na conversa `dono`.
   * dono null = o aumento não é desta aba (outra pessoa/aparelho) e é ignorado.
   */
  const medir = (org, dono, destacar) => naFila(async () => {
    let leitura;
    try {
      leitura = await lerUso(org);
    } catch (e) {
      const d = carregar();
      d.erro = String((e && e.message) || e);
      salvar(d);
      anotar('erro-leitura', d.erro);
      desenhar();
      return;
    }
    ultimaLeitura = Date.now();
    const d = carregar();
    delete d.erro;
    if (!Number.isInteger(leitura.pct)) d.temDecimal = true;
    const u = d.ultimos[org];
    let aumento = 0;
    if (u && typeof u.pct === 'number') {
      let delta = leitura.pct - u.pct;
      const virou = (leitura.zera && u.zera && Date.parse(leitura.zera) - Date.parse(u.zera) > DIA) || delta < -2;
      if (virou) delta = leitura.pct; // semana nova: o que tem agora foi gasto depois da virada
      if (dono && delta > 0) {
        const c = conversa(d, dono);
        c.gasto = Math.round((c.gasto + delta) * 100) / 100;
        c.t = Date.now();
        aumento = delta;
      }
    }
    d.ultimos[org] = { pct: leitura.pct, zera: leitura.zera, t: Date.now() };
    d.semana = { pct: leitura.pct, zera: leitura.zera, t: Date.now() };
    salvar(d);
    if (aumento > 0) {
      ultimoAumento = Date.now();
      anotar('gasto', `+${aumento.toFixed(1)}%`);
      if (envio && envio.conv === dono && envio.tokens && !envio.tokensAgendado) {
        envio.tokensAgendado = true;
        const conv = dono;
        setTimeout(() => contarTokensDepois(org, conv), 3 * 1000);
      }
    }
    desenhar(aumento > 0 || destacar);
  });

  /** Uma mensagem foi enviada nesta aba (percebido por algum dos caminhos). */
  function marcarEnvio(conv, contarTokensPeloHistorico, como) {
    const alvo = conv || convDaTela() || '__nova__';
    const agora = Date.now();
    if (envio && (envio.conv === alvo || envio.conv === '__nova__') && agora - envio.t < 5000) {
      if (!contarTokensPeloHistorico) envio.tokens = false; // o caminho antigo já conta sozinho
      if (alvo !== '__nova__') envio.conv = alvo;
      return;
    }
    anotar('envio', como);
    const org = orgAtual();
    // Fecha a conta da resposta anterior (atraso do medidor) antes de trocar de dono
    if (org) medir(org, donoAgora());
    envio = { conv: alvo, t: agora, tokens: contarTokensPeloHistorico };
  }

  // Enquanto uma resposta está a caminho, lê o medidor a cada 5 s
  setInterval(() => {
    const dono = donoAgora();
    if (!dono || Date.now() - ultimaLeitura < INTERVALO_ATIVO - 200) return;
    const org = orgAtual();
    if (org) medir(org, dono);
  }, 1000);

  // De minuto em minuto (sem resposta a caminho) atualiza o ponto de partida,
  // pra gasto de outras pessoas/abas não cair na próxima conversa.
  setInterval(() => {
    if (donoAgora() || document.visibilityState !== 'visible') return;
    if (Date.now() - ultimaLeitura < 55 * 1000) return;
    const org = orgAtual();
    if (org) medir(org, null);
  }, 15 * 1000);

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

  /** Tamanho do texto da conversa que está na tela (plano B quando o site não entrega o histórico). */
  const tamanhoNaTela = () => {
    const area = document.querySelector('main') || document.querySelector('[role="main"]') || document.body;
    return area ? (area.innerText || '').length : 0;
  };

  /** Jeito novo do site: depois da resposta, cada mensagem relê a conversa inteira. */
  async function contarTokensDepois(org, conv) {
    let chars = await tamanhoDoHistorico(org, conv);
    let fonte = 'historico';
    if (!chars && convDaTela() === conv) { chars = tamanhoNaTela(); fonte = 'tela'; }
    if (!chars) return;
    const d = carregar();
    const c = conversa(d, conv);
    c.tokens += Math.round(chars / CHARS_POR_TOKEN);
    c.chars = chars;
    salvar(d);
    anotar('tokens', fonte);
    desenhar();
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

  // ---------------- percebendo os envios (4 caminhos) ----------------
  // 1) caminho antigo do site: /chat_conversations/<id>/completion (resposta em texto)
  const ROTA_ANTIGA = /\/api\/organizations\/([^/]+)\/chat_conversations\/([^/?]+)\/(completion|retry_completion)(?:[?#]|$)/;
  // 2) caminho novo do site (desde out/2026): .../ConversationService/PerformAction
  const ROTA_NOVA = /\/claudeai-rpc\/[\w.]*ConversationService\/(PerformAction|SendMessage|CreateTurn)\b/i;
  const vistos = new Map(); // endereço -> visto pelo espião do fetch
  const absoluto = u => { try { return new URL(u, location.href).href; } catch { return u; } };

  window.fetch = async function (entrada, opcoes) {
    let url = '';
    try {
      url = typeof entrada === 'string' ? entrada : entrada instanceof URL ? entrada.href : (entrada && entrada.url) || '';
    } catch {}

    if (ROTA_NOVA.test(url)) {
      vistos.set(absoluto(url), Date.now());
      marcarEnvio(null, true, 'rpc');
      return fetchOriginal(entrada, opcoes);
    }

    const m = ROTA_ANTIGA.exec(url);
    if (!m) return fetchOriginal(entrada, opcoes);

    const [, org, conv] = m;
    vistos.set(absoluto(url), Date.now());
    try { const d = carregar(); d.org = org; salvar(d); } catch {}

    let charsPedido = 0;
    try {
      if (opcoes && typeof opcoes.body === 'string') {
        const b = JSON.parse(opcoes.body);
        charsPedido = (typeof b.prompt === 'string' ? b.prompt.length : 0) + contarTexto(b.attachments || [], CHAVES_HISTORICO);
      }
    } catch {}
    const historicoP = (async () => {
      const c = carregar().convs[conv];
      return c && typeof c.chars === 'number' ? c.chars : tamanhoDoHistorico(org, conv);
    })();
    marcarEnvio(conv, false, 'completion');

    const res = await fetchOriginal(entrada, opcoes);
    try {
      if (res.ok && res.body) {
        lerResposta(res.clone()).then(async charsResposta => {
          const historico = await historicoP;
          const d = carregar();
          const c = conversa(d, conv);
          // Cada resposta relê a conversa inteira: entrada = histórico + mensagem nova.
          c.tokens += Math.round((historico + charsPedido + charsResposta) / CHARS_POR_TOKEN);
          c.chars = historico + charsPedido + charsResposta;
          c.t = Date.now();
          salvar(d);
          [1500, 7000].forEach(ms => setTimeout(() => medir(org, conv, true), ms));
        });
      }
    } catch {}
    return res;
  };

  // 3) o navegador avisa de cada pedido que terminou (pega mesmo se o site guardou o fetch antes)
  const recentes = [];
  try {
    new PerformanceObserver(lista => {
      for (const e of lista.getEntries()) {
        let caminho = '';
        try { caminho = new URL(e.name).pathname; } catch { continue; }
        if (/\/api\/|claudeai-rpc/.test(caminho) && !/\/usage$/.test(caminho)) {
          recentes.push(`${caminho} ${Math.round(e.duration)}ms`);
          if (recentes.length > 12) recentes.shift();
        }
        const nome = absoluto(e.name);
        if (vistos.has(nome)) { vistos.delete(nome); continue; }
        if (ROTA_NOVA.test(caminho)) { marcarEnvio(null, true, 'rpc-observado'); continue; }
        const m = ROTA_ANTIGA.exec(caminho);
        if (m) {
          marcarEnvio(m[2], true, 'completion-observado');
          [1500, 7000].forEach(ms => setTimeout(() => { const o = orgAtual(); if (o) medir(o, m[2], true); }, ms));
        }
      }
    }).observe({ type: 'resource', buffered: false });
  } catch {}

  // 4) Enter na caixa de texto ou clique no botão de enviar
  const ehNossaTela = alvo => alvo && alvo.closest && alvo.closest('#medidor-de-uso, #medidor-de-uso-linha');
  document.addEventListener('keydown', ev => {
    try {
      if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing) return;
      const t = ev.target;
      if (!t || ehNossaTela(t)) return;
      const editavel = t.isContentEditable || t.tagName === 'TEXTAREA';
      if (!editavel) return;
      if (!(t.innerText || t.value || '').trim()) return;
      marcarEnvio(null, true, 'enter');
    } catch {}
  }, true);
  document.addEventListener('click', ev => {
    try {
      const b = ev.target && ev.target.closest && ev.target.closest('button');
      if (!b || ehNossaTela(b)) return;
      const rotulo = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('data-testid') || ''}`;
      if (/send|enviar|submit/i.test(rotulo)) marcarEnvio(null, true, 'botao');
    } catch {}
  }, true);

  // ---------------- desenho ----------------
  // Feito só com createElement + style (sem innerHTML nem <style>), pra nenhuma regra
  // de segurança do site barrar o desenho.
  const virgula = (n, casas) => n.toFixed(casas).replace('.', ',');
  const fmtPct = (n, d) => {
    if (n <= 0) return `menos de ${d.temDecimal ? '0,1' : '1'}%`;
    return `${virgula(n, n < 10 && (d.temDecimal || !Number.isInteger(n)) ? 1 : 0)}%`;
  };
  const fmtSemana = d => (d.semana ? `${virgula(d.semana.pct, d.temDecimal ? 1 : 0)}%` : null);
  const fmtTokens = n => (n >= 1e6 ? `${virgula(n / 1e6, 1)} mi` : n >= 1000 ? `${Math.round(n / 1000)} mil` : `${n}`);
  const fmtData = iso => {
    const t = Date.parse(iso || '');
    if (!t) return null;
    const x = new Date(t);
    const p = v => String(v).padStart(2, '0');
    return `${p(x.getDate())}/${p(x.getMonth() + 1)} às ${p(x.getHours())}:${p(x.getMinutes())}`;
  };
  const textoConversa = (c, d) =>
    `📊 Conversa até agora: ${fmtPct(c.gasto, d)} da semana${c.tokens ? ` · ~${fmtTokens(c.tokens)} tokens` : ''}${fmtSemana(d) ? ` · semana toda: ${fmtSemana(d)}` : ''}`;

  const el = (tag, estilo, texto) => {
    const e = document.createElement(tag);
    Object.assign(e.style, estilo || {});
    if (texto !== undefined) e.textContent = texto;
    return e;
  };
  const COR = 'rgba(28,28,30,.9)';
  const DESTAQUE = '#c96442';
  const celular = () => window.innerWidth < 640;

  let raiz, selo, painel, linha, aberto = false;

  function montar() {
    if (!document.documentElement) return;
    if (!raiz || !raiz.isConnected) {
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
        background: 'rgba(28,28,30,.96)', color: '#fff', borderRadius: '12px', padding: '10px 12px', width: '270px', maxWidth: '80vw',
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
    if (!linha || !linha.isConnected) {
      linha = el('div', {
        position: 'fixed', zIndex: '2147483646', display: 'none', padding: '6px 12px', borderRadius: '12px',
        fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif', fontSize: '13px', lineHeight: '1.35',
        background: 'rgba(28,28,30,.86)', color: '#fff', boxSizing: 'border-box', boxShadow: '0 2px 8px rgba(0,0,0,.2)',
        pointerEvents: 'none', transition: 'background .4s',
      });
      linha.id = 'medidor-de-uso-linha';
      document.documentElement.appendChild(linha);
    }
  }

  function posicionar() {
    if (!raiz) return;
    const c = celular();
    Object.assign(raiz.style, { top: c ? '52px' : '60px', right: c ? '8px' : '14px', fontSize: c ? '11px' : '12px' });
  }
  window.addEventListener('resize', posicionar);

  // ---------------- a linha logo acima da caixa de texto (fim do chat, igual no Code) ----------------
  let caixaAchada = 'ainda não procurou';
  function caixaDeTexto() {
    const candidatos = [...document.querySelectorAll('[contenteditable="true"], textarea')].filter(e => {
      if (ehNossaTela(e)) return false;
      const r = e.getBoundingClientRect();
      return r.width > 180 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
    });
    if (!candidatos.length) { caixaAchada = 'nenhuma'; return null; }
    const ed = candidatos.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0];
    const base = ed.getBoundingClientRect();
    let caixa = ed;
    for (let p = ed.parentElement, i = 0; p && i < 8; p = p.parentElement, i++) {
      const r = p.getBoundingClientRect();
      if (r.height > 420 || r.width > base.width + 140 || r.top > base.top + 1) break;
      caixa = p;
    }
    caixaAchada = `${ed.tagName.toLowerCase()}${ed.isContentEditable ? '[editável]' : ''}`;
    return caixa.getBoundingClientRect();
  }

  function desenharLinha(destacar) {
    if (!linha) return;
    const d = carregar();
    const conv = convDaTela();
    const c = conv && d.convs[conv];
    const r = c ? caixaDeTexto() : null;
    if (!c || !r) { linha.style.display = 'none'; return; }
    const texto = textoConversa(c, d);
    if (linha.textContent !== texto) linha.textContent = texto;
    const margem = celular() ? 6 : 8;
    Object.assign(linha.style, {
      display: 'block',
      left: `${Math.max(8, r.left)}px`,
      maxWidth: `${Math.max(200, Math.min(r.width, window.innerWidth - 16))}px`,
      bottom: `${Math.max(8, window.innerHeight - r.top + margem)}px`,
      fontSize: celular() ? '12px' : '13px',
    });
    if (destacar) {
      linha.style.background = DESTAQUE;
      setTimeout(() => { linha.style.background = 'rgba(28,28,30,.86)'; }, 1800);
    }
  }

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
    const semanaPct = fmtSemana(d);

    let texto;
    if (d.erro && !d.semana) texto = '📊 não consegui ler o uso (toque)';
    else if (semanaPct) texto = `📊 Semana toda: ${semanaPct}`;
    else texto = '📊 medidor ligado';
    if (donoAgora()) texto += ' · medindo…';
    selo.textContent = texto;

    if (destacar) {
      selo.style.background = DESTAQUE;
      selo.style.transform = 'scale(1.05)';
      setTimeout(() => { selo.style.background = COR; selo.style.transform = 'none'; }, 1800);
    }
    desenharLinha(destacar);
    // Se não achou onde pôr a linha no chat, o selo mostra a conversa
    if (c && linha && linha.style.display === 'none') selo.textContent = textoConversa(c, d) + (donoAgora() ? ' · medindo…' : '');

    painel.style.display = aberto ? 'block' : 'none';
    if (!aberto) return;
    painel.replaceChildren();
    if (c) {
      painel.append(
        linhaPainel([negrito('Esta conversa'), `: ${fmtPct(c.gasto, d)} do limite semanal`]),
        linhaPainel([`Tokens: ~${fmtTokens(c.tokens)} `, el('span', { opacity: '.65', fontSize: '11px' }, '(estimativa)')]),
      );
    } else {
      painel.append(linhaPainel(['Nenhuma resposta medida nesta conversa ainda. Mande uma mensagem com o medidor ligado.']));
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
      caixaDeTexto();
      const texto = JSON.stringify({
        versao: VERSAO, caminho: location.pathname, caixa: caixaAchada, envio, eventos, pedidos: recentes,
        conversa: c || null, erro: x.erro, semana: x.semana, diag: x.diag,
      }, null, 2);
      const marcar = () => { b.textContent = 'Copiado ✓'; };
      let ok = false;
      try {
        const area = el('textarea', { position: 'fixed', top: '0', left: '0', opacity: '0' });
        area.value = texto;
        document.body.appendChild(area); area.select();
        ok = document.execCommand('copy');
        area.remove();
      } catch {}
      if (ok) marcar();
      else if (navigator.clipboard) navigator.clipboard.writeText(texto).then(marcar, () => { window.prompt('Copie o diagnóstico:', texto); });
      else window.prompt('Copie o diagnóstico:', texto);
    }));
    botoes.append(botao('Fechar', () => { aberto = false; desenhar(); }));
    painel.append(botoes);
  }

  // Troca de conversa (o site muda de página sem recarregar), rolagem e o site apagando o selo
  let caminho = '';
  setInterval(() => {
    try {
      montar();
      if (location.pathname !== caminho) {
        caminho = location.pathname;
        desenhar();
      } else {
        desenharLinha();
      }
    } catch (e) {
      console.warn('[medidor-de-uso]', e);
    }
  }, 700);

  window.__medidorDeUsoAbrir = () => { aberto = true; montar(); desenhar(); };

  // Ao abrir o site, lê o total da semana uma vez
  const iniciar = () => {
    try { montar(); } catch (e) { console.warn('[medidor-de-uso]', e); }
    const org = orgAtual();
    if (org) medir(org, null);
    else descobrirOrg().then(o => o && medir(o, null));
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar);
  else iniciar();

  // Atualiza se outra aba mudou os números
  window.addEventListener('storage', e => { if (e.key === CHAVE) desenhar(); });
  anotar('ligado', VERSAO);
  console.info(`[medidor-de-uso] ligado (versão ${VERSAO})`);
})();
