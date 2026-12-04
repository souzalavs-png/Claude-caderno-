// Gera o "favorito mágico" (bookmarklet) a partir do medidor-de-uso.user.js.
// Uso: node gerar-favorito.js   → escreve favorito.txt e ../instalar.html
const fs = require('fs');
const path = require('path');
const ts = require('/opt/node22/lib/node_modules/typescript');

const fonte = fs.readFileSync(path.join(__dirname, 'medidor-de-uso.user.js'), 'utf8');
const js = ts.transpileModule(fonte, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, removeComments: true },
}).outputText;
const enxuto = js
  .split('\n')
  .map(l => l.trim())
  .filter(Boolean)
  .join('\n');
const favorito = 'javascript:' + encodeURIComponent(enxuto);
fs.writeFileSync(path.join(__dirname, 'favorito.txt'), favorito + '\n');
console.log(`favorito.txt: ${favorito.length} caracteres`);

// Página de instalação com o favorito dentro
const modelo = fs.readFileSync(path.join(__dirname, '..', 'instalar.template.html'), 'utf8');
fs.writeFileSync(path.join(__dirname, '..', 'instalar.html'), modelo.replace('__FAVORITO__', JSON.stringify(favorito)));
console.log('instalar.html gerado');
