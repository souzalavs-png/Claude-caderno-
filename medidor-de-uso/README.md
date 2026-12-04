# Medidor de uso do Claude

Mostra, sozinho, quanto cada conversa/sessão gastou do **limite semanal** e quantos tokens usou.

| Onde | Peça | Precisão |
| --- | --- | --- |
| Chat no navegador, **sem extensão** (PC, Android, iPhone) | favorito mágico: `instalar.html` (gerado por `chat/gerar-favorito.js`) | % semanal: real. Tokens: estimativa |
| Chat no navegador, com Tampermonkey | `chat/medidor-de-uso.user.js` | igual, e liga sozinho |
| Chat em qualquer lugar (inclusive app) | instrução nas Preferências pessoais (está em `instalar.html`) | só estimativa de tokens |
| Claude Code e Cowork | `code-cowork/` (plugin) | % semanal e tokens: reais |
| Apps do Claude (Chat no app) | não dá | os apps não aceitam complementos |

## Chat (navegador)

1. Instale a extensão **Tampermonkey** (Chrome, Edge, Firefox, Brave). No iPhone: app **Userscripts** (Safari). No Android: **Firefox** + Tampermonkey.
2. Chrome/Edge: em `chrome://extensions` → Tampermonkey → Detalhes → ligue **Permitir scripts de usuário**.
3. Tampermonkey → **Criar novo script** → apague tudo → cole o conteúdo de `chat/medidor-de-uso.user.js` → Salvar.
4. Abra claude.ai. Aparece um selo 📊 no canto de cima à direita. Toque nele pra ver detalhes.

## Code / Cowork

Salve o arquivo `medidor-de-uso.plugin` (botão **Save plugin**) ou, no terminal:

```
/plugin install medidor-de-uso --marketplace souzalavs-png/Claude-caderno-
```

Depois de cada resposta aparece embaixo: `📊 Sessão até agora: 0,6% da semana · 245 mil tokens · semana toda: 34%`.

## Avisos

- O % é a diferença do medidor semanal antes/depois de cada resposta. Se você usar outro app **ao mesmo tempo**, esse gasto pode entrar junto.
- No Chat, conversas antigas só começam a contar depois da instalação.
- Se o selo disser "não consegui ler o uso", toque nele → **Copiar diagnóstico** e mande pro Claude Code.
